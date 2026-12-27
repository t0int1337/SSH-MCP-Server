import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { boundedInteger } from '../execution/execution-manager.js';
import { RemoteJobRunner } from './remote-job-runner.js';

const FINAL = new Set(['completed', 'failed', 'cancelled', 'lost']);
const LIVENESS_INTERVAL_MS = 15_000;
const MAX_LINE_LENGTH = 65_536;

function describe({ state, result }) {
  if (state !== 'finished') return { status: state };
  const status = result.cancelled ? 'cancelled' : result.exitCode === 0 ? 'completed' : 'failed';
  return { status, exitCode: result.exitCode ?? null, finishedAt: result.finishedAt, error: result.error };
}

function compile(pattern) {
  if (pattern === undefined || pattern === '') return null;
  try {
    return new RegExp(pattern);
  } catch (error) {
    throw new Error(`pattern is not a valid regular expression: ${error.message}`);
  }
}

/** Feeds log bytes to a pattern line by line, including a last line without a newline. */
class LineMatcher {
  constructor(pattern) {
    this.pattern = pattern;
    this.decoder = new StringDecoder('utf8');
    this.partial = '';
  }

  push(data) {
    const lines = (this.partial + this.decoder.write(data)).split(/\r?\n/);
    this.partial = lines[lines.length - 1].slice(-MAX_LINE_LENGTH);
    return lines.find((line) => this.pattern.test(line.slice(-MAX_LINE_LENGTH)));
  }
}

export class JobManager {
  constructor({ connections, store, runner = new RemoteJobRunner({ connections }) }) {
    this.connections = connections;
    this.store = store;
    this.runner = runner;
  }

  async start(server, { script, interpreter, workingDir, name } = {}) {
    const job = await this.runner.launch(server, { script, interpreter, workingDir });
    this.store.saveJob({ ...job, name: name ? String(name).slice(0, 120) : undefined, status: 'running' });
    return { jobId: job.id, server, name: name || undefined, status: 'running', startedAt: job.createdAt, logPath: job.logPath };
  }

  async #refresh(job) {
    if (FINAL.has(job.status) && job.status !== 'lost') return job;
    const current = describe(await this.runner.state(job));
    if (FINAL.has(current.status)) this.store.finishJob(job.id, current);
    return { ...job, ...current };
  }

  #summary(job) {
    const end = job.finishedAt ? Date.parse(job.finishedAt) : FINAL.has(job.status) ? NaN : Date.now();
    return {
      jobId: job.id, server: job.server, name: job.name, status: job.status, exitCode: job.exitCode ?? undefined, error: job.error,
      startedAt: job.createdAt, finishedAt: job.finishedAt,
      durationSeconds: Number.isNaN(end) ? undefined : Math.max(0, Math.round((end - Date.parse(job.createdAt)) / 1000)),
      logPath: job.logPath,
    };
  }

  async status(id, { tailLines } = {}) {
    const lines = boundedInteger(tailLines, 20, 0, 500, 'tailLines');
    const job = await this.#refresh(this.store.getJob(id));
    const tail = await this.runner.tail(job, { lines: Math.max(1, lines), maxBytes: Math.min(65_536, 16_384 + lines * 100) });
    return { ...this.#summary(job), logBytes: tail.size, tail: lines ? tail.text : undefined };
  }

  /** Resolves when the job ends, a log line matches, or the timeout passes. The job itself is never affected. */
  async wait(id, { pattern, timeout, offset, tailLines, signal, onProgress } = {}) {
    const limit = boundedInteger(timeout, 600_000, 1_000, 3_600_000, 'timeout');
    let position = boundedInteger(offset, 0, 0, Number.MAX_SAFE_INTEGER, 'offset');
    const expression = compile(pattern);
    const matcher = expression && new LineMatcher(expression);
    const deadline = Date.now() + limit;
    let job = await this.#refresh(this.store.getJob(id));
    let checkedAt = Date.now();
    let interval = 250;
    let reason;
    let matchedLine;
    let lastError;
    while (!reason) {
      try {
        // A result seen before the log is read guarantees that the log is complete.
        if (!FINAL.has(job.status)) {
          if (Date.now() - checkedAt >= LIVENESS_INTERVAL_MS) {
            job = await this.#refresh(job);
            checkedAt = Date.now();
          } else {
            const result = await this.runner.result(job);
            if (result) job = await this.#refresh(job);
          }
        }
        while (matcher && matchedLine === undefined) {
          const page = await this.runner.log(job, { offset: position });
          if (!page.data.length) break;
          position += page.data.length;
          matchedLine = matcher.push(page.data);
          if (signal?.aborted || Date.now() >= deadline) break;
        }
        lastError = undefined;
        if (matchedLine !== undefined) reason = 'matched';
        else if (FINAL.has(job.status)) reason = 'finished';
      } catch (error) {
        // The job outlives the connection, so a dropped connection only means polling again.
        lastError = error;
      }
      if (reason) break;
      if (signal?.aborted) throw new Error('Waiting was cancelled; the job keeps running');
      if (Date.now() >= deadline) { reason = 'timeout'; break; }
      onProgress?.({ progress: Math.round((Date.now() - (deadline - limit)) / 1000), message: `Waiting for job ${id} on ${job.server}` });
      await delay(Math.min(interval, Math.max(1, deadline - Date.now())), undefined, { signal }).catch(() => {});
      interval = Math.min(2_000, interval * 1.5);
    }
    if (lastError) return { reason, ...this.#summary(job), connectionError: lastError.message };
    return { reason, matchedLine: matchedLine?.slice(0, 4_000), nextOffset: matcher ? position : undefined, ...await this.status(id, { tailLines }) };
  }

  async cancel(id) {
    const job = await this.#refresh(this.store.getJob(id));
    if (FINAL.has(job.status) && job.status !== 'lost') return { ...this.#summary(job), alreadyFinished: true };
    const outcome = await this.runner.cancel(job);
    const updated = await this.#refresh(job);
    return { ...this.#summary(updated), ...(outcome.cancelled ? { terminatedProcesses: outcome.terminatedProcesses } : { alreadyFinished: true }) };
  }

  async list({ server, limit } = {}) {
    const jobs = this.store.listJobs({ server, limit: boundedInteger(limit, 20, 1, 200, 'limit') });
    return Promise.all(jobs.map(async (job) => {
      try {
        return this.#summary(await this.#refresh(job));
      } catch (error) {
        return { ...this.#summary(job), status: 'unknown', error: error.message };
      }
    }));
  }
}
