import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { InventoryManager } from '../src/inventory/inventory-manager.js';

const FACTS = 'FACT\tkernelName\tLinux\nFACT\tcpuThreads\t2\nEND\n';
const SPEED = 'DOWN\t200\t25000000\t0\t2\nEND\n';

function setup({ hosts = {}, facts = async () => FACTS, speed = async () => SPEED } = {}) {
  const records = new Map();
  const calls = [];
  const connections = {
    getRemoteContext: async () => ({ platform: 'posix' }),
    runHelper: async (server, script) => {
      const kind = script.includes('speed.cloudflare.com') ? 'speed' : 'facts';
      calls.push(`${kind}:${server}`);
      return { code: 0, stderr: '', stdout: await (kind === 'speed' ? speed : facts)(server) };
    },
  };
  const store = {
    saveInventory: (record) => records.set(record.server, structuredClone(record)),
    listInventory: () => [...records.values()].map((record) => structuredClone(record)),
    deleteInventory: (server) => records.delete(server),
    renameInventory: (from, to) => { records.set(to, { ...records.get(from), server: to }); records.delete(from); },
  };
  const registry = { get: async (name) => ({ host: hosts[name] || `${name}.example.com` }) };
  const execution = { resolveTargets: async ({ server, servers }) => ({ targets: servers || [server] }) };
  return { manager: new InventoryManager({ connections, store, registry, execution }), records, calls };
}

async function idle(manager) {
  for (let i = 0; i < 200; i++) {
    if (!manager.active && !manager.pending.length) return;
    await sleep(5);
  }
  assert.fail('background collection did not finish');
}

test('speed is measured once, reused while fresh, and kept when a later test fails', async () => {
  let output = SPEED;
  const { manager, calls } = setup({ speed: async () => output });
  assert.equal((await manager.collect('web')).facts.internet.downloadMbps, 100);
  assert.equal((await manager.collect('web')).facts.internet.downloadMbps, 100);
  assert.deepEqual(calls, ['facts:web', 'speed:web', 'facts:web']);
  output = 'END\n';
  const { internet } = (await manager.collect('web', { speedTest: true })).facts;
  assert.equal(internet.downloadMbps, 100);
  assert.match(internet.error, /No connection/);
  await manager.collect('db', { speedTest: false });
  assert.equal(calls.includes('speed:db'), false);
});

test('a failing speed test does not lose the facts', async () => {
  const { manager, records } = setup({ speed: async () => { throw new Error('timed out'); } });
  await manager.collect('web');
  assert.equal(records.get('web').facts.cpu.threads, 2);
  assert.match(records.get('web').facts.internet.error, /timed out/);
});

test('machines on the same private network take turns for the speed test', async () => {
  const running = { private: 0, highest: 0 };
  const { manager } = setup({
    hosts: { nas: '192.168.1.5', pi: '10.0.0.4', overlay: '100.90.1.1' },
    speed: async () => { running.private += 1; running.highest = Math.max(running.highest, running.private); await sleep(15); running.private -= 1; return SPEED; },
  });
  const { results } = await manager.collectMany({ servers: ['nas', 'pi', 'overlay'] });
  assert.equal(running.highest, 1);
  assert.deepEqual(results.map((item) => [item.status, item.summary.downloadMbps, item.facts]), [['completed', 100, undefined], ['completed', 100, undefined], ['completed', 100, undefined]]);
  assert.equal((await manager.collectMany({ server: 'nas' })).results[0].facts.cpu.threads, 2);
});

test('background collection reports failures and collects again when asked during a run', async () => {
  let failing = true;
  const { manager, records, calls } = setup({ facts: async () => { await sleep(10); if (failing) throw new Error('offline'); return FACTS; } });
  manager.start(['web']);
  await idle(manager);
  assert.deepEqual([manager.status().web.state, manager.status().web.error], ['failed', 'offline']);
  failing = false;
  manager.start(['web']);
  manager.start(['web']);
  await idle(manager);
  assert.deepEqual(manager.status(), {});
  assert.equal(records.size, 1);
  assert.equal(calls.filter((call) => call === 'facts:web').length, 3);
});

test('a server deleted during collection does not come back', async () => {
  const { manager, records } = setup({ facts: async () => { await sleep(10); return FACTS; } });
  manager.start(['web']);
  await sleep(2);
  manager.forget('web');
  await idle(manager);
  assert.equal(records.size, 0);
  assert.deepEqual(manager.status(), {});
});
