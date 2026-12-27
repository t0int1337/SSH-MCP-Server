import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { TerminalManager } from '../src/terminal/terminal-manager.js';

class FakeTerminalStream extends EventEmitter {
  constructor() {
    super();
    this.stderr = new EventEmitter();
    this.writes = [];
    this.window = null;
  }

  write(value) {
    this.writes.push(value);
  }

  setWindow(rows, cols, height, width) {
    this.window = { rows, cols, height, width };
  }

  close() {
    queueMicrotask(() => this.emit('close', 0, null));
  }
}

test('terminal manager supports incremental output, keys, resize, and close', async () => {
  const stream = new FakeTerminalStream();
  let releases = 0;
  const records = [];
  const connections = {
    openTerminal: async () => ({ stream, release: () => { releases += 1; }, maxOutputBytes: 1024 }),
  };
  const manager = new TerminalManager({ connections, audit: { record: (event) => records.push(event) } });
  const terminal = await manager.open('alpha', { cols: 100, rows: 25 });
  stream.emit('data', Buffer.from('hello'));
  const first = await manager.read(terminal.id, { offset: 0 });
  assert.equal(first.data, 'hello');
  assert.equal(first.nextReadOffset, 5);
  assert.match((await manager.screen(terminal.id)).screen, /hello/);
  stream.emit('data', Buffer.from('\x1b[2J\x1b[HMenu\r\n> Option 1'));
  assert.match((await manager.screen(terminal.id)).screen, /> Option 1/);

  manager.write(terminal.id, { input: 'ls', keys: ['ENTER', 'CTRL_C'] });
  assert.equal(stream.writes.at(-1), 'ls\r\x03');
  manager.resize(terminal.id, { cols: 120, rows: 40 });
  assert.deepEqual(stream.window, { rows: 40, cols: 120, height: 0, width: 0 });

  manager.closeTerminal(terminal.id);
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.equal(manager.list()[0].closed, true);
  assert.equal(releases, 1);
  assert.equal(records.some((event) => event.tool === 'ssh_terminal_session_closed'), true);
});
