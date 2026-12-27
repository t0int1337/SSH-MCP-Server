import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ssh2 from 'ssh2';
import { ServerRegistry } from '../src/registry/server-registry.js';
import { ConnectionManager } from '../src/ssh/connection-manager.js';

const { Server: SSHServer } = ssh2;

function hostKey() {
  return generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
}

async function listen(server) {
  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  return server.address().port;
}

test('connection manager reaches a private profile through a named jump host', async (t) => {
  const target = new SSHServer({ hostKeys: [hostKey()] }, (client) => {
    client.on('authentication', (context) => context.method === 'password' && context.password === 'target-secret' ? context.accept() : context.reject());
    client.on('ready', () => client.on('session', (accept) => accept().on('exec', (acceptExec, reject, info) => {
      const stream = acceptExec();
      stream.write(`target:${info.command}`);
      stream.exit(0);
      stream.end();
    })));
  });
  const targetPort = await listen(target);
  const bastion = new SSHServer({ hostKeys: [hostKey()] }, (client) => {
    client.on('authentication', (context) => context.method === 'password' && context.password === 'bastion-secret' ? context.accept() : context.reject());
    client.on('ready', () => client.on('tcpip', (accept, reject, info) => {
      const upstream = createConnection({ host: info.destIP, port: info.destPort });
      upstream.once('connect', () => {
        const channel = accept();
        upstream.pipe(channel).pipe(upstream);
      });
      upstream.once('error', reject);
    }));
  });
  const bastionPort = await listen(bastion);
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-jump-'));
  const registry = new ServerRegistry({ dataDir });
  await registry.initialize();
  const connections = new ConnectionManager(registry);
  t.after(async () => {
    connections.close();
    await Promise.all([
      new Promise((resolvePromise) => bastion.close(resolvePromise)),
      new Promise((resolvePromise) => target.close(resolvePromise)),
    ]);
    await rm(dataDir, { recursive: true, force: true });
  });
  await registry.save({ name: 'bastion', host: '127.0.0.1', port: bastionPort, username: 'tester', authType: 'password', password: 'bastion-secret' });
  await connections.testConnection('bastion');
  await registry.save({ name: 'private', host: '127.0.0.1', port: targetPort, username: 'tester', authType: 'password', password: 'target-secret', jumpHost: 'bastion' });
  await connections.testConnection('private');
  const result = await connections.execute('private', 'hostname');
  assert.equal(result.stdout, 'target:hostname');
});
