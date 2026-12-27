import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AuditStore } from '../src/audit/audit-store.js';
import { ExecutionManager } from '../src/execution/execution-manager.js';
import { SSHMCPServer } from '../src/mcp/ssh-mcp-server.js';
import { TransferTracker } from '../src/transfer/transfer-tracker.js';

test('MCP dispatches grouped execution and records it in SQLite', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ssh-mcp-features-'));
  const audit = new AuditStore({ dataDir });
  await audit.initialize();
  const registry = {
    listPublic: async () => [
      { name: 'alpha', description: '', tags: ['production'] },
      { name: 'beta', description: '', tags: ['production'] },
    ],
  };
  const connections = {
    execute: async (server, command) => ({ code: 0, stdout: `${server}:${command}`, stderr: '', truncated: false }),
    listActive: () => [],
  };
  const execution = new ExecutionManager({ registry, connections });
  const mcp = new SSHMCPServer({
    registry,
    connections,
    execution,
    terminals: { list: () => [] },
    audit,
    version: 'test',
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), mcp.server.connect(serverTransport)]);
  t.after(async () => {
    await client.close();
    await mcp.server.close();
    audit.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const result = await client.callTool({
    name: 'ssh_execute_many',
    arguments: { group: 'production', command: 'uptime', concurrency: 2 },
  });
  const parsed = JSON.parse(result.content[0].text);
  assert.deepEqual(parsed.targets, ['alpha', 'beta']);
  assert.equal(parsed.results[1].stdout, 'beta:uptime');

  const auditResult = await client.callTool({ name: 'ssh_audit_list', arguments: { tool: 'ssh_execute_many' } });
  const events = JSON.parse(auditResult.content[0].text);
  assert.equal(events.length, 1);
  assert.equal(events[0].details.group, 'production');
});

test('MCP runs jobs and foreground or background transfers with progress and audit entries', async (t) => {
  const events = [];
  const audit = { record: (event) => events.push(event), list: () => [] };
  let finishUpload;
  const seen = {};
  const mcp = new SSHMCPServer({
    registry: { listPublic: async () => [] },
    connections: { listActive: () => [] },
    audit,
    tracker: new TransferTracker(),
    jobs: {
      start: async (server, options) => { seen.start = options; return { jobId: 'job1', server, status: 'running' }; },
      wait: async (id, options) => { seen.wait = options; return { jobId: id, reason: 'finished', exitCode: 0 }; },
    },
    transfers: {
      upload: async (server, localPath, remotePath, options) => {
        seen.upload = options;
        options.tracker.start(100);
        options.tracker.progress(50);
        await new Promise((resolve) => { finishUpload = resolve; });
        return { bytes: 100, sha256: 'abc' };
      },
    },
    serverCopy: { copy: async () => { throw new Error('unreachable'); } },
    version: 'test',
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), mcp.server.connect(serverTransport)]);
  t.after(async () => { await client.close(); await mcp.server.close(); });
  const call = async (name, args, options) => {
    const result = await client.callTool({ name, arguments: args }, undefined, options);
    return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
  };

  assert.equal((await call('ssh_job_start', { server: 'alpha', script: '```sh\nmake\n```' })).jobId, 'job1');
  assert.equal(seen.start.script, 'make');
  assert.equal((await call('ssh_job_wait', { jobId: 'job1', pattern: 'done' })).reason, 'finished');
  assert.equal(seen.wait.pattern, 'done');
  assert.ok(seen.wait.signal instanceof AbortSignal);
  assert.deepEqual(events.map((event) => event.jobId), ['job1', 'job1']);
  assert.equal(events[0].details.script.bytes, 4 + '```sh\n\n```'.length);

  const upload = { server: 'alpha', localPath: 'a', remotePath: 'b' };
  const { transferId } = await call('ssh_upload_file', { ...upload, background: true });
  assert.equal(seen.upload.verify, true, 'tool uploads are verified by default');
  assert.equal((await call('ssh_transfer_status', { transferId })).percent, 50);
  finishUpload();
  assert.equal((await call('ssh_transfer_status', { transferId, waitMs: 1_000 })).result.sha256, 'abc');

  const progress = [];
  const foreground = call('ssh_upload_file', { ...upload, verify: false }, { onprogress: (update) => progress.push(update) });
  while (!progress.length) await new Promise((resolve) => setTimeout(resolve, 5));
  finishUpload();
  assert.equal((await foreground).status, 'completed');
  assert.equal(seen.upload.verify, false);
  assert.equal(progress[0].total, 100);
  assert.match(await call('ssh_copy', { from: 'alpha', to: 'beta', path: '/x' }), /unreachable/);
  assert.deepEqual(events.at(-1).servers, ['alpha', 'beta']);
});
