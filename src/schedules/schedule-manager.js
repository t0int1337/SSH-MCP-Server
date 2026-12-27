import { randomUUID } from 'crypto';
import { operationFrom, selectorFrom } from '../execution/execution-manager.js';

function cronField(text, minimum, maximum) {
  const values = new Set();
  for (const part of String(text).split(',')) {
    const [rangeText, stepText] = part.split('/');
    const step = Number(stepText || 1);
    if (!Number.isInteger(step) || step < 1) throw new Error('Invalid cron step');
    let start = minimum;
    let end = maximum;
    if (rangeText !== '*') {
      const range = rangeText.split('-').map(Number);
      start = range[0];
      end = range.length === 2 ? range[1] : range[0];
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < minimum || end > maximum || start > end) throw new Error('Invalid cron field');
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

function parseCron(expression) {
  const fields = String(expression).trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('Cron must contain five fields: minute hour day month weekday');
  return [cronField(fields[0], 0, 59), cronField(fields[1], 0, 23), cronField(fields[2], 1, 31), cronField(fields[3], 1, 12), cronField(fields[4], 0, 6)];
}

function nextCron(expression, after = new Date()) {
  const [minutes, hours, days, months, weekdays] = parseCron(expression);
  const candidate = new Date(after.getTime());
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
  const limit = 366 * 24 * 60;
  for (let index = 0; index < limit; index += 1) {
    if (minutes.has(candidate.getUTCMinutes()) && hours.has(candidate.getUTCHours()) && days.has(candidate.getUTCDate())
      && months.has(candidate.getUTCMonth() + 1) && weekdays.has(candidate.getUTCDay())) return candidate;
    candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
  }
  throw new Error('Cron expression has no occurrence in the next year');
}

function nextRun(scheduleType, scheduleValue, after = new Date()) {
  if (scheduleType === 'at') {
    const target = new Date(scheduleValue);
    if (Number.isNaN(target.getTime())) throw new Error('at scheduleValue must be an ISO-8601 timestamp');
    if (target <= after) throw new Error('at scheduleValue must be in the future');
    return target;
  }
  if (scheduleType === 'interval') {
    const milliseconds = Number(scheduleValue);
    if (!Number.isInteger(milliseconds) || milliseconds < 1_000 || milliseconds > 365 * 24 * 60 * 60 * 1000) {
      throw new Error('interval scheduleValue must be 1000..31536000000 milliseconds');
    }
    return new Date(after.getTime() + milliseconds);
  }
  if (scheduleType === 'cron') return nextCron(scheduleValue, after);
  throw new Error('scheduleType must be at, interval, or cron');
}

function boundedResults(execution) {
  return {
    ...execution,
    results: execution.results.map((result) => ({
      ...result,
      stdout: String(result.stdout || '').slice(0, 65_536),
      stderr: String(result.stderr || '').slice(0, 65_536),
    })),
  };
}

export class ScheduleManager {
  constructor({ execution, store, audit }) {
    this.execution = execution;
    this.store = store;
    this.audit = audit;
    this.running = new Set();
    this.timer = setInterval(() => this.#tick().catch(() => {}), 1_000);
    this.timer.unref?.();
  }

  async create(input) {
    await this.execution.resolveTargets(input);
    const selector = selectorFrom(input);
    const operation = operationFrom(input);
    const scheduleType = String(input.scheduleType || 'interval');
    const scheduleValue = String(input.scheduleValue || '');
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const schedule = {
      id,
      name: String(input.name || `schedule-${id.slice(0, 8)}`).slice(0, 120),
      createdAt,
      enabled: input.enabled !== false,
      scheduleType,
      scheduleValue,
      selector,
      request: { ...operation, concurrency: Math.max(1, Math.min(Number(input.concurrency) || 4, 32)) },
      nextRunAt: input.enabled === false ? undefined : nextRun(scheduleType, scheduleValue).toISOString(),
    };
    this.store.saveSchedule(schedule);
    return this.store.getSchedule(id);
  }

  list() { return this.store.listSchedules(); }
  get(id) { return { ...this.store.getSchedule(id), runs: this.store.listScheduleRuns(id, 20) }; }

  setEnabled(id, enabled) {
    const schedule = this.store.getSchedule(id);
    schedule.enabled = Boolean(enabled);
    schedule.nextRunAt = enabled ? nextRun(schedule.scheduleType, schedule.scheduleValue).toISOString() : undefined;
    this.store.saveSchedule(schedule);
    return this.store.getSchedule(id);
  }

  remove(id) {
    this.store.deleteSchedule(id);
    return { id, removed: true };
  }

  async runNow(id) {
    const schedule = this.store.getSchedule(id);
    return this.#run(schedule, { manual: true });
  }

  runs(id, limit) { return this.store.listScheduleRuns(id, limit); }

  async #tick() {
    for (const schedule of this.store.dueSchedules()) {
      if (!this.running.has(schedule.id)) this.#run(schedule).catch(() => {});
    }
  }

  async #run(schedule, { manual = false } = {}) {
    if (this.running.has(schedule.id)) throw new Error(`Schedule ${schedule.id} is already running`);
    this.running.add(schedule.id);
    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    this.store.createScheduleRun({ id: runId, scheduleId: schedule.id, startedAt });
    if (!manual) {
      schedule.lastRunAt = startedAt;
      if (schedule.scheduleType === 'at') {
        schedule.nextRunAt = undefined;
        schedule.enabled = false;
      } else {
        schedule.nextRunAt = nextRun(schedule.scheduleType, schedule.scheduleValue, new Date(startedAt)).toISOString();
      }
      this.store.saveSchedule(schedule);
    }
    try {
      const execution = boundedResults(await this.execution.executeMany({ ...schedule.selector, ...schedule.request }));
      const failed = execution.results.some((result) => result.status !== 'completed');
      const status = failed ? 'failed' : 'completed';
      this.store.finishScheduleRun(runId, { status, finishedAt: new Date().toISOString(), results: execution });
      this.audit.record({ tool: 'ssh_schedule_run', servers: execution.targets, status, details: { scheduleId: schedule.id, runId, manual, failures: execution.results.filter((item) => item.status !== 'completed').length } });
      return { runId, scheduleId: schedule.id, status, execution };
    } catch (error) {
      this.store.finishScheduleRun(runId, { status: 'failed', finishedAt: new Date().toISOString(), error: error.message });
      throw error;
    } finally {
      this.running.delete(schedule.id);
    }
  }

  close() { clearInterval(this.timer); }
}

export { nextCron, nextRun, parseCron };
