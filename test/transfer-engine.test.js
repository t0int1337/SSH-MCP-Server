import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CHUNK_SIZE, MAX_SPAN, pipeline, safeResumeOffset } from '../src/transfer/transfer-engine.js';
import { TransferTracker } from '../src/transfer/transfer-tracker.js';

function memory(data, { shortReads = false } = {}) {
  return {
    data,
    read: async (buffer, length, position) => {
      const count = Math.min(length, shortReads ? 1_000 + position % 7_000 : length, data.length - position);
      await (position % 3 ? delay(0) : undefined);
      return data.copy(buffer, 0, position, position + count);
    },
    write: async (buffer, length, position) => {
      const copy = Buffer.from(buffer.subarray(0, length));
      await (position % 5 ? delay(0) : undefined);
      copy.copy(data, position);
    },
  };
}

test('the pipeline handles short reads, a start offset, and ordered progress', async () => {
  const source = memory(randomBytes(CHUNK_SIZE * 70 + 123), { shortReads: true });
  const target = memory(Buffer.alloc(source.data.length));
  const start = CHUNK_SIZE * 3 + 5;
  const progress = [];
  await pipeline({ source, target, size: source.data.length, start, onProgress: (bytes) => progress.push(bytes) });
  assert.ok(target.data.subarray(start).equals(source.data.subarray(start)));
  assert.ok(target.data.subarray(0, start).every((byte) => byte === 0));
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
  assert.equal(progress.at(-1), source.data.length);
});

test('a failure reports only data without holes, within the bounded span', async () => {
  const source = memory(randomBytes(MAX_SPAN * 2));
  const target = memory(Buffer.alloc(source.data.length));
  let highest = 0;
  const stuckAt = CHUNK_SIZE * 2;
  const original = target.write;
  target.write = async (buffer, length, position) => {
    if (position === stuckAt) { await delay(150); throw new Error('disk full'); }
    highest = Math.max(highest, position + length);
    return original(buffer, length, position);
  };
  await assert.rejects(pipeline({ source, target, size: source.data.length }), (error) => {
    assert.match(error.message, /disk full/);
    assert.equal(error.contiguous, stuckAt);
    return true;
  });
  assert.ok(highest > stuckAt, 'later chunks were written, so the partial file does have a hole');
  assert.ok(safeResumeOffset(highest, source.data.length) <= stuckAt, 'resuming from the size alone skips the hole');
});

test('aborting does not wait for requests that never answer', async () => {
  const controller = new AbortController();
  const source = { read: () => new Promise(() => {}) };
  setTimeout(() => controller.abort(new Error('stop')), 20);
  await assert.rejects(pipeline({ source, target: {}, size: 100_000, signal: controller.signal }), /stop/);
});

test('resume offsets never trust an impossible partial file', () => {
  assert.equal(safeResumeOffset(undefined, 100), 0);
  assert.equal(safeResumeOffset(200, 100), 0);
  assert.equal(safeResumeOffset(MAX_SPAN + 10, MAX_SPAN * 2), 10);
});

test('the tracker reports progress, results, errors, and cancellation', async () => {
  const tracker = new TransferTracker();
  let release;
  const running = tracker.start({ kind: 'upload' }, async ({ start, progress }) => {
    start(1_000, 200);
    await delay(300);
    progress(600);
    await new Promise((resolve) => { release = resolve; });
    return { ok: true };
  });
  await delay(400);
  const status = await tracker.status(running.id);
  assert.equal(status.percent, 60);
  assert.equal(status.resumedFrom, 200);
  assert.ok(status.megabytesPerSecond >= 0 && status.etaSeconds >= 0);
  release();
  assert.deepEqual((await tracker.status(running.id, 1_000)).result, { ok: true });

  const cancelled = tracker.start({ kind: 'copy' }, ({ signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
  assert.equal((await tracker.cancel(cancelled.id)).status, 'cancelled');
  const failed = tracker.start({ kind: 'copy' }, async () => { throw new Error('boom'); });
  await assert.rejects(failed.promise, /boom/);
  assert.equal((await tracker.status(failed.id)).error, 'boom');
  assert.equal((await tracker.status()).length, 3);
  await assert.rejects(tracker.status('nope'), /Unknown transfer/);
});
