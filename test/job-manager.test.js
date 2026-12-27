import assert from 'node:assert/strict';
import test from 'node:test';
import { AuditStore } from '../src/audit/audit-store.js';
import { JobManager } from '../src/jobs/job-manager.js';
import { powershellCommand } from '../src/ssh/remote-platform.js';
import { jobRoot, launchScript } from '../src/jobs/job-scripts.js';

async function setup(t) {
  const store = new AuditStore({ databasePath: ':memory:' });
  // resolve() would turn the special name into a file path.
  store.databasePath = ':memory:';
  await store.initialize();
  t.after(() => store.close());
  const remote = { log: Buffer.alloc(0), state: { state: 'running' }, offline: 0, cancelled: 0 };
  const online = () => { if (remote.offline > 0) { remote.offline -= 1; throw new Error('Connection to "build" closed'); } };
  const runner = {
    launch: async (server) => ({ id: 'abc123', server, dir: '/jobs/abc123', logPath: '/jobs/abc123/output.log', createdAt: new Date().toISOString() }),
    result: async () => { online(); return remote.state.result || null; },
    state: async () => { online(); return remote.state; },
    log: async (job, { offset }) => { online(); return { size: remote.log.length, data: remote.log.subarray(offset, offset + 5) }; },
    tail: async () => ({ size: remote.log.length, text: remote.log.toString().trim() }),
    cancel: async () => { remote.cancelled += 1; remote.state = { state: 'finished', result: { cancelled: true, exitCode: null, finishedAt: new Date().toISOString() } }; return { cancelled: true, terminatedProcesses: 3 }; },
  };
  const jobs = new JobManager({ store, runner });
  await jobs.start('build', { script: 'x', name: 'nightly' });
  return { jobs, remote, store };
}

const finish = (exitCode) => ({ state: 'finished', result: { exitCode, finishedAt: new Date().toISOString() } });

test('waiting ends on completion, survives lost connections, and keeps the final state', async (t) => {
  const { jobs, remote, store } = await setup(t);
  setTimeout(() => { remote.offline = 2; remote.state = finish(3); }, 100);
  const done = await jobs.wait('abc123', { timeout: 10_000 });
  assert.equal(done.reason, 'finished');
  assert.equal(done.status, 'failed');
  assert.equal(done.exitCode, 3);
  assert.equal(store.getJob('abc123').status, 'failed');
  assert.equal((await jobs.cancel('abc123')).alreadyFinished, true);
  assert.equal(remote.cancelled, 0);
});

test('a pattern matches lines split across reads and characters, and can continue', async (t) => {
  const { jobs, remote } = await setup(t);
  remote.log = Buffer.from('başla\r\nhazır ω port=1\r\nhazır ω port=2\r\n');
  const first = await jobs.wait('abc123', { pattern: '^hazır ω port=\\d$', timeout: 5_000 });
  assert.equal(first.reason, 'matched');
  assert.equal(first.matchedLine, 'hazır ω port=1');
  const second = await jobs.wait('abc123', { pattern: 'port=2', offset: first.nextOffset, timeout: 5_000 });
  assert.equal(second.matchedLine.endsWith('port=2'), true);
  remote.state = finish(0);
  const none = await jobs.wait('abc123', { pattern: 'never', timeout: 5_000 });
  assert.equal(none.reason, 'finished');
  assert.equal(none.matchedLine, undefined);
  await assert.rejects(jobs.wait('abc123', { pattern: '(' }), /not a valid regular expression/);
});

test('timeouts and client cancellation leave the job alone', async (t) => {
  const { jobs, remote } = await setup(t);
  const waited = await jobs.wait('abc123', { timeout: 1_000 });
  assert.equal(waited.reason, 'timeout');
  assert.equal(waited.status, 'running');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(jobs.wait('abc123', { timeout: 10_000, signal: controller.signal }), /keeps running/);
  assert.equal(remote.cancelled, 0);
  assert.equal((await jobs.cancel('abc123')).terminatedProcesses, 3);
  assert.equal((await jobs.list())[0].status, 'cancelled');
  await assert.rejects(jobs.status('missing'), /Unknown job/);
});

test('launch scripts quote hostile paths and scripts', () => {
  const posix = { platform: 'posix', homeDir: "/home/o'brien" };
  const dir = `${jobRoot(posix)}/id1`;
  const script = launchScript(posix, { id: 'id1', dir, script: "echo '$HOME'\nEOF", workingDir: "/tmp/a'; rm -rf x", files: {} });
  assert.ok(script.includes("'/tmp/a'\\''; rm -rf x'"));
  assert.ok(script.includes("echo '$HOME'\nEOF\nSSH_MCP_"));
  assert.throws(() => launchScript(posix, { id: 'id1', dir, script: 'a\0b', workingDir: '/', files: {} }), /NUL/);
  const windows = { platform: 'windows', homeDir: "C:\\Users\\O'Neil", tempDir: 'C:/Temp' };
  const launched = launchScript(windows, { id: 'id1', dir: `${jobRoot(windows)}/id1`, script: 'x', workingDir: "C:/it's", files: {} });
  assert.ok(launched.command.includes("'C:\\it''s'"));
  assert.ok(powershellCommand(launched.command).length < 8_000);
  assert.throws(() => launchScript(windows, { id: 'id1', dir: 'C:/x', script: 'x', interpreter: 'a"b', workingDir: 'C:/', files: {} }), /unsupported/);
});
