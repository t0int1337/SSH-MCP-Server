import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ServerRegistry } from '../src/registry/server-registry.js';

function profile(overrides = {}) {
  return {
    name: 'production',
    description: 'Production server',
    tags: ['production', 'web'],
    host: 'prod.internal.example',
    port: 22,
    username: 'deploy',
    authType: 'password',
    password: 'top-secret-password',
    settings: {},
    ...overrides,
  };
}

test('registry encrypts secrets and returns only safe public metadata', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-registry-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const registry = new ServerRegistry({ dataDir });

  await registry.save(profile());
  const storedText = await readFile(join(dataDir, 'servers.json'), 'utf8');
  assert.equal(storedText.includes('top-secret-password'), false);
  assert.equal(storedText.includes('deploy'), true);

  const resolved = await registry.get('production');
  assert.equal(resolved.auth.password, 'top-secret-password');
  assert.equal(resolved.settings.commandTimeout, 120_000);
  assert.equal(resolved.settings.maxOutputBytes, 8 * 1024 * 1024);

  const publicProfiles = await registry.listPublic();
  assert.deepEqual(publicProfiles, [{
    name: 'production',
    description: 'Production server',
    tags: ['production', 'web'],
  }]);
  assert.equal(JSON.stringify(publicProfiles).includes('prod.internal.example'), false);
  assert.equal(JSON.stringify(publicProfiles).includes('deploy'), false);

  const adminProfiles = await registry.listForAdmin();
  assert.equal(adminProfiles[0].hasPassword, true);
  assert.equal(JSON.stringify(adminProfiles).includes('top-secret-password'), false);
});

test('registry preserves credentials during edits and supports renaming', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-registry-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const registry = new ServerRegistry({ dataDir });

  await registry.save(profile());
  await registry.save(profile({ name: 'prod-web', password: undefined }), { originalName: 'production' });
  assert.equal((await registry.get('prod-web')).auth.password, 'top-secret-password');
  await assert.rejects(registry.get('production'), /Unknown server/);

  await registry.setHostFingerprint('prod-web', 'SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd');
  assert.equal((await registry.get('prod-web')).hostFingerprint, 'SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd');
  await registry.remove('prod-web');
  assert.deepEqual(await registry.listPublic(), []);
});

test('registry rejects invalid names and missing credentials', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-registry-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const registry = new ServerRegistry({ dataDir });

  await assert.rejects(registry.save(profile({ name: 'Production Server' })), /Server name/);
  await assert.rejects(registry.save(profile({ password: undefined })), /password is required/);
  await assert.rejects(registry.save(profile({ settings: { commandTimeout: 0 } })), /integer/);
  await registry.save(profile({ settings: { commandTimeout: 300_000 } }));
  assert.equal((await registry.get('production')).settings.commandTimeout, 300_000);
});

test('registry supports named jump hosts and rejects routing cycles', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-registry-'));
  const registry = new ServerRegistry({ dataDir });
  await registry.initialize();
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const base = { host: 'example.test', username: 'tester', authType: 'password', password: 'secret' };
  await registry.save({ ...base, name: 'bastion' });
  await registry.save({ ...base, name: 'private', jumpHost: 'bastion' });
  assert.equal((await registry.get('private')).jumpHost, 'bastion');
  await assert.rejects(registry.save({ ...base, name: 'bastion', jumpHost: 'private' }), /cycle/);
});
