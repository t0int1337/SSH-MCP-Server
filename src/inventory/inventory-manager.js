import { readFileSync } from 'node:fs';
import { FACTS_VERSION, parseLinuxFacts, parseSpeed, parseWindowsFacts, summarizeFacts, upgradeFacts } from './facts.js';

const script = (name) => readFileSync(new URL(name, import.meta.url), 'utf8').replaceAll('\r', '');
const FACT_SCRIPTS = { posix: script('./facts-linux.sh'), windows: script('./facts-windows.ps1') };
const SPEED_SCRIPTS = { posix: script('./speed-posix.sh'), windows: script('./speed-windows.ps1') };

const FACTS_TIMEOUT = 120_000;
const SPEED_TIMEOUT = 90_000;
const SPEED_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const BACKGROUND_CONCURRENCY = 4;

function isPrivateHost(host) {
  return !/[.:]/.test(host) || /\.(?:local|lan|home|internal|ts\.net)$/i.test(host)
    || /^(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|169\.254)\./.test(host) || /^(?:f[cde]|::1)/i.test(host);
}

export class InventoryManager {
  constructor({ connections, store, execution, registry }) {
    this.connections = connections;
    this.store = store;
    this.execution = execution;
    this.registry = registry || connections.registry;
    /** Background work and failures by server; successful results live in the store. */
    this.activity = new Map();
    this.pending = [];
    this.active = 0;
    this.speedLanes = new Map();
    this.closed = false;
  }

  /**
   * Collect and save the facts of one server.
   * `speedTest`: true measures now, false never measures, and undefined measures
   * when there is no successful result from the last seven days.
   */
  async collect(server, { speedTest, onStage } = {}) {
    onStage?.('facts');
    const { platform } = await this.connections.getRemoteContext(server);
    const kind = platform === 'windows' ? 'windows' : 'posix';
    const result = await this.connections.runHelper(server, FACT_SCRIPTS[kind], { timeout: FACTS_TIMEOUT });
    if (result.code !== 0) throw new Error(`Unable to collect facts from "${server}": ${result.stderr.trim().split('\n')[0] || `exit code ${result.code}`}`);
    const facts = kind === 'windows' ? parseWindowsFacts(result.stdout) : parseLinuxFacts(result.stdout);

    const previous = this.#find(server)?.facts.internet;
    if (previous) facts.internet = previous;
    // Save before the speed test, so that a slow or failed test cannot lose the facts.
    let record = this.#save(server, facts);
    const fresh = previous?.downloadMbps && Date.now() - Date.parse(previous.measuredAt) < SPEED_MAX_AGE;
    if (speedTest ?? !fresh) {
      const internet = await this.#measureSpeed(server, kind, onStage);
      // Keep the last good measurement when a new one fails.
      facts.internet = internet.error && !internet.downloadMbps && previous?.downloadMbps ? { ...previous, error: internet.error } : internet;
      record = this.#save(server, facts);
    }
    return record;
  }

  #save(server, facts) {
    const record = { server, collectedAt: new Date().toISOString(), facts };
    this.store.saveInventory(record);
    return record;
  }

  #find(server) {
    return this.list().find((record) => record.server === server);
  }

  async #measureSpeed(server, kind, onStage) {
    // Machines behind one internet line would divide its bandwidth, so they take turns.
    const profile = await this.registry?.get(server).catch(() => null);
    const lane = !profile || profile.jumpHost || isPrivateHost(profile.host) ? 'private' : profile.host;
    const previous = this.speedLanes.get(lane) || Promise.resolve();
    const current = previous.then(async () => {
      if (this.closed) throw new Error('Inventory collection was stopped');
      onStage?.('speed');
      try {
        const result = await this.connections.runHelper(server, SPEED_SCRIPTS[kind], { timeout: SPEED_TIMEOUT });
        if (result.code !== 0) throw new Error(result.stderr.trim().split('\n')[0] || `exit code ${result.code}`);
        return parseSpeed(result.stdout);
      } catch (error) {
        return { measuredAt: new Date().toISOString(), error: `Speed test failed: ${error.message}` };
      }
    });
    this.speedLanes.set(lane, current.catch(() => {}));
    return current;
  }

  async collectMany(selector) {
    const { targets } = await this.execution.resolveTargets(selector);
    const concurrency = Math.max(1, Math.min(Number(selector.concurrency) || 4, 16));
    const results = new Array(targets.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < targets.length) {
        const index = cursor++;
        const server = targets[index];
        try {
          const { collectedAt, facts } = await this.collect(server, { speedTest: selector.speedTest });
          // Full facts of many servers would flood the caller; ssh_inventory_get returns them.
          results[index] = { server, status: 'completed', collectedAt, ...(targets.length === 1 ? { facts } : { summary: summarizeFacts(facts) }) };
        } catch (error) { results[index] = { server, status: 'failed', error: error.message }; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
    return { targets, results };
  }

  /** Collect in the background. A server that is already being collected is collected again afterwards. */
  start(servers, { speedTest } = {}) {
    for (const server of servers) {
      const current = this.activity.get(server);
      if (current?.state === 'queued') {
        current.speedTest ??= speedTest;
      } else if (current && current.state !== 'failed') {
        current.again = { speedTest };
      } else {
        this.activity.set(server, { state: 'queued', speedTest });
        this.pending.push(server);
      }
    }
    this.#drain();
  }

  #drain() {
    while (!this.closed && this.active < BACKGROUND_CONCURRENCY && this.pending.length) {
      const server = this.pending.shift();
      const activity = this.activity.get(server);
      if (activity?.state !== 'queued') continue;
      this.active += 1;
      activity.state = 'facts';
      void this.collect(server, { speedTest: activity.speedTest, onStage: (stage) => { activity.state = stage; } })
        .then(() => null, (error) => error.cause?.message ? `${error.message}: ${error.cause.message}` : error.message)
        .then((error) => {
          this.active -= 1;
          // The profile may have been deleted or renamed meanwhile.
          if (this.activity.get(server) === activity) {
            this.activity.delete(server);
            if (activity.again && !this.closed) this.start([server], activity.again);
            else if (error) this.activity.set(server, { state: 'failed', error, failedAt: new Date().toISOString() });
          } else if (!error) {
            this.store.deleteInventory(server);
          }
          this.#drain();
        }).catch(() => {});
    }
  }

  /** Progress and last failure of background collection, by server. */
  status() {
    return Object.fromEntries([...this.activity].map(([server, { state, error, failedAt }]) => [server, { state, error, failedAt }]));
  }

  forget(server) {
    this.activity.delete(server);
    this.store.deleteInventory(server);
  }

  rename(from, to) {
    this.activity.delete(from);
    this.store.renameInventory(from, to);
  }

  get(server) {
    const record = this.store.getInventory(server);
    return { ...record, facts: upgradeFacts(record.facts) };
  }

  list() {
    return this.store.listInventory().map((record) => ({ ...record, facts: upgradeFacts(record.facts) }));
  }

  listSummaries() {
    return this.list().map(({ server, collectedAt, facts }) => ({ server, collectedAt, outdatedFormat: facts.schemaVersion !== FACTS_VERSION || undefined, ...summarizeFacts(facts) }));
  }

  close() {
    this.closed = true;
    this.pending.length = 0;
  }
}
