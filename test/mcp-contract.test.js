import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SSHMCPServer } from '../src/mcp/ssh-mcp-server.js';

test('MCP exposes configured names without credential fields', async (t) => {
  const registry = {
    listPublic: async () => [{ name: 'production', description: 'Production', tags: ['prod'] }],
  };
  const connections = {
    listActive: () => [],
  };
  const mcp = new SSHMCPServer({ registry, connections, version: 'test' });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), mcp.server.connect(serverTransport)]);
  t.after(async () => {
    await client.close();
    await mcp.server.close();
  });

  const result = await client.listTools();
  const toolNames = new Set(result.tools.map((tool) => tool.name));
  for (const expected of [
    'ssh_execute_many', 'ssh_tunnel_open', 'ssh_sync_push', 'ssh_inventory_collect',
    'ssh_log_stream_open', 'ssh_schedule_create', 'ssh_terminal_persistent_list',
    'ssh_stat', 'ssh_read_file', 'ssh_write_file', 'ssh_mkdir', 'ssh_rename', 'ssh_remove',
    'ssh_terminal_open', 'ssh_terminal_read', 'ssh_terminal_screen', 'ssh_terminal_write', 'ssh_audit_list',
    'ssh_job_start', 'ssh_job_status', 'ssh_job_wait', 'ssh_job_cancel', 'ssh_job_list',
    'ssh_copy', 'ssh_transfer_status', 'ssh_transfer_cancel',
  ]) {
    assert.equal(toolNames.has(expected), true, `missing ${expected}`);
  }
  const forbidden = new Set(['host', 'port', 'username', 'password', 'privateKey', 'passphrase', 'connectionId']);
  for (const tool of result.tools) {
    const properties = Object.keys(tool.inputSchema.properties || {});
    assert.deepEqual(properties.filter((property) => forbidden.has(property)), [], `${tool.name} leaked a connection field`);
  }
  const connect = result.tools.find((tool) => tool.name === 'ssh_connect');
  assert.deepEqual(connect.inputSchema.required, ['server']);
  assert.match(connect.inputSchema.properties.server.description, /production/);
  assert.equal('enum' in connect.inputSchema.properties.server, false);

  const servers = await client.callTool({ name: 'ssh_list_servers', arguments: {} });
  const text = servers.content[0].text;
  assert.match(text, /production/);
  assert.equal(text.includes('prod.internal.example'), false);
});
