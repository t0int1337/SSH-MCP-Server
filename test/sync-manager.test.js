import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { SyncManager } from '../src/sync/sync-manager.js';

test('sync manager previews and transfers changed files in both directions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-sync-'));
  const local = join(root, 'local');
  const pulled = join(root, 'pulled');
  const remote = join(root, 'remote');
  await Promise.all([mkdir(local), mkdir(remote)]);
  await writeFile(join(local, 'one.txt'), 'one');
  t.after(() => rm(root, { recursive: true, force: true }));
  const mapRemote = (path) => join(remote, ...String(path).replace(/^\/dest\/?/, '').split('/').filter(Boolean));
  const attrs = async (path) => {
    const value = await stat(path);
    return { size: value.size, mtime: Math.floor(value.mtimeMs / 1000), isDirectory: () => value.isDirectory(), isFile: () => value.isFile(), isSymbolicLink: () => value.isSymbolicLink() };
  };
  const connections = {
    statFile: async (server, path) => {
      const value = await stat(mapRemote(path));
      return { type: value.isDirectory() ? 'directory' : 'file' };
    },
    listFiles: async (server, path) => Promise.all((await readdir(mapRemote(path))).map(async (filename) => ({ filename, attrs: await attrs(join(mapRemote(path), filename)) }))),
    makeDirectory: async (server, path) => mkdir(mapRemote(path), { recursive: true }),
    upload: async (server, source, destination) => { await mkdir(dirname(mapRemote(destination)), { recursive: true }); await copyFile(source, mapRemote(destination)); },
    download: async (server, source, destination) => { await mkdir(dirname(destination), { recursive: true }); await copyFile(mapRemote(source), destination); return destination; },
    removePath: async (server, path) => rm(mapRemote(path), { force: true }),
  };
  const sync = new SyncManager({ connections });
  const preview = await sync.push('alpha', local, '/dest', { dryRun: true });
  assert.deepEqual(preview.transfer, ['one.txt']);
  await sync.push('alpha', local, '/dest');
  assert.equal(await readFile(join(remote, 'one.txt'), 'utf8'), 'one');
  await sync.pull('alpha', '/dest', pulled);
  assert.equal(await readFile(join(pulled, 'one.txt'), 'utf8'), 'one');
});
