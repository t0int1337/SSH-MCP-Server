import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startGuiServer } from '../src/gui/gui-server.js';
import { ServerRegistry } from '../src/registry/server-registry.js';

test('GUI API requires a token and never returns stored secrets', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-gui-'));
  const registry = new ServerRegistry({ dataDir });
  const connections = {
    disconnect: () => false,
    close: () => {},
    testConnection: async (name) => {
      const fingerprint = 'SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd';
      await registry.setHostFingerprint(name, fingerprint);
      return fingerprint;
    },
  };
  const calls = [];
  const inventory = {
    start: (servers, options) => calls.push(['start', servers, options]),
    rename: (from, to) => calls.push(['rename', from, to]),
    forget: (server) => calls.push(['forget', server]),
    list: () => [{ server: 'production', collectedAt: '2026-01-01T00:00:00.000Z', facts: { schemaVersion: 2 } }],
    status: () => ({}),
  };
  const gui = await startGuiServer({ registry, connections, inventory, launchBrowser: false });
  t.after(async () => {
    await new Promise((resolvePromise) => gui.server.close(resolvePromise));
    await rm(dataDir, { recursive: true, force: true });
  });
  const parsed = new URL(gui.url);
  const token = new URLSearchParams(parsed.hash.slice(1)).get('token');
  const baseUrl = parsed.origin;

  const unauthorized = await fetch(`${baseUrl}/api/servers`);
  assert.equal(unauthorized.status, 401);

  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const create = await fetch(`${baseUrl}/api/servers`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'production',
      host: 'prod.internal.example',
      username: 'deploy',
      authType: 'password',
      password: 'gui-secret',
      settings: {},
    }),
  });
  assert.equal(create.status, 200);

  const list = await fetch(`${baseUrl}/api/servers`, { headers }).then((response) => response.json());
  assert.equal(list.servers[0].hasPassword, true);
  assert.equal(JSON.stringify(list).includes('gui-secret'), false);

  const tested = await fetch(`${baseUrl}/api/servers/production/test`, { method: 'POST', headers }).then((response) => response.json());
  assert.match(tested.fingerprint, /^SHA256:/);

  // Saving an untrusted profile must not connect; trusting it starts the first collection.
  assert.deepEqual(calls, [['start', ['production'], undefined]]);
  assert.equal(tested.collecting, true);
  assert.equal((await fetch(`${baseUrl}/api/inventory`)).status, 401);
  const stored = await fetch(`${baseUrl}/api/inventory`, { headers }).then((response) => response.json());
  assert.equal(stored.records[0].server, 'production');

  const post = (path, body) => fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await post('/api/inventory/collect', { servers: ['unknown'] })).status, 400);
  assert.equal((await post('/api/inventory/collect', { speedTest: true })).status, 202);
  assert.deepEqual(calls.at(-1), ['start', ['production'], { speedTest: true }]);

  const [profile] = list.servers;
  const renamed = await post('/api/servers', { ...profile, name: 'web', originalName: 'production', hostFingerprint: tested.fingerprint }).then((response) => response.json());
  assert.equal(renamed.collecting, true);
  assert.deepEqual(calls.slice(-2), [['rename', 'production', 'web'], ['start', ['web'], undefined]]);
  await fetch(`${baseUrl}/api/servers/web`, { method: 'DELETE', headers });
  assert.deepEqual(calls.at(-1), ['forget', 'web']);
  assert.equal((await fetch(`${baseUrl}/inventory.js`)).status, 200);
});
