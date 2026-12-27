import assert from 'node:assert/strict';
import test from 'node:test';
import { ExecutionManager } from '../src/execution/execution-manager.js';

test('execution manager resolves groups and limits concurrency', async () => {
  const registry = { listPublic: async () => [
    { name: 'alpha', tags: ['production'] }, { name: 'beta', tags: ['production'] }, { name: 'gamma', tags: ['development'] },
  ] };
  let active = 0;
  let peak = 0;
  const connections = { execute: async (server, command) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 15));
    active -= 1;
    return { code: 0, stdout: `${server}:${command}`, stderr: '', truncated: false };
  } };
  const execution = new ExecutionManager({ registry, connections });
  assert.deepEqual(await execution.listGroups(), [
    { name: 'development', servers: ['gamma'] }, { name: 'production', servers: ['alpha', 'beta'] },
  ]);
  const result = await execution.executeMany({ group: 'production', command: 'uptime', concurrency: 1 });
  assert.equal(result.results.length, 2);
  assert.equal(result.results[1].stdout, 'beta:uptime');
  assert.equal(peak, 1);
});

test('execution manager validates selectors and supports cancellation', async () => {
  const registry = { listPublic: async () => [{ name: 'alpha', tags: [] }] };
  const connections = { execute: (server, command, { signal }) => new Promise((resolvePromise, rejectPromise) => {
    signal.addEventListener('abort', () => rejectPromise(new Error('cancelled')), { once: true });
  }) };
  const execution = new ExecutionManager({ registry, connections });
  await assert.rejects(() => execution.executeMany({ command: 'uptime' }), /exactly one target selector/);
  const controller = new AbortController();
  const running = execution.executeMany({ server: 'alpha', command: 'sleep 30' }, { signal: controller.signal });
  controller.abort();
  const result = await running;
  assert.equal(result.results[0].status, 'cancelled');
});
