import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WasmPlayer } from '../js/player.js';

test('diagnostics: identical errors capped at 2 per load (no spam)', () => {
  const logs = [];
  const p = new WasmPlayer({ log: (m) => logs.push(m), onState: () => {} });
  for (let i = 0; i < 6; i++) {
    p._diag('decode', 'direct-play', null, new Error('The element has no supported sources.'));
  }
  assert.equal(logs.filter((l) => l.includes('no supported sources')).length, 2);
});

test('_loadDirect throws on video error with ZIP-wrapper diagnosis', async () => {
  const listeners = {};
  const video = {
    style: {}, error: { code: 4 }, duration: NaN,
    addEventListener: (t, f) => { listeners[t] = f; },
    removeEventListener: () => {},
    load() { listeners.error?.(); },
  };
  const p = new WasmPlayer({ video, log: () => {}, onState: () => {} });
  p._loadArgs = { url: 'https://ddl.example/movie.mkv.zip', filename: 'movie.mkv.zip' };
  await assert.rejects(() => p._loadDirect('test'), /ZIP archive wrapper/);
});

import fs from 'node:fs';
import { parseMatroskaSeekHead, growingReadDecision } from '../js/player.js';

test('parseMatroskaSeekHead: cues-at-end fixture offsets', () => {
  const head = fs.readFileSync(new URL('./media/test-h264-eac3-ass.mkv', import.meta.url)).subarray(0, 256 * 1024);
  const entries = parseMatroskaSeekHead(head);
  const cues = entries.find((e) => e.name === 'Cues');
  assert.ok(cues, `entries=${JSON.stringify(entries)}`);
  assert.equal(cues.start, 1668140); // 100.0% of the 1,668,324-byte file
  assert.ok(entries.some((e) => e.name === 'Tracks' && e.start < 1024));
  assert.deepEqual(parseMatroskaSeekHead(new Uint8Array([0, 1, 2, 3])), []);
  assert.deepEqual(parseMatroskaSeekHead(null), []);
});

test('growingReadDecision: metadata zeros, media waits, inflated real', () => {
  const base = { size: 2_739_139_070, available: 10 * 1024 * 1024, complete: false, metadataStarts: [2_739_000_000] };
  // Cues read at end of file while 0.4% inflated -> zeros (the v1.0.2 stall)
  assert.equal(growingReadDecision({ ...base, start: 2_739_000_000, end: 2_739_000_016 }), 'zeros');
  // Sequential cluster read straddling frontier -> wait
  assert.equal(growingReadDecision({ ...base, start: 9 * 1024 * 1024, end: 11 * 1024 * 1024 }), 'wait');
  // Cluster read just ahead of frontier -> wait (honest buffering)
  assert.equal(growingReadDecision({ ...base, start: 12 * 1024 * 1024, end: 13 * 1024 * 1024 }), 'wait');
  // Far read during initial demux (unknown metadata) -> zeros
  assert.equal(growingReadDecision({ ...base, metadataStarts: [], demuxPhase: true, start: 2_000_000_000, end: 2_000_000_100 }), 'zeros');
  // Far read after demux = seek-ahead media -> wait, never fake zeros
  assert.equal(growingReadDecision({ ...base, metadataStarts: [], demuxPhase: false, start: 2_000_000_000, end: 2_000_000_100 }), 'wait');
  // Inflated / complete -> real
  assert.equal(growingReadDecision({ ...base, start: 0, end: 1024 }), 'real');
  assert.equal(growingReadDecision({ ...base, complete: true, start: 2_739_000_000, end: 2_739_000_016 }), 'real');
});
