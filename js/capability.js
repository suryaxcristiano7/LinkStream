// LinkStream capability probe. Clean-room; no third-party code.
// probeCapabilities() never throws: every probe is individually guarded and
// reports { name, ok, detail } so the diagnosis engine can render it as-is.

const VIDEO_PROBES = [
  // [name, codec string, width, height]
  ['WebCodecs H.264 High 1080p', 'avc1.640028', 1920, 1080],
  ['WebCodecs HEVC Main 1080p', 'hev1.1.6.L123.B0', 1920, 1080],
  ['WebCodecs HEVC Main10 1080p', 'hev1.2.4.L123.B0', 1920, 1080],
  ['WebCodecs HEVC Main10 4K', 'hev1.2.4.L153.B0', 3840, 2160],
  ['WebCodecs VP9 1080p', 'vp09.00.10.08', 1920, 1080],
  ['WebCodecs AV1 1080p', 'av01.0.08M.08', 1920, 1080],
];

const AUDIO_PROBES = [
  ['WebCodecs Opus', { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 }],
  ['WebCodecs AAC-LC', { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2 }],
  ['WebCodecs FLAC', { codec: 'flac', sampleRate: 48000, numberOfChannels: 2 }],
];

// Minimal module using a v128.const (SIMD) instruction; validate() returns
// false on engines without WASM SIMD. Same feature-detect shape JASSUB uses.
const SIMD_MODULE = Uint8Array.of(
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 43, 1, 41, 0,
  253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 253, 12, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 253, 128, 2, 11,
);

async function probe(name, fn) {
  try {
    const r = await fn();
    if (r && typeof r === 'object' && 'ok' in r) return { name, ok: !!r.ok, detail: String(r.detail ?? '') };
    return { name, ok: !!r, detail: r ? 'supported' : 'not supported' };
  } catch (err) {
    return { name, ok: false, detail: String(err?.message ?? err) };
  }
}

export async function probeCapabilities() {
  const out = [];
  const g = globalThis;

  for (const [name, codec, w, h] of VIDEO_PROBES) {
    out.push(await probe(name, async () => {
      if (typeof g.VideoDecoder === 'undefined') return { ok: false, detail: 'VideoDecoder undefined (WebCodecs unavailable)' };
      const cfg = { codec, codedWidth: w, codedHeight: h, hardwareAcceleration: 'prefer-hardware' };
      const res = await g.VideoDecoder.isConfigSupported(cfg);
      return { ok: !!res?.supported, detail: `${codec} ${w}x${h} isConfigSupported=${!!res?.supported}` };
    }));
  }

  for (const [name, cfg] of AUDIO_PROBES) {
    out.push(await probe(name, async () => {
      if (typeof g.AudioDecoder === 'undefined') return { ok: false, detail: 'AudioDecoder undefined' };
      const res = await g.AudioDecoder.isConfigSupported(cfg);
      return { ok: !!res?.supported, detail: `${cfg.codec} isConfigSupported=${!!res?.supported}` };
    }));
  }

  out.push(await probe('WebAssembly', () => ({
    ok: typeof g.WebAssembly !== 'undefined',
    detail: typeof g.WebAssembly !== 'undefined' ? 'available' : 'undefined',
  })));

  out.push(await probe('WASM SIMD', () => {
    if (typeof g.WebAssembly === 'undefined') return { ok: false, detail: 'WebAssembly undefined' };
    const ok = g.WebAssembly.validate(SIMD_MODULE);
    return { ok, detail: ok ? 'v128 module validates (libass/FFmpeg-WASM fast path)' : 'v128 module rejected; scalar WASM fallback' };
  }));

  out.push(await probe('SharedArrayBuffer / crossOriginIsolated', () => {
    const sab = typeof g.SharedArrayBuffer !== 'undefined';
    const coi = g.crossOriginIsolated === true;
    return {
      ok: sab && coi,
      detail: `SharedArrayBuffer=${sab} crossOriginIsolated=${coi}` +
        (coi ? '' : ' (needs COOP/COEP headers; JASSUB + threaded WASM fall back to single-thread)'),
    };
  }));

  out.push(await probe('OPFS (Origin Private File System)', async () => {
    const storage = g.navigator?.storage;
    if (!storage?.getDirectory) return { ok: false, detail: 'navigator.storage.getDirectory undefined' };
    await storage.getDirectory();
    let detail = 'getDirectory() ok';
    try {
      const est = await storage.estimate?.();
      if (est) detail += `; usage=${est.usage ?? '?'} quota=${est.quota ?? '?'}`;
      const persisted = await storage.persisted?.();
      detail += `; persisted=${persisted}`;
    } catch (err) {
      detail += `; estimate/persisted failed: ${err?.message ?? err}`;
    }
    return { ok: true, detail };
  }));

  const mseTypes = [
    ['MSE MP4 H.264+AAC', 'video/mp4; codecs="avc1.640028,mp4a.40.2"'],
    ['MSE MP4 HEVC Main', 'video/mp4; codecs="hev1.1.6.L123.B0,mp4a.40.2"'],
    ['MSE MP4 HEVC Main10', 'video/mp4; codecs="hev1.2.4.L123.B0,mp4a.40.2"'],
    ['MSE WebM VP9+Opus', 'video/webm; codecs="vp09.00.10.08,opus"'],
  ];
  for (const [name, type] of mseTypes) {
    out.push(await probe(name, () => {
      if (typeof g.MediaSource === 'undefined') return { ok: false, detail: 'MediaSource undefined' };
      const ok = g.MediaSource.isTypeSupported(type);
      return { ok, detail: `isTypeSupported(${type})=${ok}` };
    }));
  }

  out.push(await probe('AudioWorklet', () => {
    const ok = typeof g.AudioWorkletNode !== 'undefined' &&
      typeof g.AudioContext !== 'undefined' &&
      'audioWorklet' in g.AudioContext.prototype;
    return { ok, detail: ok ? 'AudioWorkletNode + context.audioWorklet present' : 'missing' };
  }));

  out.push(await probe('WebGPU', async () => {
    if (!g.navigator?.gpu) return { ok: false, detail: 'navigator.gpu undefined' };
    let detail = 'navigator.gpu present';
    try {
      const adapter = await Promise.race([
        g.navigator.gpu.requestAdapter(),
        new Promise((r) => setTimeout(() => r(null), 3000)),
      ]);
      detail += adapter ? '; adapter acquired' : '; no adapter (or timed out)';
      return { ok: !!adapter, detail };
    } catch (err) {
      return { ok: false, detail: `${detail}; requestAdapter failed: ${err?.message ?? err}` };
    }
  }));

  out.push(await probe('Native HLS (Safari)', () => {
    if (typeof document === 'undefined') return { ok: false, detail: 'no document' };
    const v = document.createElement('video');
    const r = v.canPlayType('application/vnd.apple.mpegurl');
    return { ok: !!r, detail: `canPlayType(application/vnd.apple.mpegurl)=${JSON.stringify(r)}` };
  }));

  out.push(await probe('Secure context', () => ({
    ok: g.isSecureContext === true,
    detail: `isSecureContext=${g.isSecureContext} (WebCodecs/OPFS/workers need HTTPS or localhost)`,
  })));

  return out;
}

export default probeCapabilities;
