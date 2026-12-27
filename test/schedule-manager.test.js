import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditStore } from '../src/audit/audit-store.js';
import { ScheduleManager, nextCron } from '../src/schedules/schedule-manager.js';

test('cron calculation uses five-field UTC expressions', () => {
  assert.equal(nextCron('*/15 * * * *', new Date('2026-01-01T00:07:00Z')).toISOString(), '2026-01-01T00:15:00.000Z');
  assert.equal(nextCron('0 3 * * *', new Date('2026-01-01T04:00:00Z')).toISOString(), '2026-01-02T03:00:00.000Z');
});

test('schedule manager persists and manually executes schedules', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-schedules-'));
  const store = new AuditStore({ dataDir });
  await store.initialize();
  const execution = {
    resolveTargets: async (input) => ({ selector: { server: input.server }, targets: [input.server] }),
    executeMany: async (input) => ({ targets: [input.server], selector: { server: input.server }, operation: 'command', results: [{ server: input.server, status: 'completed', code: 0, stdout: 'ok', stderr: '' }] }),
  };
  const audit = { record() {} };
  const manager = new ScheduleManager({ execution, store, audit });
  t.after(async () => {
    manager.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const schedule = await manager.create({ name: 'health', server: 'alpha', command: 'uptime', scheduleType: 'interval', scheduleValue: '60000' });
  const run = await manager.runNow(schedule.id);
  assert.equal(run.status, 'completed');
  assert.equal(manager.runs(schedule.id)[0].results.results[0].stdout, 'ok');
  assert.equal(manager.setEnabled(schedule.id, false).enabled, false);
});
