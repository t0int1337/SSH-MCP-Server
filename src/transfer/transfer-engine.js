import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

export const CHUNK_SIZE = 32 * 1024;
const CONCURRENCY = 64;
// Chunks complete out of order. Bounding how far ahead of the oldest unfinished
// chunk a transfer may run bounds where a partial file can contain holes.
export const MAX_SPAN = 8 * 1024 * 1024;

/** Where a partial file of this size can safely be continued. */
export function safeResumeOffset(partialSize, totalSize) {
  if (!partialSize || partialSize > totalSize) return 0;
  return Math.max(0, partialSize - MAX_SPAN);
}

/**
 * Copy [start, size) with a sliding window of parallel requests.
 * source.read(buffer, length, position) resolves to the bytes read (short reads are fine);
 * target.write(buffer, length, position) resolves when written.
 * A failure carries `contiguous`: everything before that offset is written.
 */
export async function pipeline({ source, target, size, start = 0, signal, onProgress }) {
  const finished = new Map();
  let next = start;
  let contiguous = start;
  let failure = null;
  let waiting = [];
  const wake = () => { for (const resolve of waiting.splice(0)) resolve(); };
  const abort = () => { failure ||= signal.reason instanceof Error ? signal.reason : new Error('Transfer cancelled'); wake(); };
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });

  const worker = async () => {
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
    while (!failure && next < size) {
      if (next - contiguous >= MAX_SPAN) {
        await new Promise((resolve) => waiting.push(resolve));
        continue;
      }
      const position = next;
      const length = Math.min(CHUNK_SIZE, size - position);
      next += length;
      let done = 0;
      while (done < length && !failure) {
        const count = await source.read(buffer, length - done, position + done);
        if (!count) throw new Error('The source file became shorter during the transfer');
        if (failure) return;
        await target.write(buffer, count, position + done);
        done += count;
      }
      if (done < length) return;
      finished.set(position, length);
      while (finished.has(contiguous)) {
        const completed = finished.get(contiguous);
        finished.delete(contiguous);
        contiguous += completed;
      }
      wake();
      onProgress?.(contiguous);
    }
  };
  const guarded = () => worker().catch((error) => { failure ||= error; wake(); });
  // On abort do not wait for requests that a dead connection will never answer.
  const aborted = new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }));
  await Promise.race([Promise.all(Array.from({ length: CONCURRENCY }, guarded)), aborted]);
  signal?.removeEventListener('abort', abort);
  if (failure) throw Object.assign(failure, { contiguous });
  return contiguous;
}

function promisify(run) {
  return new Promise((resolve, reject) => run((error, value) => error ? reject(error) : resolve(value)));
}

/** Promise view of the ssh2 SFTP calls used by transfers. */
export function sftpClient(sftp) {
  return {
    stat: (path) => promisify((done) => sftp.stat(path, done)),
    lstat: (path) => promisify((done) => sftp.lstat(path, done)),
    realpath: (path) => promisify((done) => sftp.realpath(path, done)),
    unlink: (path) => promisify((done) => sftp.unlink(path, done)),
    chmod: (path, mode) => promisify((done) => sftp.chmod(path, mode, done)),
    chown: (path, uid, gid) => promisify((done) => sftp.chown(path, uid, gid, done)),
    utimes: (path, atime, mtime) => promisify((done) => sftp.utimes(path, atime, mtime, done)),
    open: async (path, flags) => {
      const handle = await promisify((done) => sftp.open(path, flags, done));
      return {
        read: (buffer, length, position) => promisify((done) => sftp.read(handle, buffer, 0, length, position, done)),
        write: (buffer, length, position) => promisify((done) => sftp.write(handle, buffer, 0, length, position, done)),
        truncate: (length) => promisify((done) => sftp.fsetstat(handle, { size: length }, done)),
        close: () => promisify((done) => sftp.close(handle, done)),
      };
    },
    // SFTP rename refuses to overwrite; OpenSSH's POSIX extension replaces atomically.
    replace: async (from, to) => {
      try {
        await promisify((done) => sftp.ext_openssh_rename(from, to, done));
      } catch (original) {
        try {
          await promisify((done) => sftp.rename(from, to, done));
        } catch {
          throw original;
        }
      }
    },
  };
}

export function localEndpoint(handle) {
  return {
    read: async (buffer, length, position) => (await handle.read(buffer, 0, length, position)).bytesRead,
    write: async (buffer, length, position) => {
      for (let done = 0; done < length;) done += (await handle.write(buffer, done, length - done, position + done)).bytesWritten;
    },
  };
}

export async function hashLocalFile(path, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024, signal })) hash.update(chunk);
  return hash.digest('hex');
}
