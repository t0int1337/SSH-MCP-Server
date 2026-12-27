// Runs against real servers: SSH_MCP_LIVE_WINDOWS and/or SSH_MCP_LIVE_POSIX name configured profiles.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ServerRegistry } from '../src/registry/server-registry.js';
import { ConnectionManager } from '../src/ssh/connection-manager.js';
import { SyncManager } from '../src/sync/sync-manager.js';
import { TransferManager } from '../src/transfer/transfer-manager.js';

const SIZE = 9_800_000;

function recorder(onProgress) {
  const calls = { starts: [], phases: [] };
  return { calls, tracker: { phase: (name) => calls.phases.push(name), start: (total, offset = 0) => calls.starts.push(offset), progress: (bytes) => onProgress?.(bytes) } };
}

for (const [name, server] of [['Windows', process.env.SSH_MCP_LIVE_WINDOWS], ['POSIX', process.env.SSH_MCP_LIVE_POSIX]]) {
  test(`live ${name} transfers`, { skip: !server, timeout: 240_000 }, async (t) => {
    const local = await mkdtemp(join(tmpdir(), 'ssh-mcp-transfer-live-'));
    const registry = new ServerRegistry();
    await registry.initialize();
    const connections = new ConnectionManager(registry, { allowedRoots: [local] });
    const transfers = new TransferManager({ connections });
    const dir = `${name === 'Windows' ? '%TEMP%' : '/tmp'}/ssh-mcp-live-${randomUUID()}/ış ω`;
    t.after(async () => {
      await connections.removePath(server, dir.slice(0, dir.lastIndexOf('/')), { recursive: true }).catch(() => {});
      connections.close();
      await rm(local, { recursive: true, force: true });
    });
    const source = join(local, 'source.bin');
    const data = randomBytes(SIZE);
    const sha256 = createHash('sha256').update(data).digest('hex');
    await writeFile(source, data);
    const names = async () => (await connections.listFiles(server, dir)).map((entry) => entry.filename).sort();

    await t.test('small files are verified', async () => {
      await writeFile(join(local, 'small.txt'), 'ığş');
      const up = await transfers.upload(server, join(local, 'small.txt'), `${dir}/small.txt`, { verify: true });
      assert.equal(up.sha256, createHash('sha256').update('ığş').digest('hex'));
      await transfers.download(server, `${dir}/small.txt`, join(local, 'small-back.txt'), { verify: true });
      assert.equal(await readFile(join(local, 'small-back.txt'), 'utf8'), 'ığş');
    });

    await t.test('an upload reconnects by itself, and replaces the old file', async () => {
      await connections.writeFile(server, `${dir}/big.bin`, 'old');
      let dropped = false;
      const { calls, tracker } = recorder((bytes) => {
        if (!dropped && bytes > 9_000_000) { dropped = true; connections.disconnect(server); }
      });
      const result = await transfers.upload(server, source, `${dir}/big.bin`, { verify: true, compress: 'off', tracker });
      assert.equal(dropped, true);
      assert.equal(result.sha256, sha256);
      assert.ok(calls.phases.includes('reconnecting'), JSON.stringify(calls));
      assert.equal(calls.starts.length, 2);
      assert.ok(calls.starts[1] > 0, 'the second attempt continued the first');
      assert.deepEqual(await names(), ['big.bin', 'small.txt']);
      t.diagnostic(`${name} upload ${result.averageMegabytesPerSecond} MB/s including one reconnect and hashing`);
    });

    await t.test('a cancelled upload resumes in a later call', async () => {
      const controller = new AbortController();
      const first = recorder((bytes) => { if (bytes > 9_000_000) controller.abort(new Error('Transfer cancelled')); });
      await assert.rejects(transfers.upload(server, source, `${dir}/resume.bin`, { compress: 'off', signal: controller.signal, tracker: first.tracker }), /cancelled/);
      assert.equal((await names()).filter((entry) => entry.endsWith('.ssh-mcp.part')).length, 1);
      const result = await transfers.upload(server, source, `${dir}/resume.bin`, { verify: true, compress: 'off' });
      assert.ok(result.resumedFrom > 0);
      assert.equal(result.sha256, sha256);
    });

    await t.test('a corrupted partial upload is detected and sent again', async () => {
      const controller = new AbortController();
      const first = recorder((bytes) => { if (bytes > 9_000_000) controller.abort(new Error('Transfer cancelled')); });
      await assert.rejects(transfers.upload(server, source, `${dir}/corrupt.bin`, { compress: 'off', signal: controller.signal, tracker: first.tracker }), /cancelled/);
      await delay(300);
      const partial = (await names()).find((entry) => entry.startsWith('corrupt.bin.'));
      const size = (await connections.statFile(server, `${dir}/${partial}`)).size;
      await connections.writeFile(server, `${dir}/${partial}`, Buffer.alloc(size).toString('base64'), { encoding: 'base64' });
      const result = await transfers.upload(server, source, `${dir}/corrupt.bin`, { verify: true, compress: 'off' });
      assert.equal(result.sha256, sha256);
      assert.equal(result.resumedFrom, undefined);
    });

    await t.test('downloads resume, reconnect, and work compressed', async () => {
      const target = join(local, 'back.bin');
      const controller = new AbortController();
      const first = recorder((bytes) => { if (bytes > 9_000_000) controller.abort(new Error('Transfer cancelled')); });
      await assert.rejects(transfers.download(server, `${dir}/big.bin`, target, { compress: 'off', signal: controller.signal, tracker: first.tracker }), /cancelled/);
      assert.equal((await readdir(local)).filter((entry) => entry.endsWith('.ssh-mcp.part')).length, 1);
      const result = await transfers.download(server, `${dir}/big.bin`, target, { verify: true, compress: 'on' });
      assert.ok(result.resumedFrom > 0);
      assert.equal(result.compressed, true);
      assert.ok(data.equals(await readFile(target)));
      assert.equal((await readdir(local)).some((entry) => entry.endsWith('.ssh-mcp.part')), false);
    });

    await t.test('a second sync finds nothing to do', async () => {
      const { mkdir, utimes } = await import('node:fs/promises');
      const tree = join(local, 'tree');
      await mkdir(join(tree, 'alt'), { recursive: true });
      for (const file of ['a.txt', 'alt/ğ.txt']) {
        await writeFile(join(tree, file), file);
        await utimes(join(tree, file), 1_600_000_000, 1_600_000_000);
      }
      const sync = new SyncManager({ connections, transfers });
      assert.equal((await sync.push(server, tree, `${dir}/tree`)).transfer.length, 2);
      assert.deepEqual((await sync.push(server, tree, `${dir}/tree`)).transfer, []);
      assert.equal((await sync.pull(server, `${dir}/tree`, join(local, 'pulled'))).transfer.length, 2);
      assert.deepEqual((await sync.pull(server, `${dir}/tree`, join(local, 'pulled'))).transfer, []);
    });

    await t.test('errors that a retry cannot fix are reported at once', async () => {
      await assert.rejects(transfers.download(server, `${dir}/none.bin`, join(local, 'none.bin')), /No such file/);
      await assert.rejects(transfers.upload(server, source, `${dir}/tree`), /is a directory/);
    });
  });
}
