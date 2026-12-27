import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ssh2 from 'ssh2';
import { ServerRegistry } from '../src/registry/server-registry.js';
import { ConnectionManager, resolveDownloadPath } from '../src/ssh/connection-manager.js';

const { Server: SSHServer } = ssh2;

async function createSshServer() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let connectionCount = 0;
  const clients = new Set();
  const compression = [];
  const server = new SSHServer({
    hostKeys: [privateKey.export({ type: 'pkcs1', format: 'pem' })],
  }, (client) => {
    connectionCount += 1;
    clients.add(client);
    client.on('handshake', (negotiated) => compression.push(negotiated.cs.compress));
    client.on('close', () => clients.delete(client));
    client.on('authentication', (context) => {
      if (context.method === 'password' && context.username === 'tester' && context.password === 'secret') context.accept();
      else context.reject();
    });
    client.on('ready', () => {
      client.on('tcpip', (accept) => {
        const stream = accept();
        stream.on('error', () => {});
        stream.on('data', (data) => stream.write(data));
        stream.on('end', () => stream.end());
      });
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, reject, info) => {
          const stream = acceptExec();
          if (info.command === 'hang') {
            stream.on('signal', () => stream.close());
            return;
          }
          if (info.command === 'partial-hang') {
            stream.write('captured ω before timeout');
            stream.on('signal', () => stream.close());
            return;
          }
          if (info.command === 'unicode-split') {
            const bytes = Buffer.from('Iğdır İstanbul ω 🦊');
            let i = 0;
            const timer = setInterval(() => {
              if (i < bytes.length) { stream.write(bytes.subarray(i, ++i)); return; }
              clearInterval(timer); stream.exit(0); stream.end();
            }, 2);
            return;
          }
          if (info.command === 'large') stream.write('x'.repeat(100_000));
          else stream.write(`ran:${info.command}`);
          stream.stderr.write('warning');
          stream.exit(0);
          stream.end();
        });
      });
    });
  });

  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  return {
    server,
    port: server.address().port,
    getConnectionCount: () => connectionCount,
    compression,
    closeClients: () => {
      for (const client of clients) client.end();
    },
  };
}

test('connection manager pins host keys, reuses sessions, and bounds output', async (t) => {
  const testServer = await createSshServer();
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-connection-'));
  const registry = new ServerRegistry({ dataDir });
  const manager = new ConnectionManager(registry);
  t.after(async () => {
    manager.close();
    testServer.closeClients();
    await new Promise((resolvePromise) => testServer.server.close(resolvePromise));
    await rm(dataDir, { recursive: true, force: true });
  });

  await registry.save({
    name: 'local-test',
    host: '127.0.0.1',
    port: testServer.port,
    username: 'tester',
    authType: 'password',
    password: 'secret',
    settings: { maxOutputBytes: 65_536, keepaliveInterval: 5_000 },
  });

  await assert.rejects(manager.connect('local-test'), /not trusted yet/);
  const fingerprint = await manager.testConnection('local-test');
  assert.match(fingerprint, /^SHA256:/);
  assert.equal((await registry.get('local-test')).hostFingerprint, fingerprint);

  const first = await manager.execute('local-test', 'uptime');
  const second = await manager.execute('local-test', 'hostname');
  assert.equal(first.stdout, 'ran:uptime');
  assert.equal(first.stderr, 'warning');
  assert.equal(second.stdout, 'ran:hostname');
  assert.equal(testServer.getConnectionCount(), 2, 'one test connection and one reused pooled connection');
  const chunks = [];
  const unicode = await manager.execute('local-test', 'unicode-split', { onOutput: ({ data }) => chunks.push(data) });
  assert.equal(unicode.stdout, 'Iğdır İstanbul ω 🦊');
  assert.equal(chunks.join(''), unicode.stdout);

  const large = await manager.execute('local-test', 'large');
  assert.equal(large.truncated, true);
  assert.equal(Buffer.byteLength(large.stdout + large.stderr) <= 65_536, true);
  const controller = new AbortController();
  const cancelled = manager.execute('local-test', 'hang', { timeout: 10_000, signal: controller.signal });
  setImmediate(() => controller.abort());
  await assert.rejects(cancelled, /cancelled/);
  assert.equal((await manager.execute('local-test', 'after-cancel')).stdout, 'ran:after-cancel');
  await assert.rejects(manager.execute('local-test', 'hang', { timeout: 1_000 }), /timed out/);
});

test('profile command timeout preserves partial output instead of discarding it', async (t) => {
  const remote = await createSshServer();
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-partial-'));
  const registry = new ServerRegistry({ dataDir });
  const manager = new ConnectionManager(registry);
  t.after(async () => { manager.close(); remote.closeClients(); await new Promise(r => remote.server.close(r)); await rm(dataDir, { recursive: true, force: true }); });
  await registry.save({ name: 'local-test', host: '127.0.0.1', port: remote.port, username: 'tester', authType: 'password', password: 'secret', settings: { commandTimeout: 1000 } });
  await manager.testConnection('local-test');
  await assert.rejects(manager.execute('local-test', 'partial-hang'), (error) => {
    assert.equal(error.execution.timedOut, true);
    assert.equal(error.execution.timeout, 1000);
    assert.equal(error.execution.stdout, 'captured ω before timeout');
    return true;
  });
});

test('Windows transfers skip existing parents and never mkdir drive letters or suppress permission errors', async (t) => {
  const remote = await createSshServer();
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-windows-'));
  const registry = new ServerRegistry({ dataDir });
  const manager = new ConnectionManager(registry, { allowedRoots: [dataDir] });
  t.after(async () => { manager.close(); remote.closeClients(); await new Promise(r => remote.server.close(r)); await rm(dataDir, { recursive: true, force: true }); });
  await registry.save({ name: 'local-test', host: '127.0.0.1', port: remote.port, username: 'tester', authType: 'password', password: 'secret' });
  await manager.testConnection('local-test');
  const session = await manager.connect('local-test');
  const base = 'C:/Users/Administrator/AppData/Local/Temp';
  session.remoteContext = Promise.resolve({ platform: 'windows', homeDir: 'C:/Users/Administrator', tempDir: base });
  const dirs = new Set(['C:/', 'C:/Users', 'C:/Users/Administrator', 'C:/Users/Administrator/AppData', 'C:/Users/Administrator/AppData/Local', base]);
  const files = new Map(); const mkdirCalls = [];
  const failure = (code, message) => Object.assign(new Error(message), { code });
  session.sftp = {
    stat: (path, cb) => cb(path.includes('protected') ? failure(3, 'Permission denied') : dirs.has(path) ? null : failure(2, 'No such file'), { isDirectory: () => dirs.has(path) }),
    mkdir: (path, cb) => { mkdirCalls.push(path); if (path.includes('denied')) cb(failure(3, 'Permission denied')); else { dirs.add(path); cb(); } },
    createWriteStream: (path) => new Writable({ write(chunk, encoding, cb) { files.set(path, Buffer.concat([files.get(path) || Buffer.alloc(0), chunk])); cb(); } }),
    rename: (src, dst, cb) => { files.set(dst, files.get(src)); files.delete(src); cb(); },
    unlink: (path, cb) => { files.delete(path); cb(); },
    fastPut: (local, path, options, cb) => readFile(local).then(data => { files.set(path, data); cb(); }, cb),
    end() {},
  };
  const result = await manager.writeFile('local-test', `${base.replaceAll('/', '\\')}\\ω.txt`, 'ış ω');
  assert.equal(files.get(result.path).toString(), 'ış ω');
  assert.deepEqual(mkdirCalls, []);
  await manager.writeFile('local-test', `${base}/nested/ω.txt`, 'data');
  assert.deepEqual(mkdirCalls, [`${base}/nested`]);
  const local = join(dataDir, 'upload.txt'); await writeFile(local, 'upload ω');
  await manager.upload('local-test', local, `${base}/upload.txt`, { createDirs: false });
  assert.equal(files.get(`${base}/upload.txt`).toString(), 'upload ω');
  assert.deepEqual(mkdirCalls, [`${base}/nested`]);
  await assert.rejects(manager.writeFile('local-test', `${base}/protected/file.txt`, 'x'), /Permission denied/);
  await assert.rejects(manager.writeFile('local-test', `${base}/mkdir-denied/file.txt`, 'x'), /Permission denied/);
  assert.equal(mkdirCalls.some(path => path === 'C:' || path === 'C:/'), false);
});

test('destroying paused real SSH channels releases pool slots and drains channel close', { timeout: 5000 }, async (t) => {
  const testServer = await createSshServer();
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-forward-cleanup-'));
  const registry = new ServerRegistry({ dataDir });
  const manager = new ConnectionManager(registry);
  t.after(async () => {
    manager.close();
    testServer.closeClients();
    await new Promise((resolve) => testServer.server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  await registry.save({ name: 'local-test', host: '127.0.0.1', port: testServer.port,
    username: 'tester', authType: 'password', password: 'secret', settings: { maxConcurrentOperations: 1 } });
  await manager.testConnection('local-test');
  const channel = await manager.forwardOut('local-test', 'example.test', 443);
  channel.pause();
  channel.write('unread echoed data');
  await new Promise((resolve) => setTimeout(resolve, 30));
  const closed = once(channel, 'close');
  channel.destroy();
  assert.equal(manager.sessions.get('local-test').activeOperations, 0);
  const replacement = await manager.forwardOut('local-test', 'example.test', 443);
  replacement.destroy();
  await closed;
  assert.equal(manager.sessions.get('local-test').activeOperations, 0);
});

test('download path validation rejects directory links escaping an allowed root', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-paths-'));
  const allowed = join(dataDir, 'allowed');
  const outside = join(dataDir, 'outside');
  await mkdir(allowed);
  await mkdir(outside);
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const normal = await resolveDownloadPath(join(allowed, 'nested', 'file.txt'), [allowed]);
  assert.equal(normal, join(allowed, 'nested', 'file.txt'));

  const link = join(allowed, 'escape');
  await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(resolveDownloadPath(join(link, 'file.txt'), [allowed]), /outside SSH_MCP_ALLOWED_LOCAL_ROOTS/);
});

test('the compression setting is negotiated, and transfer lanes are separate connections', async (t) => {
  const remote = await createSshServer();
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-lanes-'));
  const registry = new ServerRegistry({ dataDir });
  const manager = new ConnectionManager(registry);
  t.after(async () => { manager.close(); remote.closeClients(); await new Promise(r => remote.server.close(r)); await rm(dataDir, { recursive: true, force: true }); });
  const profile = { host: '127.0.0.1', port: remote.port, username: 'tester', authType: 'password', password: 'secret' };
  await registry.save({ ...profile, name: 'plain' });
  await registry.save({ ...profile, name: 'packed', settings: { compression: true } });
  await manager.testConnection('plain');
  await manager.testConnection('packed');
  assert.deepEqual(remote.compression, ['none', 'zlib@openssh.com']);

  await manager.execute('plain', 'uptime');
  // The test server has no SFTP, so leasing a lane connects and then fails.
  await assert.rejects(manager.withSftp('plain', 'bulk-zlib', () => {}));
  await assert.rejects(manager.withSftp('plain', 'other', () => {}), /Unknown connection lane/);
  assert.deepEqual(remote.compression.slice(2), ['none', 'zlib@openssh.com']);
  assert.deepEqual(manager.listActive(), ['plain']);
  assert.equal(manager.sessions.size, 2);
  assert.equal(manager.disconnect('plain'), true);
  assert.equal(manager.sessions.size, 0);
});
