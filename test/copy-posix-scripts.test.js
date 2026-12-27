// Executes the POSIX helper scripts of ssh_copy and background jobs with the local sh.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ServerCopy } from '../src/transfer/server-copy.js';

const sh = (script) => {
  const result = spawnSync('sh', ['-s'], { input: script, encoding: 'utf8', windowsHide: true });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
};
const available = spawnSync('sh', ['-c', 'exit 0'], { windowsHide: true }).status === 0;

test('a copy adds one restricted key, checks the pinned host key, and removes only its own key', { skip: !available }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ssh-mcp-copy-keys-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keysFile = join(dir, 'keys').replaceAll('\\', '/');
  const own = 'ssh-ed25519 AAAAexisting me@home'; // Deliberately without a final newline.
  await writeFile(keysFile, own);
  const type = Buffer.from('ssh-ed25519');
  const hostKey = Buffer.concat([Buffer.from([0, 0, 0, type.length]), type, Buffer.alloc(36, 1)]);
  const sizes = { '/data/a.bin': 5 };
  const sftp = {
    stat: (path, done) => {
      const name = path.includes('.part') ? 'part' : path;
      return name in sizes ? done(null, { size: sizes[name], mode: 0o100640, uid: 1, gid: 1, isDirectory: () => false }) : done(Object.assign(new Error('No such file'), { code: 2 }));
    },
    open: (path, flags, done) => { sizes.part = 0; done(null, Buffer.from('h')); },
    close: (handle, done) => done(),
    chmod: (path, mode, done) => done(),
    ext_openssh_rename: (from, to, done) => done(),
  };
  const connections = {
    getRemoteContext: async () => ({ platform: 'posix', homeDir: '/home/x' }),
    getPeerDetails: async () => ({ host: 'build2.example', port: 2222, username: 'deploy', hostKey }),
    withSftp: async (server, lane, operation) => operation({ sftp }),
    ensureRemoteParent: async () => {},
    runHelper: async (server, script) => sh(script),
  };
  let launched;
  let during;
  const runner = {
    launch: async (server, options) => {
      launched = { server, ...options };
      during = await readFile(keysFile, 'utf8');
      sizes.part = 5;
      return {};
    },
    state: async () => ({ state: 'finished', result: { exitCode: 0 } }),
    tail: async () => ({ text: '' }),
    remove: async () => {},
  };
  const copier = new ServerCopy({ connections, runner, keysFile, transfers: { hashRemote: async () => 'a'.repeat(64) } });
  const result = await copier.copy({ from: 'one', to: 'two', path: '/data/a.bin', toPath: '/data/b "x".bin', compress: true });
  assert.equal(result.verified, true);
  assert.equal(result.warnings, undefined);

  const lines = during.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], own);
  assert.match(lines[1], /^restrict,command="internal-sftp",expiry-time="\d{14}" ssh-ed25519 [A-Za-z0-9+/=]+ ssh-mcp-copy-[a-f0-9]{16}$/);
  assert.equal((await readFile(keysFile, 'utf8')).trimEnd(), own);

  assert.equal(launched.server, 'one');
  assert.match(launched.files.config, /HostName "build2\.example"\nPort 2222\nUser "deploy"/);
  assert.match(launched.files.config, /StrictHostKeyChecking yes/);
  assert.equal(launched.files.known_hosts, `ssh-mcp-peer ssh-ed25519 ${hostKey.toString('base64')}`);
  assert.match(launched.files.batch, /^reput "\/data\/a\.bin" "\/data\/b \\"x\\"\.bin\.a{16}\.ssh-mcp\.part"\n$/);
  assert.match(launched.script, /-R 256 -C /);
  assert.equal(spawnSync('sh', ['-n'], { input: launched.script, windowsHide: true }).status, 0);
});
