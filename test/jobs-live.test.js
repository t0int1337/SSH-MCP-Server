// Runs against real servers: SSH_MCP_LIVE_WINDOWS and/or SSH_MCP_LIVE_POSIX name configured profiles.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AuditStore } from '../src/audit/audit-store.js';
import { JobManager } from '../src/jobs/job-manager.js';
import { ServerRegistry } from '../src/registry/server-registry.js';
import { ConnectionManager } from '../src/ssh/connection-manager.js';

const platforms = [
  {
    name: 'Windows', server: process.env.SSH_MCP_LIVE_WINDOWS,
    fail: "Write-Output 'ığş ω first'; Write-Output 'last ω'; exit 7",
    slow: "Write-Output 'phase one'; Start-Sleep 4; Write-Output 'READY port=81 ω'; Start-Sleep 15; Write-Output 'end'",
    // The middle process exits, which orphans the grandchild.
    tree: (tag) => `cmd /c "start /b ping -n 300 127.0.0.1 -w ${tag} >nul"; Write-Output spawned; ping -n 300 127.0.0.1 -w ${tag}`,
    count: (tag) => `@(Get-CimInstance Win32_Process -Filter "name='PING.EXE'" | Where-Object { $_.CommandLine -match ' ${tag}' }).Count`,
  },
  {
    name: 'POSIX', server: process.env.SSH_MCP_LIVE_POSIX,
    fail: "echo 'ığş ω first'; echo 'last ω'; exit 7",
    slow: "echo 'phase one'; sleep 4; echo 'READY port=81 ω'; sleep 15; echo end",
    tree: (tag) => `(setsid sleep ${tag} >/dev/null 2>&1 &) ; echo spawned; sleep ${tag}`,
    count: (tag) => `ps ax | grep -c '[s]leep ${tag}'; true`,
  },
];

for (const platform of platforms) {
  const { server } = platform;
  const setup = async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-jobs-live-'));
    const registry = new ServerRegistry();
    await registry.initialize();
    const store = new AuditStore({ dataDir });
    await store.initialize();
    const connections = new ConnectionManager(registry);
    const jobs = new JobManager({ connections, store });
    const started = [];
    const start = async (script, options) => {
      const job = await jobs.start(server, { script, ...options });
      started.push(job.jobId);
      return job;
    };
    const run = async (script) => (await connections.executeScript(server, script)).stdout.trim();
    t.after(async () => {
      for (const id of started) await jobs.runner.remove(store.getJob(id)).catch(() => {});
      connections.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });
    await connections.connect(server);
    return { connections, jobs, run, start, store };
  };
  const scenario = (name, body) => test(`live ${platform.name} job: ${name}`, { skip: !server, timeout: 110_000 }, async (t) => body(t, await setup(t)));

  scenario('reports exit code, Unicode output, and tail', async (_t, { jobs, start }) => {
    const job = await start(platform.fail, { name: 'fails' });
    const done = await jobs.wait(job.jobId, { timeout: 80_000 });
    assert.equal(done.reason, 'finished');
    assert.equal(done.status, 'failed');
    assert.equal(done.exitCode, 7);
    assert.equal(done.tail, 'ığş ω first\nlast ω');
    assert.equal((await jobs.status(job.jobId, { tailLines: 1 })).tail, 'last ω');
    assert.equal((await jobs.cancel(job.jobId)).alreadyFinished, true);
  });

  scenario('survives a disconnect and wakes on a log line', async (t, { jobs, start }) => {
    const before = Date.now();
    const job = await start(platform.slow);
    t.diagnostic(`${platform.name} start returned after ${Date.now() - before} ms`);
    const matched = await jobs.wait(job.jobId, { pattern: 'READY port=\\d+', timeout: 80_000 });
    assert.equal(matched.reason, 'matched');
    assert.equal(matched.matchedLine, 'READY port=81 ω');
    assert.equal(matched.status, 'running');
    assert.equal((await jobs.wait(job.jobId, { pattern: 'READY', offset: matched.nextOffset, timeout: 1_000 })).reason, 'timeout');
    const done = await jobs.wait(job.jobId, { timeout: 80_000 });
    assert.equal(done.status, 'completed');
    assert.match(done.tail, /end$/);
  });

  scenario('cancel stops orphaned grandchildren', async (_t, { jobs, run, start }) => {
    const tag = String(100_000 + Math.floor(Math.random() * 800_000));
    const job = await start(platform.tree(tag));
    await jobs.wait(job.jobId, { pattern: 'spawned', timeout: 80_000 });
    await delay(500);
    assert.equal(await run(platform.count(tag)), '2');
    const cancelled = await jobs.cancel(job.jobId);
    assert.equal(cancelled.status, 'cancelled');
    assert.ok(cancelled.terminatedProcesses >= 3, JSON.stringify(cancelled));
    assert.equal(await run(platform.count(tag)), '0');
  });

  scenario('a missing working directory fails at once', async (_t, { start }) => {
    await assert.rejects(start('echo x', { workingDir: platform.name === 'Windows' ? `C:/missing-${randomUUID()}` : `/missing-${randomUUID()}` }), /working directory does not exist/);
  });

  scenario('the SSH connection can drop while the job runs', async (_t, { connections, jobs, start }) => {
    const job = await start(platform.slow);
    connections.disconnect(server);
    await delay(2_000);
    const waiting = jobs.wait(job.jobId, { timeout: 80_000 });
    await delay(1_500);
    connections.disconnect(server);
    const done = await waiting;
    assert.equal(done.status, 'completed', JSON.stringify(done));
    assert.match(done.tail, /phase one[\s\S]*end$/);
  });

  scenario('a killed runner is reported as lost', async (_t, { connections, jobs, run, start, store }) => {
    const job = await start(platform.slow.replace(/\b15\b/, '90'));
    await jobs.wait(job.jobId, { pattern: 'phase one', timeout: 80_000 });
    const pidFile = `${store.getJob(job.jobId).dir}/pid`;
    const { content } = await connections.readFile(server, pidFile);
    await run(platform.name === 'Windows' ? `Stop-Process -Id ${Number(content)} -Force` : `kill -9 ${Number(content)}`);
    await delay(500);
    assert.equal((await jobs.status(job.jobId)).status, 'lost');
    await jobs.cancel(job.jobId);
  });
}
