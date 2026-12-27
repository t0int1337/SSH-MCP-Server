import { randomBytes } from 'node:crypto';

const HISTORY = 100;
const SPEED_WINDOW_MS = 5_000;

/** Progress and lifecycle of running and recent transfers of this process. */
export class TransferTracker {
  constructor() {
    this.transfers = new Map();
  }

  /** run receives { signal, start(total, offset), progress(bytes), phase(name) }. */
  start(details, run, { signal, onProgress } = {}) {
    const controller = new AbortController();
    const entry = {
      id: `transfer-${randomBytes(6).toString('hex')}`, details, controller,
      status: 'running', phase: 'preparing', bytes: 0, total: undefined, resumedFrom: 0, samples: [], startedAt: Date.now(),
    };
    const cancel = () => controller.abort(new Error('Transfer cancelled'));
    if (signal?.aborted) cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    const notify = () => onProgress?.({ progress: entry.bytes, total: entry.total, message: this.#message(entry) });
    const context = {
      signal: controller.signal,
      phase: (name) => { entry.phase = name; notify(); },
      start: (total, offset = 0) => { Object.assign(entry, { total, bytes: offset, resumedFrom: offset, phase: 'transferring', samples: [[Date.now(), offset]] }); notify(); },
      progress: (bytes) => {
        entry.bytes = bytes;
        const now = Date.now();
        const last = entry.samples[entry.samples.length - 1];
        if (last && now - last[0] < 250) return;
        entry.samples.push([now, bytes]);
        while (entry.samples.length > 2 && now - entry.samples[0][0] > SPEED_WINDOW_MS) entry.samples.shift();
        notify();
      },
    };
    this.transfers.set(entry.id, entry);
    for (const [id, old] of this.transfers) {
      if (this.transfers.size <= HISTORY) break;
      if (old.status !== 'running') this.transfers.delete(id);
    }
    entry.promise = (async () => run(context))().then((result) => {
      Object.assign(entry, { status: 'completed', phase: 'done', result });
      return result;
    }, (error) => {
      Object.assign(entry, { status: controller.signal.aborted ? 'cancelled' : 'failed', error: error.message });
      throw error;
    }).finally(() => {
      entry.finishedAt = Date.now();
      signal?.removeEventListener('abort', cancel);
    });
    entry.promise.catch(() => {}); // Reported through status() for background transfers.
    return { id: entry.id, promise: entry.promise };
  }

  #speed(entry) {
    const [first, last] = [entry.samples[0], entry.samples[entry.samples.length - 1]];
    if (!first || last[0] === first[0]) return 0;
    return Math.max(0, (last[1] - first[1]) / (last[0] - first[0]) * 1000);
  }

  #message(entry) {
    if (entry.phase !== 'transferring' || !entry.total) return entry.phase;
    return `${(entry.bytes / entry.total * 100).toFixed(1)}% at ${(this.#speed(entry) / 1e6).toFixed(1)} MB/s`;
  }

  #summary(entry) {
    const running = entry.status === 'running';
    const speed = this.#speed(entry);
    return {
      transferId: entry.id, ...entry.details, status: entry.status, phase: running ? entry.phase : undefined,
      bytes: entry.bytes, totalBytes: entry.total,
      percent: entry.total ? Number((entry.bytes / entry.total * 100).toFixed(1)) : undefined,
      megabytesPerSecond: running && entry.phase === 'transferring' ? Number((speed / 1e6).toFixed(2)) : undefined,
      etaSeconds: running && entry.phase === 'transferring' && speed > 0 ? Math.round((entry.total - entry.bytes) / speed) : undefined,
      resumedFrom: entry.resumedFrom || undefined,
      elapsedSeconds: Math.round(((entry.finishedAt || Date.now()) - entry.startedAt) / 1000),
      result: entry.result, error: entry.error,
    };
  }

  #get(id) {
    const entry = this.transfers.get(id);
    if (!entry) throw new Error(`Unknown transfer: ${id}`);
    return entry;
  }

  async status(id, waitMs = 0) {
    if (!id) return Array.from(this.transfers.values(), (entry) => this.#summary(entry)).reverse();
    const entry = this.#get(id);
    waitMs = Math.max(0, Math.min(Number(waitMs) || 0, 3_600_000));
    if (waitMs && entry.status === 'running') {
      let timer;
      await Promise.race([entry.promise.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
      clearTimeout(timer);
    }
    return this.#summary(entry);
  }

  async cancel(id) {
    const entry = this.#get(id);
    entry.controller.abort(new Error('Transfer cancelled'));
    await entry.promise.catch(() => {});
    return this.#summary(entry);
  }

  close() {
    for (const entry of this.transfers.values()) if (entry.status === 'running') entry.controller.abort(new Error('The MCP server is shutting down'));
  }
}
