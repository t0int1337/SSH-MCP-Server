# SSH MCP Server

> Based on [zibdie/SSH-MCP-Server](https://github.com/zibdie/SSH-MCP-Server) by **Nour Zibdie**, used under the MIT License. This version continues from v1.0.10 and is maintained separately, so please report problems with it here and not to the original author. The npm package `@zibdie/ssh-mcp-server` is the original project, not this one.

A cross-platform Model Context Protocol server for managing SSH systems by configured name. Server addresses, usernames, passwords, key paths, and passphrases stay behind the MCP boundary.

## What changed from the original

In the original, credentials are passed through the tool calls. This version works with saved server profiles and adds infrastructure workflows around them.

- Background jobs run detached on the server and survive SSH disconnects and MCP restarts.
- Files and directories can be copied directly between two servers.
- Large transfers reconnect, resume, report progress, and are verified with SHA-256.
- Agents discover enabled profiles with `ssh_list_servers`.
- Every SSH tool accepts a `server` name instead of host credentials or a connection ID.
- Connections open automatically, are pooled, and close after an idle timeout.
- A localhost GUI manages profiles and tests host keys.
- Passwords and key passphrases are encrypted at rest.
- SSH host keys are pinned before MCP access is allowed.
- Profile tags act as executable server groups for multi-server commands.
- Profiles can route through another named profile as a jump host.
- Managed local, remote, and dynamic SOCKS5 tunnels expose explicit lifecycle tools.
- Directory sync transfers only changed files and supports preview, exclusions, and optional deletion.
- Normalized host inventory is collected and persisted in SQLite.
- Interactive PTY sessions can attach to tmux sessions that survive MCP reconnects.
- Bounded log streams support files, journald, Docker, and custom commands.
- One-time, interval, and five-field UTC cron schedules are persisted with run history.
- Operations are recorded in a local SQLite audit database.

## Requirements

- Node.js 22 or newer
- An SSH server that supports password, private-key, or SSH-agent authentication
- `SSH_AUTH_SOCK` when using SSH-agent profiles

## Install

```bash
git clone https://github.com/t0int1337/SSH-MCP-Server.git
cd SSH-MCP-Server
npm install
```

Add it to Claude CLI:

```bash
node index.js --install
```

Or configure any MCP client with the full path to `index.js`. On Windows, write the path with forward slashes or doubled backslashes:

```json
{
  "mcpServers": {
    "ssh-mcp-server": {
      "command": "node",
      "args": ["/path/to/SSH-MCP-Server/index.js"]
    }
  }
}
```

## Configure servers

Launch the local profile manager:

```bash
npm run gui
```

The GUI binds to a random port on `127.0.0.1`, opens a browser, and authenticates API calls with a random session token. It is separate from the stdio MCP process.

Create a profile with a lowercase name such as `production`, choose its authentication method, save it, and select **Save and test**. The test records the SSH host-key fingerprint. MCP connections are rejected until this trust step succeeds. To reach a private host through a bastion, set **Jump host profile** to another trusted profile name. Chained jump hosts are supported; cycles are rejected.

GUI options:

```bash
node index.js --gui --port 7345
node index.js --gui --no-open
```

## Agent workflow

The agent first sees only the safe server catalog:

```json
ssh_list_servers {}
```

It can then operate by name:

```json
ssh_execute {
  "server": "production",
  "command": "uptime"
}
```

Example prompts:

```text
List the SSH servers available to you.
Check disk usage on production.
Deploy this script to staging and show me the output.
Download /var/log/myapp/error.log from production.
```

The agent never supplies or receives a server address, username, password, private-key path, or passphrase through MCP.

## MCP tools

| Tool | Purpose |
| --- | --- |
| `ssh_list_servers` | List enabled profiles by name, description, tags, and connection state |
| `ssh_connect` | Pre-open or reuse a connection by server name |
| `ssh_execute` | Execute a command; connects automatically |
| `ssh_execute_script` | Run a script with the host-appropriate interpreter; Windows scripts use a temporary file |
| `ssh_upload_and_execute` | Compatibility alias for `ssh_execute_script` |
| `ssh_read_execution_output` | Read UTF-8-safe pages of retained large command output |
| `ssh_job_start` | Start a script as a background job and return its `jobId` immediately |
| `ssh_job_status` | Read the state, exit code, and last log lines of a job |
| `ssh_job_wait` | Block until a job ends or a log line matches a pattern |
| `ssh_job_cancel` | Stop a job and all of its child processes |
| `ssh_job_list` | List jobs with their current state |
| `ssh_execute_many` | Run a command or script across named servers or a tag group |
| `ssh_list_groups` | List tag groups and their enabled members |
| `ssh_tunnel_open` | Open a local, remote, or dynamic SOCKS5 tunnel |
| `ssh_tunnel_list` | List active tunnels and connection counts |
| `ssh_tunnel_close` | Close a managed tunnel |
| `ssh_upload_file` | Upload with parallel requests, resume, and a SHA-256 check |
| `ssh_download_file` | Download with parallel requests, resume, and a SHA-256 check |
| `ssh_copy` | Copy a file or directory directly between two servers |
| `ssh_transfer_status` | Show progress, speed, and result of transfers |
| `ssh_transfer_cancel` | Cancel a transfer and keep its partial data |
| `ssh_list_files` | List a remote directory |
| `ssh_stat` | Read remote path metadata |
| `ssh_read_file` | Read a bounded remote file range as UTF-8 or base64 |
| `ssh_write_file` | Write a remote file, optionally using an atomic replacement |
| `ssh_mkdir` | Create a remote directory |
| `ssh_rename` | Rename or move a remote path |
| `ssh_remove` | Remove a remote file or directory |
| `ssh_sync_push` | Incrementally synchronize a local directory to a server |
| `ssh_sync_pull` | Incrementally synchronize a remote directory locally |
| `ssh_inventory_collect` | Collect and persist hardware, system, network, and internet-speed facts for a server selector |
| `ssh_inventory_get` | Read all persisted facts for one server |
| `ssh_inventory_list` | List a short summary of every inventoried server |
| `ssh_terminal_open` | Open a live PTY terminal |
| `ssh_terminal_read` | Read incremental PTY output by byte offset |
| `ssh_terminal_screen` | Render the current terminal/TUI screen as plain text rows |
| `ssh_terminal_write` | Send text or named keys to a PTY |
| `ssh_terminal_resize` | Resize a PTY |
| `ssh_terminal_close` | Close a PTY |
| `ssh_terminal_list` | List PTY sessions |
| `ssh_terminal_persistent_list` | List tmux-backed sessions on a server |
| `ssh_terminal_persistent_kill` | Terminate a tmux-backed session |
| `ssh_log_stream_open` | Follow a file, journal unit, container, or command |
| `ssh_log_stream_read` | Read bounded incremental log output |
| `ssh_log_stream_list` | List live log streams |
| `ssh_log_stream_close` | Close a log stream |
| `ssh_schedule_create` | Create a persisted one-time, interval, or UTC cron schedule |
| `ssh_schedule_list` | List schedules |
| `ssh_schedule_get` | Read a schedule and recent runs |
| `ssh_schedule_enable` | Pause or resume a schedule |
| `ssh_schedule_run` | Run a schedule immediately |
| `ssh_schedule_runs` | Read schedule run history |
| `ssh_schedule_remove` | Remove a schedule and its run history |
| `ssh_disconnect` | Close one pooled connection |
| `ssh_list_connections` | List active connections by server name |
| `ssh_audit_list` | Query the SQLite operation audit log |

### Windows hosts, timeouts, and large output

The connection manager detects Windows OpenSSH automatically. Remote filesystem operations accept native `C:\\Users\\Administrator\\AppData\\Local\\Temp\\file.txt`, `C:/...`, and `/C:/...` paths. Drive roots are never passed to `mkdir`. Existing parent directories are checked before creation; `createDirs: false` performs no directory creation. Genuine permission failures remain errors.

On Windows, relative paths and `%TEMP%`, `$env:TEMP`, or `${env:TEMP}` prefixes resolve under the SSH account's remote Temp directory. `~` explicitly selects its profile directory. POSIX relative path behavior is unchanged. Local upload/download allowlists remain enforced independently of remote path handling.

Windows scripts default to PowerShell and can explicitly select `powershell` or `pwsh`. They are uploaded to a unique Temp file (UTF-8 with BOM for Windows PowerShell 5.1), invoked without POSIX `exec`, and removed after completion. `workingDir` accepts native Windows paths. Script cleanup is best effort if SSH is lost or execution times out. POSIX scripts still default to bash and stream over stdin.

Windows command execution preserves cmd syntax, sets code page 65001, and transports stdout/stderr as UTF-8. The SSH receiver preserves multibyte characters split across packets. PowerShell execution-policy bypass is per-process, not a machine policy change.

`settings.commandTimeout` controls the default for commands, scripts, grouped execution, and schedules. Its default is 120000 ms; an explicit tool `timeout` overrides it. The GUI exposes this setting. Timeout and cancellation errors retain captured stdout/stderr. The default capture limit for new profiles is 8 MiB (configurable up to 20 MiB); existing explicit output limits are preserved.

MCP execution replies preview at most approximately 16 KiB of output. Larger replies include `outputId`, stdout/stderr byte counts, and continuation offsets. Use `ssh_read_execution_output` with that ID and `stream`, `offset`, and `maxBytes` (default 8192) to retrieve the retained output without a single oversized tool response. The cache is limited to 64 MiB and 30 minutes. Capture-limit truncation is reported separately and cannot be recovered from the cache.

For output while a long command is still running, use `ssh_log_stream_open` with `source: "command"`, then page `ssh_log_stream_read`. Windows command streams use the same UTF-8 command envelope. Execution also sends throttled partial-output progress notifications when the MCP client supplies a progress token.

Single-server tools use a required `server` field. Multi-server and job tools accept exactly one of `server`, `servers`, or `group`. `ssh_connect` is optional because commands, scripts, and file operations connect automatically.

## Background jobs

`ssh_job_start` returns a `jobId` as soon as the server has started the process. Follow it with one `ssh_job_wait` call instead of polling:

```json
ssh_job_start { "server": "build", "script": "msbuild App.sln /m", "workingDir": "C:/src/app", "name": "nightly" }
ssh_job_wait { "jobId": "0c1d…", "pattern": "error C\\d+|Build succeeded", "timeout": 1800000 }
```

- `ssh_job_wait` returns `reason`: `finished`, `matched`, or `timeout`. A timeout never affects the job. `pattern` is a regular expression tested per line, including lines written before the call; pass the returned `nextOffset` as `offset` to look for the next match.
- MCP clients limit how long one tool call may take. Keep `timeout` below that limit and wait again when needed.
- Job states are `starting`, `running`, `completed` (exit code 0), `failed`, `cancelled`, and `lost` (killed from outside, or the server rebooted).
- stdout and stderr share one log. `logPath` can be read in pages with `ssh_read_file`.
- On Windows the job is started through WMI, because Windows OpenSSH kills the processes of a session when it disconnects. All processes of a job belong to one Job Object, so `ssh_job_cancel` also stops processes whose parent already exited. Processes started through WMI, a service, or Task Scheduler from inside the script are outside the job.
- On POSIX hosts the job runs in its own session. Cancelling sends `TERM`, then `KILL` after five seconds, to every process that inherited the job's environment.
- Scripts and logs live in `%LOCALAPPDATA%\ssh-mcp\jobs` or `~/.ssh-mcp/jobs`. A later job start removes finished jobs older than 30 days. Jobs require SFTP access.

## Transfers

Files of 8 MiB and more are written to a `.ssh-mcp.part` file and moved into place after verification. A dropped connection is re-established and continued automatically. If the call itself ends early, repeating it resumes the partial file; a changed source file starts over. A transfer runs as long as it makes progress, unless `timeout` sets a limit.

- `compress`: `auto` starts uncompressed and switches to a compressed connection only if the link turns out slower than 6 MB/s and a sample of the file compresses well. `on` and `off` force it. Compression in this process tops out around 10 MB/s, so it slows down fast links.
- `verify`: compares SHA-256 on both sides. On by default for uploads and downloads; directory sync verifies files of 8 MiB and more.
- `background: true` returns a `transferId`. `ssh_transfer_status` shows percent, speed, and remaining time, and can wait with `waitMs`. Background transfers belong to the MCP process and stop with it, but remain resumable.

### Copying between servers

```json
ssh_copy { "from": "build1", "to": "build2", "path": "D:/out/app.zip" }
```

The data flows directly between the servers through OpenSSH `sftp`. `toPath` defaults to the same path. The source pushes to the destination; if it cannot log in there, the destination pulls instead. If neither direction works, the copy fails rather than routing the data through this computer. One of the two servers therefore needs an `sftp` client and a network route to the other's configured address.

For each copy a new Ed25519 key is added to `authorized_keys` of the accepting server. It is limited to SFTP (`restrict,command="internal-sftp"`), expires after 24 hours, and is removed when the copy ends. The host key is checked against the one pinned in the profile. The accepting server needs OpenSSH 7.7 or newer.

Interrupted file copies resume when repeated, and an identical destination file is skipped. A directory is packed into a temporary archive next to the source, copied, and merged into the destination, so both servers need free space for that archive. An interrupted directory copy starts over.

## Groups and multi-server execution

Profile tags are groups. A profile tagged `production` is automatically included when a tool uses `group: "production"`; there is no separate group configuration to keep in sync.

```json
ssh_execute_many {
  "group": "production",
  "command": "uptime",
  "concurrency": 4
}
```

Use `servers` instead of `group` for an explicit list. Exactly one of `server`, `servers`, or `group` must be supplied. Results are returned separately for every target, and one server failure does not discard other results.

## Tunnels and jump hosts

Profiles may name another profile as their jump host. The connection manager opens a direct-tcpip channel through that trusted profile and keeps the bastion lease alive for the destination connection.

Managed tunnels support local forwarding, SSH remote forwarding, and local SOCKS5 proxies. Use port `0` to let the operating system select a free port:

```json
ssh_tunnel_open {
  "server": "production",
  "type": "local",
  "bindHost": "127.0.0.1",
  "bindPort": 0,
  "destinationHost": "127.0.0.1",
  "destinationPort": 5432
}
```

Tunnel listeners live for the MCP process lifetime and are explicitly closed with `ssh_tunnel_close`.

## Directory synchronization

`ssh_sync_push` and `ssh_sync_pull` recursively compare size and modification time, transfer changed files four at a time, keep their modification times, and return transferred, unchanged, and removed path lists. Use `dryRun: true` before a sync with `delete: true`. Exclusions accept `*`, `?`, and `**` glob patterns.

## Inventory and facts

Each server has one persisted snapshot. Linux and Windows are read by separate collectors and stored in the same shape:

- **System**: OS and kernel or build, hardware model, mainboard, firmware, virtualization, uptime, time zone, pending restart, failed services, running containers.
- **Processor**: model, sockets, cores, threads, clock, cache, usage, load average, temperature, and CPU time taken by the host.
- **Memory**: total, used, swap or page file, and module type and speed when the account may read them.
- **Storage and graphics**: volumes with usage, physical disks with their kind, GPUs with memory and driver.
- **Network**: adapters with link speed, addresses, and traffic, gateway, DNS, listening ports with their process.
- **Internet**: download, upload, and latency measured from the server itself.
- **Software**: versions of common runtimes such as Docker, Git, Python, Node.js, and Java.

Values that a machine does not reveal are left out. Nothing is installed on the server, and `sudo` is never used.

Collection runs:

- automatically after **Save** in the GUI for a trusted, enabled profile, and after a successful **Test** (which is how a new server becomes trusted);
- from the **Inventory** view of the GUI, for one server or all of them;
- through `ssh_inventory_collect`, which accepts `server`, `servers`, or `group`. It returns full facts for one server and summaries for several; `ssh_inventory_get` returns the full facts later.

The speed test exchanges zeros with `speed.cloudflare.com` and usually transfers up to 150 MB, so it only runs when the last result is older than 7 days. `speedTest: true` forces it and `speedTest: false` skips it. Servers on a private network or behind a jump host are measured one at a time because they may share one line. Linux needs `curl`; with only `wget`, the download alone is measured.

## Interactive terminals

`ssh_terminal_open` creates a PTY for programs that need a real terminal. Terminal output is retained in a bounded in-memory ring buffer and read incrementally using the byte offset returned by `ssh_terminal_read`.

`ssh_terminal_screen` runs the ANSI output through a headless terminal emulator and returns the current visible screen, dimensions, and cursor position. This is the preferred way to inspect full-screen tools such as `top`, `htop`, text installers, and terminal dashboards.

`ssh_terminal_write` accepts text plus named keys including `ENTER`, `TAB`, `ESCAPE`, `BACKSPACE`, `CTRL_C`, `CTRL_D`, arrow keys, `HOME`, `END`, `PAGE_UP`, `PAGE_DOWN`, and `DELETE`.

Set `persistent: true` and provide `sessionName` to attach the PTY to a remote tmux session. The SSH channel remains process-local, while the tmux workload survives disconnects and can be reattached after the MCP restarts. The remote host must have tmux installed.

## Log streaming and schedules

Log streams retain a bounded ring buffer and expose offset-based reads with optional long polling. Built-in sources cover `tail -F`, `journalctl -f`, and `docker logs -f`; `command` supports another long-running producer.

Schedules execute the same command/script selectors as `ssh_execute_many`. Supported schedule types are an ISO-8601 `at` timestamp, an `interval` in milliseconds, and a standard five-field `cron` expression evaluated in UTC. Definitions and bounded run results survive MCP restarts in SQLite.

## Remote filesystem

In addition to parallel local-to-remote upload and download, the server can stat, list, read, write, create, rename, and remove remote paths. Bounded reads support offsets, so large files can be consumed in chunks. Binary content uses base64. Atomic writes upload to a temporary sibling and rename it into place.

## Connection behavior

Profiles expose tunable connection settings in the GUI:

- Connect timeout: `20000ms`
- Command/script timeout: `120000ms` (profile-configurable; per-call overrides supported)
- Keepalive interval: `10000ms`
- Keepalive retries: `3`
- Idle disconnect: `300000ms`
- Output limit: `8MiB` for new profiles
- Concurrent operations per server: `4`
- Compression: disabled by default. Applies to commands and small files; large transfers choose it per call

The runtime shares simultaneous connection attempts, reuses established SSH and SFTP sessions, limits per-server concurrency, bounds command output in memory, and tears down uncertain sessions after a command timeout. Commands are not retried automatically because doing so could repeat a destructive operation.

POSIX script tools stream over stdin. Windows scripts use a unique remote Temp file and the requested interpreter. Large transfers use their own SSH connection, so they do not slow down or interrupt commands.

## Local file access

Uploads and downloads are restricted to the MCP process working directory by default. Set `SSH_MCP_ALLOWED_LOCAL_ROOTS` to an explicit list of additional roots when required.

macOS and Linux:

```bash
SSH_MCP_ALLOWED_LOCAL_ROOTS="/workspace:/tmp/ssh-downloads" ssh-mcp-server
```

Windows:

```powershell
$env:SSH_MCP_ALLOWED_LOCAL_ROOTS = "C:\Projects;C:\Temp\ssh-downloads"
ssh-mcp-server
```

Use the platform path delimiter: `:` on macOS/Linux and `;` on Windows.

## Data storage

The registry location can be overridden with `SSH_MCP_DATA_DIR`. Defaults are:

| Platform | Location |
| --- | --- |
| Windows | `%APPDATA%\ssh-mcp-server` |
| macOS | `~/Library/Application Support/ssh-mcp-server` |
| Linux | `${XDG_CONFIG_HOME:-~/.config}/ssh-mcp-server` |

`servers.json` stores profile configuration. Passwords and passphrases are AES-256-GCM encrypted with a random key in `master.key`. Both files are created with owner-only permissions where the operating system supports POSIX modes.

`operations.sqlite` stores the audit log, background-job records, latest inventory snapshots, schedule definitions, and bounded schedule run results. SQLite uses WAL mode. Script and file-write bodies are summarized rather than copied into audit events. Terminal keystroke contents are never stored in audit events, only byte counts and named keys.

The local key protects against accidental plaintext disclosure, backups, and casual inspection. It does not protect credentials from another process already running as the same operating-system user. Prefer SSH-agent authentication or non-exportable operating-system-managed keys for stronger protection.

## Security

- The GUI, not MCP, is the only profile-management surface.
- GUI API requests require a random bearer token and a loopback Host header.
- Content Security Policy and frame blocking are enabled.
- MCP errors do not expose resolved connection details or key paths.
- Host fingerprints use SHA-256 and are compared in constant time.
- Changed host keys fail closed. Clear trust in the GUI only after verifying the change.
- Command output may contain sensitive remote data because executing and returning remote commands is the purpose of the server.

## Development

```bash
npm install
npm run gui
npm test
npm run type-check
npm audit
```

The tests cover encrypted persistence, GUI authorization, the MCP tool contract, host-key pinning, connection reuse, output limits, SQLite persistence, grouped execution, schedules, tunnels, jump-host validation, PTY buffering, background jobs, and resumable transfers.

Live tests run only when they are pointed at configured profiles. They create and remove temporary files, processes, and (for copies) a temporary key on those servers:

```bash
SSH_MCP_LIVE_WINDOWS=my-windows SSH_MCP_LIVE_POSIX=my-linux node --test test/jobs-live.test.js test/transfer-live.test.js
SSH_MCP_LIVE_COPY=server-a,server-b node --test test/copy-live.test.js
```

## Credits and license

Original work by [Nour Zibdie](https://github.com/zibdie): [zibdie/SSH-MCP-Server](https://github.com/zibdie/SSH-MCP-Server). Changes since v1.0.10 by [t0int1337](https://github.com/t0int1337).

Released under the [MIT License](LICENSE), like the original.
