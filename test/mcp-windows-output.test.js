import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SSHMCPServer } from '../src/mcp/ssh-mcp-server.js';

test('MCP preserves timed-out output, pages large replies, and sends partial-output progress', async (t) => {
  const full = 'Iğdır İstanbul ω 🦊\n'.repeat(4000);
  const connections = {
    execute: async (server, command, { onOutput, timeout }) => {
      assert.equal(timeout, undefined, 'omitted tool timeout must inherit the server profile');
      if (command === 'timeout') throw Object.assign(new Error('Command timed out'), {
        execution: { stdout: 'already captured ω', stderr: 'warning', timedOut: true, truncated: false, code: null },
      });
      onOutput?.({ stream: 'stdout', data: 'live ω' });
      return { stdout: full, stderr: '', code: 0, truncated: false };
    },
  };
  const mcp = new SSHMCPServer({ registry: { listPublic: async () => [] }, connections, version: 'test' });
  const client = new Client({ name: 'test-client', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), mcp.server.connect(b)]);
  t.after(async () => { await client.close(); await mcp.server.close(); });
  const tools = await client.listTools();
  assert.equal(tools.tools.find(t => t.name === 'ssh_execute').inputSchema.properties.timeout.default, undefined);
  assert.equal(tools.tools.find(t => t.name === 'ssh_execute_script').inputSchema.properties.interpreter.default, undefined);
  const progress = [];
  const result = await client.callTool({ name: 'ssh_execute', arguments: { server: 'windows', command: 'large' } }, undefined, { onprogress: p => progress.push(p) });
  const preview = result.content[0].text;
  assert.ok(Buffer.byteLength(preview) < 18_000);
  assert.ok(progress.some(p => p.message.includes('live ω')));
  const outputId = preview.match(/"outputId":"([^"]+)"/)[1];
  let text = '', offset = 0;
  while (true) {
    const reply = await client.callTool({ name: 'ssh_read_execution_output', arguments: { outputId, offset, maxBytes: 8192 } });
    const page = JSON.parse(reply.content[0].text);
    text += page.content; offset = page.nextOffset;
    if (page.eof) break;
  }
  assert.equal(text, full);
  const failed = await client.callTool({ name: 'ssh_execute', arguments: { server: 'windows', command: 'timeout' } });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /already captured ω/);
  assert.match(failed.content[0].text, /warning/);
});
