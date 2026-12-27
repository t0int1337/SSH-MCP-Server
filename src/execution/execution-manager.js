function boundedInteger(value, fallback, minimum, maximum, label) {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function selectorFrom(input = {}) {
  const methods = [
    input.server ? 'server' : null,
    Array.isArray(input.servers) && input.servers.length ? 'servers' : null,
    input.group ? 'group' : null,
  ].filter(Boolean);
  if (methods.length !== 1) throw new Error('Provide exactly one target selector: server, servers, or group');
  if (methods[0] === 'server') return { server: String(input.server) };
  if (methods[0] === 'group') return { group: String(input.group) };
  return { servers: [...new Set(input.servers.map(String))] };
}

function operationFrom(input = {}) {
  const hasCommand = typeof input.command === 'string' && input.command.length > 0;
  const hasScript = typeof input.script === 'string' && input.script.length > 0;
  if (hasCommand === hasScript) throw new Error('Provide exactly one of command or script');
  if (hasCommand) {
    return {
      kind: 'command',
      command: input.command,
      timeout: input.timeout === undefined ? undefined : boundedInteger(input.timeout, undefined, 1_000, 3_600_000, 'timeout'),
    };
  }
  return {
    kind: 'script',
    script: input.script,
    interpreter: input.interpreter || undefined,
    workingDir: input.workingDir || undefined,
    timeout: input.timeout === undefined ? undefined : boundedInteger(input.timeout, undefined, 1_000, 3_600_000, 'timeout'),
  };
}

export class ExecutionManager {
  constructor({ registry, connections }) {
    this.registry = registry;
    this.connections = connections;
  }

  async listGroups() {
    const profiles = await this.registry.listPublic();
    const groups = new Map();
    for (const profile of profiles) {
      for (const tag of profile.tags) {
        if (!groups.has(tag)) groups.set(tag, []);
        groups.get(tag).push(profile.name);
      }
    }
    return Array.from(groups, ([name, servers]) => ({ name, servers: servers.sort() }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async resolveTargets(input) {
    const selector = selectorFrom(input);
    const profiles = await this.registry.listPublic();
    const available = new Map(profiles.map((profile) => [profile.name, profile]));
    let names;
    if (selector.server) names = [selector.server];
    else if (selector.servers) names = selector.servers;
    else names = profiles.filter((profile) => profile.tags.includes(selector.group)).map((profile) => profile.name);
    if (!names.length) throw new Error(`No enabled servers found for group "${selector.group}"`);
    if (names.length > 256) throw new Error('A multi-server operation can target at most 256 servers');
    const unknown = names.filter((name) => !available.has(name));
    if (unknown.length) throw new Error(`Unknown or disabled servers: ${unknown.join(', ')}`);
    return { selector, targets: [...new Set(names)] };
  }

  async executeMany(input, { signal, onResult } = {}) {
    const { selector, targets } = await this.resolveTargets(input);
    const operation = operationFrom(input);
    const concurrency = boundedInteger(input.concurrency, 4, 1, 32, 'concurrency');
    const results = await this.#runTargets(targets, operation, { concurrency, signal, onResult });
    return { selector, targets, operation: operation.kind, results };
  }

  async #runTargets(targets, operation, { concurrency, signal, onResult } = {}) {
    const results = new Array(targets.length);
    let cursor = 0;
    const worker = async () => {
      while (true) {
        const index = cursor++;
        if (index >= targets.length) return;
        const server = targets[index];
        const startedAt = new Date().toISOString();
        if (signal?.aborted) {
          results[index] = { server, status: 'cancelled', startedAt, finishedAt: startedAt, error: 'Execution cancelled' };
          onResult?.(server, results[index]);
          continue;
        }
        try {
          const response = operation.kind === 'command'
            ? await this.connections.execute(server, operation.command, { timeout: operation.timeout, signal })
            : await this.connections.executeScript(server, operation.script, {
              interpreter: operation.interpreter,
              workingDir: operation.workingDir,
              timeout: operation.timeout,
              signal,
            });
          results[index] = { server, status: 'completed', startedAt, finishedAt: new Date().toISOString(), ...response };
        } catch (error) {
          results[index] = {
            server,
            status: signal?.aborted ? 'cancelled' : 'failed',
            startedAt,
            finishedAt: new Date().toISOString(),
            error: error.message,
            ...(error.execution || {}),
          };
        }
        onResult?.(server, results[index]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
    return results;
  }
}

export { boundedInteger, operationFrom, selectorFrom };
