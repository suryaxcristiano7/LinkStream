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

test('deflate seek beyond frontier queues, replaces, cancels, auto-jumps (v1.0.4)', async () => {
  const states = [];
  const video = { style: {}, paused: false, error: null, addEventListener() {}, removeEventListener() {} };
  const p = new WasmPlayer({ video, log: () => {}, onState: (s) => states.push(s) });
  let pct = 20;
  p.mode = 'mse-remux';
  p._growing = true;
  p.duration = 100;
  p._loadArgs = { engine: { size: 1000, get availablePercent() { return pct; }, availableBytes: 200, progress: { speedBps: 100 } } };
  const jumps = [];
  p._requestSeek = async (t) => { jumps.push(t); return { seeked: t }; };

  // Beyond frontier (20s): queued, no teardown, state emitted with ETA.
  const r1 = await p.seek(80);
  assert.equal(r1.queued, true);
  assert.ok(states.some((s) => s.type === 'seek-queued' && s.target === 80 && s.etaSeconds > 0));
  // New seek replaces queued target.
  await p.seek(90);
  assert.equal(p._seekQueue.target, 90);
  // Frontier reaches target -> auto-jump executes the queued seek.
  pct = 95;
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(jumps, [90]);
  assert.ok(states.some((s) => s.type === 'seek-queue-done' && s.target === 90));
  assert.equal(p._seekQueue, null);
  // Queue again, then seek back inside frontier cancels and executes.
  pct = 20;
  await p.seek(70);
  assert.equal(p._seekQueue.target, 70);
  await p.seek(10);
  assert.equal(p._seekQueue, null);
  assert.ok(states.some((s) => s.type === 'seek-queue-cancelled'));
  assert.deepEqual(jumps, [90, 10]);
  p.destroy();
});

test('video error 4 suppressed during seek transition only', () => {
  const states = [];
  const video = { style: {}, paused: false, error: { code: 4 }, addEventListener() {}, removeEventListener() {} };
  const p = new WasmPlayer({ video, log: () => {}, onState: (s) => states.push(s) });
  p._seekTransitionUntil = Date.now() + 5000;
  p._onVideoError();
  assert.equal(states.filter((s) => s.type === 'error').length, 0);
  p._seekTransitionUntil = 0;
  p._onVideoError();
  assert.equal(states.filter((s) => s.type === 'error').length, 1);
  p.destroy();
});

test('av-sync: audio held muted until video frame presented (v1.0.5)', async () => {
  const logs = [];
  const states = [];
  let frameCb = null;
  const video = {
    style: {}, paused: true, muted: false, volume: 1, readyState: 2, seeking: false,
    currentTime: 41.9, error: null,
    addEventListener() {}, removeEventListener() {},
    requestVideoFrameCallback(cb) { frameCb = cb; },
    async play() { this.paused = false; },
    pause() { this.paused = true; },
  };
  const p = new WasmPlayer({ video, log: (m) => logs.push(m), onState: (s) => states.push(s) });
  p.mode = 'mse-remux';
  p._needsAvSync = true;
  const playPromise = p.play();
  // Audio must be muted while no frame has been presented yet.
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(video.muted, true, 'audio muted before first presented frame');
  assert.equal(p._holdMuted, true);
  // Present the frame at the seek target.
  frameCb(performance.now(), { mediaTime: 42.0, presentedFrames: 7 });
  await playPromise;
  assert.equal(video.muted, false, 'audio unmuted after frame presented');
  const sync = states.find((s) => s.type === 'av-sync');
  assert.ok(sync, 'av-sync state emitted');
  assert.ok(sync.audioStartMs >= sync.videoFrameMs,
    `audio start ${sync.audioStartMs}ms must not precede video frame ${sync.videoFrameMs}ms`);
  assert.ok(logs.some((l) => /av-sync hold/.test(l)));
  assert.ok(logs.some((l) => /av-sync audio-start/.test(l)));
  p.destroy();
});

test('setAudioTrack: unknown id throws, same id is a no-op (v1.0.5)', async () => {
  const p = new WasmPlayer({ log: () => {}, onState: () => {} });
  p.mode = 'mse-remux';
  p.tracks.audio = [
    { id: 2, codec: 'aac', language: 'hin', languageName: 'Hindi', canDecode: true },
    { id: 4, codec: 'aac', language: 'tam', languageName: 'Tamil', canDecode: true },
  ];
  p._audioId = 2;
  await assert.rejects(() => p.setAudioTrack(99), /not in track list/);
  const res = await p.setAudioTrack(2);
  assert.equal(res.unchanged, true);
  assert.equal(res.languageName, 'Hindi');
  p.destroy();
});
