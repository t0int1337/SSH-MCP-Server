import { randomUUID } from 'node:crypto';
import { win32 } from 'node:path';
import { quotePosix, quotePowerShell, WINDOWS_UTF8_SETUP } from '../ssh/remote-platform.js';

// Finished job directories are removed by a later job start on the same server.
const RETENTION_DAYS = 30;

// All processes of a job live in one named kernel Job Object, so cancellation also
// reaches grandchildren whose parent already exited (MSBuild nodes, for example).
const JOB_OBJECT_TYPE = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SshMcpJob {
  [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, byte[] info, int length, IntPtr returned);
  [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
  static int Active(IntPtr job) {
    byte[] info = new byte[48];
    return QueryInformationJobObject(job, 1, info, info.Length, IntPtr.Zero) ? BitConverter.ToInt32(info, 40) : 0;
  }
  public static void Enter(string name) {
    IntPtr job = CreateJobObject(IntPtr.Zero, name);
    if (job == IntPtr.Zero || !AssignProcessToJobObject(job, GetCurrentProcess())) throw new System.ComponentModel.Win32Exception();
  }
  public static int Kill(string name) {
    IntPtr job = OpenJobObject(0x000C, false, name);
    if (job == IntPtr.Zero) return -1;
    int count = Active(job);
    if (!TerminateJobObject(job, 1)) throw new System.ComponentModel.Win32Exception();
    for (int i = 0; i < 100 && Active(job) > 0; i++) System.Threading.Thread.Sleep(50);
    return count;
  }
}
'@
`;

const WINDOWS_RUNNER = `$ErrorActionPreference='Stop'
$dir=$PSScriptRoot
$utf8=New-Object Text.UTF8Encoding $false
function Save($value) {
  $value.finishedAt=[DateTime]::UtcNow.ToString('o')
  $temporary=Join-Path $dir "result.$PID.tmp"
  [IO.File]::WriteAllText($temporary, ($value | ConvertTo-Json -Compress), $utf8)
  # Move never overwrites: a result written by a cancellation wins.
  try { [IO.File]::Move($temporary, (Join-Path $dir 'result.json')) } catch { [IO.File]::Delete($temporary) }
}
# Held for the runner's lifetime. An open attempt failing proves it is alive, without PID reuse problems.
$lock=[IO.File]::Open((Join-Path $dir 'alive.lock'), 'Create', 'ReadWrite', 'None')
try {
  $spec=[IO.File]::ReadAllText((Join-Path $dir 'job.json'), $utf8) | ConvertFrom-Json
  [IO.File]::WriteAllText((Join-Path $dir 'pid'), "$PID", $utf8)
  try {
${JOB_OBJECT_TYPE}
    [SshMcpJob]::Enter("Global\\ssh-mcp-job-$($spec.id)")
  } catch { [IO.File]::WriteAllText((Join-Path $dir 'runner-warning.txt'), "$_", $utf8) }
  $start=New-Object Diagnostics.ProcessStartInfo
  $start.FileName=$env:ComSpec
  $start.Arguments=$spec.arguments
  $start.WorkingDirectory=$spec.workingDir
  $start.UseShellExecute=$false
  $process=[Diagnostics.Process]::Start($start)
  Get-ChildItem -LiteralPath (Split-Path $dir) -Directory | Where-Object { $_.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddDays(-${RETENTION_DAYS}) -and (Test-Path -LiteralPath (Join-Path $_.FullName 'result.json')) } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  $process.WaitForExit()
  Save @{ exitCode=$process.ExitCode }
} catch {
  Save @{ exitCode=$null; error="$($_.Exception.Message)" }
} finally { $lock.Dispose() }
`;

const POSIX_RUNNER = `d=$1; w=$2; i=$3
echo $$ > "$d/pid"
save() {
  printf '{"exitCode":%s,"finishedAt":"%s"%s}\\n' "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" > "$d/result.$$.tmp"
  if [ -e "$d/result.json" ]; then rm -f "$d/result.$$.tmp"; else mv "$d/result.$$.tmp" "$d/result.json"; fi
}
cd -- "$w" || { save null ',"error":"Unable to enter the working directory"'; exit 1; }
if [ -z "$i" ]; then if command -v bash >/dev/null 2>&1; then i=bash; else i=sh; fi; fi
"$i" "$d/script" < /dev/null > "$d/output.log" 2>&1
save $?
`;

function heredoc(path, content) {
  if (content.includes('\0')) throw new Error('Job scripts must not contain NUL bytes');
  const marker = `SSH_MCP_${randomUUID().replaceAll('-', '')}`;
  return `cat > ${quotePosix(path)} <<'${marker}'\n${content}\n${marker}\n`;
}

export function jobRoot(context) {
  if (!context.homeDir) throw new Error('Background jobs need SFTP access on the server');
  return context.platform === 'windows'
    ? `${context.homeDir.replaceAll('\\', '/').replace(/^\/([A-Za-z]:)/, '$1')}/AppData/Local/ssh-mcp/jobs`
    : `${context.homeDir.replace(/\/$/, '')}/.ssh-mcp/jobs`;
}

function windowsLaunch({ id, dir, script, interpreter, workingDir, files }) {
  interpreter ||= 'powershell.exe';
  if (/["\r\n\0%]/.test(interpreter)) throw new Error('Interpreter contains unsupported characters');
  const nativeDir = win32.normalize(dir);
  const leaf = win32.basename(interpreter).replace(/\.exe$/i, '').toLowerCase();
  const isPowerShell = ['powershell', 'pwsh'].includes(leaf);
  const extension = isPowerShell ? '.ps1' : leaf === 'cmd' ? '.cmd' : /^python[\d.]*$/.test(leaf) ? '.py' : '.script';
  const scriptPath = win32.join(nativeDir, `script${extension}`);
  const all = { ...files, 'runner.ps1': `\ufeff${WINDOWS_RUNNER}`, [`script${extension}`]: `${isPowerShell ? '\ufeff' : ''}${script}` };
  let invoke = leaf === 'cmd' ? `call "${scriptPath}"` : `"${interpreter}" "${scriptPath}"`;
  if (isPowerShell) {
    // -File instead of -EncodedCommand: the latter writes errors to the log as CLIXML.
    all['entry.ps1'] = `\ufeff${WINDOWS_UTF8_SETUP}
$ErrorActionPreference='Stop'; $global:LASTEXITCODE=0; & ${quotePowerShell(scriptPath)}; $ok=$?
if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}; if(-not $ok){exit 1}; exit 0`;
    invoke = `"${interpreter}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${win32.join(nativeDir, 'entry.ps1')}"`;
  }
  all['job.json'] = JSON.stringify({
    id,
    workingDir: win32.normalize(workingDir),
    arguments: `/d /s /c "chcp 65001>nul & ${invoke} > "${win32.join(nativeDir, 'output.log')}" 2>&1 <nul"`,
  });
  // Windows OpenSSH kills every process of a session when it disconnects. WMI starts
  // the runner outside that session; the session environment is passed on explicitly.
  // Written without cmdlets, which would triple the start time (see WINDOWS_UTF8_SETUP).
  const command = `try {
if (-not [IO.Directory]::Exists(${quotePowerShell(win32.normalize(workingDir))})) { throw 'The working directory does not exist' }
$dir=${quotePowerShell(nativeDir)}
$variables=@(foreach ($entry in [Environment]::GetEnvironmentVariables().GetEnumerator()) { "$($entry.Key)=$($entry.Value)" }) + 'SSH_MCP_JOB_ID=${id}'
$startup=([wmiclass]'Win32_ProcessStartup').CreateInstance()
$startup.ShowWindow=0
$startup.EnvironmentVariables=[string[]]$variables
$created=([wmiclass]'Win32_Process').Create('powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $dir + '\\runner.ps1"', $dir, $startup)
if ($created.ReturnValue -ne 0) { throw "Windows refused to start the job (WMI code $($created.ReturnValue))" }
[Console]::Write($created.ProcessId)
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  return { files: all, command };
}

function posixLaunch({ id, dir, script, interpreter = '', workingDir, files }) {
  const all = { ...files, runner: POSIX_RUNNER, script };
  const runner = `sh ${quotePosix(`${dir}/runner`)} ${quotePosix(dir)} ${quotePosix(workingDir)} ${quotePosix(interpreter)} </dev/null >/dev/null 2>&1`;
  return `umask 077
[ -d ${quotePosix(workingDir)} ] || { echo 'The working directory does not exist' >&2; exit 1; }
mkdir -p ${quotePosix(dir)} || exit 1
for old in $(find ${quotePosix(dir.slice(0, dir.lastIndexOf('/')))} -name result.json -mtime +${RETENTION_DAYS} 2>/dev/null | grep '^[A-Za-z0-9/._-]*$'); do rm -rf "\${old%/result.json}"; done
${Object.entries(all).map(([name, content]) => heredoc(`${dir}/${name}`, content)).join('')}
SSH_MCP_JOB_ID=${id}; export SSH_MCP_JOB_ID
if command -v setsid >/dev/null 2>&1; then setsid ${runner} & else set -m; nohup ${runner} & fi
echo $!`;
}

/** Windows returns { files, command }: upload the files, then run the command. POSIX returns one script. */
export function launchScript(context, options) {
  return context.platform === 'windows' ? windowsLaunch(options) : posixLaunch(options);
}

export function aliveScript({ id, dir }) {
  // The runner's own command line contains the job directory, which rules out PID reuse.
  return `p=$(cat ${quotePosix(`${dir}/pid`)} 2>/dev/null) || { echo missing; exit 0; }
if kill -0 "$p" 2>/dev/null && { [ ! -r "/proc/$p/cmdline" ] || grep -q ${quotePosix(id)} "/proc/$p/cmdline"; }; then echo alive; else echo dead; fi`;
}

function windowsCancel({ id, dir }) {
  return `$ErrorActionPreference='Stop'
$dir=${quotePowerShell(win32.normalize(dir))}
$result=Join-Path $dir 'result.json'
if (-not (Test-Path -LiteralPath $dir)) { throw 'The job directory no longer exists' }
if (Test-Path -LiteralPath $result) { [Console]::Write('finished'); exit 0 }
$count=-1
try {
${JOB_OBJECT_TYPE}
  $count=[SshMcpJob]::Kill('Global\\ssh-mcp-job-${id}')
} catch { $count=-1 }
if ($count -lt 0) {
  # The runner has not entered its Job Object yet, or could not: walk the process tree.
  $all=@(Get-CimInstance Win32_Process)
  $roots=@($all | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains(${quotePowerShell(win32.normalize(dir))}) })
  $queue=New-Object Collections.Queue; $seen=@{}
  foreach ($process in $roots) { $queue.Enqueue($process) }
  while ($queue.Count) {
    $process=$queue.Dequeue()
    if ($seen.ContainsKey($process.ProcessId)) { continue }
    $seen[$process.ProcessId]=$true
    foreach ($child in $all) { if ($child.ParentProcessId -eq $process.ProcessId -and $child.CreationDate -ge $process.CreationDate) { $queue.Enqueue($child) } }
  }
  foreach ($target in $seen.Keys) { Stop-Process -Id $target -Force -ErrorAction SilentlyContinue }
  $count=$seen.Count
}
$temporary=Join-Path $dir "result.$PID.tmp"
[IO.File]::WriteAllText($temporary, '{"exitCode":null,"cancelled":true,"finishedAt":"' + [DateTime]::UtcNow.ToString('o') + '"}')
try { [IO.File]::Move($temporary, $result) } catch { [IO.File]::Delete($temporary) }
[Console]::Write("cancelled $count")`;
}

function posixCancel({ id, dir }) {
  return `d=${quotePosix(dir)}
[ -d "$d" ] || { echo 'The job directory no longer exists' >&2; exit 1; }
[ -e "$d/result.json" ] && { echo finished; exit 0; }
root=$(cat "$d/pid" 2>/dev/null)
# Every descendant inherits SSH_MCP_JOB_ID, even after it was reparented to init.
members() {
  if [ -r /proc/self/environ ]; then
    grep -l ${quotePosix(`SSH_MCP_JOB_ID=${id}`)} /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3
  elif [ -n "$root" ]; then
    ps -A -o pid= -o ppid= | awk -v root="$root" '{ parent[$1]=$2 } END { for (p in parent) { c=p; while (c in parent && c != root && c > 1) c=parent[c]; if (c == root) print p } }'
  fi
}
targets=$(members)
count=$(echo "$targets" | grep -c .)
[ -n "$targets" ] && kill -TERM $targets 2>/dev/null
n=0
while [ $n -lt 20 ] && [ -n "$(members)" ]; do sleep 0.25 2>/dev/null || sleep 1; n=$((n+1)); done
n=0
while [ $n -lt 10 ]; do left=$(members); [ -z "$left" ] && break; kill -KILL $left 2>/dev/null; sleep 0.2 2>/dev/null || sleep 1; n=$((n+1)); done
printf '{"exitCode":null,"cancelled":true,"finishedAt":"%s"}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$d/result.json"
[ -n "$(members)" ] && { echo 'Some job processes could not be stopped' >&2; exit 1; }
echo "cancelled $count"`;
}

export function cancelScript(context, options) {
  return context.platform === 'windows' ? windowsCancel(options) : posixCancel(options);
}
