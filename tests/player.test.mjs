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
