#!/usr/bin/env node

import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { startGuiServer } from './src/gui/gui-server.js';
import { AuditStore } from './src/audit/audit-store.js';
import { ExecutionManager } from './src/execution/execution-manager.js';
import { JobManager } from './src/jobs/job-manager.js';
import { InventoryManager } from './src/inventory/inventory-manager.js';
import { LogStreamManager } from './src/logs/log-stream-manager.js';
import { SSHMCPServer } from './src/mcp/ssh-mcp-server.js';
import { ServerRegistry } from './src/registry/server-registry.js';
import { ScheduleManager } from './src/schedules/schedule-manager.js';
import { ConnectionManager } from './src/ssh/connection-manager.js';
import { SyncManager } from './src/sync/sync-manager.js';
import { TerminalManager } from './src/terminal/terminal-manager.js';
import { ServerCopy } from './src/transfer/server-copy.js';
import { TransferManager } from './src/transfer/transfer-manager.js';
import { TransferTracker } from './src/transfer/transfer-tracker.js';
import { TunnelManager } from './src/tunnels/tunnel-manager.js';

const packageRoot = fileURLToPath(new URL('.', import.meta.url));
const packageJson = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8'));

function installClaudeConfiguration() {
  const isWindows = process.platform === 'win32';
  const shell = isWindows;
  // A shell splits an unquoted path at its spaces.
  const entryPoint = resolve(packageRoot, 'index.js');
  const quotedEntryPoint = shell ? `"${entryPoint}"` : entryPoint;

  try {
    execFileSync('claude', ['mcp', 'remove', 'ssh-mcp-server'], { stdio: 'pipe', shell });
    console.log('Removed existing SSH MCP Server configuration.');
  } catch {
    // The server may not be configured yet.
  }

  const args = ['mcp', 'add', 'ssh-mcp-server', '--', 'node', quotedEntryPoint];

  console.log(`Detected platform: ${process.platform}`);
  console.log(`Running: claude ${args.join(' ')}`);
  try {
    execFileSync('claude', args, { stdio: 'inherit', shell });
    console.log('\nSSH MCP Server has been added to Claude CLI.');
    console.log('Run "npm run gui" to configure servers, then restart Claude CLI.');
  } catch (error) {
    console.error(`\nFailed to add MCP server: ${error.message}`);
    process.exitCode = 1;
  }
}

function readNumberArgument(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = Number(process.argv[index + 1]);
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new Error(`${name} must be an integer between 0 and 65535`);
  }
  return value;
}

async function main() {
  if (process.argv.includes('--install')) {
    installClaudeConfiguration();
    return;
  }

  const registry = new ServerRegistry();
  await registry.initialize();
  const connections = new ConnectionManager(registry);

  if (process.argv.includes('--gui')) {
    const store = new AuditStore({ dataDir: registry.dataDir });
    await store.initialize();
    const inventory = new InventoryManager({ connections, store, registry });
    const { server } = await startGuiServer({
      registry,
      connections,
      inventory,
      port: readNumberArgument('--port', 0),
      launchBrowser: !process.argv.includes('--no-open'),
    });
    server.on('close', () => store.close());
    const shutdownGui = () => {
      inventory.close();
      connections.close();
      server.close();
    };
    process.once('SIGINT', shutdownGui);
    process.once('SIGTERM', shutdownGui);
    return;
  }

  const audit = new AuditStore({ dataDir: registry.dataDir });
  await audit.initialize();
  const execution = new ExecutionManager({ registry, connections });
  const terminals = new TerminalManager({ connections, audit });
  const tunnels = new TunnelManager({ connections });
  const transfers = new TransferManager({ connections });
  const serverCopy = new ServerCopy({ connections, transfers });
  const tracker = new TransferTracker();
  const jobs = new JobManager({ connections, store: audit });
  const sync = new SyncManager({ connections, transfers });
  const inventory = new InventoryManager({ connections, store: audit, execution, registry });
  const logs = new LogStreamManager({ connections, audit });
  const schedules = new ScheduleManager({ execution, store: audit, audit });

  const shutdown = () => {
    terminals.close();
    logs.close();
    schedules.close();
    void tunnels.close();
    tracker.close();
    inventory.close();
    connections.close();
    audit.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  const mcp = new SSHMCPServer({
    registry,
    connections,
    execution,
    terminals,
    tunnels,
    sync,
    inventory,
    logs,
    schedules,
    jobs,
    transfers,
    serverCopy,
    tracker,
    audit,
    version: packageJson.version,
  });
  await mcp.run();
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
