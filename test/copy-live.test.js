// Runs against two real servers: SSH_MCP_LIVE_COPY="from,to" names configured profiles.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { ServerRegistry } from '../src/registry/server-registry.js';
import { ConnectionManager } from '../src/ssh/connection-manager.js';
import { ServerCopy } from '../src/transfer/server-copy.js';
import { TransferManager } from '../src/transfer/transfer-manager.js';

const [from, to] = (process.env.SSH_MCP_LIVE_COPY || '').split(',');

async function setup(t) {
  const registry = new ServerRegistry();
  await registry.initialize();
  const connections = new ConnectionManager(registry);
  const copier = new ServerCopy({ connections, transfers: new TransferManager({ connections }) });
  const id = randomUUID();
  const temporary = async (server) => {
    const context = await connections.getRemoteContext(server);
    return `${(context.tempDir || '/tmp').replaceAll('\\', '/').replace(/\/$/, '')}/ssh-mcp-copy-${id}`;
  };
  const [source, target] = await Promise.all([temporary(from), temporary(to)]);
  const keys = async (server) => {
    const { platform } = await connections.getRemoteContext(server);
    const result = await connections.runHelper(server, platform === 'windows'
      ? "$n=0; foreach ($f in \"$env:ProgramData\\ssh\\administrators_authorized_keys\",\"$env:USERPROFILE\\.ssh\\authorized_keys\") { if (Test-Path $f) { $n+=@(Select-String -LiteralPath $f -SimpleMatch 'ssh-mcp-copy').Count } }; $n"
      : "cat ~/.ssh/authorized_keys 2>/dev/null | grep -c ssh-mcp-copy; true");
    return result.stdout.trim();
  };
  t.after(async () => {
    await connections.removePath(from, source, { recursive: true }).catch(() => {});
    await connections.removePath(to, target, { recursive: true }).catch(() => {});
    connections.close();
  });
  return { connections, copier, source, target, keys };
}

test('live copy: file, resume, identical skip, and key removal', { skip: !to, timeout: 150_000 }, async (t) => {
  const { connections, copier, source, target, keys } = await setup(t);
  const data = randomBytes(3_000_000);
  const sha256 = createHash('sha256').update(data).digest('hex');
  await connections.writeFile(from, `${source}/ış ω [1].bin`, data.toString('base64'), { encoding: 'base64' });
  // A partial file left by an earlier, interrupted copy.
  await connections.writeFile(to, `${target}/ış ω [1].bin.${sha256.slice(0, 16)}.ssh-mcp.part`, data.subarray(0, 1_000_000).toString('base64'), { encoding: 'base64' });
  const options = { from, to, path: `${source}/ış ω [1].bin`, toPath: `${target}/ış ω [1].bin` };
  const result = await copier.copy(options);
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.sha256, sha256);
  assert.equal(result.resumedFrom, 1_000_000);
  assert.equal(result.warnings, undefined);
  assert.deepEqual((await connections.listFiles(to, target)).map((entry) => entry.filename), ['ış ω [1].bin']);
  assert.ok((await copier.copy(options)).skipped);
  assert.deepEqual(await Promise.all([keys(from), keys(to)]), ['0', '0']);
});

test('live copy: directory with compression', { skip: !to, timeout: 150_000 }, async (t) => {
  const { connections, copier, source, target } = await setup(t);
  await connections.writeFile(from, `${source}/tree/a.txt`, 'a'.repeat(100_000));
  await connections.writeFile(from, `${source}/tree/alt klasör/ğ.txt`, 'ğ');
  await connections.writeFile(to, `${target}/tree/kept.txt`, 'kept');
  const result = await copier.copy({ from, to, path: `${source}/tree`, toPath: `${target}/tree`, compress: true });
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.type, 'directory');
  assert.equal((await connections.readFile(to, `${target}/tree/alt klasör/ğ.txt`)).content, 'ğ');
  assert.equal((await connections.readFile(to, `${target}/tree/kept.txt`)).content, 'kept');
  assert.deepEqual((await connections.listFiles(to, target)).map((entry) => entry.filename), ['tree']);
  assert.deepEqual((await connections.listFiles(from, source)).map((entry) => entry.filename), ['tree']);
});
