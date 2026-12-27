import { randomUUID } from 'crypto';
import xtermHeadless from '@xterm/headless';

const { Terminal } = xtermHeadless;

const KEY_SEQUENCES = Object.freeze({
  ENTER: '\r',
  TAB: '\t',
  ESCAPE: '\x1b',
  BACKSPACE: '\x7f',
  CTRL_C: '\x03',
  CTRL_D: '\x04',
  CTRL_Z: '\x1a',
  UP: '\x1b[A',
  DOWN: '\x1b[B',
  RIGHT: '\x1b[C',
  LEFT: '\x1b[D',
  HOME: '\x1b[H',
  END: '\x1b[F',
  PAGE_UP: '\x1b[5~',
  PAGE_DOWN: '\x1b[6~',
  DELETE: '\x1b[3~',
});

function boundedInteger(value, fallback, minimum, maximum, label) {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function normalizeSessionName(value) {
  const name = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new Error('sessionName must use letters, numbers, _ or -');
  return name;
}

export class TerminalManager {
  constructor({ connections, audit }) {
    this.connections = connections;
    this.audit = audit;
    this.terminals = new Map();
  }

  async open(server, options = {}) {
    const cols = boundedInteger(options.cols, 120, 20, 500, 'cols');
    const rows = boundedInteger(options.rows, 30, 5, 200, 'rows');
    const term = String(options.term || 'xterm-256color');
    if (!/^[A-Za-z0-9_.+-]{1,64}$/.test(term)) throw new Error('term contains unsupported characters');
    if (options.persistent) {
      const check = await this.connections.execute(server, 'command -v tmux', { timeout: 10_000 });
      if (check.code !== 0) throw new Error(`Persistent terminals require tmux on "${server}"`);
    }
    const { stream, release, maxOutputBytes } = await this.connections.openTerminal(server, { term, cols, rows });
    const id = randomUUID();
    const emulator = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 5_000 });
    const terminal = {
      id,
      server,
      stream,
      release,
      createdAt: new Date().toISOString(),
      closedAt: null,
      closed: false,
      code: undefined,
      signal: undefined,
      output: Buffer.alloc(0),
      baseOffset: 0,
      nextOffset: 0,
      maxOutputBytes,
      waiters: new Set(),
      emulator,
      persistent: Boolean(options.persistent),
      sessionName: options.persistent ? normalizeSessionName(options.sessionName || `mcp-${Date.now()}`) : undefined,
    };
    this.terminals.set(id, terminal);

    const append = (chunk) => {
      const data = Buffer.from(chunk);
      terminal.emulator.write(data.toString('utf8'));
      terminal.output = Buffer.concat([terminal.output, data]);
      terminal.nextOffset += data.length;
      if (terminal.output.length > terminal.maxOutputBytes) {
        const remove = terminal.output.length - terminal.maxOutputBytes;
        terminal.output = terminal.output.subarray(remove);
        terminal.baseOffset += remove;
      }
      this.#wake(terminal);
    };
    stream.on('data', append);
    stream.stderr?.on('data', append);
    stream.once('close', (code, signal) => {
      terminal.closed = true;
      terminal.closedAt = new Date().toISOString();
      terminal.code = code;
      terminal.signal = signal;
      terminal.release();
      this.#wake(terminal);
      this.audit.record({
        tool: 'ssh_terminal_session_closed',
        server,
        status: 'success',
        terminalId: id,
        durationMs: Date.now() - Date.parse(terminal.createdAt),
        details: { code, signal, outputBytes: terminal.nextOffset },
      });
    });
    stream.once('error', () => {
      terminal.closed = true;
      terminal.closedAt = new Date().toISOString();
      terminal.release();
      this.#wake(terminal);
    });

    if (terminal.persistent) {
      const startup = ['tmux new-session -A', `-s ${shellQuote(terminal.sessionName)}`];
      if (options.workingDir) startup.push(`-c ${shellQuote(options.workingDir)}`);
      if (options.command) startup.push(shellQuote(options.command));
      stream.write(`${startup.join(' ')}\r`);
    } else {
      const startup = [];
      if (options.workingDir) startup.push(`cd -- ${shellQuote(options.workingDir)}`);
      if (options.command) startup.push(String(options.command));
      if (startup.length) stream.write(`${startup.join(' && ')}\r`);
    }

    return this.#summary(terminal);
  }

  #get(id) {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new Error(`Unknown terminal: ${id}`);
    return terminal;
  }

  #wake(terminal) {
    for (const wake of terminal.waiters) wake();
    terminal.waiters.clear();
  }

  #summary(terminal) {
    return {
      id: terminal.id,
      server: terminal.server,
      createdAt: terminal.createdAt,
      closedAt: terminal.closedAt || undefined,
      closed: terminal.closed,
      code: terminal.code,
      signal: terminal.signal,
      baseOffset: terminal.baseOffset,
      nextOffset: terminal.nextOffset,
      persistent: terminal.persistent,
      sessionName: terminal.sessionName,
    };
  }

  list() {
    return Array.from(this.terminals.values(), (terminal) => this.#summary(terminal));
  }

  async read(id, { offset, maxBytes = 65_536, waitMs = 0 } = {}) {
    const terminal = this.#get(id);
    maxBytes = boundedInteger(maxBytes, 65_536, 1, 1024 * 1024, 'maxBytes');
    waitMs = boundedInteger(waitMs, 0, 0, 30_000, 'waitMs');
    let requestedOffset = offset === undefined ? terminal.baseOffset : Number(offset);
    if (!Number.isInteger(requestedOffset) || requestedOffset < 0) throw new Error('offset must be a non-negative integer');
    if (requestedOffset > terminal.nextOffset) throw new Error('offset is beyond the current terminal output');

    if (requestedOffset === terminal.nextOffset && !terminal.closed && waitMs > 0) {
      await new Promise((resolvePromise) => {
        const timer = setTimeout(() => {
          terminal.waiters.delete(wake);
          resolvePromise();
        }, waitMs);
        const wake = () => {
          clearTimeout(timer);
          resolvePromise();
        };
        terminal.waiters.add(wake);
      });
    }

    const truncated = requestedOffset < terminal.baseOffset;
    if (truncated) requestedOffset = terminal.baseOffset;
    const relativeOffset = requestedOffset - terminal.baseOffset;
    const data = terminal.output.subarray(relativeOffset, relativeOffset + maxBytes);
    return {
      ...this.#summary(terminal),
      offset: requestedOffset,
      nextReadOffset: requestedOffset + data.length,
      truncated,
      data: data.toString('utf8'),
    };
  }

  write(id, { input = '', keys = [] } = {}) {
    const terminal = this.#get(id);
    if (terminal.closed) throw new Error(`Terminal ${id} is closed`);
    if (!Array.isArray(keys)) throw new Error('keys must be an array');
    const sequences = keys.map((key) => {
      const sequence = KEY_SEQUENCES[String(key).toUpperCase()];
      if (sequence === undefined) throw new Error(`Unsupported terminal key: ${key}`);
      return sequence;
    });
    const payload = `${String(input)}${sequences.join('')}`;
    terminal.stream.write(payload);
    return { id, bytes: Buffer.byteLength(payload) };
  }

  resize(id, { cols, rows, width = 0, height = 0 } = {}) {
    const terminal = this.#get(id);
    if (terminal.closed) throw new Error(`Terminal ${id} is closed`);
    cols = boundedInteger(cols, 120, 20, 500, 'cols');
    rows = boundedInteger(rows, 30, 5, 200, 'rows');
    width = boundedInteger(width, 0, 0, 10_000, 'width');
    height = boundedInteger(height, 0, 0, 10_000, 'height');
    terminal.stream.setWindow(rows, cols, height, width);
    terminal.emulator.resize(cols, rows);
    return { id, cols, rows, width, height };
  }

  async screen(id) {
    const terminal = this.#get(id);
    await new Promise((resolvePromise) => terminal.emulator.write('', resolvePromise));
    const buffer = terminal.emulator.buffer.active;
    const rows = [];
    for (let index = 0; index < terminal.emulator.rows; index += 1) {
      const line = buffer.getLine(buffer.viewportY + index);
      rows.push(line ? line.translateToString(true) : '');
    }
    while (rows.length && rows.at(-1) === '') rows.pop();
    return {
      ...this.#summary(terminal),
      cols: terminal.emulator.cols,
      rows: terminal.emulator.rows,
      cursor: { x: buffer.cursorX, y: buffer.cursorY },
      screen: rows.join('\n'),
      lines: rows,
    };
  }

  closeTerminal(id) {
    const terminal = this.#get(id);
    if (!terminal.closed) terminal.stream.close();
    return this.#summary(terminal);
  }

  async listPersistent(server) {
    const result = await this.connections.execute(server, "tmux list-sessions -F '#{session_name}\t#{session_created}\t#{session_attached}\t#{session_windows}'", { timeout: 15_000 });
    if (result.code !== 0) {
      if (/no server running|failed to connect/i.test(result.stderr || '')) return [];
      throw new Error(`Unable to list persistent terminals on "${server}"`);
    }
    return result.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const [name, created, attached, windows] = line.split('\t');
      return { name, createdAt: new Date(Number(created) * 1000).toISOString(), attached: Number(attached), windows: Number(windows) };
    });
  }

  async killPersistent(server, name) {
    name = normalizeSessionName(name);
    const result = await this.connections.execute(server, `tmux kill-session -t ${shellQuote(name)}`, { timeout: 15_000 });
    if (result.code !== 0) throw new Error(`Unable to kill persistent terminal "${name}" on "${server}"`);
    return { server, sessionName: name, killed: true };
  }

  close() {
    for (const terminal of this.terminals.values()) {
      if (!terminal.closed) terminal.stream.close();
    }
  }
}

export { KEY_SEQUENCES };
