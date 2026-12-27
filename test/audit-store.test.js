import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditStore } from '../src/audit/audit-store.js';

test('audit store persists events, inventory, schedules, and run history', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-audit-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const store = new AuditStore({ dataDir });
  await store.initialize();
  store.record({
    tool: 'ssh_execute',
    server: 'alpha',
    status: 'success',
    durationMs: 12,
    details: { command: 'uptime' },
  });
  assert.equal(store.list({ server: 'alpha' })[0].details.command, 'uptime');

  store.saveInventory({ server: 'alpha', collectedAt: '2026-01-01T00:00:00.000Z', facts: { hostname: 'alpha' } });
  assert.equal(store.getInventory('alpha').facts.hostname, 'alpha');
  store.saveSchedule({
    id: 'schedule-1', name: 'uptime', enabled: true, scheduleType: 'interval', scheduleValue: '60000',
    selector: { server: 'alpha' }, request: { kind: 'command', command: 'uptime' }, nextRunAt: '2026-01-01T00:01:00.000Z',
  });
  store.createScheduleRun({ id: 'run-1', scheduleId: 'schedule-1', startedAt: '2026-01-01T00:00:00.000Z' });
  store.finishScheduleRun('run-1', { status: 'completed', finishedAt: '2026-01-01T00:00:01.000Z', results: { ok: true } });
  assert.equal(store.listScheduleRuns('schedule-1')[0].results.ok, true);
  store.close();

  const reopened = new AuditStore({ dataDir });
  await reopened.initialize();
  assert.equal(reopened.getSchedule('schedule-1').name, 'uptime');
  assert.equal(reopened.getInventory('alpha').facts.hostname, 'alpha');
  reopened.renameInventory('alpha', 'beta');
  assert.deepEqual(reopened.listInventory().map((record) => record.server), ['beta']);
  reopened.deleteInventory('beta');
  assert.equal(reopened.listInventory().length, 0);
  reopened.close();
});
