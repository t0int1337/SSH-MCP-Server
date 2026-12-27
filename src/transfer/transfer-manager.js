import { createHash } from 'node:crypto';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { helperFailure } from '../jobs/remote-job-runner.js';
import { resolveDownloadPath, resolveUploadPath } from '../ssh/connection-manager.js';
import { normalizeRemotePath, quotePosix, quotePowerShell } from '../ssh/remote-platform.js';
import { hashLocalFile, localEndpoint, pipeline, safeResumeOffset, sftpClient } from './transfer-engine.js';

// Smaller files are written in place in one go; restarting them is cheaper than resuming.
export const LARGE_FILE_BYTES = 8 * 1024 * 1024;
// Reading a small file back is faster than starting a hashing process, notably on Windows.
const READ_BACK_BYTES = 1024 * 1024;
const STALL_MS = 60_000;
const MAX_FRUITLESS_ATTEMPTS = 5;
const SAMPLE_BYTES = 256 * 1024;
// zlib runs on the Node.js main thread at roughly 10 MB/s, so it only helps slower links.
const COMPRESSION_PROBE_MS = 3_000;
const COMPRESSION_MAX_SPEED = 6e6;
const COMPRESSION_MAX_RATIO = 0.8;
const COMPRESSION_MIN_REMAINING = 16 * 1024 * 1024;

export const COMPRESSION_MODES = ['auto', 'on', 'off'];

class SwitchToCompression extends Error {}

function partialPath(path, { size, mtime, origin }) {
  // A changed source gets a new name, so data of two versions is never mixed.
  const version = createHash('sha256').update(`${origin}\0${size}\0${mtime}`).digest('hex').slice(0, 12);
  return `${path}.${version}.ssh-mcp.part`;
}

function compressible(sample) {
  return sample.length > 0 && gzipSync(sample, { level: 1 }).length / sample.length < COMPRESSION_MAX_RATIO;
}

function describeFailure(label, path, error) {
  if (error.code === 'ENOSPC') return Object.assign(new Error(`${label} failed for ${JSON.stringify(path)}: the local disk is full`), { cause: error });
  return Object.assign(new Error(`${label} failed for ${JSON.stringify(path)}: ${error.message}`), { cause: error });
}

export class TransferManager {
  constructor({ connections }) {
    this.connections = connections;
  }

  async hashRemote(server, remotePath, { size, signal } = {}) {
    const context = await this.connections.getRemoteContext(server);
    const path = normalizeRemotePath(remotePath, context);
    if (size <= READ_BACK_BYTES) {
      const { content } = await this.connections.readFile(server, path, { encoding: 'base64', maxBytes: READ_BACK_BYTES });
      return createHash('sha256').update(Buffer.from(content, 'base64')).digest('hex');
    }
    const script = context.platform === 'windows'
      ? `$ErrorActionPreference='Stop'
$stream=New-Object IO.FileStream(${quotePowerShell(path)}, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite, 1048576, [IO.FileOptions]::SequentialScan)
try { $sha=New-Object Security.Cryptography.SHA256Cng; [Console]::Write([BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','').ToLowerInvariant()) } finally { $stream.Dispose() }`
      : `f=${quotePosix(path)}
if command -v sha256sum >/dev/null 2>&1; then sha256sum < "$f"
elif command -v shasum >/dev/null 2>&1; then shasum -a 256 < "$f"
elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -r < "$f"
else echo 'No SHA-256 tool is installed' >&2; exit 1; fi`;
    const result = await this.connections.runHelper(server, script, { timeout: 3_600_000, signal });
    const hash = result.stdout.trim().slice(0, 64).toLowerCase();
    if (result.code !== 0 || !/^[a-f0-9]{64}$/.test(hash)) throw helperFailure(`Unable to compute SHA-256 on "${server}"`, result);
    return hash;
  }

  /**
   * Repeats \`attempt\` across dropped connections. Each attempt continues where the
   * previous one stopped; only attempts without any progress count towards giving up.
   */
  async #persist(server, { compress, sample, size, signal, tracker }, attempt) {
    let lane = compress === 'on' ? 'bulk-zlib' : 'bulk';
    let mayCompress = compress === 'auto' && size >= COMPRESSION_MIN_REMAINING;
    let reached = 0;
    let reachedBefore = 0;
    let fruitless = 0;
    let known;
    while (true) {
      const controller = new AbortController();
      const forward = () => controller.abort(signal.reason);
      if (signal?.aborted) forward();
      signal?.addEventListener('abort', forward, { once: true });
      let watchdog;
      let connection;
      try {
        return { compressed: lane === 'bulk-zlib', value: await this.connections.withSftp(server, lane, async (lease) => {
          connection = lease;
          const remote = sftpClient(lease.sftp);
          let position;
          let changedAt = Date.now();
          let begin;
          let samplePending;
          watchdog = setInterval(() => {
            if (Date.now() - changedAt > STALL_MS) controller.abort(Object.assign(new Error('The connection stalled'), { stalled: true }));
          }, 5_000);
          const onProgress = (bytes) => {
            const now = Date.now();
            begin ||= { at: now, bytes };
            if (bytes !== position) changedAt = now;
            position = bytes;
            reached = Math.max(reached, bytes);
            tracker?.progress(bytes);
            if (mayCompress && now - begin.at >= COMPRESSION_PROBE_MS) {
              mayCompress = false;
              const speed = (bytes - begin.bytes) / (now - begin.at) * 1000;
              if (speed < COMPRESSION_MAX_SPEED && size - bytes >= COMPRESSION_MIN_REMAINING) {
                samplePending = sample(remote).then((data) => { if (compressible(data)) controller.abort(new SwitchToCompression()); }).catch(() => {});
              }
            }
          };
          const value = await attempt({ remote, context: lease.context, signal: controller.signal, known, onProgress });
          await samplePending;
          return value;
        }) };
      } catch (error) {
        if (signal?.aborted) {
          connection?.invalidate();
          throw signal.reason instanceof Error ? signal.reason : error;
        }
        if (error.contiguous !== undefined) known = error.contiguous;
        if (error instanceof SwitchToCompression) {
          connection?.invalidate();
          lane = 'bulk-zlib';
          continue;
        }
        const dropped = error.stalled || (connection ? !connection.isAlive() : /^SSH connection failed|Connection to /.test(error.message));
        if (error.stalled) connection?.invalidate();
        if (!dropped) throw error;
        // The server may have lost buffered writes; fall back to its own idea of the size.
        known = undefined;
        fruitless = reached > reachedBefore ? 0 : fruitless + 1;
        reachedBefore = reached;
        if (fruitless >= MAX_FRUITLESS_ATTEMPTS) throw error;
        tracker?.phase('reconnecting');
        await delay(Math.min(15_000, 1_000 * 2 ** fruitless), undefined, { signal }).catch(() => {});
      } finally {
        clearInterval(watchdog);
        signal?.removeEventListener('abort', forward);
      }
    }
  }

  #deadline(signal, timeout, label) {
    if (timeout === undefined) return signal;
    const limit = Number(timeout);
    if (!Number.isInteger(limit) || limit < 1_000 || limit > 3_600_000) throw new Error('Operation timeout must be an integer between 1000 and 3600000 milliseconds');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`${label} timed out after ${limit}ms; run it again to resume`)), limit);
    timer.unref?.();
    return signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  }

  #report({ size, sha256, resumedFrom = 0, compressed = false, startedAt }) {
    const seconds = Math.max(0.001, (Date.now() - startedAt) / 1000);
    return {
      bytes: size, seconds: Number(seconds.toFixed(1)), averageMegabytesPerSecond: Number(((size - resumedFrom) / 1e6 / seconds).toFixed(2)),
      resumedFrom: resumedFrom || undefined, compressed, verified: Boolean(sha256), sha256,
    };
  }

  /**
   * Transfer into a partial file and verify it. A mismatch after resuming may stem from
   * an old partial file, so that case gets one clean retry.
   */
  async #transferVerified({ transfer, verify, discard, resume }) {
    let outcome = await transfer(resume);
    for (let clean = !outcome.resumedFrom; ; clean = true) {
      const sha256 = await verify();
      if (sha256 !== false) return { ...outcome, sha256 };
      await discard();
      if (clean) throw new Error('SHA-256 mismatch after the transfer; the partial file was discarded');
      outcome = await transfer(false);
    }
  }

  async upload(server, localPath, remotePath, { createDirs = true, timeout, compress = 'auto', resume = true, verify = false, preserveTime = false, signal, tracker } = {}) {
    if (!COMPRESSION_MODES.includes(compress)) throw new Error(`compress must be one of ${COMPRESSION_MODES.join(', ')}`);
    const startedAt = Date.now();
    const source = await resolveUploadPath(localPath, this.connections.allowedRoots);
    const details = await stat(source);
    const { size } = details;
    const context = await this.connections.getRemoteContext(server);
    let destination = normalizeRemotePath(remotePath, context);
    if (size < LARGE_FILE_BYTES) {
      tracker?.start(size);
      await this.connections.upload(server, source, destination, { createDirs, timeout });
      tracker?.progress(size);
      let sha256;
      if (verify) {
        tracker?.phase('verifying');
        const [local, remote] = await Promise.all([hashLocalFile(source, signal), this.hashRemote(server, destination, { size, signal })]);
        if (local !== remote) throw new Error('SHA-256 mismatch after the upload');
        sha256 = local;
      }
      if (preserveTime) await this.#setRemoteTime(server, destination, details);
      return { path: destination, ...this.#report({ size, sha256, startedAt }) };
    }

    signal = this.#deadline(signal, timeout, 'Upload');
    let existing;
    await this.connections.withSftp(server, '', async ({ sftp }) => {
      const remote = sftpClient(sftp);
      if (createDirs) await this.connections.ensureRemoteParent(sftp, destination);
      // Replace the file a symlink points to, not the symlink.
      const link = await remote.lstat(destination).catch(() => null);
      if (link?.isSymbolicLink()) destination = await remote.realpath(destination);
      existing = await remote.stat(destination).catch(() => null);
      if (existing?.isDirectory()) throw new Error(`Upload failed for ${JSON.stringify(destination)}: the remote path is a directory`);
    });
    const partial = partialPath(destination, { size, mtime: details.mtimeMs, origin: source });
    // Hashing runs beside the transfer; the network is almost always slower.
    const localHash = verify ? hashLocalFile(source, signal) : null;
    localHash?.catch(() => {});
    const handle = await open(source, 'r');
    try {
      const transfer = async (mayResume) => {
        let resumedFrom;
        const { compressed } = await this.#persist(server, {
          compress, size, signal, tracker,
          sample: async () => { const buffer = Buffer.alloc(SAMPLE_BYTES); await handle.read(buffer, 0, SAMPLE_BYTES, Math.floor(size / 2)); return buffer; },
        }, async ({ remote, signal: attemptSignal, known, onProgress }) => {
          let start = known;
          if (start === undefined) {
            const partialSize = mayResume || resumedFrom !== undefined ? (await remote.stat(partial).catch(() => null))?.size : 0;
            start = safeResumeOffset(partialSize, size);
          }
          resumedFrom ??= start;
          const target = await remote.open(partial, start > 0 ? 'r+' : 'w');
          tracker?.start(size, start);
          await pipeline({ source: localEndpoint(handle), target, size, start, signal: attemptSignal, onProgress });
          await target.close();
        });
        return { resumedFrom, compressed };
      };
      const outcome = await this.#transferVerified({
        transfer, resume,
        verify: async () => {
          if (!verify) return undefined;
          tracker?.phase('verifying');
          const [local, remote] = await Promise.all([localHash, this.hashRemote(server, partial, { signal })]);
          return local === remote ? local : false;
        },
        discard: () => this.connections.removePath(server, partial).catch(() => {}),
      });
      const now = await stat(source);
      if (now.size !== size || now.mtimeMs !== details.mtimeMs) {
        await this.connections.removePath(server, partial).catch(() => {});
        throw new Error('The local file changed during the upload');
      }
      await this.connections.withSftp(server, '', async ({ sftp }) => {
        const remote = sftpClient(sftp);
        if (existing && context.platform !== 'windows') {
          await remote.chown(partial, existing.uid, existing.gid).catch(() => {});
          await remote.chmod(partial, existing.mode & 0o7777).catch(() => {});
        }
        await remote.replace(partial, destination);
      });
      if (preserveTime) await this.#setRemoteTime(server, destination, details);
      return { path: destination, ...this.#report({ size, startedAt, ...outcome }) };
    } catch (error) {
      if (signal?.aborted) throw error;
      throw /^(Upload failed|SHA-256|The local file changed|Unable to compute)/.test(error.message) ? error : describeFailure('Upload', destination, error);
    } finally {
      await handle.close();
    }
  }

  async #setRemoteTime(server, path, { mtimeMs }) {
    const seconds = Math.floor(mtimeMs / 1000);
    await this.connections.withSftp(server, '', ({ sftp }) => sftpClient(sftp).utimes(path, seconds, seconds)).catch(() => {});
  }

  async download(server, remotePath, localPath, { createDirs = true, timeout, compress = 'auto', resume = true, verify = false, preserveTime = false, signal, tracker } = {}) {
    if (!COMPRESSION_MODES.includes(compress)) throw new Error(`compress must be one of ${COMPRESSION_MODES.join(', ')}`);
    const startedAt = Date.now();
    const context = await this.connections.getRemoteContext(server);
    const source = normalizeRemotePath(remotePath, context);
    let destination = await resolveDownloadPath(localPath, this.connections.allowedRoots);
    const readDetails = () => this.connections.withSftp(server, '', ({ sftp }) => sftpClient(sftp).stat(source))
      .catch((error) => { throw describeFailure('Download', source, error); });
    const details = await readDetails();
    if (details.isDirectory()) throw new Error(`Download failed for ${JSON.stringify(source)}: the remote path is a directory`);
    const { size, mtime } = details;
    const keepTime = async () => {
      if (!preserveTime || !mtime) return;
      const handle = await open(destination, 'r+');
      try { await handle.utimes(mtime, mtime); } finally { await handle.close(); }
    };
    if (size < LARGE_FILE_BYTES) {
      tracker?.start(size);
      destination = await this.connections.download(server, source, destination, { createDirs, timeout });
      tracker?.progress(size);
      let sha256;
      if (verify) {
        tracker?.phase('verifying');
        const [local, remote] = await Promise.all([hashLocalFile(destination, signal), this.hashRemote(server, source, { size, signal })]);
        if (local !== remote) throw new Error('SHA-256 mismatch after the download; the remote file may have changed');
        sha256 = local;
      }
      await keepTime();
      return { path: destination, ...this.#report({ size, sha256, startedAt }) };
    }

    signal = this.#deadline(signal, timeout, 'Download');
    if (createDirs) await mkdir(dirname(destination), { recursive: true });
    destination = await resolveDownloadPath(destination, this.connections.allowedRoots);
    const partial = partialPath(destination, { size, mtime, origin: `${server}\0${source}` });
    const transfer = async (mayResume) => {
      let resumedFrom;
      const { compressed } = await this.#persist(server, {
        compress, size, signal, tracker,
        sample: async (remote) => {
          const file = await remote.open(source, 'r');
          try {
            const buffer = Buffer.alloc(SAMPLE_BYTES);
            return buffer.subarray(0, await file.read(buffer, SAMPLE_BYTES, Math.floor(size / 2)));
          } finally { await file.close(); }
        },
      }, async ({ remote, signal: attemptSignal, known, onProgress }) => {
        let start = known;
        if (start === undefined) {
          const partialSize = mayResume || resumedFrom !== undefined ? (await stat(partial).catch(() => null))?.size : 0;
          start = safeResumeOffset(partialSize, size);
        }
        resumedFrom ??= start;
        const file = await remote.open(source, 'r');
        const handle = await open(partial, start > 0 ? 'r+' : 'w');
        try {
          tracker?.start(size, start);
          await pipeline({ source: file, target: localEndpoint(handle), size, start, signal: attemptSignal, onProgress });
        } catch (error) {
          // Drop the region that may contain holes so a later process can trust the size.
          if (error.contiguous !== undefined) await handle.truncate(error.contiguous).catch(() => {});
          throw error;
        } finally {
          await handle.close();
        }
        await file.close();
      });
      return { resumedFrom, compressed };
    };
    try {
      const outcome = await this.#transferVerified({
        transfer, resume,
        verify: async () => {
          if (!verify) return undefined;
          tracker?.phase('verifying');
          const [local, remote] = await Promise.all([hashLocalFile(partial, signal), this.hashRemote(server, source, { signal })]);
          return local === remote ? local : false;
        },
        discard: () => unlink(partial).catch(() => {}),
      });
      await rename(partial, destination);
      await keepTime();
      return { path: destination, ...this.#report({ size, startedAt, ...outcome }) };
    } catch (error) {
      if (signal?.aborted) throw error;
      throw /^(Download failed|SHA-256|Unable to compute)/.test(error.message) ? error : describeFailure('Download', source, error);
    }
  }
}
