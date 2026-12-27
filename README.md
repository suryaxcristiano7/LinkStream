# LinkStream

Paste a movie download link → LinkStream resolves the real media file, streams
it immediately, and parallel-downloads it in chunks until 100% — regardless of
seeking/skipping. Clean-room "MX Player in the browser": no MX code, only
open-source parts, vendored same-origin (no CDN dependency).

**Hosting split:** frontend = GitHub Pages (static), backend = private
Cloudflare Worker (resolver + Range proxy). Video bytes never touch GitHub.

## How it works

1. **Resolver** (`js/resolver.js` + Worker `/resolve`): logged technique ladder —
   known-host rewrites (Drive, Dropbox, Pixeldrain, GoFile, MediaFire), direct
   sniff + redirect hops, `<video>`/og:video/JSON-LD/data-* attrs, player
   configs (JW/Clappr/Video.js/Plyr/Flowplayer/hls.js/dash.js/Shaka),
   `__NEXT_DATA__`/Nuxt, generic media regex (escaped/unicode/URL-encoded),
   base64/hex/packed-JS rescan, iframe recursion, script API endpoints,
   download-form follower, meta-refresh, button scoring, quality labels,
   subtitle links. Candidates are **validated** (HEAD/Range probe, header
   variants, cookie jar) — a regex hit alone is never success. Captcha/login/
   premium/DRM walls are detected and reported, never bypassed.
2. **Chunk engine** (`js/chunk-engine.js`): ~2 MiB chunks, 4–8 parallel Range
   requests (AIMD), priority scheduler (urgent/seek > playhead window >
   sequential fill to 100%), OPFS storage (IndexedDB/memory fallback, labelled),
   resume bitmap across reloads, retries only where they can help.
3. **ZIP-stream mode** (`js/zip.js` + `js/zip-stream.js`): GDrive ddl-worker
   links serve a real streaming ZIP around the media (`application/x-zip`).
   The resolver parses the local header + central directory via small range
   fetches and picks the largest media entry. **Stored (method 0):** inner
   file is a byte range of the outer file → parallel chunk engine with offset
   shift, full seek. **Deflate (method 8):** sequential single-connection
   inflate into chunk storage, playback from the growing file — honest
   ceilings: no parallel speed boost is possible, seek-ahead is limited to
   the inflated portion (buffering-until-inflated), interrupted inflation
   restarts from byte 0. Archive/binary bodies are never read as page text;
   page reads are capped at 4 MiB.
4. **WASM player** (`js/player.js`): Mediabunny demux over the chunk engine →
   mode ladder MSE-remux (fragmented MP4, audio transcode via WASM
   AC3/EAC3/DTS/TrueHD decoders + WASM AAC encoder) → WebCodecs hardware
   decode to canvas → direct `<video>` → VLC/MX intents. Multi-audio switching,
   embedded ASS (JASSUB/libass WASM + embedded fonts) and SRT/VTT subtitles,
   HLS via hls.js. Codec capability panel probes the device (HEVC Main/Main10
   WebCodecs, WASM SIMD/threads, OPFS quota…).
5. **Service worker** (`sw.js`): injects COOP/COEP (`credentialless`) so
   SharedArrayBuffer/WASM threads work on GitHub Pages; serves
   `/__stream/<id>` 206 ranges from OPFS.
6. **Diagnosis** (`js/diagnose.js`): structured log of every stage/technique;
   on failure a summary card ranks the likely reason (Cloudflare/CAPTCHA wall,
   Pixeldrain `hotlink_detected` / `*_rate_limited_captcha_required`, expired
   IP-bound token, CORS, no-Range, HTML interstitial, HEVC Main10 not exposed,
   AC3/DTS no decoder, worker token wrong, …) with evidence + next action.
   Copy/download full log buttons.

Vendored libraries (exact versions, licenses in `vendor/licenses/`):
mediabunny 1.66.8 (+ ac3/dts/truehd/aac-encoder WASM extensions, lazy-loaded
per codec), hls.js 1.7.5, jassub 2.5.39, matroska-subtitles 3.3.2,
fflate 0.8.2 (inflate fallback, lazy-loaded only when the browser lacks
`DecompressionStream('deflate-raw')`).
Total `vendor/` ≈ 9 MB; only the pieces a file needs are loaded.

## Deploy

### Frontend (GitHub Pages)
```bash
cd ~/workspace/linkstream
git init && git add -A && git commit -m "LinkStream v1"
gh repo create LinkStream --public --source=. --push
gh api repos/{owner}/LinkStream/pages -X POST -f "source[branch]=main" -f "source[path]=/"
# site: https://<user>.github.io/LinkStream/
```
(`tests/media/` and screenshots are gitignored.)

### Backend (Cloudflare Worker) — needs Surya's Cloudflare login once
```bash
cd worker
npx wrangler login
npx wrangler secret put LINKSTREAM_TOKEN   # invent a long random token
npx wrangler deploy
```
Then in LinkStream Settings: proxy base URL
`https://linkstream-proxy.<account>.workers.dev` + the same token.
Without the proxy, direct/CORS-friendly links (e.g. Pixeldrain direct) still
work; page links that block CORS need the Worker.

## Honest limitations

- **CORS / IP-bound tokens / captcha hosts** can still block a link; the
  diagnosis card says which and what to do. No bypasses are implemented.
- **HEVC Main10** playback depends on the device exposing it to
  WebCodecs/MSE (capability panel shows this on the POVA). Otherwise the
  ladder ends at VLC/MX handoff. WASM software video decode is not a
  practical 1080p path on a phone and is not faked.
- **Cloudflare terms** restrict proxying external video at scale — keep the
  Worker private (token), personal use only, never an open proxy.
- **Storage**: full-download uses phone storage (OPFS quota shown in UI);
  Clear cache frees it. Save file exports the completed download.
- **Deflate-ZIP links** (`.mkv.zip` from GDrive ddl workers) inflate
  sequentially on one connection: speed is whatever that single connection
  gives (no parallel boost), seeking ahead of the inflated portion buffers
  until inflation catches up, and an interrupted inflate restarts from 0.
  Stored-ZIP links keep full parallel/seek behaviour.
- Extractors for GoFile API / MediaFire live button / Drive confirm flow are
  implemented but not live-tested (no sample links yet) — labelled in logs.

## Tests

```bash
node --test tests/*.test.mjs     # 117 unit/fixture tests
CHROME_BIN=<chrome> node tests/run-scenarios.mjs  # 16 headless scenarios, zero console errors asserted
node tests/server.mjs 8931       # local Range/CORS server + landing fixtures
CHROME_BIN=<chrome> node tests/e2e.mjs http://127.0.0.1:8931/ <eval.js> <shot.png>
```

Verified locally (headless Chrome 159, phone viewport): MP4 and MKV
(H264+EAC3 5.1+Hindi AAC+ASS+SRT) resolve → chunk-download to 100% in OPFS →
MSE-remux playback with EAC3 WASM-decoded and transcoded to AAC, track chips,
audio switching, ASS subtitle selection (JASSUB), seek, JW/base64/form
landing pages, captcha diagnosis card. Real Pixeldrain sample
(`pixeldrain.dev/u/drEDMf8v`, 3.52 GB MKV) probed lightweight only: direct
endpoint returns `Access-Control-Allow-Origin: *`, `Accept-Ranges: bytes`,
206 on `Range: bytes=0-0`, `video/matroska`; Worker `/resolve` validated it
as a candidate with range support. Phone (POVA) playback is the real verdict
and is not claimed here.

## Changelog

### v1.0.5 (2026-12-28) — language switch, full language names, A/V sync on skip
- Surya's v1.0.4 phone verdict: "No proper switch to change the language
  for multi language videos. Also no detection of language names like
  Hindi english tamil. While skip, sound loads earlier and plays before
  video starts."
- **Language names detected properly** (`js/languages.js`): ISO 639-1/2
  codes map to full names everywhere — menus, chips, logs, subtitles
  (hi/hin → Hindi, en/eng → English, ta/tam → Tamil, te/tel → Telugu,
  plus Malayalam/Kannada/Bengali/Marathi/Gujarati/Punjabi/Odia/Assamese/
  Urdu and common world languages; region suffixes and `und` handled).
  A real language code always beats the track title — his R2 file tags
  every track "HDHub4u.Ag", which previously led every menu row and made
  all languages look identical ("HDHub4u.Ag · hi · aac").
- **Proper language switch:** the control-row button shows the current
  language ("Hindi ▾", tap to switch); the menu is a bottom sheet
  (the anchored popover was clipped by the 16:9 stage with 4+
  languages) with "Audio language" header, full-name rows ≥52 px,
  codec/layout detail, and a ✓ on the current language. Selection state
  syncs from the player (was desyncable), switching is awaited with
  progress + success/failure log, position and play state are preserved
  across the remux restart, and a failed switch restores the previous
  language at the same position instead of silently doing nothing.
- **A/V start sync on skip:** audio is held muted from seek/switch/load
  until `requestVideoFrameCallback` reports the first presented video
  frame at the target, then unmuted — sound can no longer play over a
  black screen while the picture loads. Log evidence per transition:
  `av-sync video-first-frame at +Xms` then `av-sync audio-start at +Yms`
  (Y ≥ X asserted in tests). Applies to buffered seeks, remux-restart
  seeks, direct seeks, audio switches, initial play, and WebCodecs
  (gain held until first drawn frame).
- Regressions: `v105-multilang` scenario (hi/en/ta/te AAC with identical
  site-tag titles + eng/hin subs: menu names + ✓ + ≥48 px rows + fully
  in viewport, Hindi → Tamil switch mid-playback with position
  preserved, seek to 45 s with av-sync audio-start ≥ video-frame),
  language-map unit tests, av-sync hold unit test. 117/117 unit,
  16/16 scenarios, zero console errors.

### v1.0.4 (2026-12-28) — seek logic: jump to the part, skip the middle
- Surya's spec: "if user skips to a part that's not downloaded yet,
  directly start fetching that part chunks and play the video instantly,
  the middle chunks don't download, next ones downloads."
- **Direct / stored-ZIP files do exactly that now:** seek chunk +
  lookahead become urgent, stale urgent marks are dropped, in-flight
  middle chunks are aborted so concurrency slots free immediately, and
  fill continues forward from the seek point — the skipped middle only
  backfills after EOF, so the file still completes to 100%. Background
  subtitle scanning no longer steals chunk concurrency (`urgent:false`).
  Seek bar downloaded-ranges underlay shows instant-seek territory.
- **Deflate-ZIP:** instant random access into a deflate stream is
  mathematically impossible client-side (no dictionary/state at an
  offset) and is not faked. Seek beyond the inflated frontier is
  **queued**: current playback keeps running, stage status shows
  "Seeking to HH:MM — inflating X%, ETA ~…", playback jumps to the
  target when inflation reaches it, a new seek replaces the queued
  target, seeking back inside the frontier cancels instantly. Seek bar
  shows the inflated frontier (amber) vs downloaded ranges.
- **No more error 4 on seek:** rapid seeks coalesce latest-wins instead
  of stacking remux restarts; transient video error 4 during a remux
  restart is suppressed as a transition artefact; a failed seek
  recovers playback at the previous position instead of leaving a dead
  player; play() AbortError interruptions are warnings, not errors.
- **Proxy speed decay root-caused (R2 direct MKV via Worker, v1.0.3):
  0.48 → 0.04 MB/s):** Worker `/proxy` is pure body passthrough (no
  buffering, no timeout) — the decay was client-side OPFS:
  `createWritable({keepExistingData:true})` copies the whole existing
  file into a swap file on every chunk write, O(file size) per chunk,
  serialized through one queue. Fixed with a dedicated OPFS
  sync-access worker (`js/opfs-worker.js`): in-place offset writes, no
  copy, labelled fallback if unavailable. Per-chunk fetch/write timing
  instrumentation logs every 25 chunks and warns when a storage write
  exceeds 1 s, so any future decay names its bottleneck. Seek also
  pauses sequential fill until urgent seek/demux chunks land
  (`fillHold`), on top of aborting in-flight middle chunks.
- **Parallel compressed download evaluated again, still not adopted:**
  Surya's phone frontier ran ~2.8× realtime on one connection (42 s of
  content in ~15 s) and cloud single-connection inflate measured
  7–30 MB/s — the bottleneck for far seeks is deflate sequentiality,
  not connection count, and parallel compressed chunks would double
  OPFS (≈5.4 GB compressed+inner on his sample vs 10 GB quota), add
  OPFS write contention with the inflater, and a second resume surface,
  for at most a frontier-speed gain that cannot make far seeks instant.
  Revisit only if phone logs show per-connection throttling below
  realtime. Settings token is now trimmed on save (trailing-space paste
  caused a real Worker 401).
- Regressions: `v104-seek-direct` (throttled direct MKV, seek to 80%:
  server range log proves target chunks requested before any middle
  chunk, playback at target before 100%), `v104-seek-deflate` (queue →
  seek-back cancel → re-queue → auto-jump, no error 4/diagnosis),
  `v104-seek-queue` (queued-state screenshot). 112 unit tests, 15
  scenarios.

### v1.0.3 (2026-12-28) — player starts from the inflated prefix
- Root cause proven by read-offset instrumentation: MKV Cues sit at
  end-of-file and Mediabunny `getVideoTracks()` follows the SeekHead to read
  them; on a sequential zip-deflate inflate that read blocked until ~100%
  (phone log: demux OK, then 33 s stall, play() never started).
- Growing-file demux: sequential engines expose a readable frontier
  (partial chunk included, not just flushed 2 MiB bitmap chunks); player
  uses exact reads (`prefetchProfile:'none'`) and zero-fills
  not-yet-inflated tail metadata (SeekHead Cues/Tags/Chapters/Attachments
  targets, parsed from the header prefix). Mediabunny abandons the zeroed
  index and scans clusters sequentially — tracks/duration from header,
  MSE-remux streams clusters as they inflate, seek inside the inflated
  portion works, seek-ahead buffers honestly (never fake zeros for media).
  Duration from header metadata; if absent, estimated from inflated
  bitrate and labelled (no tail-scanning `computeDuration` while growing).
- Milestone logs with timings + inflated % (header-parsed, tracks-known,
  first-frame); UI shows "Inflating X% — starting playback…" and the chunk
  panel shows inflated frontier % while growing. Subtitle extraction reads
  in 512 KiB slices while growing so tracks/cues surface early.
- Parallel compressed download + prefix inflate evaluated, not adopted:
  no harness evidence single-connection inflate is the bottleneck (local
  throttled proof starts at 15% inflated), it would double OPFS usage
  (compressed + inner ≈ 5.4 GB on the sample) and add a second scheduler/
  resume surface. Revisit if phone logs show single-connection throttling.
- Regression `v103-growing`: throttled (320 KiB/s) deflate-zip of a 45 s
  cues-at-end MKV (EAC3 5.1 + Hindi AAC + ASS/SRT) reaches tracks at 6.7%
  inflated and first frame at 15.2%, audio switch + subtitle menu work,
  zero console errors. 107 unit tests, 12 scenarios.

### v1.0.2 (2026-12-28) — ZIP actually triggers on the real path
- Root cause: ddl serves `application/x-zip` + `Content-Disposition:
  attachment`; Worker `isMediaResponse()` treated attachment as media and
  ran before the ZIP check, returning the archive as `type:'file'`. ZIP
  detection now runs first at every layer (Worker, frontend resolver, app
  guarantee `ensureZipResolved`): any `.zip`/`.mkv.zip`/zip-mime candidate
  from any resolve path is zip-probed (via proxy when configured, since ddl
  does not expose Content-Range) and routed to stored/inflate mode.
  Octet-stream archives detected by PK magic.
- Player honesty: direct-playback failure throws (no more "player loaded"
  when nothing plays), identical diagnostics/play() rejections capped,
  ZIP-wrapper-at-player diagnosis, re-resolve only on chunk 401/403.
  Direct-probe log now names the Content-Range expose-headers limitation.
- Audio/Subs buttons show track counts (`Audio (2)`), menus label
  language/codec/channels, external subtitle file loading in Subs menu.
- Pixeldrain `hotlink_detected` proven to trigger on
  `Sec-Fetch-Site: cross-site` (browser-forbidden header): direct browser
  playback of free files is blocked by design, viewer works same-origin,
  no captcha. Worker upstream fetches send no Sec-Fetch/Origin/Referer
  (clean first, referer variant on 403, variants logged); frontend fetches
  use `referrerPolicy:'no-referrer'`. If the Worker still 403s, Cloudflare
  egress is ASN-flagged — another mirror or a non-Cloudflare server fetch
  (Oracle VPS phase-2) is the route.

### v1.0.1 (2026-12-28) — phone-log fixes
- Pixeldrain `/api/file/{id}` and `/file/{id}` links recognised as known
  direct candidates (previously only `/u/{id}`), validated via `/info` +
  1-byte range probe with name/size surfaced.
- Direct-sniff probes with `Range: bytes=0-0` (HEAD variant on 405/501),
  never a bare full GET of a media URL; probe status/headers logged.
- 401/403/429 JSON/text error bodies are captured into the log (tokens
  redacted) and diagnosed specifically — Pixeldrain `hotlink_detected`,
  `file_rate_limited_captcha_required`, `ip_download_limited_captcha_required`
  each get their own reason + next action. The HTML extractor ladder no
  longer runs over JSON error bodies, and wall detection no longer misfires
  "premium-required" on Pixeldrain error prose.
- Direct candidate failing 401/403/429 auto-retries through the configured
  proxy (different IP); with no proxy, the diagnosis explicitly says to add
  the proxy URL + token in Settings and retry.
- ZIP-stream mode for GDrive ddl `.mkv.zip` links (stored = parallel+seek,
  deflate = sequential inflate; see architecture/limitations). Page fetches
  capped at 4 MiB; binary/archive bodies never parsed as pages (previously a
  2.74 GB zip body was read as HTML).
- Visible `v1.0.1` marker in the header + boot log line. Service worker:
  versioned cache, `cache:'reload'` precache, network-first shell,
  `updateViaCache:'none'` + update check + one reload on controller change —
  a stale `app.js` can no longer be served indefinitely.
