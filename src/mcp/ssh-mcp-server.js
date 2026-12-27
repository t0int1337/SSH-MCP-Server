import { createHash } from 'crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ExecutionOutputStore } from '../execution/output-store.js';

const AUDIT_META = Symbol('auditMeta');

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function jsonResult(value) {
  return textResult(JSON.stringify(value, null, 2));
}

function withAudit(result, metadata) {
  Object.defineProperty(result, AUDIT_META, { value: metadata });
  return result;
}

function errorResult(error) {
  return {
    content: [{ type: 'text', text: `Error: ${error.message || 'Unexpected error'}` }],
    isError: true,
  };
}

function serverProperty(serverNames) {
  return {
    type: 'string',
    description: serverNames.length
      ? `Configured server name. Available: ${serverNames.join(', ')}`
      : 'Configured server name. No enabled servers are currently configured.',
  };
}

function selectorProperties(server) {
  return {
    server,
    servers: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Explicit configured server names' },
    group: { type: 'string', description: 'Group name, represented by a server profile tag' },
  };
}

function timeoutProperty(defaultValue) {
  return {
    type: 'number',
    description: 'Operation timeout in milliseconds',
    default: defaultValue,
    minimum: 1_000,
    maximum: 3_600_000,
  };
}

function formatExecution(server, result) {
  const lines = [`Server: ${server}`, `Exit Code: ${result.code ?? 'unknown'}`];
  if (result.signal) lines.push(`Signal: ${result.signal}`);
  // Keep the continuation token before the preview: a host may impose its own
  // tool-message limit independently of our byte budget.
  if (result.outputPaged) lines.push(`Output preview only. Read retained output with ssh_read_execution_output: ${JSON.stringify({ outputId: result.outputId, stdoutNextOffset: result.stdoutNextOffset, stderrNextOffset: result.stderrNextOffset, stdoutBytes: result.stdoutBytes, stderrBytes: result.stderrBytes })}`);
  if (result.truncated) lines.push('[Output truncated at the configured capture limit]');
  lines.push('Output:', result.stdout || '');
  if (result.stderr) lines.push('Error Output:', result.stderr);
  return lines.join('\n');
}

function cleanScript(script) {
  const match = String(script).trim().match(/^```[\w-]*\n?([\s\S]*?)\n?```$/);
  return match ? match[1].trim() : String(script);
}

function contentSummary(value) {
  const content = String(value || '');
  return {
    bytes: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}

function auditDetails(name, args) {
  const details = { ...args };
  if ('script' in details) {
    details.script = contentSummary(details.script);
  }
  if ('content' in details) {
    details.content = contentSummary(details.content);
  }
  if (name === 'ssh_terminal_write') {
    details.input = { bytes: Buffer.byteLength(String(args.input || '')) };
  }
  return details;
}

function tool(name, description, properties = {}, required = []) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false,
    },
  };
}

export class SSHMCPServer {
  constructor({ registry, connections, execution, terminals, tunnels, sync, inventory, logs, schedules, jobs, transfers, serverCopy, tracker, audit, version }) {
    this.registry = registry;
    this.connections = connections;
    this.execution = execution;
    this.terminals = terminals;
    this.tunnels = tunnels;
    this.sync = sync;
    this.inventory = inventory;
    this.logs = logs;
    this.schedules = schedules;
    this.jobs = jobs;
    this.transfers = transfers;
    this.serverCopy = serverCopy;
    this.tracker = tracker;
    this.audit = audit || { record() {}, list() { return []; } };
    this.outputs = new ExecutionOutputStore();
    this.server = new Server(
      { name: 'ssh-mcp-server', version },
      { capabilities: { tools: { listChanged: true } } },
    );
    this.#setupToolHandlers();
  }

  #setupToolHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      const profiles = await this.registry.listPublic();
      const server = serverProperty(profiles.map((profile) => profile.name));
      const selector = selectorProperties(server);
      const executionProperties = {
        ...selector,
        command: { type: 'string', description: 'Command to execute; mutually exclusive with script' },
        script: { type: 'string', description: 'Script source; mutually exclusive with command' },
        interpreter: { type: 'string', description: 'Defaults to PowerShell on Windows, bash on POSIX hosts' },
        workingDir: { type: 'string' },
        timeout: { ...timeoutProperty(), description: 'Overrides profile commandTimeout (default 120000 ms)' },
        concurrency: { type: 'number', minimum: 1, maximum: 32, default: 4 },
      };
      const jobId = { type: 'string', description: 'Job ID returned by ssh_job_start' };
      const compression = { type: 'string', enum: ['auto', 'on', 'off'], default: 'auto', description: 'auto compresses only when the link is slow and the content is compressible' };
      const background = { type: 'boolean', default: false, description: 'Return a transferId immediately; follow it with ssh_transfer_status' };
      const transferTimeout = { ...timeoutProperty(), description: 'Optional overall limit in milliseconds. By default a large transfer runs as long as it makes progress' };
      return {
        tools: [
          tool('ssh_list_servers', 'List configured SSH servers without exposing connection details.'),
          tool('ssh_list_groups', 'List profile-tag groups and their enabled server members.'),
          tool('ssh_connect', 'Open or reuse a connection to a configured server.', { server }, ['server']),
          tool('ssh_execute', 'Execute a command on one configured server.', {
            server,
            command: { type: 'string' },
            timeout: { ...timeoutProperty(), description: 'Overrides profile commandTimeout (default 120000 ms)' },
          }, ['server', 'command']),
          tool('ssh_execute_script', 'Run a script using the requested interpreter (PowerShell by default on Windows, bash on POSIX).', {
            server,
            script: { type: 'string' },
            interpreter: { type: 'string', description: 'Defaults to PowerShell on Windows, bash on POSIX hosts' },
            workingDir: { type: 'string' },
            timeout: { ...timeoutProperty(), description: 'Overrides profile commandTimeout (default 120000 ms)' },
          }, ['server', 'script']),
          tool('ssh_upload_and_execute', 'Compatibility alias for ssh_execute_script.', {
            server,
            script: { type: 'string' },
            interpreter: { type: 'string', description: 'Defaults to PowerShell on Windows, bash on POSIX hosts' },
            workingDir: { type: 'string' },
            timeout: { ...timeoutProperty(), description: 'Overrides profile commandTimeout (default 120000 ms)' },
          }, ['server', 'script']),
          tool('ssh_read_execution_output', 'Read a UTF-8-safe page of retained command output. Output is kept for up to 30 minutes within a 64 MiB cache.', {
            outputId: { type: 'string' },
            stream: { type: 'string', enum: ['stdout', 'stderr'], default: 'stdout' },
            offset: { type: 'number', minimum: 0, default: 0 },
            maxBytes: { type: 'number', minimum: 4, maximum: 65_536, default: 8192 },
          }, ['outputId']),
          tool('ssh_job_start', 'Start a script as a background job and return its jobId immediately. The job keeps running on the server when SSH disconnects or this MCP server stops. Use this for builds and anything longer than a few minutes, then ssh_job_wait.', {
            server,
            script: { type: 'string' },
            interpreter: { type: 'string', description: 'Defaults to PowerShell on Windows, bash on POSIX hosts' },
            workingDir: { type: 'string' },
            name: { type: 'string', description: 'Optional label shown in ssh_job_list' },
          }, ['server', 'script']),
          tool('ssh_job_status', 'Read the state, exit code, and last log lines of a background job. logPath can be paged with ssh_read_file.', {
            jobId, tailLines: { type: 'number', minimum: 0, maximum: 500, default: 20 },
          }, ['jobId']),
          tool('ssh_job_wait', 'Block until a job finishes or a log line matches, instead of polling ssh_job_status. reason is finished, matched, or timeout; after a timeout the job is still running and you can wait again.', {
            jobId,
            pattern: { type: 'string', description: 'Regular expression tested against each log line, including lines written before this call' },
            offset: { type: 'number', minimum: 0, default: 0, description: 'Log byte offset to match from; pass nextOffset of an earlier wait to find the next match' },
            timeout: { ...timeoutProperty(600_000), description: 'Longest time to wait in milliseconds. Keep it below the tool-call limit of the MCP client' },
            tailLines: { type: 'number', minimum: 0, maximum: 500, default: 20 },
          }, ['jobId']),
          tool('ssh_job_cancel', 'Stop a background job together with all of its child processes.', { jobId }, ['jobId']),
          tool('ssh_job_list', 'List background jobs, newest first, with their current state.', {
            server, limit: { type: 'number', minimum: 1, maximum: 200, default: 20 },
          }),
          tool('ssh_execute_many', 'Execute one command or script across explicit servers or a tag group and wait for all results.', executionProperties),
          tool('ssh_tunnel_open', 'Open a managed local, remote, or dynamic SOCKS5 SSH tunnel.', {
            server,
            type: { type: 'string', enum: ['local', 'remote', 'dynamic'], default: 'local' },
            bindHost: { type: 'string', default: '127.0.0.1' },
            bindPort: { type: 'number', minimum: 0, maximum: 65_535, default: 0 },
            destinationHost: { type: 'string' },
            destinationPort: { type: 'number', minimum: 1, maximum: 65_535 },
          }, ['server']),
          tool('ssh_tunnel_list', 'List active managed SSH tunnels.'),
          tool('ssh_tunnel_close', 'Close a managed SSH tunnel.', { tunnelId: { type: 'string' } }, ['tunnelId']),
          tool('ssh_upload_file', 'Upload a local file with parallel requests, automatic reconnect and resume, and a SHA-256 check.', {
            server,
            localPath: { type: 'string' },
            remotePath: { type: 'string' },
            createDirs: { type: 'boolean', default: true },
            compress: compression,
            resume: { type: 'boolean', default: true, description: 'Continue a partial transfer left by an earlier interrupted call' },
            verify: { type: 'boolean', default: true, description: 'Compare SHA-256 on both sides' },
            background,
            timeout: transferTimeout,
          }, ['server', 'localPath', 'remotePath']),
          tool('ssh_download_file', 'Download a remote file with parallel requests, automatic reconnect and resume, and a SHA-256 check.', {
            server,
            remotePath: { type: 'string' },
            localPath: { type: 'string' },
            createDirs: { type: 'boolean', default: true },
            compress: compression,
            resume: { type: 'boolean', default: true, description: 'Continue a partial transfer left by an earlier interrupted call' },
            verify: { type: 'boolean', default: true, description: 'Compare SHA-256 on both sides' },
            background,
            timeout: transferTimeout,
          }, ['server', 'remotePath', 'localPath']),
          tool('ssh_copy', 'Copy a file or directory directly from one server to another; the data does not pass through this computer. Resumes after interruptions and verifies SHA-256. A temporary restricted SSH key is authorized for the copy and removed afterwards. Directories are merged into the destination and temporarily need space for an archive on both servers.', {
            from: { ...server, description: `Source server. ${server.description}` },
            to: { ...server, description: `Destination server. ${server.description}` },
            path: { type: 'string', description: 'Absolute source file or directory' },
            toPath: { type: 'string', description: 'Full destination path including the file name; defaults to path' },
            compress: { type: 'boolean', default: false, description: 'Compress on the wire; only useful on links slower than about 50 MB/s' },
            background,
            timeout: transferTimeout,
          }, ['from', 'to', 'path']),
          tool('ssh_transfer_status', 'Show progress, speed, and result of one transfer, or of all recent uploads, downloads, and copies.', {
            transferId: { type: 'string' },
            waitMs: { type: 'number', minimum: 0, maximum: 3_600_000, default: 0, description: 'Wait up to this long for the transfer to finish' },
          }),
          tool('ssh_transfer_cancel', 'Cancel a running transfer. Partial data of a large file is kept so the same call can resume it.', { transferId: { type: 'string' } }, ['transferId']),
          tool('ssh_list_files', 'List a remote directory.', {
            server,
            remotePath: { type: 'string', default: '.' },
            detailed: { type: 'boolean', default: false },
            timeout: timeoutProperty(30_000),
          }, ['server']),
          tool('ssh_stat', 'Read metadata for a remote filesystem path.', {
            server,
            remotePath: { type: 'string' },
            timeout: timeoutProperty(30_000),
          }, ['server', 'remotePath']),
          tool('ssh_read_file', 'Read a bounded range of a remote file as UTF-8 or base64.', {
            server,
            remotePath: { type: 'string' },
            offset: { type: 'number', minimum: 0, default: 0 },
            maxBytes: { type: 'number', minimum: 1, maximum: 20 * 1024 * 1024, default: 1024 * 1024 },
            encoding: { type: 'string', enum: ['utf8', 'base64'], default: 'utf8' },
            timeout: timeoutProperty(30_000),
          }, ['server', 'remotePath']),
          tool('ssh_write_file', 'Write UTF-8 or base64 content to a remote file.', {
            server,
            remotePath: { type: 'string' },
            content: { type: 'string' },
            encoding: { type: 'string', enum: ['utf8', 'base64'], default: 'utf8' },
            createDirs: { type: 'boolean', default: true },
            atomic: { type: 'boolean', default: true },
            timeout: timeoutProperty(60_000),
          }, ['server', 'remotePath', 'content']),
          tool('ssh_mkdir', 'Create a remote directory.', {
            server,
            remotePath: { type: 'string' },
            recursive: { type: 'boolean', default: true },
            timeout: timeoutProperty(30_000),
          }, ['server', 'remotePath']),
          tool('ssh_rename', 'Rename or move a remote path.', {
            server,
            sourcePath: { type: 'string' },
            destinationPath: { type: 'string' },
            createDirs: { type: 'boolean', default: false },
            timeout: timeoutProperty(30_000),
          }, ['server', 'sourcePath', 'destinationPath']),
          tool('ssh_remove', 'Remove a remote file, symlink, or directory.', {
            server,
            remotePath: { type: 'string' },
            recursive: { type: 'boolean', default: false },
            timeout: timeoutProperty(60_000),
          }, ['server', 'remotePath']),
          tool('ssh_sync_push', 'Incrementally synchronize a local directory to a remote directory.', {
            server, localPath: { type: 'string' }, remotePath: { type: 'string' },
            exclude: { type: 'array', items: { type: 'string' }, default: [] },
            delete: { type: 'boolean', default: false }, dryRun: { type: 'boolean', default: false },
            timeout: timeoutProperty(300_000),
          }, ['server', 'localPath', 'remotePath']),
          tool('ssh_sync_pull', 'Incrementally synchronize a remote directory to a local directory.', {
            server, remotePath: { type: 'string' }, localPath: { type: 'string' },
            exclude: { type: 'array', items: { type: 'string' }, default: [] },
            delete: { type: 'boolean', default: false }, dryRun: { type: 'boolean', default: false },
            timeout: timeoutProperty(300_000),
          }, ['server', 'remotePath', 'localPath']),
          tool('ssh_inventory_collect', 'Collect and persist system facts from one or more servers: OS, hardware, CPU, memory, disks, GPUs, network, listening ports, installed runtimes, and internet speed. Returns full facts for one server and summaries for several.', {
            ...selector, concurrency: { type: 'number', minimum: 1, maximum: 16, default: 4 },
            speedTest: { type: 'boolean', description: 'true measures internet speed now, false skips it. By default it is measured when the last result is older than 7 days. A test usually transfers up to 150 MB.' },
          }),
          tool('ssh_inventory_get', 'Read all persisted facts for one server.', { server }, ['server']),
          tool('ssh_inventory_list', 'List a short hardware, usage, and internet-speed summary of every inventoried server.'),
          tool('ssh_terminal_open', 'Open a live PTY terminal for interactive terminal applications.', {
            server,
            term: { type: 'string', default: 'xterm-256color' },
            cols: { type: 'number', minimum: 20, maximum: 500, default: 120 },
            rows: { type: 'number', minimum: 5, maximum: 200, default: 30 },
            workingDir: { type: 'string' },
            command: { type: 'string', description: 'Optional command to start immediately' },
            persistent: { type: 'boolean', default: false, description: 'Attach to a remote tmux session that survives MCP reconnects' },
            sessionName: { type: 'string', description: 'tmux session name when persistent is true' },
          }, ['server']),
          tool('ssh_terminal_write', 'Write text and named keys to a live PTY terminal.', {
            terminalId: { type: 'string' },
            input: { type: 'string', default: '' },
            keys: { type: 'array', items: { type: 'string' }, default: [] },
          }, ['terminalId']),
          tool('ssh_terminal_read', 'Read incremental PTY output using a byte offset, optionally waiting for new output.', {
            terminalId: { type: 'string' },
            offset: { type: 'number', minimum: 0 },
            maxBytes: { type: 'number', minimum: 1, maximum: 1024 * 1024, default: 65_536 },
            waitMs: { type: 'number', minimum: 0, maximum: 30_000, default: 0 },
          }, ['terminalId']),
          tool('ssh_terminal_screen', 'Render the current full-screen terminal/TUI state as plain text rows.', {
            terminalId: { type: 'string' },
          }, ['terminalId']),
          tool('ssh_terminal_resize', 'Resize a live PTY terminal.', {
            terminalId: { type: 'string' },
            cols: { type: 'number', minimum: 20, maximum: 500 },
            rows: { type: 'number', minimum: 5, maximum: 200 },
            width: { type: 'number', minimum: 0, maximum: 10_000, default: 0 },
            height: { type: 'number', minimum: 0, maximum: 10_000, default: 0 },
          }, ['terminalId', 'cols', 'rows']),
          tool('ssh_terminal_close', 'Close a live PTY terminal.', { terminalId: { type: 'string' } }, ['terminalId']),
          tool('ssh_terminal_list', 'List PTY terminal sessions.'),
          tool('ssh_terminal_persistent_list', 'List remote tmux-backed persistent terminal sessions.', { server }, ['server']),
          tool('ssh_terminal_persistent_kill', 'Terminate a remote tmux-backed persistent terminal session.', {
            server, sessionName: { type: 'string' },
          }, ['server', 'sessionName']),
          tool('ssh_log_stream_open', 'Open a bounded live log stream from a file, systemd journal, Docker, or command.', {
            server,
            source: { type: 'string', enum: ['file', 'journal', 'docker', 'command'], default: 'file' },
            target: { type: 'string' }, command: { type: 'string' },
            lines: { type: 'number', minimum: 0, maximum: 100_000, default: 100 },
            maxBytes: { type: 'number', minimum: 65_536, maximum: 20 * 1024 * 1024 },
          }, ['server']),
          tool('ssh_log_stream_read', 'Read incremental output from a live log stream.', {
            streamId: { type: 'string' }, offset: { type: 'number', minimum: 0 },
            maxBytes: { type: 'number', minimum: 1, maximum: 1024 * 1024, default: 65_536 },
            waitMs: { type: 'number', minimum: 0, maximum: 30_000, default: 0 },
          }, ['streamId']),
          tool('ssh_log_stream_list', 'List live log streams.'),
          tool('ssh_log_stream_close', 'Close a live log stream.', { streamId: { type: 'string' } }, ['streamId']),
          tool('ssh_schedule_create', 'Create a persisted one-time, interval, or five-field UTC cron schedule.', {
            ...executionProperties,
            name: { type: 'string' }, enabled: { type: 'boolean', default: true },
            scheduleType: { type: 'string', enum: ['at', 'interval', 'cron'] },
            scheduleValue: { type: 'string', description: 'ISO timestamp, interval milliseconds, or five-field UTC cron expression' },
          }, ['scheduleType', 'scheduleValue']),
          tool('ssh_schedule_list', 'List persisted schedules.'),
          tool('ssh_schedule_get', 'Read a schedule and recent run history.', { scheduleId: { type: 'string' } }, ['scheduleId']),
          tool('ssh_schedule_enable', 'Enable or disable a schedule.', {
            scheduleId: { type: 'string' }, enabled: { type: 'boolean' },
          }, ['scheduleId', 'enabled']),
          tool('ssh_schedule_run', 'Run a schedule immediately without changing its next planned run.', { scheduleId: { type: 'string' } }, ['scheduleId']),
          tool('ssh_schedule_runs', 'List schedule execution history.', {
            scheduleId: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 500, default: 50 },
          }, ['scheduleId']),
          tool('ssh_schedule_remove', 'Remove a schedule and its run history.', { scheduleId: { type: 'string' } }, ['scheduleId']),
          tool('ssh_disconnect', 'Close the pooled connection for a configured server.', { server }, ['server']),
          tool('ssh_list_connections', 'List active SSH connections.'),
          tool('ssh_audit_list', 'Query the SQLite-backed operation audit log.', {
            limit: { type: 'number', minimum: 1, maximum: 1_000, default: 100 },
            tool: { type: 'string' },
            server: { type: 'string' },
            status: { type: 'string' },
            since: { type: 'string', description: 'ISO-8601 lower time bound' },
          }),
        ],
      };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args = {} } = request.params;
      const started = Date.now();
      try {
        const token = request.params._meta?.progressToken;
        let progress = 0;
        let lastProgress = 0;
        const onOutput = token === undefined ? undefined : ({ stream, data }) => {
          progress += Buffer.byteLength(data);
          if (Date.now() - lastProgress < 500) return;
          lastProgress = Date.now();
          extra.sendNotification({ method: 'notifications/progress', params: {
            progressToken: token, progress, message: `${stream}: ${data.slice(-1200)}`,
          } }).catch(() => {});
        };
        let lastReport = 0;
        const onProgress = token === undefined ? undefined : (update) => {
          if (Date.now() - lastReport < 1_000) return;
          lastReport = Date.now();
          extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, ...update } }).catch(() => {});
        };
        const result = await this.#callTool(name, args, { onOutput, onProgress, signal: extra.signal });
        if (name !== 'ssh_audit_list') {
          this.audit.record({
            tool: name,
            server: args.server,
            servers: args.servers || (args.from && [args.from, args.to]),
            status: 'success',
            durationMs: Date.now() - started,
            jobId: args.jobId || result[AUDIT_META]?.jobId,
            terminalId: args.terminalId || result[AUDIT_META]?.terminalId,
            details: { ...auditDetails(name, args), ...(result[AUDIT_META] || {}) },
          });
        }
        return result;
      } catch (error) {
        this.audit.record({
          tool: name,
          server: args.server,
          servers: args.servers || (args.from && [args.from, args.to]),
          status: 'error',
          durationMs: Date.now() - started,
          jobId: args.jobId,
          terminalId: args.terminalId,
          details: { ...auditDetails(name, args), error: error.message },
        });
        if (error.execution) {
          const presented = this.outputs.present(args.server, error.execution);
          return { ...textResult(`Error: ${error.message}\n${formatExecution(args.server, presented)}`), isError: true };
        }
        return errorResult(error);
      }
    });
  }

  /** Transfers survive a client that only lost patience: cancelling keeps the partial file. */
  async #transfer(details, args, { signal, onProgress }, run) {
    const { id, promise } = this.tracker.start(details, (tracker) => run({ signal: tracker.signal, tracker }), args.background ? {} : { signal, onProgress });
    if (args.background) return jsonResult({ transferId: id, status: 'running', next: 'Call ssh_transfer_status with this transferId and waitMs' });
    return jsonResult({ transferId: id, status: 'completed', ...details, ...await promise });
  }

  async #callTool(name, args, { onOutput, onProgress, signal }) {
    switch (name) {
      case 'ssh_list_servers': return this.#listServers();
      case 'ssh_list_groups': return jsonResult(await this.execution.listGroups());
      case 'ssh_connect':
        await this.connections.connect(args.server);
        return textResult(`Connected to "${args.server}"`);
      case 'ssh_execute': {
        const execution = await this.connections.execute(args.server, args.command, { timeout: args.timeout, onOutput });
        return withAudit(textResult(formatExecution(args.server, this.outputs.present(args.server, execution))), {
          exitCode: execution.code,
          signal: execution.signal || undefined,
          truncated: execution.truncated,
          stdoutBytes: Buffer.byteLength(execution.stdout || ''),
          stderrBytes: Buffer.byteLength(execution.stderr || ''),
        });
      }
      case 'ssh_execute_script':
      case 'ssh_upload_and_execute': {
        const execution = await this.connections.executeScript(args.server, cleanScript(args.script), {
          interpreter: args.interpreter,
          workingDir: args.workingDir,
          timeout: args.timeout,
          onOutput,
        });
        return withAudit(textResult(formatExecution(args.server, this.outputs.present(args.server, execution))), {
          exitCode: execution.code,
          signal: execution.signal || undefined,
          truncated: execution.truncated,
          stdoutBytes: Buffer.byteLength(execution.stdout || ''),
          stderrBytes: Buffer.byteLength(execution.stderr || ''),
        });
      }
      case 'ssh_job_start': {
        const job = await this.jobs.start(args.server, { ...args, script: cleanScript(args.script) });
        return withAudit(jsonResult(job), { jobId: job.jobId });
      }
      case 'ssh_job_status': return jsonResult(await this.jobs.status(args.jobId, args));
      case 'ssh_job_wait': return jsonResult(await this.jobs.wait(args.jobId, { ...args, signal, onProgress }));
      case 'ssh_job_cancel': return jsonResult(await this.jobs.cancel(args.jobId));
      case 'ssh_job_list': return jsonResult(await this.jobs.list(args));
      case 'ssh_execute_many': {
        const execution = await this.execution.executeMany({ ...args, script: args.script && cleanScript(args.script) });
        execution.results = execution.results.map((result) => this.outputs.present(result.server, result, Math.max(1024, Math.floor(16_384 / execution.results.length))));
        return withAudit(jsonResult(execution), {
          targets: execution.targets,
          failures: execution.results.filter((result) => result.status !== 'completed').length,
        });
      }
      case 'ssh_read_execution_output': return jsonResult(this.outputs.read(args.outputId, args));
      case 'ssh_tunnel_open': return jsonResult(await this.tunnels.open(args.server, args));
      case 'ssh_tunnel_list': return jsonResult(this.tunnels.list());
      case 'ssh_tunnel_close': return jsonResult(await this.tunnels.closeTunnel(args.tunnelId));
      case 'ssh_upload_file':
        return this.#transfer({ kind: 'upload', server: args.server, localPath: args.localPath, remotePath: args.remotePath }, args, { signal, onProgress },
          (control) => this.transfers.upload(args.server, args.localPath, args.remotePath, { verify: true, ...args, ...control }));
      case 'ssh_download_file':
        return this.#transfer({ kind: 'download', server: args.server, remotePath: args.remotePath, localPath: args.localPath }, args, { signal, onProgress },
          (control) => this.transfers.download(args.server, args.remotePath, args.localPath, { verify: true, ...args, ...control }));
      case 'ssh_copy':
        return this.#transfer({ kind: 'copy', from: args.from, to: args.to, path: args.path }, args, { signal, onProgress },
          (control) => this.serverCopy.copy({ ...args, ...control }));
      case 'ssh_transfer_status': return jsonResult(await this.tracker.status(args.transferId, args.waitMs));
      case 'ssh_transfer_cancel': return jsonResult(await this.tracker.cancel(args.transferId));
      case 'ssh_list_files': return this.#listFiles(args);
      case 'ssh_stat': return jsonResult(await this.connections.statFile(args.server, args.remotePath, args));
      case 'ssh_read_file': return jsonResult(await this.connections.readFile(args.server, args.remotePath, args));
      case 'ssh_write_file': return jsonResult(await this.connections.writeFile(args.server, args.remotePath, args.content, args));
      case 'ssh_mkdir':
        await this.connections.makeDirectory(args.server, args.remotePath, args);
        return textResult(`Created ${args.remotePath} on "${args.server}"`);
      case 'ssh_rename':
        await this.connections.renamePath(args.server, args.sourcePath, args.destinationPath, args);
        return textResult(`Renamed ${args.sourcePath} to ${args.destinationPath} on "${args.server}"`);
      case 'ssh_remove':
        await this.connections.removePath(args.server, args.remotePath, args);
        return textResult(`Removed ${args.remotePath} from "${args.server}"`);
      case 'ssh_sync_push': return jsonResult(await this.sync.push(args.server, args.localPath, args.remotePath, args));
      case 'ssh_sync_pull': return jsonResult(await this.sync.pull(args.server, args.remotePath, args.localPath, args));
      case 'ssh_inventory_collect': return jsonResult(await this.inventory.collectMany(args));
      case 'ssh_inventory_get': return jsonResult(this.inventory.get(args.server));
      case 'ssh_inventory_list': return jsonResult(this.inventory.listSummaries());
      case 'ssh_terminal_open': return jsonResult(await this.terminals.open(args.server, args));
      case 'ssh_terminal_write': return jsonResult(this.terminals.write(args.terminalId, args));
      case 'ssh_terminal_read': return jsonResult(await this.terminals.read(args.terminalId, args));
      case 'ssh_terminal_screen': return jsonResult(await this.terminals.screen(args.terminalId));
      case 'ssh_terminal_resize': return jsonResult(this.terminals.resize(args.terminalId, args));
      case 'ssh_terminal_close': return jsonResult(this.terminals.closeTerminal(args.terminalId));
      case 'ssh_terminal_list': return jsonResult(this.terminals.list());
      case 'ssh_terminal_persistent_list': return jsonResult(await this.terminals.listPersistent(args.server));
      case 'ssh_terminal_persistent_kill': return jsonResult(await this.terminals.killPersistent(args.server, args.sessionName));
      case 'ssh_log_stream_open': return jsonResult(await this.logs.open(args.server, args));
      case 'ssh_log_stream_read': return jsonResult(await this.logs.read(args.streamId, args));
      case 'ssh_log_stream_list': return jsonResult(this.logs.list());
      case 'ssh_log_stream_close': return jsonResult(this.logs.closeStream(args.streamId));
      case 'ssh_schedule_create': return jsonResult(await this.schedules.create({ ...args, script: args.script && cleanScript(args.script) }));
      case 'ssh_schedule_list': return jsonResult(this.schedules.list());
      case 'ssh_schedule_get': return jsonResult(this.schedules.get(args.scheduleId));
      case 'ssh_schedule_enable': return jsonResult(this.schedules.setEnabled(args.scheduleId, args.enabled));
      case 'ssh_schedule_run': return jsonResult(await this.schedules.runNow(args.scheduleId));
      case 'ssh_schedule_runs': return jsonResult(this.schedules.runs(args.scheduleId, args.limit));
      case 'ssh_schedule_remove': return jsonResult(this.schedules.remove(args.scheduleId));
      case 'ssh_disconnect':
        return textResult(this.connections.disconnect(args.server)
          ? `Disconnected from "${args.server}"`
          : `No active connection for "${args.server}"`);
      case 'ssh_list_connections': {
        const active = this.connections.listActive();
        return textResult(active.length ? `Active connections: ${active.join(', ')}` : 'No active connections');
      }
      case 'ssh_audit_list': return jsonResult(this.audit.list(args));
      default: throw new Error(`Unknown tool: ${name}`);
    }
  }

  async #listServers() {
    const profiles = await this.registry.listPublic();
    if (!profiles.length) return textResult('No enabled SSH servers are configured. Open the SSH MCP Server GUI to add one.');
    const active = new Set(this.connections.listActive());
    return jsonResult(profiles.map((profile) => ({
      name: profile.name,
      description: profile.description || undefined,
      tags: profile.tags.length ? profile.tags : undefined,
      jumpHost: profile.jumpHost,
      connected: active.has(profile.name),
    })));
  }

  async #listFiles(args) {
    const remotePath = args.remotePath || '.';
    const list = await this.connections.listFiles(args.server, remotePath, { timeout: args.timeout });
    const entries = list.map((item) => ({
      name: item.filename,
      type: item.attrs.isDirectory() ? 'directory' : item.attrs.isSymbolicLink() ? 'symlink' : 'file',
      ...(args.detailed ? {
        mode: item.attrs.mode ? (item.attrs.mode & 0o777).toString(8).padStart(3, '0') : null,
        size: item.attrs.size,
        modified: item.attrs.mtime ? new Date(item.attrs.mtime * 1000).toISOString() : null,
      } : {}),
    }));
    return jsonResult({ server: args.server, path: remotePath, entries });
  }

  async run() {
    await this.server.connect(new StdioServerTransport());
    console.error('SSH MCP Server running on stdio');
  }
}
