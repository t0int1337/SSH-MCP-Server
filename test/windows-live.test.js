import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ServerRegistry } from '../src/registry/server-registry.js';
import { ConnectionManager } from '../src/ssh/connection-manager.js';
import { SSHMCPServer } from '../src/mcp/ssh-mcp-server.js';
import { LogStreamManager } from '../src/logs/log-stream-manager.js';

const server = process.env.SSH_MCP_LIVE_WINDOWS;
test('live Windows: MCP SFTP paths, native uploads, PowerShell/cmd scripts, Unicode, and streaming', { skip: !server, timeout: 180_000 }, async t => {
  const registry = new ServerRegistry(); await registry.initialize();
  const local = await mkdtemp(join(tmpdir(), 'ssh-mcp-windows-live-'));
  assert.ok(resolve(local).startsWith(resolve(tmpdir()) + sep));
  const connections = new ConnectionManager(registry, { allowedRoots: [local] });
  const logs = new LogStreamManager({ connections, audit: { record() {} } });
  const mcp = new SSHMCPServer({ registry, connections, logs, version: 'live-test' });
  const client = new Client({ name: 'windows-live-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), mcp.server.connect(b)]);
  const id = randomUUID();
  const dir = `%TEMP%/ssh-mcp-live-${id}`;
  const localFile = join(local, 'upload.txt');
  const downloaded = join(local, 'download.txt');
  let rootProbe;
  t.after(async () => {
    await connections.removePath(server, dir, { recursive: true }).catch(() => {});
    if (rootProbe) await connections.removePath(server, rootProbe).catch(() => {});
    logs.close(); connections.close(); await client.close(); await mcp.server.close();
    for (const file of [localFile, downloaded]) await unlink(file).catch(() => {});
    await rmdir(local);
  });
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: name === 'ssh_log_stream_read' ? args : { server, ...args } }, undefined, { timeout: 120_000 });
    assert.equal(Boolean(result.isError), false, result.content[0]?.text);
    return result.content[0].text;
  };
  const content = 'Iğdır İstanbul şğüöç ω 🦊';
  const remote = `${dir}/Omega ω private NN/ış.txt`;
  const written = JSON.parse(await call('ssh_write_file', { remotePath: remote, content }));
  assert.match(written.path, /^[A-Za-z]:\/Users\/.+\/AppData\/Local\/Temp\//);
  assert.equal(JSON.parse(await call('ssh_read_file', { remotePath: remote })).content, content);
  // Existing-directory writes, atomic replacement, and native backslash paths.
  const native = written.path.replaceAll('/', '\\');
  await call('ssh_write_file', { remotePath: native, content: content + ' replaced', createDirs: false });
  assert.equal(JSON.parse(await call('ssh_read_file', { remotePath: native })).content, content + ' replaced');
  await writeFile(localFile, content, 'utf8');
  const upload = written.path.replace(/ış\.txt$/, 'upload-ω.txt').replaceAll('/', '\\');
  await call('ssh_upload_file', { localPath: localFile, remotePath: upload, createDirs: false });
  await call('ssh_download_file', { remotePath: upload, localPath: downloaded });
  assert.equal(await readFile(downloaded, 'utf8'), content);
  // Also check the user-reported absolute C:\temp_meb destination if present.
  try {
    if ((await connections.statFile(server, 'C:\\temp_meb')).type === 'directory') rootProbe = `C:\\temp_meb\\ssh-mcp-${id}-ω.txt`;
  } catch { /* Do not create or alter an unrelated top-level directory. */ }
  if (rootProbe) {
    await call('ssh_upload_file', { localPath: localFile, remotePath: rootProbe });
    assert.equal(JSON.parse(await call('ssh_read_file', { remotePath: rootProbe })).content, content);
  }
  const script = `Write-Output '${content}'; Write-Output (Get-Location).Path; exit 7`;
  const scripted = await call('ssh_execute_script', { script, interpreter: 'powershell', workingDir: dir });
  assert.match(scripted, /Exit Code: 7/); assert.ok(scripted.includes(content));
  const alias = await call('ssh_upload_and_execute', { script: `Write-Output '${content}'; exit 0`, workingDir: dir });
  assert.match(alias, /Exit Code: 0/); assert.ok(alias.includes(content));
  const batch = await call('ssh_execute_script', { script: '@echo off\r\necho native-batch-ok\r\nexit /b 4\r\n', interpreter: 'cmd', workingDir: dir });
  assert.match(batch, /Exit Code: 4/); assert.match(batch, /native-batch-ok/);
  const listed = await call('ssh_execute', { command: `dir /b "${written.path.slice(0, written.path.lastIndexOf('/')).replaceAll('/', '\\')}"` });
  assert.ok(listed.includes('ış.txt')); assert.ok(listed.includes('upload-ω.txt')); assert.ok(!listed.includes('\ufffd'));
  const psCommand = await call('ssh_execute', { command: `powershell.exe -NoProfile -Command "Write-Output '${content}'"` });
  assert.ok(psCommand.includes(content));
  const before = (await connections.listFiles(server, '%TEMP%')).filter(f => /^ssh-mcp-.*\.ps1$/.test(f.filename));
  await call('ssh_execute_script', { script: 'Write-Output cleanup-check' });
  const after = (await connections.listFiles(server, '%TEMP%')).filter(f => /^ssh-mcp-.*\.ps1$/.test(f.filename));
  assert.deepEqual(after.map(f => f.filename).sort(), before.map(f => f.filename).sort());
  const opened = JSON.parse(await call('ssh_log_stream_open', { source: 'command', command: `powershell.exe -NoProfile -Command "Write-Output '${content}'; Start-Sleep -Milliseconds 300; Write-Output done"` }));
  let offset = 0, output = '';
  for (let i = 0; i < 40; i++) {
    const page = JSON.parse(await call('ssh_log_stream_read', { streamId: opened.id, offset, maxBytes: 8192, waitMs: 1000 }));
    output += page.data; offset = page.nextReadOffset;
    if (page.closed && offset === page.nextOffset) break;
  }
  assert.ok(output.includes(content)); assert.ok(output.includes('done'));
  t.diagnostic(JSON.stringify({ server, checked: ['TEMP write/read', 'atomic replace', 'native path upload/download', rootProbe ? 'C:\\temp_meb upload' : 'C:\\temp_meb absent (skipped)', 'PowerShell exit 7', 'alias/default interpreter', 'cmd exit 4', 'Unicode dir and PowerShell', 'temporary script cleanup', 'live output stream'] }));
});

test('live command budgets and large-output pages', { skip: !server, timeout: 120_000 }, async t => {
  const registry = new ServerRegistry(); await registry.initialize();
  const connections = new ConnectionManager(registry);
  const mcp = new SSHMCPServer({ registry, connections, version: 'live-test' });
  const client = new Client({ name: 'live-timeout-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), mcp.server.connect(b)]);
  t.after(async () => { connections.close(); await client.close(); await mcp.server.close(); });
  const call = (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 100_000 });
  const long = await call('ssh_execute_script', { server, script: `Write-Output 'before ω'; Start-Sleep -Seconds 31; Write-Output 'after ığüş'` });
  assert.equal(Boolean(long.isError), false, long.content[0]?.text);
  assert.match(long.content[0].text, /Exit Code: 0/);
  assert.match(long.content[0].text, /after ığüş/);
  const large = await call('ssh_execute_script', { server, script: `[Console]::Write(('ωİış' * 10000))` });
  assert.equal(Boolean(large.isError), false, large.content[0]?.text);
  const id = large.content[0].text.match(/"outputId":"([^"]+)"/)[1];
  let offset = 0, full = '';
  while (true) {
    const response = await call('ssh_read_execution_output', { outputId: id, offset, maxBytes: 8192 });
    const page = JSON.parse(response.content[0].text);
    full += page.content; offset = page.nextOffset;
    if (page.eof) break;
  }
  assert.equal(full, 'ωİış'.repeat(10000));
  t.diagnostic('31-second inherited deadline and 80 KB Unicode output pagination passed');
});

test('live timeout capture and POSIX compatibility', { skip: !server, timeout: 60_000 }, async t => {
  const registry = new ServerRegistry(); await registry.initialize();
  const connections = new ConnectionManager(registry);
  const mcp = new SSHMCPServer({ registry, connections, version: 'live-test' });
  const client = new Client({ name: 'live-partial-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), mcp.server.connect(b)]);
  t.after(async () => { connections.close(); await client.close(); await mcp.server.close(); });
  const slow = 'echo captured before timeout ω & ping -n 20 127.0.0.1 >nul & echo finished';
  const timed = await client.callTool({ name: 'ssh_execute', arguments: { server, command: slow, timeout: 8000 } });
  assert.equal(timed.isError, true);
  assert.match(timed.content[0].text, /timed out/);
  assert.match(timed.content[0].text, /captured before timeout ω/);
  if (process.env.SSH_MCP_LIVE_POSIX) {
    const posix = await connections.executeScript(process.env.SSH_MCP_LIVE_POSIX, `printf '%s\\n' 'POSIX ω ığüş'; pwd; exit 3`, { interpreter: 'sh', workingDir: '/tmp', timeout: 20000 });
    assert.equal(posix.code, 3); assert.equal(posix.stdout, 'POSIX ω ığüş\n/tmp\n');
  }
  t.diagnostic('Windows timeout retained partial Unicode stdout; POSIX stdin script and exit-code checks passed');
});
