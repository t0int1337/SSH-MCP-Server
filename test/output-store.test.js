import assert from 'node:assert/strict';
import test from 'node:test';
import { ExecutionOutputStore, utf8Page } from '../src/execution/output-store.js';

test('large execution output can be reconstructed exactly from small UTF-8 pages', () => {
  const store = new ExecutionOutputStore();
  const stdout = 'ığüşöç İ ω 🦊\n'.repeat(2000);
  const stderr = 'hata ω\n'.repeat(100);
  const preview = store.present('windows', { stdout, stderr, code: 0, truncated: false }, 100);
  assert.equal(preview.outputPaged, true);
  for (const [stream, expected] of [['stdout', stdout], ['stderr', stderr]]) {
    let result = ''; let offset = 0;
    while (true) {
      const page = store.read(preview.outputId, { stream, offset, maxBytes: 5 });
      result += page.content;
      assert.ok(!page.content.includes('\ufffd'));
      if (page.eof) break;
      assert.ok(page.nextOffset > offset);
      offset = page.nextOffset;
    }
    assert.equal(result, expected);
  }
});

test('an incomplete live UTF-8 code point is held until its remaining bytes arrive', () => {
  const bytes = Buffer.from('AωB');
  assert.deepEqual(utf8Page(bytes.subarray(0, 2), 0, 4, false), { offset: 0, nextOffset: 1, content: 'A' });
  assert.equal(utf8Page(bytes, 1, 4, false).content, 'ωB');
});

test('retained execution output has a bounded cache and validates read ranges', () => {
  const store = new ExecutionOutputStore({ maxBytes: 128 });
  const one = store.present('one', { stdout: 'x'.repeat(90), stderr: '' }, 16);
  const two = store.present('two', { stdout: 'y'.repeat(90), stderr: '' }, 16);
  assert.throws(() => store.read(one.outputId), /evicted/);
  assert.equal(store.read(two.outputId).content, 'y'.repeat(90));
  assert.throws(() => store.read(two.outputId, { offset: -1 }), /offset/);
});
