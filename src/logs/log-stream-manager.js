import { randomUUID } from 'crypto';
import { utf8Page } from '../execution/output-store.js';

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function commandFor(options) {
  const source = String(options.source || 'file');
  const lines = Math.max(0, Math.min(Number(options.lines) || 100, 100_000));
  if (source === 'file') {
    if (!options.target) throw new Error('target file is required');
    return `tail -n ${lines} -F -- ${shellQuote(options.target)}`;
  }
  if (source === 'journal') {
    if (!/^[A-Za-z0-9_.@-]{1,200}$/.test(options.target || '')) throw new Error('A valid systemd unit is required');
    return `journalctl -n ${lines} -f --no-pager -u ${shellQuote(options.target)}`;
  }
  if (source === 'docker') {
    if (!/^[A-Za-z0-9_.-]{1,200}$/.test(options.target || '')) throw new Error('A valid container name is required');
    return `docker logs --tail ${lines} -f ${shellQuote(options.target)}`;
  }
  if (source === 'command') {
    if (!options.command) throw new Error('command is required for a command stream');
    return String(options.command);
  }
  throw new Error('source must be file, journal, docker, or command');
}

export class LogStreamManager {
  constructor({ connections, audit }) {
    this.connections = connections;
    this.audit = audit;
    this.streams = new Map();
  }

  async open(server, options = {}) {
    const command = commandFor(options);
    const { stream, release, maxOutputBytes } = await this.connections.openCommandStream(server, command);
    const id = randomUUID();
    const state = {
      id, server, source: options.source || 'file', target: options.target, command: options.source === 'command' ? command : undefined,
      createdAt: new Date().toISOString(), closedAt: null, closed: false, code: undefined, signal: undefined,
      output: Buffer.alloc(0), baseOffset: 0, nextOffset: 0,
      maxOutputBytes: Math.min(Number(options.maxBytes) || maxOutputBytes, 20 * 1024 * 1024),
      stream, release, waiters: new Set(),
    };
    this.streams.set(id, state);
    const append = (chunk) => {
      const data = Buffer.from(chunk);
      state.output = Buffer.concat([state.output, data]);
      state.nextOffset += data.length;
      if (state.output.length > state.maxOutputBytes) {
        const remove = state.output.length - state.maxOutputBytes;
        state.output = state.output.subarray(remove);
        state.baseOffset += remove;
      }
      this.#wake(state);
    };
    stream.on('data', append);
    stream.stderr?.on('data', append);
    stream.once('close', (code, signal) => {
      state.closed = true;
      state.closedAt = new Date().toISOString();
      state.code = code;
      state.signal = signal;
      release();
      this.#wake(state);
      this.audit.record({
        tool: 'ssh_log_stream_closed', server, status: 'success', durationMs: Date.now() - Date.parse(state.createdAt),
        details: { streamId: id, source: state.source, outputBytes: state.nextOffset, code, signal },
      });
    });
    return this.#summary(state);
  }

  #get(id) {
    const state = this.streams.get(id);
    if (!state) throw new Error(`Unknown log stream: ${id}`);
    return state;
  }

  #summary(state) {
    return {
      id: state.id, server: state.server, source: state.source, target: state.target,
      createdAt: state.createdAt, closedAt: state.closedAt || undefined, closed: state.closed,
      code: state.code, signal: state.signal, baseOffset: state.baseOffset, nextOffset: state.nextOffset,
    };
  }

  #wake(state) {
    for (const wake of state.waiters) wake();
    state.waiters.clear();
  }

  list() {
    return Array.from(this.streams.values(), (state) => this.#summary(state));
  }

  async read(id, { offset, maxBytes = 65_536, waitMs = 0 } = {}) {
    const state = this.#get(id);
    let requested = offset === undefined ? state.baseOffset : Number(offset);
    maxBytes = Math.max(1, Math.min(Number(maxBytes) || 65_536, 1024 * 1024));
    waitMs = Math.max(0, Math.min(Number(waitMs) || 0, 30_000));
    if (!Number.isInteger(requested) || requested < 0 || requested > state.nextOffset) throw new Error('Invalid stream offset');
    if (requested === state.nextOffset && !state.closed && waitMs) {
      await new Promise((resolvePromise) => {
        const wake = () => { clearTimeout(timer); resolvePromise(); };
        const timer = setTimeout(() => { state.waiters.delete(wake); resolvePromise(); }, waitMs);
        state.waiters.add(wake);
      });
    }
    const truncated = requested < state.baseOffset;
    if (truncated) requested = state.baseOffset;
    const page = utf8Page(state.output, requested - state.baseOffset, maxBytes, state.closed);
    return { ...this.#summary(state), offset: page.offset + state.baseOffset, nextReadOffset: page.nextOffset + state.baseOffset,
      truncated: truncated || page.offset + state.baseOffset > requested, data: page.content };
  }

  closeStream(id) {
    const state = this.#get(id);
    if (!state.closed) state.stream.close();
    return this.#summary(state);
  }

  close() {
    for (const state of this.streams.values()) if (!state.closed) state.stream.close();
  }
}

export { commandFor };
