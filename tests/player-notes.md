# LinkStream player module — notes (2026-12-28)

Files: `js/player.js` (`WasmPlayer`), `js/capability.js`
(`probeCapabilities()`), `js/audio-worklet.js` (PCM ring-buffer worklet,
currently unused — see below). Clean-room; no MX Player code. Nothing
deployed, no other files touched.

## Verified APIs (npm pack into /tmp, `.d.ts`/README read; bundles NOT executed)

Packs: `mediabunny@1.66.8`, `@mediabunny/{ac3,dts,truehd}@1.66.8`,
`jassub@2.5.39`, `matroska-subtitles@3.3.2`, `hls.js@1.7.5`.
Third-party bundle code was not run/imported in Node (Node cannot import
`https:` URLs, and packed code was not executed); exports were verified from
`.d.ts` files and bundle export statements, and CDN `+esm` builds were
fetched as text to confirm they exist and how they rewrite imports.

Mediabunny 1.66.8 (`dist/mediabunny.d.ts`):
- `new Input({formats: ALL_FORMATS, source})`; `input.canRead()`,
  `getFormat()` (`.name`), `getVideoTracks()`, `getAudioTracks()`,
  `getDurationFromMetadata()`, `computeDuration()`, `dispose()`.
  **No input subtitle tracks**: there is no `InputSubtitleTrack` /
  `getSubtitleTracks()` in 1.66.8 (`SUBTITLE_CODECS = ["webvtt"]` is
  output-side). Embedded subtitles therefore come from matroska-subtitles.
- `new CustomSource({getSize, read(start,end), prefetchProfile:'network',
  handleUnhandledError})`; `new UrlSource(url)`.
- Track: `id`, `number`, `type`, `getCodec()`, `getCodecParameterString()`,
  `canDecode()`, `getLanguageCode()`, `getName()`;
  video: `getDisplayWidth()`, `getDisplayHeight()`, `getDecoderConfig()`;
  audio: `getNumberOfChannels()`, `getSampleRate()`, `getDecoderConfig()`.
  `AUDIO_CODECS` includes `ac3, eac3, dts, truehd, flac`;
  `VIDEO_CODECS = avc, hevc, vp9, av1, vp8, prores`.
- `new EncodedPacketSink(track)`: `getKeyPacket(t,{verifyKeyPackets})`,
  `getFirstKeyPacket()`, `packets(startPacket)` async generator;
  `EncodedPacket{data,type,timestamp,duration,toEncodedVideoChunk()}`.
- `new AudioBufferSink(track).buffers(start)` → `{buffer,timestamp,duration}`.
- `Conversion.init({input,output,tracks,video,audio,trim,showWarnings})`,
  `conversion.isValid`, `discardedTracks[{track,reason}]`,
  `execute({until})` (suspend/resume slices), `cancel()`, `state`.
  Per-track option functions returning `{discard:true}` /
  `{codec,quality:QUALITY_HIGH,numberOfChannels,forceTranscode}`.
- `new Output({format:new Mp4OutputFormat({fastStart:'fragmented',
  minimumFragmentDuration}), target:new StreamTarget(writable)})`;
  StreamTarget chunks are `{type:'write',data,position}`.
- `canEncodeAudio(codec)`.

Extensions (exact export names from `dist/modules/src/index.d.ts`):
`registerAc3Decoder` (@mediabunny/ac3, covers AC3+EAC3),
`registerDtsDecoder`, `registerTrueHdDecoder`. Each peer-depends on
`mediabunny ^1.0.0`, runs its decoder in a blob Worker, needs CSP
`'wasm-unsafe-eval'` if a CSP is set. Bundle sizes (unminified `.mjs`):
ac3 1,183,897 B; dts 1,661,785 B; truehd 743,877 B. Lazy-loaded **only**
when that codec is present in the file. Mediabunny core min bundle is
767,157 B (the `+esm` build is comparable); hls.js min 597,972 B;
JASSUB wasm 1,447,035 B (modern/SIMD 1,549,772 B) + default font 145,972 B;
matroska-subtitles module 5,854 B (+deps via +esm).

JASSUB 2.5.39 (`dist/jassub.d.ts`): `new JASSUB({video?,canvas,subContent,
workerUrl,wasmUrl,modernWasmUrl,wasmWorkerUrl,modernWasmWorkerUrl,fonts,
queryFonts})`, `.ready`, `.manualRender({expectedDisplayTime,width,height,
mediaTime})`, `.destroy()`. It `transferControlToOffscreen()`s the canvas,
so the canvas element is consumed (player swaps in a fresh canvas with the
same class/style — **app.js's cached `subtitleCanvas` reference goes stale
after that; re-query it if app code needs it later**).

matroska-subtitles 3.3.2 (README + module source): `new SubtitleParser()`,
events `tracks` `[{number,language,type:'utf8'|'ass'|'ssa',name?,header?}]`,
`subtitle` `({text,time(ms),duration(ms),layer,style,name,marginL/R/V,effect},
trackNumber)`, `file` (embedded fonts). Only `S_TEXT/*` tracks and
`BlockGroup` blocks are parsed (no PGS/VobSub, no SimpleBlock subtitles).

hls.js 1.7.5 (`dist/hls.d.ts`): `Hls.isSupported()`, `attachMedia`,
`loadSource`, `Events.ERROR` data `{type,details,fatal,response?.code,url}`,
`ErrorTypes.NETWORK_ERROR/MEDIA_ERROR`, `startLoad()`,
`recoverMediaError()`, `audioTracks/audioTrack`, `subtitleTracks/subtitleTrack`.

## CDN / importmap — IMPORTANT for index.html owner

Verified by fetching the `+esm` text: `@mediabunny/ac3@1.66.8/+esm` (and
dts) rewrites its peer import to **`/npm/mediabunny@1.66.7/+esm`**, not
1.66.8. Importing core 1.66.8 + extension `+esm` would register the WASM
decoder into a *different* Mediabunny instance than the one demuxing —
AC3/DTS would silently stay undecodable. `?deps=` pinning is an esm.sh
feature, not jsDelivr's; it was ignored.

Preferred fix (parent/index.html, 3 lines, before any module script):

```html
<script type="importmap">
{"imports":{"mediabunny":"https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/+esm"}}
</script>
```

Player then imports the extension's own bundle
(`.../@mediabunny/ac3@1.66.8/dist/bundles/mediabunny-ac3.mjs`), whose bare
`mediabunny` specifier resolves via the importmap to the exact same core
URL player uses — one instance.

Without an importmap (current state), player falls back automatically:
bundle import fails → diagnostic emitted → fetch extension `+esm` text,
regex-discover the rewritten core version, import extension (registers
there), adopt that exact core URL, rebuild Input/tracks. Works, but costs
an extra core download + a ~1.2 MB text fetch, only for WASM-codec files.

JASSUB note: its default worker URL is cross-origin (jsDelivr) and Workers
must be same-origin/blob, so player wraps
`jassub@2.5.39/dist/worker/worker.js/+esm` (verified to exist) in a blob
module worker and passes explicit wasm URLs. COOP/COEP recommended
(SharedArrayBuffer threading); JASSUB falls back to single-thread without.

## Mode ladder actually implemented

`load({engine,url,filename,kind,proxyBase,token})`, kind `hls` → hls.js
(native HLS fallback), kind `dash` → diagnostic + direct (no dash.js;
gap), kind `file` →

1. **mse-remux**: Mediabunny `Conversion` (video copy; audio copy if AAC,
   else decode — incl. WASM AC3/DTS/TrueHD — and transcode to AAC, Opus
   fallback, downmixed to stereo) → fragmented MP4 → `StreamTarget` →
   MediaSource SourceBuffer, driven in `execute({until})` slices keeping
   ~45 s buffered ahead (paused = no runaway conversion). Eligibility:
   MediaSource + `isTypeSupported` with the real codec parameter string +
   audio decodable + encoder present. First-frame gate 20 s, else ladder
   falls through with diagnostic. Seek inside buffered range is native;
   outside restarts remux with `trim:{start}` (keyframe expansion may make
   the offset approximate by a GOP). Audio switch restarts remux (or drops
   to WebCodecs if the new track can't go through MSE).
2. **webcodecs**: `EncodedPacketSink` → `VideoDecoder`
   (`prefer-hardware`, config from `getDecoderConfig()`,
   `isConfigSupported` checked first) → canvas, frames presented by
   timestamp against the master clock, late frames dropped, decode-queue
   and run-ahead backpressure. Audio via `AudioBufferSink` →
   `AudioBufferSourceNode`s scheduled on the `AudioContext` clock (master
   clock; destination downmixes 5.1→stereo). Pause = `ctx.suspend()`;
   seek/rate/audio-switch = session restart from key packet (rate shifts
   pitch; no time-stretch). Undecodable/failed audio → diagnostic +
   `audio-error`, video continues on a `performance.now()` clock.
3. **direct**: `video.src` = routed URL (engine `fetchUrl` used as-is,
   never double-proxied; otherwise `{proxyBase}/proxy?url=…&token=…`,
   matching chunk-engine's `proxyUrlFor`).

Subtitles: embedded MKV extraction in background via matroska-subtitles
fed sequentially through `engine.read` (or range fetches); utf8 cues →
overlay div; ASS cues → plain-text overlay during extraction, upgraded to
JASSUB/libass with reconstructed Dialogue lines + embedded fonts once
complete. `loadSubtitleFile(file)` parses SRT/VTT → overlay, ASS/SSA →
JASSUB immediately. `setSubtitleTrack(id|null)`; HLS subtitle/audio
selection delegated to hls.js. In WebCodecs mode JASSUB is driven by
`manualRender` with `mediaTime = currentTime`.

`js/audio-worklet.js`: standalone PCM ring-buffer processor
(`linkstream-pcm`, push/flush/setRate, underrun events, linear-interp
resampling). **Not wired in** — `AudioBufferSink` scheduling is the audio
path; worklet is ready if irregular WASM-decoded frames ever gap.

`js/capability.js`: 21 guarded probes (H.264/HEVC Main/Main10 1080p+4K/
VP9/AV1 WebCodecs, Opus/AAC/FLAC decode, WASM+SIMD, SAB/COI, OPFS
estimate/persisted, MSE types incl. HEVC Main10, AudioWorklet, WebGPU,
native HLS, secure context). Never throws.

## Diagnostics (for diagnose.js / summary card)

Every failure/mode transition: `log()` **and**
`onState({type:'diagnostic', stage:'demux'|'decode'|'subtitle'|'mse'|
'webcodecs'|'hls', technique, codec, error, message, mediaErrorCode,
detail})`. Covered in code: unsupported container (`canRead=false`),
moov/index/truncation hint from demux error text, HEVC Main10
`isConfigSupported=false` (named explicitly), WASM decoder
registration/import failure (both bundle and +esm paths), MSE eligibility
reasons, Conversion invalid/discarded tracks, SourceBuffer append error,
conversion mid-stream failure, WebCodecs config/decode/pump errors,
subtitle import/parse/select/JASSUB failures, HLS fatal/non-fatal errors
with HTTP response code + recovery action, direct-mode media error code,
audio-track undecodable (`type:'audio-error'`, `partial:true`,
`kind:'audio-codec'` — video keeps playing), DASH unsupported.
Mode transitions emit `{type:'mode', mode, previousMode, reason}` where
reason states why the previous rung was skipped/failed. Also
`tracks/time/ended/buffering/error` events. Note: app.js `onPlayerState`
currently handles `error` but not `diagnostic`/`audio-error` — wire those
to the diagnosis card there.

## Exercised vs code-only

Exercised (Node, this task): `node --check` on all three files; importing
player/capability/worklet in Node (browser globals guarded);
`probeCapabilities()` in Node (21 results, all guarded); `WasmPlayer`
construction/pause/volume/destroy; SRT parsing via `loadSubtitleFile`
(cues, tag stripping); bad-SRT rejection + diagnostic shape; unknown
subtitle track diagnostic; ASS file load → JASSUB import failure diagnostic
+ graceful fallback (Node can't import https).

Code-only (needs a real browser/POVA test): MSE remux end-to-end,
WebCodecs decode/A-V sync, WASM AC3/DTS/TrueHD registration (both
importmap and fallback paths), HLS playback + error recovery, JASSUB
rendering, embedded MKV subtitle extraction, HEVC Main10 behaviour on the
POVA. Suggested test matrix: H.264+AAC MP4 (MSE copy), H.264+AC3 MKV
(MSE transcode), HEVC Main10+TrueHD MKV (the hard case), VP9+Opus WebM,
HLS live/VOD, MKV with ASS + embedded fonts, multi-audio MKV switching,
seek far outside buffer in each mode.

## Assumptions / gaps

- Engine contract: `engine.read(start,end)→Uint8Array`, `engine.size`
  (matches chunk-engine.js as read). Without engine, range-fetch fallback
  via `UrlSource` / manual Range reads; size probed via `Range: bytes=0-0`.
- HLS through proxy: manifest URL is proxied; relative segment URLs depend
  on the worker rewriting them.
- WebCodecs canvas: no HDR tone-mapping, rotation/flip metadata not
  applied (display dimensions only), canvas is full coded resolution
  (CSS scales it; PiP/fullscreen are app.js's job and PiP won't work on
  canvas mode).
- MSE audio is stereo-downmixed even for 5.1 sources (compatibility).
- Embedded subtitle scan reads the whole file sequentially through the
  engine (cached chunks, but competes for bandwidth until done; stops
  early if no subtitle tracks). ASS JASSUB rendering starts only after
  the scan completes.
- No DASH, no PGS/VobSub bitmap subtitles, no audio time-stretch.
