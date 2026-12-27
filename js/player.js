// LinkStream WasmPlayer — "MX Player in the browser", clean-room.
// No MX Player code. Open-source parts only, lazy-loaded from jsDelivr:
//   mediabunny@1.66.8            demux (MKV/MP4/WebM/TS/...), Conversion, sinks
//   @mediabunny/ac3|dts|truehd   WASM FFmpeg audio decoders (only if codec present)
//   hls.js@1.7.5                 HLS via MSE (native HLS fallback on Safari)
//   jassub@2.5.39                libass WASM ASS/SSA rendering (only if ASS used)
//   matroska-subtitles@3.3.2     embedded MKV subtitle extraction
//
// Mode ladder for files: 'mse-remux' -> 'webcodecs' -> 'direct'.
// Every failure / mode transition emits BOTH log(...) and
// onState({type:'diagnostic', stage, technique, codec, error,
//          mediaErrorCode, detail}) for the diagnosis engine.
// Audio-track failure never stops video: it emits diagnostic +
// onState({type:'audio-error', ...}) and playback continues muted-by-failure.
//
// All browser globals are touched only inside methods, and every CDN import
// is dynamic, so importing this module in Node does not crash.

// Libraries are VENDORED in ../vendor (exact versions, licenses in
// vendor/licenses) so GitHub Pages serves everything same-origin: no CDN
// dependency, no COEP cross-origin failures, works offline after first load.
import { languageName } from './languages.js';

const VENDOR = new URL('../vendor/', import.meta.url).href;
const URLS = {
  mediabunny: `${VENDOR}mediabunny.min.mjs`,
  hls: `${VENDOR}hls.min.mjs`,
  jassub: `${VENDOR}jassub/jassub.js`,
  matroskaSubtitles: `${VENDOR}matroska-subtitles.min.js`, // browser bundle, global MatroskaSubtitles
};
// WASM audio decoder extensions. `bundle` is the package's own ESM bundle,
// which imports the bare specifier 'mediabunny' — it resolves only if
// index.html provides an importmap (see tests/player-notes.md). Without an
// importmap we fall back to the jsDelivr +esm build, whose rewritten
// mediabunny peer version we discover and adopt as our core instance so the
// decoder registers into the SAME Mediabunny instance that demuxes.
const WASM_AUDIO = {
  ac3:    { pkg: '@mediabunny/ac3',    register: 'registerAc3Decoder',    bundle: 'mediabunny-ac3.min.mjs' },
  eac3:   { pkg: '@mediabunny/ac3',    register: 'registerAc3Decoder',    bundle: 'mediabunny-ac3.min.mjs' },
  dts:    { pkg: '@mediabunny/dts',    register: 'registerDtsDecoder',    bundle: 'mediabunny-dts.min.mjs' },
  truehd: { pkg: '@mediabunny/truehd', register: 'registerTrueHdDecoder', bundle: 'mediabunny-truehd.min.mjs' },
};
const REGISTERED = Symbol.for('linkstream.wasmAudioRegistered');

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const errStr = (e) => String(e?.message ?? e ?? 'unknown error');

function parseSrtVtt(text) {
  const cues = [];
  const norm = text.replace(/\r\n?/g, '\n').replace(/^WEBVTT[^\n]*\n/, '');
  for (const block of norm.split(/\n\n+/)) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    const tIdx = lines.findIndex((l) => l.includes('-->'));
    if (tIdx === -1) continue;
    const m = lines[tIdx].match(/(\d+):(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d+):(\d{2}):(\d{2})[.,](\d{1,3})/)
      || lines[tIdx].match(/(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d{2}):(\d{2})[.,](\d{1,3})/);
    if (!m) continue;
    let start, end;
    if (m.length === 9) {
      start = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4].padEnd(3, '0')) / 1000;
      end = (+m[5]) * 3600 + (+m[6]) * 60 + (+m[7]) + (+m[8].padEnd(3, '0')) / 1000;
    } else {
      start = (+m[1]) * 60 + (+m[2]) + (+m[3].padEnd(3, '0')) / 1000;
      end = (+m[4]) * 60 + (+m[5]) + (+m[6].padEnd(3, '0')) / 1000;
    }
    const body = lines.slice(tIdx + 1).join('\n')
      .replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '').trim();
    if (body) cues.push({ start, end, text: body });
  }
  return cues.sort((a, b) => a.start - b.start);
}

function assTime(sec) {
  const cs = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60,
    s = Math.floor(cs / 100) % 60, c = cs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Growing-file demux (v1.0.3). Sequential engines (zip-deflate inflate,
// single-stream) produce the file prefix first; MKV Cues/Tags/Chapters sit
// at the END of the file and Mediabunny's getVideoTracks() follows the
// SeekHead to read them — on Surya's 2.7 GB file that read blocked until
// ~100% inflated (33 s stall, play() never started; proven by read-offset
// instrumentation: getVideoTracks reads Cues at 100.0% offset).
// Fix: exact reads (prefetchProfile 'none') + zero-filled bytes for
// not-yet-inflated METADATA ranges (SeekHead targets). Mediabunny tolerates
// zeroed Cues (abandons the index, scans clusters sequentially — seek
// inside the inflated portion still works). Media reads near the frontier
// still wait for inflation; nothing is faked.
// ---------------------------------------------------------------------------

const MKV_METADATA_IDS = {
  '1c53bb6b': 'Cues', '1254c367': 'Tags', '1043a770': 'Chapters',
  '1941a469': 'Attachments', '114d9b74': 'SeekHead',
};
const MKV_SEEK_NAMES = {
  ...MKV_METADATA_IDS,
  '1549a966': 'Info', '1654ae6b': 'Tracks', '1f43b675': 'Cluster',
};

function ebmlVintLen(b) {
  for (let i = 0; i < 8; i++) if (b & (0x80 >> i)) return i + 1;
  return 8;
}
function ebmlElement(buf, pos) {
  if (pos >= buf.length) return null;
  const idLen = ebmlVintLen(buf[pos]);
  if (pos + idLen > buf.length) return null;
  let id = '';
  for (let i = 0; i < idLen; i++) id += buf[pos + i].toString(16).padStart(2, '0');
  const sPos = pos + idLen;
  if (sPos >= buf.length) return null;
  const sLen = ebmlVintLen(buf[sPos]);
  if (sPos + sLen > buf.length) return null;
  let val = 0;
  for (let i = 0; i < sLen; i++) val = val * 256 + buf[sPos + i];
  val &= (1 << (7 * sLen)) - 1;
  const unknown = val === (1 << (7 * sLen)) - 1;
  return { id, size: unknown ? null : val, content: sPos + sLen };
}

/**
 * Parse the first SeekHead in an MKV prefix. Returns
 * [{id, name, start}] with absolute file offsets, or [] if not MKV /
 * no SeekHead in the supplied prefix. Pure — unit-tested.
 */
export function parseMatroskaSeekHead(buf) {
  try {
    if (!buf || buf.length < 16) return [];
    let el = ebmlElement(buf, 0);
    if (!el || el.id !== '1a45dfa3' || el.size == null) return []; // EBML header
    let pos = el.content + el.size;
    el = ebmlElement(buf, pos);
    if (!el || el.id !== '18538067') return []; // Segment
    const segStart = el.content;
    pos = segStart;
    for (let guard = 0; guard < 64 && pos < buf.length; guard++) {
      el = ebmlElement(buf, pos);
      if (!el) return [];
      if (el.id === '114d9b74' && el.size != null) { // SeekHead
        const out = [];
        let p = el.content;
        const end = Math.min(buf.length, el.content + el.size);
        while (p < end) {
          const seek = ebmlElement(buf, p);
          if (!seek || seek.size == null) break;
          let q = seek.content;
          const seekEnd = seek.content + seek.size;
          let seekId = null; let seekPos = null;
          while (q < seekEnd && q < buf.length) {
            const child = ebmlElement(buf, q);
            if (!child || child.size == null) break;
            if (child.id === '53ab') {
              seekId = '';
              for (let i = 0; i < child.size; i++) seekId += buf[child.content + i].toString(16).padStart(2, '0');
            } else if (child.id === '53ac') {
              seekPos = 0;
              for (let i = 0; i < child.size; i++) seekPos = seekPos * 256 + buf[child.content + i];
            }
            q = child.content + child.size;
          }
          if (seekId && seekPos != null) {
            out.push({ id: seekId, name: MKV_SEEK_NAMES[seekId] ?? seekId, start: segStart + seekPos });
          }
          p = seekEnd;
        }
        return out;
      }
      if (el.size == null) return [];
      pos = el.content + el.size;
    }
    return [];
  } catch { return []; }
}

/**
 * Decide how a demux read on a growing file is served:
 *  'real'  — bytes are inflated (or engine complete): serve normally.
 *  'zeros' — not-yet-inflated metadata (Cues/Tags/… SeekHead target, or a
 *            far tail read during initial demux): zero-fill so the demuxer
 *            abandons the index instead of blocking until 100%.
 *  'wait'  — media near/ahead of the frontier: wait for inflation
 *            (honest buffering; seek-ahead included).
 * Pure — unit-tested.
 */
export function growingReadDecision({ start, end, available, size, complete, metadataStarts = [], demuxPhase = false }) {
  if (complete || end <= available) return 'real';
  if (start < available) return 'wait'; // straddles frontier: sequential media
  for (const m of metadataStarts) {
    if (start >= m && start < m + 1024 * 1024) return 'zeros';
  }
  // During initial demux, a read far beyond the frontier can only be an
  // index/metadata seek (clusters are read sequentially from the front).
  if (demuxPhase && start > available + 16 * 1024 * 1024) return 'zeros';
  return 'wait';
}

export class WasmPlayer {
  constructor({ canvas, video, subtitleCanvas, log = () => {}, onState = () => {} } = {}) {
    this.canvas = canvas ?? null;
    this.video = video ?? null;
    this.subtitleCanvas = subtitleCanvas ?? null;
    this.log = log;
    this.onState = onState;

    this.mode = null;               // 'hls' | 'mse-remux' | 'webcodecs' | 'direct'
    this._diagSeen = new Map();
    this.tracks = { video: [], audio: [], subtitle: [] };
    this.duration = NaN;
    this._paused = true;
    this._rate = 1;
    this._volume = 1;
    this._muted = false;
    this._gen = 0;                  // session generation; bumped on teardown/seek
    this._loadGen = 0;              // load generation; subtitle extraction survives seeks
    this._loadArgs = null;
    this._mb = null;                // mediabunny module namespace
    this._input = null;
    this._videoTrack = null;        // mediabunny InputVideoTrack
    this._audioTracks = [];         // mediabunny InputAudioTrack[]
    this._audioId = null;           // selected audio track id (tracks.audio[].id)
    this._subtitleId = null;
    this._formatName = '';
    this._growing = false;        // sequential engine still producing prefix
    this._metadataStarts = [];    // SeekHead metadata offsets (Cues/Tags/…)
    this._demuxPhase = false;     // initial demux: far reads = metadata
    this._zerosLogged = new Set();
    this._loadT0 = 0;
    this._durationEstimated = false;
    this._hls = null;
    this._mse = null;               // {mediaSource, sb, conversion, offset, url, queue}
    this._wc = null;                // webcodecs session state
    this._audioCtx = null;
    this._gain = null;
    this._subs = new Map();         // id -> {kind:'cues'|'ass', cues, header, complete, fonts}
    this._subOverlay = null;
    this._subTimer = null;
    this._jassub = null;
    this._jassubCanvas = null;
    this._lastTimeEmit = 0;
    this._seekSeq = 0;            // latest-wins seek serialization (v1.0.4)
    this._pendingSeek = null;     // coalesced seek waiting to execute
    this._seekTimer = null;
    this._seekQueue = null;       // deflate seek beyond frontier {target, wasPaused, timer}
    this._seekTransitionUntil = 0; // suppress video error 4 while remux restarts
    this._holdMuted = false;      // A/V sync hold: audio muted until video frame presented
    this._needsAvSync = true;     // next play() must gate audio on first presented frame
    this._avSyncSeq = 0;
    this._lastAvSync = null;      // {reason, videoFrameMs, audioStartMs} evidence
    this._onVideoError = () => {
      const code = this.video?.error?.code;
      // MSE remux restart at an unbuffered seek target replaces the
      // MediaSource; Chrome can fire a transient error 4 against the old/
      // empty source during that swap (Surya's v1.0.3 seek log). That is a
      // transition artefact, not a playback failure — log it as a warning
      // and let the seek transaction's own success/recovery decide.
      if (code === 4 && Date.now() < this._seekTransitionUntil) {
        this.log('[player] video error code=4 during seek transition — suppressed (remux restart in progress, recovery armed)');
        return;
      }
      this._diag('decode', this.mode ?? 'direct', this.tracks.video[0]?.codec ?? null,
        new Error(`video element error code=${code}`),
        'MEDIA_ERR: 1=aborted 2=network 3=decode 4=src-not-supported');
      this.onState({ type: 'error', error: `video error code=${code}`, mediaErrorCode: code });
    };
    this.video?.addEventListener?.('error', this._onVideoError);
  }

  // ---- diagnostics -------------------------------------------------------
  _diag(stage, technique, codec, err, detail = '') {
    const error = errStr(err);
    // Cap identical diagnostics per load (no repeated play()/error spam).
    this._diagSeen ??= new Map();
    const key = `${stage}|${technique}|${error}`;
    const seen = (this._diagSeen.get(key) || 0) + 1;
    this._diagSeen.set(key, seen);
    if (seen > 2) return;
    this.log(`[diagnostic] stage=${stage} technique=${technique} codec=${codec ?? '-'} error=${error}${detail ? ` detail=${detail}` : ''}`);
    this.onState({
      type: 'diagnostic', stage, technique, codec: codec ?? null, error,
      message: error, mediaErrorCode: this.video?.error?.code ?? null, detail,
    });
  }

  _inflatedPct() {
    const e = this._loadArgs?.engine;
    if (!e) return null;
    if (Number.isFinite(e.availablePercent)) return e.availablePercent;
    return null;
  }

  _milestone(what) {
    const ms = this._loadT0 ? Date.now() - this._loadT0 : 0;
    const pct = this._inflatedPct();
    this.log(`[player] milestone ${what} at +${ms}ms${pct != null ? ` inflated=${pct.toFixed(1)}%` : ''}`);
    this.onState({ type: 'milestone', what, ms, inflatedPercent: pct });
  }

  _setMode(mode, reason) {
    const prev = this.mode;
    this.mode = mode;
    this.log(`[player] mode ${prev ?? '(none)'} -> ${mode}: ${reason}`);
    this.onState({ type: 'mode', mode, previousMode: prev, reason });
    // Canvas shows webcodecs frames; <video> shows everything else.
    if (this.canvas) this.canvas.style.display = mode === 'webcodecs' ? '' : 'none';
    if (this.video) this.video.style.display = mode === 'webcodecs' ? 'none' : '';
  }

  _audioError(codec, err, detail = '') {
    this._diag('decode', this.mode ?? 'webcodecs', codec, err, detail);
    this.onState({ type: 'audio-error', codec: codec ?? null, error: errStr(err), message: errStr(err), detail, partial: true, kind: 'audio-codec' });
    this.log('[player] audio track undecodable — video continues without audio');
  }

  _proxyUrl(url) {
    const { proxyBase = '', token = '', engine } = this._loadArgs ?? {};
    if (!url) return url;
    if (engine?.proxyUrl) { try { return engine.proxyUrl(url); } catch { /* fall through */ } }
    // With a chunk engine, `url` is already the routed fetchUrl (direct or
    // proxied, per ChunkEngine.probe) — never proxy it a second time.
    if (engine) return url;
    if (!proxyBase || url.startsWith('blob:') || url.startsWith('data:')) return url;
    const base = String(proxyBase).replace(/\/+$/, '');
    if (url.startsWith(base)) return url;
    // Worker contract (same as chunk-engine proxyUrlFor): {base}/proxy?url=<enc>[&token=]
    return `${base}/proxy?url=${encodeURIComponent(url)}` +
      (token ? `&token=${encodeURIComponent(token)}` : '');
  }

  // ---- public state ------------------------------------------------------
  get paused() {
    if (this.mode === 'webcodecs') return this._paused;
    return this.video ? this.video.paused : this._paused;
  }

  get currentTime() {
    if (this.mode === 'webcodecs') return this._wcClock();
    if (this.mode === 'mse-remux' && this.video) return (this._mse?.offset ?? 0) + this.video.currentTime;
    return this.video?.currentTime ?? 0;
  }

  get selectedAudioId() { return this._audioId; }
  get selectedSubtitleId() { return this._subtitleId; }

  _emitTracks() {
    this.onState({
      type: 'tracks', tracks: this.tracks,
      selectedAudioId: this._audioId, selectedSubtitleId: this._subtitleId,
    });
  }

  // ---- A/V start sync (v1.0.5) -------------------------------------------
  // Surya: "while skip, sound loads earlier and plays before video starts".
  // MSE/direct audio+video share one <video> element, but the element can
  // start audible playback while the video frame at the seek target has
  // not been presented yet (black screen + sound). Hold audio muted until
  // requestVideoFrameCallback reports a presented frame, then unmute —
  // audio-start is therefore never before video-first-frame.
  _applyMute() {
    const muted = this._muted || this._holdMuted;
    if (this.video) this.video.muted = muted;
    if (this._gain) this._gain.gain.value = muted ? 0 : this._volume;
  }

  _waitPresentedFrame(timeoutMs = 8000) {
    const v = this.video;
    if (!v) return Promise.resolve(null);
    return new Promise((resolve) => {
      let done = false;
      const finish = (info) => { if (!done) { done = true; clearTimeout(timer); resolve(info); } };
      const timer = setTimeout(() => finish(null), timeoutMs);
      if (typeof v.requestVideoFrameCallback === 'function') {
        v.requestVideoFrameCallback((_now, meta) => finish({
          mediaTime: meta?.mediaTime ?? v.currentTime,
          presentedFrames: meta?.presentedFrames ?? null,
        }));
      } else {
        // Fallback: canplay/playing + HAVE_FUTURE_DATA.
        const check = () => { if (v.readyState >= 3 && !v.seeking) finish({ mediaTime: v.currentTime, presentedFrames: null }); };
        v.addEventListener('playing', check);
        v.addEventListener('canplay', check);
        const iv = setInterval(() => { check(); if (done) clearInterval(iv); }, 100);
        check();
      }
    });
  }

  /** Play with audio held until the first video frame is presented. */
  async _playAvSync(reason) {
    const seq = ++this._avSyncSeq;
    const t0 = performance.now();
    this._paused = false;
    this._holdMuted = true;
    this._applyMute();
    this.log(`[player] av-sync hold (${reason}): audio muted until video frame presented`);
    if (this.mode === 'webcodecs') {
      this._ensureAudioCtx();
      await this._audioCtx?.resume().catch(() => {});
      // Wait until a frame has actually been drawn to canvas.
      const deadline = Date.now() + 8000;
      while (this._wc && this._wc.lastPresented < 0 && Date.now() < deadline && seq === this._avSyncSeq) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (seq !== this._avSyncSeq) return;
      const videoFrameMs = Math.round(performance.now() - t0);
      this.log(`[player] av-sync video-first-frame at +${videoFrameMs}ms (webcodecs lastPresented=${this._wc?.lastPresented?.toFixed?.(2) ?? '?'})`);
      this._holdMuted = false;
      this._needsAvSync = false;
      this._applyMute();
      const audioStartMs = Math.round(performance.now() - t0);
      this.log(`[player] av-sync audio-start at +${audioStartMs}ms (after video frame, ${reason})`);
      this._lastAvSync = { reason, videoFrameMs, audioStartMs };
      this.onState({ type: 'av-sync', reason, videoFrameMs, audioStartMs });
      return;
    }
    try { await this.video?.play(); }
    catch (err) {
      if (err?.name !== 'AbortError') {
        this._holdMuted = false; this._applyMute();
        throw err;
      }
      this.log(`[player] play() interrupted (${err.message}) — seek/pause transition, not an error`);
    }
    const frame = await this._waitPresentedFrame();
    if (seq !== this._avSyncSeq) return; // superseded by newer seek/switch
    const videoFrameMs = Math.round(performance.now() - t0);
    if (frame) {
      this.log(`[player] av-sync video-first-frame at +${videoFrameMs}ms mediaTime=${Number(frame.mediaTime).toFixed(2)} presentedFrames=${frame.presentedFrames ?? '?'}`);
    } else {
      this.log(`[player] av-sync WARNING no presented frame within 8s (${reason}) — unmuting anyway to avoid silent stall`);
    }
    this._holdMuted = false;
    this._needsAvSync = false;
    this._applyMute();
    const audioStartMs = Math.round(performance.now() - t0);
    this.log(`[player] av-sync audio-start at +${audioStartMs}ms (after video frame, ${reason})`);
    this._lastAvSync = { reason, videoFrameMs, audioStartMs };
    this.onState({ type: 'av-sync', reason, videoFrameMs, audioStartMs });
  }

  // ---- load --------------------------------------------------------------
  async load({ engine = null, url = '', filename = '', kind = 'file', proxyBase = '', token = '' } = {}) {
    this._teardownSession();
    this._loadGen++;
    this._loadArgs = { engine, url, filename, kind, proxyBase, token };
    this.tracks = { video: [], audio: [], subtitle: [] };
    this.duration = NaN;
    this._subs.clear();
    this._subtitleId = null;
    this._paused = true;
    this._needsAvSync = true;
    this._holdMuted = false;
    const gen = this._gen;
    this._loadT0 = Date.now();
    this._zerosLogged.clear();
    this.log(`[player] load kind=${kind} file=${filename || url} engine=${engine ? 'chunk-engine' : 'none (range fetch)'}`);
    try {
      if (kind === 'hls') await this._loadHls(url, gen);
      else if (kind === 'dash') {
        this._diag('hls', 'dash', null, new Error('DASH playback not implemented in WasmPlayer (no dash.js)'),
          'falling back to direct <video>; Safari may play it, Chrome will not');
        await this._loadDirect('DASH not supported by WasmPlayer');
      }
      else await this._loadFile(gen);
    } catch (err) {
      this._diag('demux', kind, null, err, 'load() failed; attempting direct playback');
      try { await this._loadDirect(`load failure: ${errStr(err)}`); }
      catch (err2) {
        this._diag('decode', 'direct', null, err2, 'direct fallback also failed');
        this.onState({ type: 'error', error: errStr(err2), mediaErrorCode: this.video?.error?.code ?? null });
        throw err2;
      }
    }
    this._startSubtitleLoop();
    return { mode: this.mode, tracks: this.tracks, duration: this.duration };
  }

  async _loadDirect(reason) {
    const { url } = this._loadArgs;
    if (!this.video) throw new Error('direct mode needs a <video> element');
    if (!url) throw new Error('direct mode needs a URL (engine-only source cannot be handed to <video>)');
    this._setMode('direct', reason);
    this.video.src = this._proxyUrl(url);
    this.video.playbackRate = this._rate;
    this.video.volume = this._muted ? 0 : this._volume;
    this.video.muted = this._muted;
    await new Promise((resolve) => {
      const done = () => { cleanup(); resolve(); };
      const cleanup = () => {
        this.video.removeEventListener('loadedmetadata', done);
        this.video.removeEventListener('error', done);
        clearTimeout(timer);
      };
      const timer = setTimeout(done, 15000);
      this.video.addEventListener('loadedmetadata', done);
      this.video.addEventListener('error', done);
      this.video.load?.();
    });
    if (Number.isFinite(this.video.duration)) this.duration = this.video.duration;
    if (this.video.error) {
      const code = this.video.error.code;
      const name = this._loadArgs?.filename || '';
      const zipHint = /\.zip$/i.test(name)
        ? ' — this is a ZIP archive wrapper that reached the player un-unwrapped (zip detection missed upstream); the inner media file must be inflated first'
        : '';
      const err = new Error(`direct playback failed: video element error code=${code} (4=src-not-supported)${zipHint}`);
      this._diag('decode', 'direct', this.tracks.video[0]?.codec ?? null, err, reason);
      // Throw: load() must not resolve as "player loaded" when nothing plays.
      throw err;
    }
  }

  // ---- HLS ---------------------------------------------------------------
  async _loadHls(url, gen) {
    const src = this._proxyUrl(url);
    let Hls = null;
    try {
      Hls = (await import(/* @vite-ignore */ URLS.hls)).default;
    } catch (err) {
      this._diag('hls', 'hls.js-import', null, err, 'CDN import failed; trying native HLS');
    }
    if (Hls?.isSupported?.()) {
      this._setMode('hls', 'hls.js (MSE) supported');
      const hls = new Hls({ enableWorker: true });
      this._hls = hls;
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        const code = data?.response?.code ?? data?.networkDetails?.status ?? null;
        this._diag('hls', 'hls.js', null,
          new Error(`${data?.type}/${data?.details}${code ? ` HTTP ${code}` : ''}`),
          `fatal=${!!data?.fatal} url=${data?.url ?? data?.frag?.url ?? ''}`);
        if (!data?.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) { this.log('[hls] fatal network error -> startLoad() retry'); hls.startLoad(); }
        else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) { this.log('[hls] fatal media error -> recoverMediaError()'); hls.recoverMediaError(); }
        else {
          this._diag('hls', 'hls.js', null, new Error('unrecoverable fatal error'), 'falling back to native/direct');
          hls.destroy(); if (this._hls === hls) this._hls = null;
          this._loadDirect('hls.js unrecoverable').catch((e) => this.onState({ type: 'error', error: errStr(e) }));
        }
      });
      const syncTracks = () => {
        this.tracks.audio = (hls.audioTracks ?? []).map((t, i) => ({
          id: i, codec: t.audioCodec ?? null, language: t.lang ?? 'und',
          languageName: languageName(t.lang, t.name),
          label: t.name ?? languageName(t.lang), channels: t.channels ?? null,
          sampleRate: null, width: null, height: null, canDecode: true,
        }));
        this.tracks.subtitle = (hls.subtitleTracks ?? []).map((t, i) => ({
          id: i, codec: 'webvtt', language: t.lang ?? 'und',
          languageName: languageName(t.lang, t.name),
          label: t.name ?? languageName(t.lang), channels: null,
          sampleRate: null, width: null, height: null, canDecode: true,
        }));
        this._audioId = hls.audioTrack;
        this._emitTracks();
      };
      hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
        this.tracks.video = (data?.levels ?? []).map((l, i) => ({
          id: i, codec: l.videoCodec ?? null, language: 'und',
          label: `${l.width ?? '?'}x${l.height ?? '?'}`, channels: null, sampleRate: null,
          width: l.width ?? null, height: l.height ?? null, canDecode: true,
        }));
        syncTracks();
      });
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, syncTracks);
      hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, syncTracks);
      hls.attachMedia(this.video);
      hls.loadSource(src);
      this.video.playbackRate = this._rate;
      await new Promise((resolve) => {
        const done = () => { this.video.removeEventListener('loadedmetadata', done); clearTimeout(t); resolve(); };
        const t = setTimeout(done, 20000);
        this.video.addEventListener('loadedmetadata', done);
      });
      if (gen !== this._gen) return;
      if (Number.isFinite(this.video.duration)) this.duration = this.video.duration;
      return;
    }
    if (this.video?.canPlayType?.('application/vnd.apple.mpegurl')) {
      this._setMode('hls', 'native HLS (Safari); hls.js MSE unsupported');
      this.video.src = src;
      return;
    }
    this._diag('hls', 'hls.js', null, new Error('hls.js unsupported and no native HLS'), 'falling back to direct');
    await this._loadDirect('HLS unsupported on this browser');
  }

  // ---- file: demux via Mediabunny ---------------------------------------
  async _importMediabunny(url = URLS.mediabunny) {
    if (this._mb && this._mbUrl === url) return this._mb;
    this._mb = await import(/* @vite-ignore */ url);
    this._mbUrl = url;
    return this._mb;
  }

  async _engineSize() {
    const { engine, url } = this._loadArgs;
    if (engine) {
      const size = engine.getSize ? await engine.getSize()
        : engine.size ?? engine.totalSize ?? engine.fileSize ?? engine.length;
      if (Number.isFinite(size) && size > 0) return size;
      this.log('[player] engine did not expose size (getSize()/size/totalSize); probing URL');
    }
    if (!url) throw new Error('no engine size and no URL to probe');
    const res = await fetch(this._proxyUrl(url), { headers: { Range: 'bytes=0-0' } });
    const range = res.headers.get('content-range');
    const total = range?.match(/\/(\d+)\s*$/)?.[1] ?? res.headers.get('content-length');
    try { await res.body?.cancel(); } catch { /* ignore */ }
    if (!total) throw new Error(`cannot determine file size (HTTP ${res.status}, no Content-Range/Length)`);
    return Number(total);
  }

  async _readRange(start, end, opts) {
    const { engine, url } = this._loadArgs;
    if (engine?.read) {
      const data = await engine.read(start, end, opts);
      return data instanceof Uint8Array ? data : new Uint8Array(data);
    }
    const res = await fetch(this._proxyUrl(url), { headers: { Range: `bytes=${start}-${end - 1}` } });
    if (!res.ok && res.status !== 206) throw new Error(`range read HTTP ${res.status} for bytes ${start}-${end - 1}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async _sourceRead(start, end, size) {
    const engine = this._loadArgs?.engine;
    if (this._growing && engine) {
      const decision = growingReadDecision({
        start, end, size,
        available: engine.availableBytes ?? 0,
        complete: !!engine.complete,
        metadataStarts: this._metadataStarts,
        demuxPhase: this._demuxPhase,
      });
      if (decision === 'zeros') {
        const key = Math.floor(start / (1024 * 1024));
        if (!this._zerosLogged.has(key)) {
          this._zerosLogged.add(key);
          this.log(`[player] growing: demux read ${start}-${end} (${((start / size) * 100).toFixed(1)}%) is tail metadata not yet inflated (${(this._inflatedPct() ?? 0).toFixed(1)}%) — zero-filled, demux proceeds from header`);
        }
        return new Uint8Array(end - start);
      }
    }
    return this._readRange(start, end);
  }

  async _buildInput() {
    const mb = this._mb;
    const { engine, url } = this._loadArgs;
    let source;
    if (engine?.read) {
      const size = await this._engineSize();
      // Growing sequential file (zip-deflate inflate / single-stream):
      // exact reads + zero-filled tail metadata, or demux blocks on Cues
      // at end-of-file until ~100% (v1.0.2 phone stall). Rebuilt Inputs
      // (seek/audio-switch) re-evaluate: once complete, normal path.
      this._growing = !!engine.growing;
      if (this._growing) {
        this._metadataStarts = [];
        try {
          const head = await engine.read(0, Math.min(size, 256 * 1024));
          const entries = parseMatroskaSeekHead(head);
          this._metadataStarts = entries
            .filter((e) => MKV_METADATA_IDS[e.id] && e.start > head.length)
            .map((e) => e.start);
          if (entries.length) {
            this.log(`[player] growing file: SeekHead ${entries.map((e) => `${e.name}@${((e.start / size) * 100).toFixed(1)}%`).join(' ')} — tail metadata zero-filled until inflated, demux starts from header`);
          } else {
            this.log('[player] growing file: no SeekHead in header prefix — far demux reads zero-filled, media reads wait for frontier');
          }
        } catch (err) {
          this.log(`[player] growing file: header prefix read failed (${errStr(err)}) — far demux reads zero-filled`);
        }
      }
      this.log(`[player] CustomSource over chunk engine, size=${size}${this._growing ? ' (growing: exact reads, tail-metadata zeros)' : ''}`);
      source = new mb.CustomSource({
        getSize: async () => size,
        read: (start, end) => this._sourceRead(start, end, size),
        prefetchProfile: this._growing ? 'none' : 'network',
        handleUnhandledError: (e) => this._diag('demux', 'custom-source', null, e, 'unhandled source read error'),
      });
    } else if (url) {
      this.log('[player] UrlSource range reader (no chunk engine)');
      source = new mb.UrlSource(this._proxyUrl(url));
    } else {
      throw new Error('load() needs either engine.read() or a url');
    }
    this._input?.dispose?.();
    this._input = new mb.Input({ formats: mb.ALL_FORMATS, source });
    return this._input;
  }

  async _probeTracks() {
    const input = this._input;
    const [videoTracks, audioTracks] = await Promise.all([
      input.getVideoTracks(), input.getAudioTracks(),
    ]);
    this._videoTrack = videoTracks[0] ?? null;
    this._audioTracks = audioTracks;
    const describe = async (t, kind) => {
      const [codec, codecString, language, name, canDecode] = await Promise.all([
        t.getCodec(), t.getCodecParameterString(), t.getLanguageCode(), t.getName(),
        t.canDecode().catch(() => false),
      ]);
      const base = {
        id: t.id, codec, codecString, language: language ?? 'und',
        languageName: languageName(language, name),
        label: name || (kind === 'video' ? '' : languageName(language)) || `${kind} ${t.number}`,
        channels: null, sampleRate: null, width: null, height: null, canDecode,
      };
      if (kind === 'video') {
        base.width = await t.getDisplayWidth().catch(() => null);
        base.height = await t.getDisplayHeight().catch(() => null);
      } else {
        base.channels = await t.getNumberOfChannels().catch(() => null);
        base.sampleRate = await t.getSampleRate().catch(() => null);
      }
      return base;
    };
    this.tracks.video = await Promise.all(videoTracks.map((t) => describe(t, 'video')));
    this.tracks.audio = await Promise.all(audioTracks.map((t) => describe(t, 'audio')));
    // Mediabunny 1.66.8 exposes no input subtitle tracks (verified in its
    // .d.ts: no InputSubtitleTrack / getSubtitleTracks). Embedded subtitles
    // come from matroska-subtitles below; external files via loadSubtitleFile.
    if (!this.tracks.subtitle.length) this.tracks.subtitle = [];
    if (this._audioId == null || !this.tracks.audio.some((t) => t.id === this._audioId)) {
      this._audioId = this.tracks.audio[0]?.id ?? null;
    }
    this.log(`[player] tracks video=${JSON.stringify(this.tracks.video)} audio=${JSON.stringify(this.tracks.audio)}`);
    this.log(`[player] audio languages: ${this.tracks.audio.map((a) => `${a.languageName} (${a.language})`).join(', ') || 'none'}; selected=${this.tracks.audio.find((a) => a.id === this._audioId)?.languageName ?? 'none'}`);
    this._emitTracks();
  }

  async _registerWasmAudio(codecs) {
    // Returns true if the core Mediabunny instance was swapped (caller must
    // rebuild Input + tracks so demux uses the instance decoders registered in).
    const byPkg = new Map();
    for (const c of codecs) if (WASM_AUDIO[c] && !byPkg.has(WASM_AUDIO[c].pkg)) byPkg.set(WASM_AUDIO[c].pkg, c);
    const needed = [...byPkg.values()];
    if (!needed.length) return false;
    globalThis[REGISTERED] ??= new Set();
    let swapped = false;
    for (const codec of needed) {
      const spec = WASM_AUDIO[codec];
      if (globalThis[REGISTERED].has(spec.pkg) && !swapped) {
        this.log(`[player] WASM decoder ${spec.pkg} already registered`);
        continue;
      }
      try {
        const mod = await import(/* @vite-ignore */ `${VENDOR}${spec.bundle}`);
        if (typeof mod[spec.register] !== 'function') throw new Error(`${spec.register} export missing`);
        mod[spec.register]();
        globalThis[REGISTERED].add(spec.pkg);
        this.log(`[player] registered WASM ${codec} decoder via importmap bundle ${spec.pkg}@1.66.8`);
        continue;
      } catch (err) {
        this._diag('decode', 'wasm-decoder-register', codec, err,
          `${spec.pkg} vendored bundle import failed (check vendor/ files + importmap)`);
        this._audioError(codec, err, `WASM ${codec} decoder failed to load from vendor bundle ${spec.bundle}`);
      }
    }
    return swapped;
  }

  async _loadFile(gen) {
    await this._importMediabunny();
    await this._buildInput();
    let canRead = false;
    this._demuxPhase = true;
    try {
      canRead = await this._input.canRead();
      const format = canRead ? await this._input.getFormat().catch(() => null) : null;
      this._formatName = format?.name ?? '';
      this.log(`[player] demux canRead=${canRead} format=${this._formatName || 'unknown'}`);
      if (canRead) this._milestone('header-parsed');
    } catch (err) {
      const msg = errStr(err);
      const hint = /moov|index|truncat|unexpected end|eof/i.test(msg)
        ? 'index/moov missing or truncated (file incomplete or moov at end not yet downloaded)'
        : 'unsupported container or corrupt header';
      this._diag('demux', 'mediabunny', null, err, hint);
    }
    if (!canRead) {
      this._demuxPhase = false;
      this._diag('demux', 'mediabunny', null,
        new Error('unsupported container (Mediabunny canRead=false)'),
        `file=${this._loadArgs.filename}; falling back to direct <video>`);
      await this._loadDirect('unsupported container for Mediabunny demux');
      return;
    }

    await this._probeTracks();
    this._milestone('tracks-known');
    // Lazy WASM decoders only for codecs actually present.
    await this._registerWasmAudio(this.tracks.audio.map((t) => t.codec));
    // Re-probe: canDecode() flips once a WASM decoder is registered.
    if (this.tracks.audio.some((t) => WASM_AUDIO[t.codec])) await this._probeTracks();
    if (gen !== this._gen) return;

    try {
      this.duration = await this._input.getDurationFromMetadata();
      if (this.duration == null && !this._growing) {
        this.duration = await this._input.computeDuration();
      }
      // Growing file + no header duration: computeDuration() scans tail
      // clusters/cues and would block start — estimate from inflated
      // bytes vs buffered media time once playback is running (labelled).
      if (this.duration == null) this.duration = NaN;
    } catch (err) {
      this._diag('demux', 'mediabunny-duration', null, err, 'duration unknown; seek bar may be limited');
      this.duration = NaN;
    }
    this._demuxPhase = false;
    this.log(`[player] duration=${this.duration}${Number.isFinite(this.duration) ? ' (header metadata)' : this._growing ? ' (no header duration; will estimate from bitrate, labelled)' : ''}`);

    const vInfo = this.tracks.video[0];
    const aInfo = this.tracks.audio.find((t) => t.id === this._audioId);
    if (aInfo && !aInfo.canDecode) {
      this._audioError(aInfo.codec,
        new Error(`audio codec ${aInfo.codec} (${aInfo.codecString ?? ''}) not decodable after WASM registration attempt`),
        'video will play without this audio track; user can switch audio track');
    }
    if (!vInfo) {
      this._diag('decode', 'direct', aInfo?.codec ?? null,
        new Error('no video track'), 'audio-only file; using direct <video> playback');
      await this._loadDirect('audio-only file');
      this._maybeExtractEmbeddedSubs(gen);
      return;
    }

    // Mode ladder: MSE-remux -> WebCodecs -> direct. Each failure is logged
    // with why, then the next mode is tried.
    const mseReason = await this._mseEligibility(vInfo, aInfo);
    if (mseReason === null) {
      try {
        await this._mseStart(0, gen);
        this._setMode('mse-remux', 'fragmented-MP4 remux/transcode into MediaSource');
        this._maybeExtractEmbeddedSubs(gen);
        return;
      } catch (err) {
        this._diag('mse', 'mse-remux', vInfo.codec, err, 'MSE remux failed; falling back to WebCodecs canvas');
        this._teardownMse();
        await this._buildInput().catch(() => {});
        await this._probeTracks().catch(() => {});
      }
    } else {
      this._diag('mse', 'mse-remux', vInfo.codec, new Error(mseReason), 'skipping MSE; trying WebCodecs canvas');
    }
    if (gen !== this._gen) return;

    try {
      await this._webcodecsStart(0, gen);
      this._setMode('webcodecs', 'VideoDecoder -> canvas, AudioBufferSink -> WebAudio clock');
    } catch (err) {
      this._diag('webcodecs', 'webcodecs', vInfo.codec, err, 'WebCodecs failed; falling back to direct <video>');
      this._teardownWebcodecs();
      await this._loadDirect(`WebCodecs unavailable: ${errStr(err)}`);
    }
    this._maybeExtractEmbeddedSubs(gen);
  }

  async _registerAacEncoder() {
    // WASM AAC encoder (lazy, ~1.1MB) so EAC3/DTS/etc can transcode to AAC
    // for MSE even where Chrome has no native AAC encoder.
    try {
      const mod = await import(/* @vite-ignore */ `${VENDOR}mediabunny-aac-encoder.min.mjs`);
      if (typeof mod.registerAacEncoder !== 'function') throw new Error('registerAacEncoder export missing');
      mod.registerAacEncoder();
      const ok = await this._mb.canEncodeAudio('aac').catch(() => false);
      this.log(`[player] registered WASM AAC encoder, canEncodeAudio(aac)=${ok}`);
      return ok;
    } catch (err) {
      this._diag('decode', 'wasm-aac-encoder', 'aac', err, 'WASM AAC encoder failed to load; MSE will try Opus');
      return false;
    }
  }

  // ---- MSE remux ---------------------------------------------------------
  async _mseEligibility(vInfo, aInfo) {
    if (typeof MediaSource === 'undefined') return 'MediaSource undefined';
    if (!this.video) return 'no <video> element';
    if (!['avc', 'hevc', 'vp9', 'av1'].includes(vInfo.codec)) {
      return `video codec ${vInfo.codec} cannot be copied into fragmented MP4`;
    }
    const vCodecStr = vInfo.codecString;
    if (!vCodecStr) return 'no video codec parameter string for MSE mime type';
    // Audio: copy if AAC, else transcode (WASM/native decode -> AAC encode).
    let aCodecStr = null;
    this._mseAudioCodec = null;
    if (aInfo) {
      if (!aInfo.canDecode) return `audio codec ${aInfo.codec} undecodable, cannot transcode for MSE`;
      if (aInfo.codec === 'aac') { aCodecStr = aInfo.codecString || 'mp4a.40.2'; this._mseAudioCodec = 'copy'; }
      else if (await this._mb.canEncodeAudio('aac').catch(() => false)) { aCodecStr = 'mp4a.40.2'; this._mseAudioCodec = 'aac'; }
      else if (await this._registerAacEncoder()) { aCodecStr = 'mp4a.40.2'; this._mseAudioCodec = 'aac'; }
      else if (await this._mb.canEncodeAudio('opus').catch(() => false)) { aCodecStr = 'opus'; this._mseAudioCodec = 'opus'; }
      else return `no AAC/Opus encoder available to transcode ${aInfo.codec} for MSE`;
    }
    const mime = `video/mp4; codecs="${vCodecStr}${aCodecStr ? `,${aCodecStr}` : ''}"`;
    if (!MediaSource.isTypeSupported(mime)) return `MediaSource.isTypeSupported(${mime})=false`;
    this._mseMime = mime;
    this.log(`[player] MSE eligible mime=${mime} audio=${this._mseAudioCodec ?? 'none'}`);
    return null;
  }

  async _mseStart(startAt, gen) {
    const mb = this._mb;
    this._teardownMse();
    const mediaSource = new MediaSource();
    const url = URL.createObjectURL(mediaSource);
    const state = {
      mediaSource, url, offset: startAt, sb: null, conversion: null,
      queue: Promise.resolve(), done: false, error: null,
    };
    this._mse = state;
    this.video.src = url;
    this.video.playbackRate = this._rate;
    this.video.volume = this._volume;
    this._holdMuted = true; // A/V sync: silent until play() presents a frame
    this._needsAvSync = true;
    this._applyMute();
    this.video.preload = 'auto';

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('MediaSource sourceopen timeout (10s)')), 10000);
      mediaSource.addEventListener('sourceopen', () => { clearTimeout(t); resolve(); }, { once: true });
    });
    if (gen !== this._gen) throw new Error('superseded');
    if (Number.isFinite(this.duration)) {
      try { mediaSource.duration = Math.max(0, this.duration - startAt); } catch { /* live-ish */ }
    }
    const sb = mediaSource.addSourceBuffer(this._mseMime);
    state.sb = sb;
    sb.mode = 'segments';

    const append = (data) => {
      state.queue = state.queue.then(() => new Promise((resolve, reject) => {
        if (gen !== this._gen || state.error) return resolve();
        const onUpdate = () => { cleanup(); resolve(); };
        const onError = (e) => {
          cleanup();
          const err = new Error(`SourceBuffer append error (video.error=${this.video?.error?.code ?? 'none'})`);
          state.error = err;
          this._diag('mse', 'sourcebuffer-append', this.tracks.video[0]?.codec ?? null, err,
            `buffered=${this._bufferedRanges()} currentTime=${this.video?.currentTime}`);
          reject(err);
        };
        const cleanup = () => {
          sb.removeEventListener('updateend', onUpdate);
          sb.removeEventListener('error', onError);
        };
        sb.addEventListener('updateend', onUpdate);
        sb.addEventListener('error', onError);
        try {
          // Quota guard: drop media far behind the playhead.
          const ct = this.video.currentTime;
          if (sb.buffered.length && ct > 60 && sb.buffered.start(0) < ct - 45 && !sb.updating) {
            sb.remove(sb.buffered.start(0), ct - 30);
            sb.addEventListener('updateend', () => { try { sb.appendBuffer(data); } catch (e) { onError(e); } }, { once: true });
          } else {
            sb.appendBuffer(data);
          }
        } catch (e) { onError(e); }
      }));
      return state.queue;
    };

    const writable = new WritableStream({
      write: (chunk) => append(chunk.data), // backpressure throttles Conversion
    });
    const output = new mb.Output({
      format: new mb.Mp4OutputFormat({ fastStart: 'fragmented', minimumFragmentDuration: 1 }),
      target: new mb.StreamTarget(writable),
    });
    const audioId = this._audioId;
    const conversion = await mb.Conversion.init({
      input: this._input,
      output,
      tracks: 'all',
      video: (track) => (track === this._videoTrack ? {} : { discard: true }),
      audio: (track) => {
        if (track.id !== audioId) return { discard: true };
        if (this._mseAudioCodec === 'copy') return {};
        return {
          codec: this._mseAudioCodec,
          quality: mb.QUALITY_HIGH,
          numberOfChannels: Math.min(2, this.tracks.audio.find((t) => t.id === audioId)?.channels ?? 2),
          forceTranscode: true,
        };
      },
      trim: startAt > 0 ? { start: startAt } : undefined,
      showWarnings: false,
    });
    state.conversion = conversion;
    if (!conversion.isValid) {
      const reasons = conversion.discardedTracks.map((d) => `${d.track.type}:${d.reason}`).join(', ');
      throw new Error(`Conversion invalid; discarded: ${reasons || 'unknown'}`);
    }
    for (const d of conversion.discardedTracks) {
      // discarded_by_user is our own track selection, not an error.
      if (d.reason === 'discarded_by_user') this.log(`[player] conversion discards unselected ${d.track.type} track id=${d.track.id}`);
      else this._diag('mse', 'conversion', null, new Error(`track discarded: ${d.reason}`), `type=${d.track.type} id=${d.track.id}`);
    }

    // Drive conversion in slices, keeping ~45 s buffered ahead of playhead.
    state.driver = (async () => {
      try {
        let until = startAt + 45;
        for (;;) {
          if (gen !== this._gen) return;
          await conversion.execute({ until });
          if (conversion.state === 'done') break;
          const aheadUntil = startAt + this.video.currentTime + 45;
          if (aheadUntil <= until + 1) {
            // Enough buffered ahead (incl. while paused): wait, don't
            // convert the whole file up front.
            await new Promise((r) => setTimeout(r, 500));
            continue;
          }
          until = aheadUntil;
          this.onState({ type: 'buffering', buffered: this._bufferedRanges() });
        }
        state.done = true;
        await state.queue.catch(() => {});
        if (mediaSource.readyState === 'open' && gen === this._gen) {
          try { mediaSource.endOfStream(); } catch { /* already ended */ }
        }
        this.log('[player] MSE conversion complete, endOfStream');
      } catch (err) {
        if (gen !== this._gen || conversion.state === 'canceled') return;
        state.error = err;
        this._diag('mse', 'conversion-execute', this.tracks.video[0]?.codec ?? null, err,
          'remux/transcode failed mid-stream');
        this.onState({ type: 'error', error: errStr(err), mediaErrorCode: this.video?.error?.code ?? null });
      }
    })();

    // First-frame gate: metadata + some buffered data, or fail to ladder.
    // Seek restarts may legitimately wait on urgent chunk fetches, so the
    // gate is generous; a superseded seek rejects quietly as 'superseded'.
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        cleanup();
        reject(new Error(`MSE first frame timeout (45s) buffered=${this._bufferedRanges()} conversion=${conversion.state}`));
      }, 45000);
      const check = () => {
        if (gen !== this._gen) { cleanup(); reject(new Error('superseded')); return; }
        if (state.error) { cleanup(); reject(state.error); return; }
        if (this.video.readyState >= 2 && sb.buffered.length) { cleanup(); resolve(); }
      };
      const cleanup = () => { clearTimeout(deadline); clearInterval(iv); };
      const iv = setInterval(check, 200);
      check();
    });
    this.log(`[player] MSE ready at offset=${startAt} buffered=${this._bufferedRanges()}`);
    this._milestone('first-frame');
    this._maybeEstimateDuration();
  }

  /** Header had no duration (growing file): estimate total from observed
   *  bytes-per-media-second. Labelled estimated; replaced if a later
   *  rebuild reads real metadata. */
  _maybeEstimateDuration() {
    if (Number.isFinite(this.duration) || !this._growing) return;
    const engine = this._loadArgs?.engine;
    const bufferedEnd = (this._mse?.offset ?? 0) +
      (this.video?.buffered?.length ? this.video.buffered.end(this.video.buffered.length - 1) : 0);
    const available = engine?.availableBytes ?? 0;
    if (!engine?.size || available <= 0 || bufferedEnd < 5) return;
    // Media time covered by the inflated prefix ≈ buffered end (remux
    // reads sequentially); bitrate ≈ available / bufferedEnd.
    const est = engine.size / (available / bufferedEnd);
    if (!Number.isFinite(est) || est <= bufferedEnd) return;
    this.duration = est;
    this._durationEstimated = true;
    this.log(`[player] duration estimated ≈${est.toFixed(0)}s from inflated bitrate (${(available / 1048576).toFixed(1)} MiB ≈ ${bufferedEnd.toFixed(0)}s media) — estimate, header had no duration`);
    this.onState({ type: 'duration', duration: est, estimated: true });
    try {
      if (this._mse?.mediaSource?.readyState === 'open') {
        this._mse.mediaSource.duration = Math.max(0, est - (this._mse.offset ?? 0));
      }
    } catch { /* live-ish */ }
  }

  _bufferedRanges() {
    try {
      const b = this.video?.buffered;
      if (!b?.length) return '[]';
      return Array.from({ length: b.length }, (_, i) => `${b.start(i).toFixed(1)}-${b.end(i).toFixed(1)}`).join(',');
    } catch { return '[?]'; }
  }

  _teardownMse() {
    const s = this._mse;
    if (!s) return;
    this._mse = null;
    s.conversion?.cancel?.().catch(() => {});
    try { if (s.mediaSource.readyState === 'open') s.mediaSource.endOfStream(); } catch { /* ignore */ }
    if (s.url) URL.revokeObjectURL(s.url);
  }

  // ---- WebCodecs canvas player ------------------------------------------
  _ensureAudioCtx() {
    if (!this._audioCtx) {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AC) return null;
      this._audioCtx = new AC({ latencyHint: 'playback' });
      this._gain = this._audioCtx.createGain();
      this._gain.gain.value = this._muted ? 0 : this._volume;
      // Destination handles channel interpretation/downmix (5.1 -> stereo).
      this._gain.channelCountMode = 'max';
      this._gain.connect(this._audioCtx.destination);
    }
    return this._audioCtx;
  }

  _wcClock() {
    const wc = this._wc;
    if (!wc) return 0;
    if (wc.audioOk && this._audioCtx) {
      return wc.startMedia + (this._audioCtx.currentTime - wc.startCtx) * this._rate;
    }
    if (this._paused) return wc.frozenAt;
    return wc.frozenAt + ((performance.now() - wc.wallStart) / 1000) * this._rate;
  }

  async _webcodecsStart(startAt, gen) {
    if (!this.canvas) throw new Error('webcodecs mode needs a canvas');
    if (typeof VideoDecoder === 'undefined') {
      this._diag('webcodecs', 'webcodecs', this.tracks.video[0]?.codec ?? null,
        new Error('VideoDecoder undefined'), 'WebCodecs unavailable (insecure context or old browser)');
      throw new Error('VideoDecoder undefined');
    }
    const track = this._videoTrack;
    const vInfo = this.tracks.video[0];
    const config = await track.getDecoderConfig();
    if (!config) throw new Error(`no VideoDecoderConfig for codec ${vInfo.codec}`);
    config.hardwareAcceleration = 'prefer-hardware';
    const support = await VideoDecoder.isConfigSupported(config).catch((e) => ({ supported: false, error: e }));
    if (!support.supported) {
      const isMain10 = /^hev1\.2\.|^hvc1\.2\./.test(config.codec);
      this._diag('decode', 'webcodecs-isConfigSupported', vInfo.codec,
        new Error(`VideoDecoder.isConfigSupported=false for ${config.codec} ${config.codedWidth}x${config.codedHeight}`),
        isMain10
          ? 'HEVC Main10 not decodable via WebCodecs on this device (common on Android Chrome without HEVC HW path); MSE/direct may still work'
          : 'codec/profile not decodable via WebCodecs on this device');
      throw new Error(`WebCodecs cannot decode ${config.codec}`);
    }
    this.log(`[player] WebCodecs config ${JSON.stringify({ ...config, description: config.description ? `<${config.description.byteLength}B>` : undefined })}`);

    this._teardownWebcodecs();
    const width = vInfo.width || config.codedWidth || 1280;
    const height = vInfo.height || config.codedHeight || 720;
    this.canvas.width = width;
    this.canvas.height = height;
    const ctx2d = this.canvas.getContext('2d');

    const aTrack = this._audioTracks.find((t) => t.id === this._audioId) ?? null;
    const aInfo = this.tracks.audio.find((t) => t.id === this._audioId);
    const audioOk = !!(aTrack && aInfo?.canDecode && this._ensureAudioCtx());
    if (aTrack && !audioOk) {
      this._audioError(aInfo?.codec, new Error('audio track not decodable in WebCodecs mode'),
        'continuing video-only with performance.now() clock');
    }

    const wc = {
      gen, frames: [], decoder: null, sources: new Set(), audioOk,
      startMedia: startAt, startCtx: 0, frozenAt: startAt, wallStart: performance.now(),
      videoDone: false, audioDone: !audioOk, raf: 0, lastPresented: -1, buffering: false,
    };
    this._wc = wc;

    const decoder = new VideoDecoder({
      output: (frame) => {
        if (gen !== this._gen) { frame.close(); return; }
        wc.frames.push(frame);
        wc.frames.sort((a, b) => a.timestamp - b.timestamp);
        while (wc.frames.length > 24) wc.frames.shift().close(); // bound memory
      },
      error: (err) => {
        this._diag('webcodecs', 'videodecoder', vInfo.codec, err, 'decode error mid-stream');
        this.onState({ type: 'error', error: errStr(err) });
      },
    });
    wc.decoder = decoder;
    decoder.configure(config);

    // Video packet pump with decode-queue backpressure.
    wc.videoPump = (async () => {
      try {
        const sink = new this._mb.EncodedPacketSink(track);
        const key = await sink.getKeyPacket(startAt, { verifyKeyPackets: true })
          ?? await sink.getFirstKeyPacket();
        if (!key) throw new Error('no key packet found for seek target');
        this.log(`[player] webcodecs video from key packet t=${key.timestamp.toFixed(3)}`);
        for await (const packet of sink.packets(key)) {
          if (gen !== this._gen) return;
          if (packet.timestamp + packet.duration < startAt && packet.type !== 'key') continue;
          while (decoder.decodeQueueSize > 8 && gen === this._gen) {
            await new Promise((r) => setTimeout(r, 10));
          }
          if (gen !== this._gen) return;
          decoder.decode(packet.toEncodedVideoChunk());
          // Don't run unboundedly ahead of the clock (memory + engine reads).
          while (gen === this._gen && packet.timestamp - this._wcClock() > 12 && !this._paused) {
            await new Promise((r) => setTimeout(r, 100));
          }
          if (this._paused && packet.timestamp - startAt > 12) {
            while (this._paused && gen === this._gen) await new Promise((r) => setTimeout(r, 100));
          }
        }
        await decoder.flush().catch(() => {});
        wc.videoDone = true;
      } catch (err) {
        if (gen !== this._gen) return;
        this._diag('webcodecs', 'video-packet-pump', vInfo.codec, err, 'packet iteration/decode failed');
        this.onState({ type: 'error', error: errStr(err) });
      }
    })();

    // Audio pump: AudioBufferSink (Mediabunny decodes, incl. WASM-registered
    // AC3/EAC3/DTS/TrueHD) -> AudioBufferSourceNodes on the AudioContext
    // clock, which is the A/V master clock.
    if (audioOk) {
      const actx = this._audioCtx;
      wc.startCtx = actx.currentTime + 0.15;
      wc.audioPump = (async () => {
        try {
          const sink = new this._mb.AudioBufferSink(aTrack);
          for await (const { buffer, timestamp } of sink.buffers(startAt)) {
            if (gen !== this._gen) return;
            const when = wc.startCtx + (timestamp - startAt) / this._rate;
            // Keep ~3 s scheduled ahead; pause iteration beyond that.
            while (gen === this._gen && when - actx.currentTime > 3) {
              await new Promise((r) => setTimeout(r, 100));
            }
            if (gen !== this._gen) return;
            const src = actx.createBufferSource();
            src.buffer = buffer;
            src.playbackRate.value = this._rate;
            src.channelCountMode = 'max';
            src.connect(this._gain);
            src.onended = () => wc.sources.delete(src);
            wc.sources.add(src);
            src.start(Math.max(when, actx.currentTime + 0.01));
          }
          wc.audioDone = true;
        } catch (err) {
          if (gen !== this._gen) return;
          wc.audioOk = false;
          wc.frozenAt = this._wcClock();
          wc.wallStart = performance.now();
          this._audioError(aInfo?.codec, err, 'audio decode/schedule failed mid-stream; video continues');
        }
      })();
    }

    // Presentation loop: present newest frame with timestamp <= clock,
    // drop frames that are hopelessly late.
    const present = () => {
      if (gen !== this._gen || this._wc !== wc) return;
      wc.raf = requestAnimationFrame(present);
      const now = this._wcClock();
      let chosen = null;
      // While paused (initial load / seek), show the earliest frame as poster
      // even though the frozen clock sits slightly before its timestamp.
      if (this._paused && wc.frames.length && wc.lastPresented < startAt) {
        chosen = wc.frames.shift();
        try { ctx2d.drawImage(chosen, 0, 0, width, height); } catch { /* ignore */ }
        wc.lastPresented = chosen.timestamp / 1e6;
        chosen.close();
        chosen = null;
      }
      while (wc.frames.length && wc.frames[0].timestamp / 1e6 <= now + 0.001) {
        if (chosen) chosen.close();
        chosen = wc.frames.shift();
      }
      if (chosen) {
        const t = chosen.timestamp / 1e6;
        if (now - t < 1.0 || wc.lastPresented < 0) {
          try { ctx2d.drawImage(chosen, 0, 0, width, height); } catch { /* frame closed */ }
          wc.lastPresented = t;
        }
        chosen.close();
      }
      const starved = !this._paused && !wc.frames.length && !wc.videoDone &&
        wc.lastPresented >= 0 && now - wc.lastPresented > 0.5;
      if (starved !== wc.buffering) {
        wc.buffering = starved;
        this.onState({ type: 'buffering', buffering: starved });
        if (starved) this.log(`[player] webcodecs buffering at t=${now.toFixed(2)} (decoder/engine behind)`);
      }
      if (now - this._lastTimeEmit > 0.25) {
        this._lastTimeEmit = now;
        this.onState({ type: 'time', currentTime: now, duration: this.duration });
      }
      const ended = (wc.videoDone && !wc.frames.length && wc.audioDone) ||
        (Number.isFinite(this.duration) && now >= this.duration - 0.05 && wc.videoDone);
      if (ended && !this._paused) {
        this._paused = true;
        this.onState({ type: 'ended', currentTime: now });
        this.log('[player] webcodecs ended');
      }
    };
    wc.raf = requestAnimationFrame(present);

    // First-frame gate.
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        clearInterval(iv);
        reject(new Error(`WebCodecs first frame timeout (20s), frames=${wc.frames.length} lastPresented=${wc.lastPresented}`));
      }, 20000);
      const iv = setInterval(() => {
        if (wc.lastPresented >= 0 || wc.frames.length) { clearTimeout(deadline); clearInterval(iv); resolve(); }
      }, 100);
    });
    if (this._paused && this._audioCtx?.state === 'running' && audioOk) {
      await this._audioCtx.suspend().catch(() => {});
    }
    this.log(`[player] webcodecs ready at t=${startAt} audio=${audioOk ? aInfo.codec : 'none'}`);
    this._milestone('first-frame');
  }

  _teardownWebcodecs() {
    const wc = this._wc;
    if (!wc) return;
    this._wc = null;
    cancelAnimationFrame(wc.raf);
    for (const f of wc.frames) { try { f.close(); } catch { /* ignore */ } }
    for (const s of wc.sources) { try { s.stop(); } catch { /* ignore */ } try { s.disconnect(); } catch { /* ignore */ } }
    try { wc.decoder?.close(); } catch { /* ignore */ }
  }

  // ---- subtitles ---------------------------------------------------------
  _maybeExtractEmbeddedSubs(gen) {
    const { filename = '', url = '' } = this._loadArgs ?? {};
    const isMkv = /\.mkv($|\?)/i.test(filename || url) || /matroska|webm/i.test(this._formatName);
    if (!isMkv) return;
    this._extractEmbeddedSubs(this._loadGen).catch((err) => {
      this._diag('subtitle', 'matroska-subtitles', null, err, 'embedded subtitle extraction failed');
    });
  }

  async _extractEmbeddedSubs(gen) {
    let SubtitleParser;
    try {
      // The package's ESM build imports Node builtins (zlib); its bundled
      // browser build exposes a global instead — load via <script>.
      if (!globalThis.MatroskaSubtitles?.SubtitleParser) {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = URLS.matroskaSubtitles;
          s.onload = resolve;
          s.onerror = () => reject(new Error('matroska-subtitles bundle failed to load'));
          document.head.appendChild(s);
        });
      }
      ({ SubtitleParser } = globalThis.MatroskaSubtitles ?? {});
      if (!SubtitleParser) throw new Error('SubtitleParser global missing after bundle load');
    } catch (err) {
      this._diag('subtitle', 'matroska-subtitles-import', null, err, 'CDN import failed; embedded subtitles unavailable');
      return;
    }
    const parser = new SubtitleParser();
    const fonts = [];
    let ended = false;
    parser.on('end', () => { ended = true; });
    parser.on('tracks', (tracks) => {
      for (const t of tracks) {
        const id = `mkv-${t.number}`;
        this._subs.set(id, {
          kind: (t.type === 'ass' || t.type === 'ssa') ? 'ass' : 'cues',
          cues: [], header: t.header ?? '', complete: false, fonts,
        });
        if (!this.tracks.subtitle.some((s) => s.id === id)) {
          this.tracks.subtitle.push({
            id, codec: t.type, language: t.language ?? 'und',
            languageName: languageName(t.language, t.name),
            label: t.name || languageName(t.language) || `Subtitle ${t.number}`,
            channels: null, sampleRate: null, width: null, height: null, canDecode: true,
          });
        }
      }
      this.log(`[player] embedded subtitle tracks: ${JSON.stringify(tracks.map((t) => ({ n: t.number, type: t.type, lang: t.language, languageName: languageName(t.language, t.name) })))}`);
      this._emitTracks();
      if (!tracks.length) { ended = true; parser.end?.(); }
    });
    parser.on('subtitle', (sub, trackNumber) => {
      const entry = this._subs.get(`mkv-${trackNumber}`);
      if (!entry) return;
      entry.cues.push({
        start: sub.time / 1000,
        end: (sub.time + (sub.duration || 2000)) / 1000,
        text: sub.text ?? '',
        layer: sub.layer, style: sub.style, name: sub.name,
        marginL: sub.marginL, marginR: sub.marginR, marginV: sub.marginV, effect: sub.effect,
      });
    });
    parser.on('file', (file) => {
      if (/\.(ttf|otf|woff2?)$/i.test(file.filename ?? '')) {
        fonts.push(new Uint8Array(file.data));
        this.log(`[player] embedded subtitle font ${file.filename} (${file.data?.length ?? 0}B)`);
      }
    });
    parser.on('error', (err) => this._diag('subtitle', 'matroska-subtitles', null, err, 'parser error'));

    // Sequential scan through the chunk engine (its sequential-fill path) or
    // range fetches. Stops early if the parser ends (no subtitle tracks).
    const size = await this._engineSize().catch(() => null);
    if (!size) {
      this._diag('subtitle', 'matroska-subtitles', null, new Error('file size unknown'), 'cannot scan for embedded subtitles');
      return;
    }
    // Growing file: small reads so subtitle tracks/cues surface from the
    // inflated prefix instead of waiting for 4 MiB blocks.
    const CHUNK = this._growing ? 512 * 1024 : 4 * 1024 * 1024;
    for (let pos = 0; pos < size && gen === this._loadGen && !ended; pos += CHUNK) {
      // urgent:false — background subtitle scan must not steal chunk
      // concurrency from seek/playhead downloads (v1.0.4).
      const data = await this._readRange(pos, Math.min(size, pos + CHUNK), { urgent: false });
      if (gen !== this._loadGen) return;
      await new Promise((resolve) => parser.write(data, resolve));
    }
    parser.end?.();
    for (const entry of this._subs.values()) entry.complete = true;
    const total = [...this._subs.values()].reduce((n, e) => n + e.cues.length, 0);
    this.log(`[player] embedded subtitle extraction complete: ${total} cues`);
    // If the selected ASS track was showing as plain text, upgrade to JASSUB.
    if (this._subtitleId && this._subs.get(this._subtitleId)?.kind === 'ass') {
      this.setSubtitleTrack(this._subtitleId).catch(() => {});
    }
  }

  async loadSubtitleFile(file) {
    try {
      const text = await file.text();
      const name = file.name ?? 'subtitle';
      const id = `ext-${name}`;
      if (/\.(ass|ssa)$/i.test(name) || /\[Script Info\]/i.test(text)) {
        this._subs.set(id, { kind: 'ass', cues: [], header: '', complete: true, assText: text, fonts: [] });
        this.tracks.subtitle.push({
          id, codec: 'ass', language: 'und', languageName: 'Unknown', label: name, channels: null,
          sampleRate: null, width: null, height: null, canDecode: true,
        });
      } else {
        const cues = parseSrtVtt(text);
        if (!cues.length) throw new Error(`no cues parsed from ${name} (expected SRT/VTT/ASS)`);
        this._subs.set(id, { kind: 'cues', cues, complete: true, fonts: [] });
        this.tracks.subtitle.push({
          id, codec: /\.vtt$/i.test(name) ? 'webvtt' : 'srt', language: 'und', languageName: 'Unknown', label: name,
          channels: null, sampleRate: null, width: null, height: null, canDecode: true,
        });
        this.log(`[player] external subtitle ${name}: ${cues.length} cues`);
      }
      this._emitTracks();
      await this.setSubtitleTrack(id);
      return id;
    } catch (err) {
      this._diag('subtitle', 'external-file', null, err, `file=${file?.name ?? '?'}`);
      throw err;
    }
  }

  _assTextFor(entry) {
    if (entry.assText) return entry.assText;
    const header = entry.header?.includes('[Events]')
      ? entry.header
      : `${entry.header ?? ''}\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
    const lines = entry.cues.map((c) =>
      `Dialogue: ${c.layer ?? 0},${assTime(c.start)},${assTime(c.end)},${c.style ?? 'Default'},${c.name ?? ''},${c.marginL ?? 0},${c.marginR ?? 0},${c.marginV ?? 0},${c.effect ?? ''},${c.text}`);
    return header + lines.join('\n') + '\n';
  }

  async _startJassub(entry) {
    await this._stopJassub();
    let JASSUB;
    try {
      JASSUB = (await import(/* @vite-ignore */ URLS.jassub)).default;
    } catch (err) {
      this._diag('subtitle', 'jassub-import', 'ass', err, 'libass WASM renderer failed to load; plain-text overlay instead');
      return false;
    }
    // Vendored same-origin worker (bare specifiers rewritten to relative).
    const workerUrl = `${VENDOR}jassub/worker/worker.js`;
    // Fresh canvas each time: JASSUB transferControlToOffscreen() consumes it.
    let canvas = this.subtitleCanvas;
    if (!canvas || canvas.dataset?.jassubUsed) {
      canvas = document.createElement('canvas');
      if (this.subtitleCanvas) {
        canvas.className = this.subtitleCanvas.className;
        canvas.style.cssText = this.subtitleCanvas.style.cssText;
        this.subtitleCanvas.replaceWith(canvas);
      } else {
        (this.canvas ?? this.video)?.parentElement?.appendChild(canvas);
      }
      this.subtitleCanvas = canvas;
    }
    canvas.dataset.jassubUsed = '1';
    canvas.style.display = '';
    const opts = {
      canvas,
      subContent: this._assTextFor(entry),
      workerUrl,
      wasmUrl: `${VENDOR}jassub/wasm/jassub-worker.wasm`,
      modernWasmUrl: `${VENDOR}jassub/wasm/jassub-worker-modern.wasm`,
      wasmWorkerUrl: `${VENDOR}jassub/wasm/jassub-worker.js`,
      modernWasmWorkerUrl: `${VENDOR}jassub/wasm/jassub-worker-modern.js`,
      fonts: entry.fonts ?? [],
      queryFonts: false,
    };
    if (this.mode !== 'webcodecs' && this.video) opts.video = this.video;
    try {
      this._jassub = new JASSUB(opts);
      this._jassubCanvas = canvas;
      await this._jassub.ready;
      this.log('[player] JASSUB (libass WASM) rendering ASS subtitles');
      return true;
    } catch (err) {
      this._diag('subtitle', 'jassub', 'ass', err, 'ASS render failed; plain-text overlay instead');
      await this._stopJassub();
      return false;
    }
  }

  async _stopJassub() {
    if (this._jassub) {
      try { await this._jassub.destroy(); } catch { /* ignore */ }
      this._jassub = null;
    }
    if (this._jassubCanvas) this._jassubCanvas.style.display = 'none';
  }

  async setSubtitleTrack(id) {
    this._subtitleId = id ?? null;
    this._hideOverlay();
    if (id == null) { await this._stopJassub(); this.log('[player] subtitles off'); return; }
    // HLS-native subtitle selection.
    if (this.mode === 'hls' && this._hls && typeof id === 'number') {
      this._hls.subtitleTrack = id;
      this._hls.subtitleDisplay = true;
      return;
    }
    const entry = this._subs.get(id);
    if (!entry) {
      this._diag('subtitle', 'select', null, new Error(`unknown subtitle track ${id}`), 'extraction may still be running');
      return;
    }
    if (entry.kind === 'ass' && entry.complete) {
      const ok = await this._startJassub(entry);
      if (ok) return;
      // fall through to plain-text cues if we have them
      if (!entry.cues.length) return;
    } else if (entry.kind === 'ass') {
      this.log('[player] ASS track still extracting; plain-text overlay until complete, then JASSUB');
    }
    await this._stopJassub();
    this._ensureOverlay();
  }

  _ensureOverlay() {
    if (this._subOverlay?.isConnected) return this._subOverlay;
    const anchor = this.mode === 'webcodecs' ? this.canvas : this.video;
    const parent = anchor?.parentElement;
    if (!parent || typeof document === 'undefined') return null;
    const div = document.createElement('div');
    div.className = 'linkstream-subtitle-overlay';
    div.style.cssText = 'position:absolute;left:0;right:0;bottom:6%;text-align:center;' +
      'pointer-events:none;color:#fff;font:600 clamp(14px,2.6vw,26px)/1.35 system-ui,sans-serif;' +
      'text-shadow:0 1px 3px #000,0 0 8px #000;white-space:pre-line;padding:0 5%;z-index:5';
    if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
    parent.appendChild(div);
    this._subOverlay = div;
    return div;
  }

  _hideOverlay() { if (this._subOverlay) this._subOverlay.textContent = ''; }

  _startSubtitleLoop() {
    if (this._subTimer) return;
    this._subTimer = setInterval(() => {
      const t = this.currentTime;
      // Canvas (webcodecs) mode: JASSUB has no <video> to follow.
      if (this._jassub && this.mode === 'webcodecs') {
        this._jassub.manualRender({
          expectedDisplayTime: performance.now(),
          width: this.canvas?.width ?? 1280,
          height: this.canvas?.height ?? 720,
          mediaTime: t,
        }).catch(() => {});
      }
      if (this._subtitleId == null || this._jassub) return;
      const entry = this._subs.get(this._subtitleId);
      if (!entry?.cues?.length) return;
      const cue = entry.cues.find((c) => t >= c.start && t < c.end);
      const overlay = this._ensureOverlay();
      const text = cue ? cue.text.replace(/\\N/g, '\n').replace(/\{\\[^}]*\}/g, '') : '';
      if (overlay && overlay.textContent !== text) overlay.textContent = text;
    }, 200);
  }

  // ---- transport ---------------------------------------------------------
  async play() {
    if (this.mode === 'webcodecs') {
      this._ensureAudioCtx();
      if (this._wc && !this._wc.audioOk) {
        this._wc.wallStart = performance.now();
      }
      if (this._needsAvSync || (this._wc && this._wc.lastPresented < 0)) {
        await this._playAvSync('play');
        return;
      }
      this._paused = false;
      this._holdMuted = false;
      this._applyMute();
      await this._audioCtx?.resume().catch((e) =>
        this._diag('decode', 'audiocontext-resume', null, e, 'autoplay policy may need a user gesture'));
      return;
    }
    // A/V sync gate: after load/seek/audio-switch, or while the element is
    // still seeking / has no future data, audio stays muted until a video
    // frame is actually presented (v1.0.5 — sound before picture fix).
    if (this.video && (this._needsAvSync || this.video.seeking || this.video.readyState < 3)) {
      await this._playAvSync('play');
      return;
    }
    this._paused = false;
    this._holdMuted = false;
    this._applyMute();
    try { await this.video?.play(); }
    catch (err) {
      // Interrupted by a seek remux restart / pause: transition artefact,
      // not a failure (v1.0.3 log spam). Log once as warning, don't throw.
      if (err?.name === 'AbortError') {
        this.log(`[player] play() interrupted (${err.message}) — seek/pause transition, not an error`);
        return;
      }
      this._paused = true;
      this._diag('decode', `${this.mode}-play`, this.tracks.video[0]?.codec ?? null, err,
        'play() rejected (autoplay policy or no playable source)');
      throw err;
    }
  }

  async pause() {
    this._avSyncSeq++; // cancel any pending audio-unmute
    if (this.mode === 'webcodecs') {
      if (this._wc && !this._wc.audioOk) this._wc.frozenAt = this._wcClock();
      this._paused = true;
      await this._audioCtx?.suspend().catch(() => {});
      return;
    }
    this._paused = true;
    this.video?.pause();
  }

  /** Media-time estimate of the inflated frontier (growing engines). */
  _frontierTime() {
    if (!Number.isFinite(this.duration) || this.duration <= 0) return Infinity;
    return this.duration * ((this._inflatedPct() ?? 100) / 100);
  }

  _seekQueueEta(target) {
    const engine = this._loadArgs?.engine;
    if (!engine?.size || !Number.isFinite(this.duration) || this.duration <= 0) return null;
    const targetByte = (target / this.duration) * engine.size;
    const remaining = Math.max(0, targetByte - (engine.availableBytes ?? 0));
    const speed = engine.progress?.speedBps || 0;
    return speed > 0 ? remaining / speed : null;
  }

  _emitSeekQueued() {
    const q = this._seekQueue;
    if (!q) return;
    this.onState({
      type: 'seek-queued', target: q.target,
      inflatedPercent: this._inflatedPct(),
      frontierTime: this._frontierTime(),
      etaSeconds: this._seekQueueEta(q.target),
    });
  }

  _cancelSeekQueue(reason) {
    const q = this._seekQueue;
    if (!q) return;
    clearInterval(q.timer);
    this._seekQueue = null;
    this.log(`[player] queued seek to ${q.target.toFixed(0)}s cancelled (${reason})`);
    this.onState({ type: 'seek-queue-cancelled', target: q.target, reason });
    this.onState({ type: 'buffering', buffering: false, reason: 'seek-queue-cancelled' });
  }

  /**
   * Deflate seek beyond the inflated frontier (v1.0.4): random access into
   * a deflate stream is mathematically impossible client-side, so the seek
   * is QUEUED — current playback keeps running, UI shows target/inflated%/
   * ETA, and playback jumps to the target the moment inflation reaches
   * it. Never tears down the player, never error 4. A new seek replaces
   * the queued target; seeking back inside the frontier cancels it.
   */
  _queueSeek(t, wasPaused) {
    if (this._seekQueue) clearInterval(this._seekQueue.timer);
    const q = { target: t, wasPaused, timer: null };
    this._seekQueue = q;
    const pct = (this._inflatedPct() ?? 0).toFixed(1);
    const eta = this._seekQueueEta(t);
    this.log(`[player] seek to ${t.toFixed(0)}s queued: beyond inflated frontier (~${this._frontierTime().toFixed(0)}s, ${pct}% inflated${eta != null ? `, ETA ~${eta.toFixed(0)}s at current inflate speed` : ''}) — deflate cannot jump ahead; current playback continues, will jump when inflation reaches the target`);
    this.onState({ type: 'buffering', buffering: true, reason: 'seek-beyond-inflated' });
    this._emitSeekQueued();
    q.timer = setInterval(() => {
      if (this._seekQueue !== q) return;
      this._emitSeekQueued();
      const engine = this._loadArgs?.engine;
      const reached = engine?.complete || this._frontierTime() >= q.target + 3;
      if (!reached) return;
      clearInterval(q.timer);
      this._seekQueue = null;
      this.log(`[player] inflation reached queued seek target ${q.target.toFixed(0)}s (inflated ${(this._inflatedPct() ?? 0).toFixed(1)}%) — jumping now`);
      this.onState({ type: 'seek-queue-done', target: q.target });
      this.onState({ type: 'buffering', buffering: false, reason: 'seek-queue-done' });
      this._requestSeek(q.target, q.wasPaused).catch((err) => {
        if (err?.message !== 'superseded') {
          this._diag('decode', 'seek-queue', this.tracks.video[0]?.codec ?? null, err, `queued seek to ${q.target} failed`);
        }
      });
    }, 400);
  }

  /**
   * Public seek. Latest-wins + coalescing: rapid seeks (Surya dragged
   * through 203s → 4052s → 1979s → 4231s → 608s) collapse to the final
   * target instead of stacking remux restarts that error against each
   * other. Resolves {queued:true} for deflate beyond-frontier seeks.
   */
  async seek(seconds) {
    const t = clamp(Number(seconds) || 0, 0, Number.isFinite(this.duration) ? this.duration : Infinity);
    this.log(`[player] seek -> ${t.toFixed(2)} (mode=${this.mode})`);
    const wasPaused = this.paused;
    // Growing sequential engine (deflate zip / single-stream): beyond the
    // frontier there are no bytes to fetch at the target — queue honestly.
    if (this._growing && (this.mode === 'mse-remux' || this.mode === 'webcodecs')) {
      if (t > this._frontierTime() + 1) {
        this._queueSeek(t, wasPaused);
        return { queued: true, target: t };
      }
      if (this._seekQueue) this._cancelSeekQueue('seek back inside inflated portion');
    }
    return this._requestSeek(t, wasPaused);
  }

  _requestSeek(t, wasPaused) {
    const seq = ++this._seekSeq;
    if (this._pendingSeek) this._pendingSeek.resolve({ superseded: true });
    return new Promise((resolve, reject) => {
      this._pendingSeek = { t, wasPaused, seq, resolve, reject };
      clearTimeout(this._seekTimer);
      // Small coalescing window so a seek drag executes once, at the end.
      this._seekTimer = setTimeout(() => {
        const pending = this._pendingSeek;
        if (!pending || pending.seq !== seq) return;
        this._pendingSeek = null;
        this._executeSeek(pending.t, pending.wasPaused, pending.seq)
          .then(() => pending.resolve({ seeked: pending.t }))
          .catch((err) => {
            if (err?.message === 'superseded') pending.resolve({ superseded: true });
            else pending.reject(err);
          });
      }, 120);
    });
  }

  async _executeSeek(t, wasPaused, seq) {
    const stale = () => seq !== this._seekSeq;
    // A/V sync: silence audio the moment the seek starts; it unmutes only
    // after the first frame at the target is presented (play() gate).
    this._needsAvSync = true;
    if (!wasPaused) { this._holdMuted = true; this._applyMute(); }
    const engine = this._loadArgs?.engine;
    // Direct/stored: fetch the seek part NOW — urgent chunks, middle
    // skipped, fill forward from here (chunk-engine seekToByte).
    if (engine?.seekToByte && Number.isFinite(this.duration) && this.duration > 0 && engine.size) {
      engine.seekToByte(Math.floor((t / this.duration) * engine.size));
    }
    if (this.mode === 'webcodecs') {
      const prevTime = this.currentTime;
      const gen = ++this._gen;
      this._teardownWebcodecs();
      try { await this._webcodecsStart(t, gen); }
      catch (err) {
        if (stale() || err?.message === 'superseded') return;
        this._diag('webcodecs', 'seek', this.tracks.video[0]?.codec ?? null, err,
          `seek to ${t} failed; recovering at ${prevTime.toFixed(1)}s`);
        const gen2 = ++this._gen;
        await this._webcodecsStart(prevTime, gen2).catch(() => {});
        if (!wasPaused) await this.play().catch(() => {});
        return;
      }
      if (stale()) return;
      if (!wasPaused) await this.play();
      return;
    }
    if (this.mode === 'mse-remux') {
      const local = t - (this._mse?.offset ?? 0);
      const b = this.video.buffered;
      let buffered = false;
      for (let i = 0; i < (b?.length ?? 0); i++) {
        if (local >= b.start(i) && local <= b.end(i)) buffered = true;
      }
      if (buffered) {
        this.video.currentTime = local;
        if (!wasPaused) {
          // Wait for the seek to land, then gate audio on presented frame.
          await new Promise((resolve) => {
            const done = () => { cleanup(); resolve(); };
            const cleanup = () => { this.video.removeEventListener('seeked', done); clearTimeout(timer); };
            const timer = setTimeout(done, 5000);
            this.video.addEventListener('seeked', done);
            if (!this.video.seeking) done();
          });
          if (!stale()) await this._playAvSync('seek-buffered');
        }
        return;
      }
      const prevTime = this.currentTime;
      this.log(`[player] MSE seek outside buffered range; restarting remux at ${t.toFixed(1)}s (urgent chunks fetching, recovery armed at ${prevTime.toFixed(1)}s)`);
      this._seekTransitionUntil = Date.now() + 60000;
      try {
        const gen = ++this._gen;
        this._teardownMse();
        await this._buildInput(); await this._probeTracks();
        if (stale()) return;
        await this._mseStart(t, gen);
      } catch (err) {
        if (stale() || err?.message === 'superseded') return;
        // Never leave a dead player on a failed seek: rebuild at the
        // previous position (its chunks are already in storage).
        this.log(`[player] seek to ${t.toFixed(1)}s failed (${err.message}) — recovering playback at ${prevTime.toFixed(1)}s`);
        this.onState({ type: 'seek-recovered', target: t, recoveredAt: prevTime, error: err.message });
        try {
          const gen2 = ++this._gen;
          this._teardownMse();
          await this._buildInput(); await this._probeTracks();
          await this._mseStart(prevTime, gen2);
        } catch (err2) {
          this._diag('mse', 'seek-recovery', this.tracks.video[0]?.codec ?? null, err2,
            `seek to ${t} and recovery at ${prevTime} both failed`);
          throw err2;
        }
      } finally {
        this._seekTransitionUntil = Date.now() + 1000;
      }
      if (stale()) return;
      if (!wasPaused) await this.play();
      return;
    }
    if (this.video) {
      this.video.currentTime = t;
      if (!wasPaused) {
        await new Promise((resolve) => {
          const done = () => { cleanup(); resolve(); };
          const cleanup = () => { this.video.removeEventListener('seeked', done); clearTimeout(timer); };
          const timer = setTimeout(done, 5000);
          this.video.addEventListener('seeked', done);
          if (!this.video.seeking) done();
        });
        if (!stale()) await this._playAvSync('seek-direct');
      }
    }
  }

  async setRate(rate) {
    this._rate = clamp(Number(rate) || 1, 0.25, 4);
    this.log(`[player] rate=${this._rate}`);
    if (this.mode === 'webcodecs') {
      // Best effort: restart the session at the current time with the new
      // rate (audio playbackRate + clock scaling). Pitch shifts with rate;
      // no time-stretch in this path.
      const t = this.currentTime;
      const wasPaused = this.paused;
      const gen = ++this._gen;
      this._teardownWebcodecs();
      await this._webcodecsStart(t, gen);
      if (!wasPaused) await this.play();
      return;
    }
    if (this.video) this.video.playbackRate = this._rate;
  }

  setVolume(volume, muted = this._muted) {
    this._volume = clamp(Number(volume) || 0, 0, 1);
    this._muted = !!muted;
    if (this.video) this.video.volume = this._volume;
    this._applyMute();
  }

  /**
   * Switch audio language mid-playback (v1.0.5). Position and play state
   * are preserved: the remux/WebCodecs session restarts at the current
   * media time with the new track, audio held muted until the first
   * video frame at that position is presented. On failure the previous
   * track is restored at the same position and the error rethrown so the
   * UI can revert its selection — never a silent no-op switch.
   */
  async setAudioTrack(id) {
    const target = this.tracks.audio.find((t) => t.id === id);
    const targetName = target?.languageName ?? languageName(target?.language, target?.label);
    if (!target && this.mode !== 'hls') {
      throw new Error(`audio track id=${id} not in track list (${this.tracks.audio.map((t) => `${t.id}:${t.languageName}`).join(', ')})`);
    }
    if (id === this._audioId && this.mode !== 'hls') {
      this.log(`[player] audio track already ${targetName} (id=${id}) — no switch needed`);
      return { id, languageName: targetName, position: this.currentTime, unchanged: true };
    }
    const prevId = this._audioId;
    const prevName = this.tracks.audio.find((t) => t.id === prevId)?.languageName ?? 'none';
    const position = this.currentTime;
    const wasPaused = this.paused;
    this.log(`[player] audio switch ${prevName} -> ${targetName} (id=${prevId} -> ${id}, mode=${this.mode}, at ${position.toFixed(2)}s, ${wasPaused ? 'paused' : 'playing'})`);
    this._audioId = id;
    this._needsAvSync = true;
    if (!wasPaused) { this._holdMuted = true; this._applyMute(); }
    if (target && target.canDecode === false && this.mode !== 'hls') {
      this._audioError(target.codec, new Error(`selected audio codec ${target.codec} is not decodable`),
        'keeping current playback; switch back or pick another track');
    }
    try {
      if (this.mode === 'hls' && this._hls) {
        this._hls.audioTrack = id;
      } else if (this.mode === 'webcodecs') {
        const gen = ++this._gen;
        this._teardownWebcodecs();
        await this._buildInput(); await this._probeTracks();
        this._audioId = id;
        await this._webcodecsStart(position, gen);
        if (!wasPaused) await this.play();
      } else if (this.mode === 'mse-remux') {
        const gen = ++this._gen;
        this._teardownMse();
        await this._buildInput(); await this._probeTracks();
        // _probeTracks may reset selection if id vanished; restore ours.
        this._audioId = id;
        const elig = await this._mseEligibility(this.tracks.video[0],
          this.tracks.audio.find((x) => x.id === id));
        if (elig !== null) {
          this._diag('mse', 'audio-switch', target?.codec ?? null, new Error(elig),
            'new audio track cannot go through MSE; switching to WebCodecs');
          await this._webcodecsStart(position, gen);
          this._setMode('webcodecs', 'audio track switch left MSE');
        } else {
          await this._mseStart(position, gen);
        }
        if (!wasPaused) await this.play();
      } else {
        throw new Error(`audio switching not possible in ${this.mode} mode (direct playback exposes only the default audio track)`);
      }
    } catch (err) {
      // Restore previous language at the same position; UI reverts too.
      this.log(`[player] audio switch to ${targetName} failed (${err.message}) — restoring ${prevName} at ${position.toFixed(2)}s`);
      this._audioId = prevId;
      try {
        if (this.mode === 'mse-remux' || this.mode === 'webcodecs') {
          const gen = ++this._gen;
          this._teardownMse(); this._teardownWebcodecs();
          await this._buildInput(); await this._probeTracks();
          this._audioId = prevId;
          if (this.mode === 'webcodecs') await this._webcodecsStart(position, gen);
          else await this._mseStart(position, gen);
          if (!wasPaused) await this.play();
        }
      } catch (err2) {
        this._diag('decode', 'audio-switch-recovery', target?.codec ?? null, err2,
          `switch to ${targetName} and restore of ${prevName} both failed`);
      }
      this._emitTracks();
      throw err;
    }
    const nowAt = this.currentTime;
    this.log(`[player] audio switched to ${targetName} (id=${id}) at ${nowAt.toFixed(2)}s (was ${position.toFixed(2)}s, position preserved)`);
    this._emitTracks();
    this.onState({ type: 'audio-track-changed', id, languageName: targetName, position: nowAt });
    return { id, languageName: targetName, position: nowAt };
  }

  _teardownSession() {
    this._avSyncSeq++;
    this._holdMuted = false;
    this._gen++;
    this._seekSeq++;
    clearTimeout(this._seekTimer);
    if (this._pendingSeek) { this._pendingSeek.resolve({ superseded: true }); this._pendingSeek = null; }
    if (this._seekQueue) { clearInterval(this._seekQueue.timer); this._seekQueue = null; }
    this._hls?.destroy?.();
    this._hls = null;
    this._teardownMse();
    this._teardownWebcodecs();
    this._stopJassub().catch(() => {});
    this._hideOverlay();
    if (this.video) {
      try { this.video.pause(); } catch { /* ignore */ }
      this.video.removeAttribute?.('src');
      this.video.load?.();
    }
    this.mode = null;
  }

  destroy() {
    this._teardownSession();
    if (this._subTimer) { clearInterval(this._subTimer); this._subTimer = null; }
    this._subOverlay?.remove?.();
    this._input?.dispose?.();
    this._input = null;
    this.video?.removeEventListener?.('error', this._onVideoError);
    this._audioCtx?.close?.().catch(() => {});
    this._audioCtx = null;
    this.log('[player] destroyed');
  }
}

export default WasmPlayer;
