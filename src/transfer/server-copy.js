import { randomBytes } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import ssh2 from 'ssh2';
import { helperFailure, RemoteJobRunner } from '../jobs/remote-job-runner.js';
import { isWindowsPath, normalizeRemotePath, quotePosix, quotePowerShell } from '../ssh/remote-platform.js';
import { sftpClient } from './transfer-engine.js';

const PEER = 'ssh-mcp-peer';
const KEY_TTL_HOURS = 24;
const KEY_COMMENT = 'ssh-mcp-copy';
const EXIT_NO_CLIENT = 40;
const EXIT_UNREACHABLE = 41;

// Each step asks sftp to continue ("reput"/"reget"), which also covers a first attempt
// because the partial file always exists. The key disappears with the script, even if
// the MCP server is gone by then.
const POSIX_TRANSFER = `cd -- "\${0%/*}" || exit 1
trap 'rm -f key' EXIT
trap 'exit 1' HUP INT TERM
chmod 600 key
command -v sftp >/dev/null 2>&1 || { echo 'The OpenSSH sftp client is not installed'; exit ${EXIT_NO_CLIENT}; }
run() { sftp -q -F config __FLAGS__ -b "$1" ${PEER}; }
run probe || exit ${EXIT_UNREACHABLE}
failures=0; outages=0
while :; do
  run batch && exit 0
  if run probe; then failures=$((failures+1)); outages=0; [ $failures -ge 3 ] && exit 42; sleep 1
  else outages=$((outages+1)); [ $outages -ge 30 ] && exit 43; sleep 10; fi
done
`;

const WINDOWS_TRANSFER = `$ErrorActionPreference='Continue'
Set-Location -LiteralPath $PSScriptRoot
try {
  $sftp=@("$env:SystemRoot\\System32\\OpenSSH\\sftp.exe", "$env:ProgramFiles\\OpenSSH\\sftp.exe") | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if (-not $sftp) { $sftp=(Get-Command sftp.exe -ErrorAction SilentlyContinue).Source }
  if (-not $sftp) { Write-Output 'The OpenSSH sftp client is not installed'; exit ${EXIT_NO_CLIENT} }
  function Run($batch) { & $sftp -q -F config __FLAGS__ -b $batch ${PEER} | Out-Host; return $LASTEXITCODE -eq 0 }
  if (-not (Run 'probe')) { exit ${EXIT_UNREACHABLE} }
  $failures=0; $outages=0
  while ($true) {
    if (Run 'batch') { exit 0 }
    if (Run 'probe') { $failures++; $outages=0; if ($failures -ge 3) { exit 42 }; Start-Sleep 1 }
    else { $outages++; if ($outages -ge 30) { exit 43 }; Start-Sleep 10 }
  }
} finally { Remove-Item -LiteralPath (Join-Path $PSScriptRoot 'key') -Force -ErrorAction SilentlyContinue }
`;

function sftpQuote(value) {
  if (/[\r\n\0]/.test(value)) throw new Error('Paths must not contain line breaks');
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

function configQuote(value) {
  if (/["\r\n\0]/.test(String(value))) throw new Error('Unsupported character in an SSH connection setting');
  return `"${value}"`;
}

/** The absolute form every SFTP server understands; Windows drives need a leading slash. */
function sftpPath(path) {
  return /^[A-Za-z]:\//.test(path) ? `/${path}` : path;
}

function sshConfig(peer) {
  const type = peer.hostKey.subarray(4, 4 + peer.hostKey.readUInt32BE(0)).toString('latin1');
  const algorithms = type === 'ssh-rsa' ? 'rsa-sha2-512,rsa-sha2-256,ssh-rsa' : type;
  return {
    known_hosts: `${PEER} ${type} ${peer.hostKey.toString('base64')}`,
    config: [
      `Host ${PEER}`, `HostName ${configQuote(peer.host)}`, `Port ${peer.port}`, `User ${configQuote(peer.username)}`,
      'IdentityFile key', 'IdentitiesOnly yes', 'IdentityAgent none', 'BatchMode yes', 'PreferredAuthentications publickey',
      'UserKnownHostsFile known_hosts', 'GlobalKnownHostsFile none', 'StrictHostKeyChecking yes', `HostKeyAlias ${PEER}`, `HostKeyAlgorithms ${algorithms}`,
      'ConnectTimeout 15', 'ServerAliveInterval 15', 'ServerAliveCountMax 4', 'ControlMaster no', 'ControlPath none', 'LogLevel ERROR', '',
    ].join('\n'),
  };
}

// Finds the authorized_keys file sshd really uses, then adds or removes our line only.
const WINDOWS_KEYS_FILE = `$configPath=Join-Path $env:ProgramData 'ssh\\sshd_config'
$config=@(Get-Content -LiteralPath $configPath -ErrorAction SilentlyContinue | Where-Object { $_ -notmatch '^\\s*(#|$)' })
$admin=@([Security.Principal.WindowsIdentity]::GetCurrent().Groups | Where-Object { $_.Value -eq 'S-1-5-32-544' }).Count -gt 0
$adminFile=Join-Path $env:ProgramData 'ssh\\administrators_authorized_keys'
if ($admin -and (-not $config -or ($config -match '^\\s*AuthorizedKeysFile\\s+.*administrators_authorized_keys'))) { $file=$adminFile }
else {
  $file='.ssh/authorized_keys'
  foreach ($line in $config) { if ($line -match '^\\s*Match\\s') { break }; if ($line -match '^\\s*AuthorizedKeysFile\\s+"?([^\\s"]+)') { $file=$Matches[1]; break } }
  $file=$file.Replace('%h',$env:USERPROFILE).Replace('%u',$env:USERNAME).Replace('__PROGRAMDATA__',$env:ProgramData)
  if (-not [IO.Path]::IsPathRooted($file)) { $file=Join-Path $env:USERPROFILE $file }
}`;

const POSIX_KEYS_FILE = `keys=$(cat /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null | awk 'tolower($1)=="match"{exit} tolower($1)=="authorizedkeysfile"{print $2; exit}')
[ -n "$keys" ] || keys=.ssh/authorized_keys
[ "$keys" = none ] && { echo 'sshd does not allow authorized_keys files' >&2; exit 1; }
keys=$(printf '%s' "$keys" | sed "s|%h|$HOME|g; s|%u|$(id -un)|g; s|%%|%|g")
case $keys in /*) ;; *) keys=$HOME/$keys;; esac`;

function authorizeScript(context, { publicKey, id, keysFile }) {
  const options = 'restrict,command="internal-sftp"';
  if (context.platform === 'windows') {
    return `$ErrorActionPreference='Stop'
${keysFile ? `$file=${quotePowerShell(keysFile)}` : WINDOWS_KEYS_FILE}
$bytes=[Text.Encoding]::GetEncoding(28591)
$isNew=-not (Test-Path -LiteralPath $file)
if ($isNew) {
  $null=New-Item -ItemType Directory -Force -Path (Split-Path $file)
  [IO.File]::WriteAllText($file, '')
  # sshd rejects an administrators file that other accounts can write.
  if ($file -like '*administrators_authorized_keys') { $null=icacls.exe $file /inheritance:r /grant '*S-1-5-18:F' /grant '*S-1-5-32-544:F' }
}
$text=[IO.File]::ReadAllText($file, $bytes)
$prefix=if ($text.Length -and -not $text.EndsWith("\`n")) { "\`r\`n" } else { '' }
$expiry=(Get-Date).AddHours(${KEY_TTL_HOURS}).ToString('yyyyMMddHHmmss')
[IO.File]::AppendAllText($file, $prefix + '${options},expiry-time="' + $expiry + '" ${publicKey} ${KEY_COMMENT}-${id}' + "\`r\`n", $bytes)`;
  }
  return `umask 077
${keysFile ? `keys=${quotePosix(keysFile)}` : POSIX_KEYS_FILE}
mkdir -p "$(dirname "$keys")" && touch "$keys" || exit 1
if [ -s "$keys" ] && [ -n "$(tail -c 1 "$keys")" ]; then echo >> "$keys" || exit 1; fi
at=$(( $(date +%s) + ${KEY_TTL_HOURS * 3600} ))
expiry=$(date -d "@$at" +%Y%m%d%H%M%S 2>/dev/null || date -r "$at" +%Y%m%d%H%M%S) || exit 1
printf '%s\\n' '${options},expiry-time="'"$expiry"'" ${publicKey} ${KEY_COMMENT}-${id}' >> "$keys"`;
}

function revokeScript(context, { id, keysFile }) {
  if (context.platform === 'windows') {
    return `$ErrorActionPreference='Stop'
${keysFile ? `$file=${quotePowerShell(keysFile)}` : WINDOWS_KEYS_FILE}
$bytes=[Text.Encoding]::GetEncoding(28591)
$text=[IO.File]::ReadAllText($file, $bytes)
$clean=[regex]::Replace($text, '(?m)^[^\\r\\n]* ${KEY_COMMENT}-${id}\\r?\\n?', '')
if ($clean -ne $text) { [IO.File]::WriteAllText($file, $clean, $bytes) }`;
  }
  return `umask 077
${keysFile ? `keys=${quotePosix(keysFile)}` : POSIX_KEYS_FILE}
[ -f "$keys" ] && grep -q ' ${KEY_COMMENT}-${id}$' "$keys" || exit 0
grep -v ' ${KEY_COMMENT}-${id}$' "$keys" > "$keys.ssh-mcp-${id}"
# grep returns 1 when no other key is left, and more than 1 on a real error.
[ $? -le 1 ] || { rm -f "$keys.ssh-mcp-${id}"; exit 1; }
cat "$keys.ssh-mcp-${id}" > "$keys" && rm -f "$keys.ssh-mcp-${id}"`;
}

function tarScript(context, { archive, directory, extract }) {
  if (context.platform === 'windows') {
    const [file, folder] = [archive, directory].map((path) => quotePowerShell(win32.normalize(path)));
    return `$tar="$env:SystemRoot\\System32\\tar.exe"
if (-not (Test-Path -LiteralPath $tar)) { Write-Output 'tar.exe is not available on this Windows version'; exit 1 }
& $tar ${extract ? '-xf' : '-cf'} ${file} -C ${folder}${extract ? '' : ' .'}; exit $LASTEXITCODE`;
  }
  return `exec tar ${extract ? '-xf' : '-cf'} ${quotePosix(archive)} -C ${quotePosix(directory)}${extract ? '' : ' .'}`;
}

function isLoopback(host) {
  return /^(localhost|127\.|\[?::1\]?$)/i.test(host);
}

/** Copies files directly between two servers, with a key that exists only for that copy. */
export class ServerCopy {
  constructor({ connections, transfers, runner = new RemoteJobRunner({ connections }), keysFile, allowLoopback = false }) {
    this.connections = connections;
    this.transfers = transfers;
    this.runner = runner;
    this.keysFile = keysFile;
    this.allowLoopback = allowLoopback;
  }

  #sftp(server, operation) {
    return this.connections.withSftp(server, '', ({ sftp }) => operation(sftpClient(sftp), sftp));
  }

  /** Run a script as a detached job and wait for it, so cancelling stops the whole process tree. */
  async #runJob(server, script, { files, signal, poll, pending = [] } = {}) {
    const context = await this.connections.getRemoteContext(server);
    const job = await this.runner.launch(server, { script, interpreter: context.platform === 'windows' ? 'powershell.exe' : 'sh', files });
    let finished = false;
    try {
      let state;
      let failures = 0;
      do {
        signal?.throwIfAborted();
        await delay(500, undefined, { signal });
        try {
          state = await this.runner.state(job);
          if (poll) await poll();
          failures = 0;
        } catch (error) {
          failures += 1;
          if (failures >= 20) throw error;
          await delay(3_000, undefined, { signal });
        }
      } while (!state || state.state === 'running' || state.state === 'starting');
      finished = true;
      if (state.state === 'lost') return { code: null, output: `The process on "${server}" disappeared` };
      const { text } = await this.runner.tail(job, { lines: 6, maxBytes: 4_096 });
      return { code: state.result.exitCode, output: state.result.error || text.trim() };
    } finally {
      if (!finished) await this.runner.cancel(job).catch(() => {});
      pending.push(this.runner.remove(job).catch(() => {}));
    }
  }

  /**
   * Run sftp on `client` against `peer`. `unreachable` means the other direction may still work.
   * Cleanup continues in `pending` so that it overlaps with verification; copy() waits for it.
   */
  async #stream({ client, peer, command, compress, signal, poll, pending, warnings }) {
    const details = await this.connections.getPeerDetails(peer);
    if (isLoopback(details.host) && !this.allowLoopback) return { unreachable: true, reason: `the address of "${peer}" is only valid on this computer` };
    const [clientContext, peerContext] = await Promise.all([client, peer].map((name) => this.connections.getRemoteContext(name)));
    const id = randomBytes(8).toString('hex');
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    const publicKey = pair.public.trim().split(/\s+/).slice(0, 2).join(' ');
    const redact = (text) => text.replaceAll(details.host, `"${peer}"`).replaceAll(details.username, '<user>').replaceAll(PEER, `"${peer}"`);
    const authorization = { publicKey, id, keysFile: this.keysFile };
    try {
      const authorized = await this.connections.runHelper(peer, authorizeScript(peerContext, authorization));
      if (authorized.code !== 0) throw helperFailure(`Unable to authorize a temporary key on "${peer}"`, authorized);
      const flags = `-R 256${compress ? ' -C' : ''}`;
      const script = (clientContext.platform === 'windows' ? WINDOWS_TRANSFER : POSIX_TRANSFER).replaceAll('__FLAGS__', flags);
      const result = await this.#runJob(client, script, {
        signal, poll, pending, files: { ...sshConfig(details), key: pair.private.endsWith('\n') ? pair.private : `${pair.private}\n`, probe: 'pwd\n', batch: `${command}\n` },
      });
      const reason = redact(result.output);
      if (result.code === EXIT_NO_CLIENT) return { unreachable: true, reason: `"${client}" has no OpenSSH sftp client` };
      if (result.code === EXIT_UNREACHABLE) return { unreachable: true, reason: `"${client}" could not log in to "${peer}": ${reason || 'connection failed'}` };
      return { reason };
    } finally {
      pending.push(this.connections.runHelper(peer, revokeScript(peerContext, authorization)).catch(() => ({ code: 1 })).then((revoked) => {
        if (revoked.code !== 0) warnings.push(`The temporary key "${KEY_COMMENT}-${id}" could not be removed from "${peer}"; it expires within ${KEY_TTL_HOURS} hours`);
      }));
    }
  }

  async copy({ from, to, path, toPath, compress = false, timeout, signal, tracker }) {
    if (!from || !to || !path) throw new Error('from, to and path are required');
    if (timeout !== undefined) {
      const limit = AbortSignal.timeout(Number(timeout));
      signal = signal ? AbortSignal.any([signal, limit]) : limit;
    }
    const startedAt = Date.now();
    const [sourceContext, targetContext] = await Promise.all([from, to].map((name) => this.connections.getRemoteContext(name)));
    const source = normalizeRemotePath(path, sourceContext);
    if (toPath === undefined && sourceContext.platform !== targetContext.platform && (posix.isAbsolute(source) || isWindowsPath(source))) {
      throw new Error('toPath is required when the servers run different operating systems');
    }
    const destination = normalizeRemotePath(toPath ?? path, targetContext).replace(/(?<=[^/:])\/+$/, '');
    if (from === to && source === destination) throw new Error('The source and destination are the same path');
    if (!posix.isAbsolute(source) && !isWindowsPath(source)) throw new Error('path must be absolute, or start with ~/');
    if (!posix.isAbsolute(destination) && !isWindowsPath(destination)) throw new Error('toPath must be absolute, or start with ~/');

    const details = await this.#sftp(from, (sftp) => sftp.stat(source)).catch((error) => { throw new Error(`Unable to read ${JSON.stringify(source)} on "${from}": ${error.message}`); });
    const isDirectory = details.isDirectory();
    const cleanup = [];
    const pending = [];
    const warnings = [];
    let transferMs = 0;
    try {
      let payload = source;
      let target = destination;
      if (isDirectory) {
        // One archive resumes and verifies as a unit and avoids a round trip per file.
        tracker?.phase('archiving');
        const suffix = `.ssh-mcp-${randomBytes(6).toString('hex')}.tar`;
        payload = `${source.replace(/\/$/, '')}${suffix}`;
        target = `${destination}${suffix}`;
        cleanup.push([from, payload], [to, target]);
        const packed = await this.#runJob(from, tarScript(sourceContext, { archive: payload, directory: source }), { signal, pending });
        if (packed.code !== 0) throw new Error(`Unable to archive ${JSON.stringify(source)} on "${from}": ${packed.output}`);
      }
      const { size } = isDirectory ? await this.#sftp(from, (sftp) => sftp.stat(payload)) : details;
      tracker?.phase('hashing');
      const sha256 = await this.transfers.hashRemote(from, payload, { size, signal });
      const report = (extra) => {
        const seconds = Math.max(0.001, (Date.now() - startedAt) / 1000);
        return { from, to, path: source, toPath: destination, type: isDirectory ? 'directory' : 'file', bytes: size, seconds: Number(seconds.toFixed(1)), sha256, verified: true, ...extra };
      };

      const existing = await this.#sftp(to, (sftp) => sftp.stat(destination).catch(() => null));
      if (!isDirectory && existing?.isDirectory()) throw new Error(`${JSON.stringify(destination)} is a directory on "${to}"; give the full file name in toPath`);
      if (!isDirectory && existing?.size === size && await this.transfers.hashRemote(to, destination, { size, signal }) === sha256) return report({ skipped: 'The destination already has identical content' });

      // Named by content: a partial file can only ever belong to exactly this data.
      const partial = `${target}.${sha256.slice(0, 16)}.ssh-mcp.part`;
      if (isDirectory) cleanup.push([to, partial]);
      let resumedFrom = 0;
      await this.#sftp(to, async (sftp, raw) => {
        await this.connections.ensureRemoteParent(raw, partial);
        const previous = await sftp.stat(partial).catch(() => null);
        if (previous && previous.size <= size) resumedFrom = previous.size;
        else await (await sftp.open(partial, 'w')).close();
      });

      let route;
      const transfer = async () => {
        const began = Date.now();
        const poll = async () => {
          const progress = await this.#sftp(to, (sftp) => sftp.stat(partial));
          tracker?.progress(progress.size);
        };
        const push = { client: from, peer: to, command: `reput ${sftpQuote(payload)} ${sftpQuote(sftpPath(partial))}` };
        const pull = { client: to, peer: from, command: `reget ${sftpQuote(sftpPath(payload))} ${sftpQuote(partial)}` };
        const reasons = [];
        for (const option of [push, pull]) {
          tracker?.start(size, resumedFrom);
          const outcome = await this.#stream({ ...option, compress, signal, poll, pending, warnings });
          if (outcome.unreachable) { reasons.push(outcome.reason); continue; }
          const written = await this.#sftp(to, (sftp) => sftp.stat(partial));
          if (written.size !== size) throw new Error(`The copy stopped at ${written.size} of ${size} bytes; run it again to resume. ${outcome.reason}`.trim());
          transferMs += Date.now() - began;
          route = option === push ? `"${from}" pushed to "${to}"` : `"${to}" pulled from "${from}"`;
          return;
        }
        throw new Error(`The servers cannot reach each other directly: ${reasons.join('; ')}`);
      };
      const verify = async () => {
        tracker?.phase('verifying');
        return await this.transfers.hashRemote(to, partial, { size, signal }) === sha256;
      };

      if (resumedFrom < size) await transfer();
      if (!await verify()) {
        await this.#sftp(to, async (sftp) => (await sftp.open(partial, 'w')).close());
        const retry = resumedFrom > 0;
        resumedFrom = 0;
        if (retry) await transfer();
        if (!retry || !await verify()) {
          await this.#sftp(to, (sftp) => sftp.unlink(partial)).catch(() => {});
          throw new Error('SHA-256 mismatch after the copy; the source may have changed while it was copied');
        }
      }

      if (isDirectory) {
        tracker?.phase('extracting');
        await this.connections.makeDirectory(to, destination, { recursive: true });
        const unpacked = await this.#runJob(to, tarScript(targetContext, { archive: partial, directory: destination, extract: true }), { signal, pending });
        if (unpacked.code !== 0) throw new Error(`Unable to extract the archive on "${to}": ${unpacked.output}`);
      } else {
        await this.#sftp(to, async (sftp) => {
          if (targetContext.platform !== 'windows') {
            if (existing) await sftp.chown(partial, existing.uid, existing.gid).catch(() => {});
            const mode = existing?.mode ?? (sourceContext.platform === 'windows' ? 0o644 : details.mode);
            await sftp.chmod(partial, mode & 0o7777).catch(() => {});
          }
          await sftp.replace(partial, destination);
        });
      }
      await Promise.all(pending);
      const result = report({ route, resumedFrom: resumedFrom || undefined, compressed: compress, warnings: warnings.length ? warnings : undefined });
      if (transferMs) result.averageMegabytesPerSecond = Number(((size - resumedFrom) / 1e3 / transferMs).toFixed(2));
      return result;
    } catch (error) {
      if (signal?.aborted) throw signal.reason?.name === 'TimeoutError' ? new Error('The copy timed out; run it again to resume') : signal.reason;
      throw error;
    } finally {
      await Promise.all(pending);
      await Promise.all(cleanup.map(([server, file]) => this.#sftp(server, (sftp) => sftp.unlink(file)).catch(() => {})));
    }
  }
}
