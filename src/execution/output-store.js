import { randomUUID } from 'node:crypto';

export function utf8Page(buffer, offset, maxBytes, closed = true) {
  let start = offset;
  const continuation = (byte) => (byte & 0xc0) === 0x80;
  while (start < buffer.length && continuation(buffer[start])) start += 1;
  let end = Math.min(buffer.length, start + Math.max(4, maxBytes));
  while (end < buffer.length && end > start && continuation(buffer[end])) end -= 1;
  if (!closed && end === buffer.length && end > start) {
    let lead = end - 1;
    while (lead > start && continuation(buffer[lead])) lead -= 1;
    const b = buffer[lead];
    const length = b < 0x80 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1;
    if (lead + length > end) end = lead;
  }
  return { offset: start, nextOffset: end, content: buffer.subarray(start, end).toString('utf8') };
}

export class ExecutionOutputStore {
  constructor({ maxBytes = 64 * 1024 * 1024, ttlMs = 30 * 60_000 } = {}) {
    this.records = new Map();
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
  }

  #prune() {
    for (const [id, record] of this.records) if (record.expires <= Date.now()) this.records.delete(id);
    let size = Array.from(this.records.values()).reduce((sum, r) => sum + r.stdout.length + r.stderr.length, 0);
    while (size > this.maxBytes && this.records.size) {
      const id = this.records.keys().next().value;
      const record = this.records.get(id);
      size -= record.stdout.length + record.stderr.length;
      this.records.delete(id);
    }
  }

  present(server, result, previewBytes = 16 * 1024) {
    const stdout = Buffer.from(result.stdout || '');
    const stderr = Buffer.from(result.stderr || '');
    if (stdout.length + stderr.length <= previewBytes) return result;
    const id = randomUUID();
    this.records.set(id, { server, stdout, stderr, truncated: result.truncated, expires: Date.now() + this.ttlMs });
    this.#prune();
    const errBudget = Math.min(stderr.length, Math.floor(previewBytes / 4));
    const out = utf8Page(stdout, 0, previewBytes - errBudget);
    const err = errBudget ? utf8Page(stderr, 0, errBudget) : { content: '', nextOffset: 0 };
    return { ...result, stdout: out.content, stderr: err.content, outputId: id,
      outputPaged: true, stdoutNextOffset: out.nextOffset, stderrNextOffset: err.nextOffset,
      stdoutBytes: stdout.length, stderrBytes: stderr.length };
  }

  read(id, { stream = 'stdout', offset = 0, maxBytes = 8192 } = {}) {
    this.#prune();
    const record = this.records.get(id);
    if (!record) throw new Error('Execution output expired or was evicted; rerun with a log stream for incremental output');
    if (!['stdout', 'stderr'].includes(stream)) throw new Error('stream must be stdout or stderr');
    const buffer = record[stream];
    if (!Number.isInteger(offset) || offset < 0 || offset > buffer.length) throw new Error('Invalid output offset');
    if (!Number.isInteger(maxBytes) || maxBytes < 4 || maxBytes > 65_536) throw new Error('maxBytes must be between 4 and 65536');
    const page = utf8Page(buffer, offset, maxBytes);
    return { outputId: id, server: record.server, stream, ...page, bytes: buffer.length,
      eof: page.nextOffset >= buffer.length, captureTruncated: Boolean(record.truncated) };
  }
}
