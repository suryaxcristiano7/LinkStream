// Node tests for the pure helpers in js/chunk-engine.js (no browser APIs).
// Run: node --test tests/chunk-engine.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkRanges, chunkCount, chunksForRange, mergeRanges, pickNextChunk,
  serializeBitmap, restoreBitmap, aggregateBitmap, downloadedBytesFor,
  classifyHttpStatus, redactUrl, proxyUrlFor, hashString,
} from '../js/chunk-engine.js';

const MiB = 1024 * 1024;

test('chunkRanges splits evenly with a short last chunk', () => {
  assert.deepEqual(chunkRanges(10, 4), [
    { index: 0, start: 0, end: 4, length: 4 },
    { index: 1, start: 4, end: 8, length: 4 },
    { index: 2, start: 8, end: 10, length: 2 },
  ]);
  assert.deepEqual(chunkRanges(0, 4), []);
  assert.equal(chunkCount(5 * MiB, 2 * MiB), 3);
  assert.throws(() => chunkRanges(10, 0), RangeError);
});

test('chunksForRange covers [start,end) exactly', () => {
  assert.deepEqual(chunksForRange(0, 1, 4, 3), [0]);
  assert.deepEqual(chunksForRange(3, 5, 4, 3), [0, 1]);
  assert.deepEqual(chunksForRange(4, 8, 4, 3), [1]);
  assert.deepEqual(chunksForRange(8, 100, 4, 3), [2]); // clamped to totalChunks
  assert.deepEqual(chunksForRange(5, 5, 4, 3), []);
});

test('mergeRanges merges runs and clamps the last chunk to size', () => {
  const bitmap = new Uint8Array([1, 1, 0, 1, 0, 1, 1]);
  assert.deepEqual(mergeRanges(bitmap, 4, 26), [[0, 8], [12, 16], [20, 26]]);
  assert.deepEqual(mergeRanges(new Uint8Array(3), 4, 12), []);
  assert.deepEqual(mergeRanges(new Uint8Array([1, 1, 1]), 4, 10), [[0, 10]]);
});

test('pickNextChunk: sequential fill from 0 by default', () => {
  const bitmap = new Uint8Array([1, 1, 0, 0, 0]);
  assert.equal(pickNextChunk({ bitmap, inFlight: new Set(), urgent: new Set(), playheadChunk: 0 }), 2);
});

test('pickNextChunk: playhead window beats sequential fill', () => {
  const bitmap = new Uint8Array(20);
  bitmap[0] = 1;
  // Playhead at chunk 10 → next pick is 10, not the sequential hole at 1.
  assert.equal(pickNextChunk({ bitmap, inFlight: [], urgent: [], playheadChunk: 10, windowSize: 8 }), 10);
});

test('pickNextChunk: urgent seek chunk jumps the whole queue', () => {
  const bitmap = new Uint8Array(50);
  // Sequential + playhead work pending at low indices, seek lands at 40.
  const pick = pickNextChunk({
    bitmap, inFlight: new Set([0, 1, 2]), urgent: new Set([41, 40]), playheadChunk: 3, windowSize: 8,
  });
  assert.equal(pick, 40); // lowest urgent first
});

test('pickNextChunk: skips downloaded and in-flight, -1 when done', () => {
  const bitmap = new Uint8Array([1, 0, 1, 0]);
  assert.equal(pickNextChunk({ bitmap, inFlight: new Set([1]), urgent: new Set([1, 3]), playheadChunk: 0 }), 3);
  assert.equal(pickNextChunk({ bitmap: new Uint8Array([1, 1]), inFlight: [], urgent: [], playheadChunk: 0 }), -1);
  assert.equal(pickNextChunk({ bitmap: new Uint8Array([0, 0]), inFlight: new Set([0, 1]), urgent: [], playheadChunk: 0 }), -1);
});

test('pickNextChunk: window exhausted falls back to sequential holes', () => {
  const bitmap = new Uint8Array(20).fill(1);
  bitmap[2] = 0; // old hole behind the playhead
  assert.equal(pickNextChunk({ bitmap, inFlight: [], urgent: [], playheadChunk: 15, windowSize: 8 }), 2);
});

test('bitmap serialize/restore round-trip (resume)', () => {
  const bitmap = new Uint8Array([1, 0, 1, 1, 0]);
  const saved = { size: 18, chunkSize: 4, storageKind: 'opfs', bitmap: serializeBitmap(bitmap) };
  assert.deepEqual(
    [...restoreBitmap(saved, { size: 18, chunkSize: 4, totalChunks: 5 })],
    [1, 0, 1, 1, 0],
  );
});

test('restoreBitmap rejects mismatched or non-persistent saves', () => {
  const base = { size: 18, chunkSize: 4, storageKind: 'opfs', bitmap: '10110' };
  const want = { size: 18, chunkSize: 4, totalChunks: 5 };
  assert.equal(restoreBitmap({ ...base, size: 19 }, want), null); // different file
  assert.equal(restoreBitmap({ ...base, chunkSize: 8 }, want), null); // different chunking
  assert.equal(restoreBitmap({ ...base, bitmap: '101' }, want), null); // corrupt length
  assert.equal(restoreBitmap({ ...base, storageKind: 'memory' }, want), null); // died with tab
  assert.equal(restoreBitmap(null, want), null);
  assert.equal(restoreBitmap('garbage', want), null);
});

test('aggregateBitmap caps grid cells and reports fractions', () => {
  const small = new Uint8Array([1, 0, 1]);
  assert.deepEqual(aggregateBitmap(small, 600), [1, 0, 1]);
  const big = new Uint8Array(1200).fill(1);
  big[0] = 0; big[1] = 0; // first cell (2 chunks) fully missing
  const cells = aggregateBitmap(big, 600);
  assert.equal(cells.length, 600);
  assert.equal(cells[0], 0);
  assert.equal(cells[1], 1);
  const half = new Uint8Array(1200);
  half[0] = 1; // first cell half present
  assert.equal(aggregateBitmap(half, 600)[0], 0.5);
});

test('downloadedBytesFor accounts for the short last chunk', () => {
  assert.equal(downloadedBytesFor(new Uint8Array([1, 1, 1]), 4, 10), 10);
  assert.equal(downloadedBytesFor(new Uint8Array([0, 0, 1]), 4, 10), 2);
  assert.equal(downloadedBytesFor(new Uint8Array(3), 4, 10), 0);
});

test('classifyHttpStatus: only 429/5xx retry; 403 means re-resolve', () => {
  assert.equal(classifyHttpStatus(403).retryable, false);
  assert.equal(classifyHttpStatus(403).kind, 'forbidden');
  assert.match(classifyHttpStatus(403).hint, /re-resolve/);
  assert.equal(classifyHttpStatus(404).retryable, false);
  assert.equal(classifyHttpStatus(429).retryable, true);
  assert.equal(classifyHttpStatus(503).retryable, true);
  assert.equal(classifyHttpStatus(416).retryable, false);
});

test('redactUrl strips token-like params, keeps the rest', () => {
  const out = redactUrl('https://cdn.example.com/v.mp4?token=abc123&id=42&sig=xyz');
  assert.ok(!out.includes('abc123') && !out.includes('xyz'));
  assert.ok(out.includes('id=42'));
});

test('proxyUrlFor builds {proxyBase}/proxy?url=&token=', () => {
  assert.equal(
    proxyUrlFor('https://a.b/c d.mp4?x=1', 'https://proxy.example.com/', 'sekret'),
    'https://proxy.example.com/proxy?url=https%3A%2F%2Fa.b%2Fc%20d.mp4%3Fx%3D1&token=sekret',
  );
  assert.equal(proxyUrlFor('https://a.b/f', 'https://p.example.com', ''), 'https://p.example.com/proxy?url=https%3A%2F%2Fa.b%2Ff');
});

test('hashString is stable and input-sensitive', () => {
  assert.equal(hashString('https://a.b/f|123'), hashString('https://a.b/f|123'));
  assert.notEqual(hashString('https://a.b/f|123'), hashString('https://a.b/f|124'));
});

test('probe fetch uses referrerPolicy no-referrer', async () => {
  const { ChunkEngine } = await import('../js/chunk-engine.js');
  const original = globalThis.fetch;
  let seenOpts = null;
  globalThis.fetch = async (url, opts) => {
    seenOpts = opts;
    return new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/1000', 'content-type': 'video/x-matroska' } });
  };
  try {
    const info = await ChunkEngine.probe('https://cdn.example.com/movie.mkv', {});
    assert.equal(info.size, 1000);
    assert.equal(seenOpts.referrerPolicy, 'no-referrer');
  } finally { globalThis.fetch = original; }
});

test('growing frontier: read serves partial chunk before bitmap flush', async () => {
  const { ChunkEngine } = await import('../js/chunk-engine.js');
  const engine = new ChunkEngine({
    fetchUrl: 'https://cdn.example.com/movie.mkv.zip', size: 4 * MiB,
    filename: 'movie.mkv', chunkSize: 2 * MiB, acceptRanges: false,
  });
  assert.equal(engine.growing, true);
  assert.equal(engine.availableBytes, 0);
  const header = new Uint8Array(1000).fill(7);
  const pending = engine.read(0, 1000); // waits for frontier
  engine._setFrontier(1000, 0, [header]);
  assert.deepEqual(await pending, header);
  assert.equal(engine.availableBytes, 1000);
  assert.equal(engine.bitmap[0], 0); // not flushed, yet readable
  assert.equal(engine.progress.growing, true);
  engine.destroy();
});

test('pickNextChunk: fill forward from seek point before middle (v1.0.4)', () => {
  const bitmap = new Uint8Array(20).fill(1);
  bitmap[2] = 0;   // skipped middle
  bitmap[12] = 0;  // ahead of seek point
  // Window (10-11) done; forward fill must pick 12, NOT the middle hole 2.
  assert.equal(pickNextChunk({ bitmap, inFlight: [], urgent: [], playheadChunk: 10, windowSize: 2 }), 12);
  bitmap[12] = 1;
  // Forward exhausted -> wrap backfills the middle so file completes.
  assert.equal(pickNextChunk({ bitmap, inFlight: [], urgent: [], playheadChunk: 10, windowSize: 2 }), 2);
});

test('seekToByte: urgent seek chunks, stale urgent dropped, middle aborted', async () => {
  const { ChunkEngine } = await import('../js/chunk-engine.js');
  const logs = [];
  const engine = new ChunkEngine({
    fetchUrl: 'https://cdn.example.com/movie.mkv', size: 100 * MiB,
    filename: 'movie.mkv', chunkSize: 2 * MiB, log: (e) => logs.push(e),
  });
  engine.urgent.add(3); // stale urgent from earlier position
  let abortedMiddle = false; let abortedNear = false;
  engine.controllers.set(5, { abort: () => { abortedMiddle = true; } });
  engine.controllers.set(41, { abort: () => { abortedNear = true; } });
  const idx = engine.seekToByte(40 * 2 * MiB);
  assert.equal(idx, 40);
  assert.equal(engine.playheadChunk, 40);
  assert.ok(engine.urgent.has(40) && engine.urgent.has(43));
  assert.ok(!engine.urgent.has(3), 'stale urgent dropped');
  assert.equal(abortedMiddle, true, 'in-flight middle chunk aborted');
  assert.equal(abortedNear, false, 'near-seek chunk kept');
  assert.ok(logs.some((l) => l.technique === 'seek-priority'));
  engine.destroy();
});

test('pickNextChunk: fillHold pauses sequential fill while urgent pending', () => {
  const bitmap = new Uint8Array(30);
  // Urgent seek chunk 20 in flight; window done; fill must NOT start middle.
  assert.equal(pickNextChunk({ bitmap, inFlight: new Set([20]), urgent: new Set([20]), playheadChunk: 20, windowSize: 1, fillHold: true }), -1);
  // Urgent landed -> fill resumes forward from playhead.
  bitmap[20] = 1;
  assert.equal(pickNextChunk({ bitmap, inFlight: [], urgent: new Set(), playheadChunk: 20, windowSize: 1, fillHold: true }), 21);
});
