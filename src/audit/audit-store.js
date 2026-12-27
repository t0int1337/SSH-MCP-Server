import { mkdir } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import Database from 'better-sqlite3';

function parseJson(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function now() {
  return new Date().toISOString();
}

export class AuditStore {
  constructor({ dataDir, databasePath } = {}) {
    if (!dataDir && !databasePath) throw new Error('AuditStore requires dataDir or databasePath');
    this.databasePath = resolve(databasePath || join(dataDir, 'operations.sqlite'));
    this.database = null;
  }

  async initialize() {
    if (this.database) return;
    await mkdir(dirname(this.databasePath), { recursive: true, mode: 0o700 });
    this.database = new Database(this.databasePath);
    this.database.pragma('journal_mode = WAL');
    this.database.pragma('foreign_keys = ON');
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        tool TEXT NOT NULL,
        server_name TEXT,
        servers_json TEXT,
        status TEXT NOT NULL,
        duration_ms INTEGER,
        job_id TEXT,
        terminal_id TEXT,
        details_json TEXT
      );
      CREATE INDEX IF NOT EXISTS audit_events_created_at ON audit_events(created_at DESC);
      CREATE INDEX IF NOT EXISTS audit_events_tool ON audit_events(tool);
      CREATE INDEX IF NOT EXISTS audit_events_server ON audit_events(server_name);

      CREATE TABLE IF NOT EXISTS inventory_facts (
        server_name TEXT PRIMARY KEY,
        collected_at TEXT NOT NULL,
        facts_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        schedule_type TEXT NOT NULL,
        schedule_value TEXT NOT NULL,
        selector_json TEXT NOT NULL,
        request_json TEXT NOT NULL,
        next_run_at TEXT,
        last_run_at TEXT
      );
      CREATE INDEX IF NOT EXISTS schedules_next_run ON schedules(enabled, next_run_at);

      CREATE TABLE IF NOT EXISTS schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL,
        results_json TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS schedule_runs_schedule ON schedule_runs(schedule_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS remote_jobs (
        id TEXT PRIMARY KEY,
        server_name TEXT NOT NULL,
        name TEXT,
        created_at TEXT NOT NULL,
        directory TEXT NOT NULL,
        log_path TEXT NOT NULL,
        status TEXT NOT NULL,
        exit_code INTEGER,
        finished_at TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS remote_jobs_created_at ON remote_jobs(created_at DESC);
    `);
    this.database.prepare(`UPDATE schedule_runs SET status = 'interrupted', finished_at = ?, error = COALESCE(error, 'MCP process stopped during execution') WHERE status = 'running'`).run(now());
  }

  record({ tool, server, servers, status, durationMs, jobId, terminalId, details } = {}) {
    if (!this.database) return;
    this.database.prepare(`
      INSERT INTO audit_events (
        created_at, tool, server_name, servers_json, status, duration_ms,
        job_id, terminal_id, details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      now(),
      tool,
      server || null,
      servers ? JSON.stringify(servers) : null,
      status || 'success',
      durationMs ?? null,
      jobId || null,
      terminalId || null,
      details ? JSON.stringify(details) : null,
    );
  }

  list({ limit = 100, tool, server, status, since } = {}) {
    if (!this.database) return [];
    const boundedLimit = Math.max(1, Math.min(Number(limit) || 100, 1_000));
    const conditions = [];
    const values = [];
    if (tool) {
      conditions.push('tool = ?');
      values.push(tool);
    }
    if (server) {
      conditions.push('(server_name = ? OR EXISTS (SELECT 1 FROM json_each(audit_events.servers_json) WHERE value = ?))');
      values.push(server, server);
    }
    if (status) {
      conditions.push('status = ?');
      values.push(status);
    }
    if (since) {
      conditions.push('created_at >= ?');
      values.push(new Date(since).toISOString());
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.database.prepare(`
      SELECT * FROM audit_events ${where} ORDER BY id DESC LIMIT ?
    `).all(...values, boundedLimit).map((row) => ({
      id: row.id,
      createdAt: row.created_at,
      tool: row.tool,
      server: row.server_name || undefined,
      servers: parseJson(row.servers_json, undefined),
      status: row.status,
      durationMs: row.duration_ms ?? undefined,
      jobId: row.job_id || undefined,
      terminalId: row.terminal_id || undefined,
      details: parseJson(row.details_json, undefined),
    }));
  }

  saveInventory({ server, collectedAt, facts }) {
    this.database.prepare(`INSERT INTO inventory_facts (server_name, collected_at, facts_json) VALUES (?, ?, ?) ON CONFLICT(server_name) DO UPDATE SET collected_at=excluded.collected_at, facts_json=excluded.facts_json`)
      .run(server, collectedAt, JSON.stringify(facts));
  }

  getInventory(server) {
    const row = this.database.prepare('SELECT * FROM inventory_facts WHERE server_name = ?').get(server);
    if (!row) throw new Error(`No collected inventory for "${server}"`);
    return { server: row.server_name, collectedAt: row.collected_at, facts: parseJson(row.facts_json, {}) };
  }

  listInventory() {
    return this.database.prepare('SELECT * FROM inventory_facts ORDER BY server_name').all()
      .map((row) => ({ server: row.server_name, collectedAt: row.collected_at, facts: parseJson(row.facts_json, {}) }));
  }

  deleteInventory(server) {
    this.database.prepare('DELETE FROM inventory_facts WHERE server_name = ?').run(server);
  }

  renameInventory(from, to) {
    this.database.prepare('UPDATE OR REPLACE inventory_facts SET server_name = ? WHERE server_name = ?').run(to, from);
  }

  saveSchedule(schedule) {
    const timestamp = now();
    this.database.prepare(`
      INSERT INTO schedules (id,name,created_at,updated_at,enabled,schedule_type,schedule_value,selector_json,request_json,next_run_at,last_run_at)
      VALUES (@id,@name,@createdAt,@updatedAt,@enabled,@scheduleType,@scheduleValue,@selector,@request,@nextRunAt,@lastRunAt)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,updated_at=excluded.updated_at,enabled=excluded.enabled,schedule_type=excluded.schedule_type,schedule_value=excluded.schedule_value,selector_json=excluded.selector_json,request_json=excluded.request_json,next_run_at=excluded.next_run_at,last_run_at=excluded.last_run_at
    `).run({
      id: schedule.id, name: schedule.name, createdAt: schedule.createdAt || timestamp, updatedAt: timestamp,
      enabled: Number(schedule.enabled !== false), scheduleType: schedule.scheduleType, scheduleValue: String(schedule.scheduleValue),
      selector: JSON.stringify(schedule.selector), request: JSON.stringify(schedule.request), nextRunAt: schedule.nextRunAt || null, lastRunAt: schedule.lastRunAt || null,
    });
  }

  getSchedule(id) {
    const row = this.database.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
    if (!row) throw new Error(`Unknown schedule: ${id}`);
    return this.#formatSchedule(row);
  }

  listSchedules() {
    return this.database.prepare('SELECT * FROM schedules ORDER BY name, created_at').all().map((row) => this.#formatSchedule(row));
  }

  dueSchedules(at = now()) {
    return this.database.prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at').all(at).map((row) => this.#formatSchedule(row));
  }

  deleteSchedule(id) {
    if (!this.database.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes) throw new Error(`Unknown schedule: ${id}`);
  }

  #formatSchedule(row) {
    return {
      id: row.id, name: row.name, createdAt: row.created_at, updatedAt: row.updated_at, enabled: Boolean(row.enabled),
      scheduleType: row.schedule_type, scheduleValue: row.schedule_value, selector: parseJson(row.selector_json, {}), request: parseJson(row.request_json, {}),
      nextRunAt: row.next_run_at || undefined, lastRunAt: row.last_run_at || undefined,
    };
  }

  createScheduleRun({ id, scheduleId, startedAt }) {
    this.database.prepare("INSERT INTO schedule_runs (id,schedule_id,started_at,status) VALUES (?, ?, ?, 'running')").run(id, scheduleId, startedAt);
  }

  finishScheduleRun(id, { status, finishedAt, results, error }) {
    this.database.prepare('UPDATE schedule_runs SET status=?, finished_at=?, results_json=?, error=? WHERE id=?')
      .run(status, finishedAt, results ? JSON.stringify(results) : null, error || null, id);
  }

  listScheduleRuns(scheduleId, limit = 50) {
    return this.database.prepare('SELECT * FROM schedule_runs WHERE schedule_id=? ORDER BY started_at DESC LIMIT ?').all(scheduleId, Math.max(1, Math.min(Number(limit) || 50, 500)))
      .map((row) => ({ id: row.id, scheduleId: row.schedule_id, startedAt: row.started_at, finishedAt: row.finished_at || undefined, status: row.status, results: parseJson(row.results_json, undefined), error: row.error || undefined }));
  }

  saveJob({ id, server, name, createdAt, dir, logPath, status }) {
    this.database.prepare('INSERT INTO remote_jobs (id,server_name,name,created_at,directory,log_path,status) VALUES (?,?,?,?,?,?,?)')
      .run(id, server, name || null, createdAt, dir, logPath, status);
  }

  finishJob(id, { status, exitCode, finishedAt, error }) {
    this.database.prepare('UPDATE remote_jobs SET status=?, exit_code=?, finished_at=?, error=? WHERE id=?')
      .run(status, exitCode ?? null, finishedAt || null, error || null, id);
  }

  getJob(id) {
    const row = this.database.prepare('SELECT * FROM remote_jobs WHERE id = ?').get(String(id));
    if (!row) throw new Error(`Unknown job: ${id}`);
    return this.#formatJob(row);
  }

  listJobs({ server, limit = 20 } = {}) {
    const rows = server
      ? this.database.prepare('SELECT * FROM remote_jobs WHERE server_name = ? ORDER BY created_at DESC LIMIT ?').all(server, limit)
      : this.database.prepare('SELECT * FROM remote_jobs ORDER BY created_at DESC LIMIT ?').all(limit);
    return rows.map((row) => this.#formatJob(row));
  }

  #formatJob(row) {
    return {
      id: row.id, server: row.server_name, name: row.name || undefined, createdAt: row.created_at, dir: row.directory, logPath: row.log_path,
      status: row.status, exitCode: row.exit_code, finishedAt: row.finished_at || undefined, error: row.error || undefined,
    };
  }

  close() {
    this.database?.close();
    this.database = null;
  }
}
