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
3. **WASM player** (`js/player.js`): Mediabunny demux over the chunk engine →
   mode ladder MSE-remux (fragmented MP4, audio transcode via WASM
   AC3/EAC3/DTS/TrueHD decoders + WASM AAC encoder) → WebCodecs hardware
   decode to canvas → direct `<video>` → VLC/MX intents. Multi-audio switching,
   embedded ASS (JASSUB/libass WASM + embedded fonts) and SRT/VTT subtitles,
   HLS via hls.js. Codec capability panel probes the device (HEVC Main/Main10
   WebCodecs, WASM SIMD/threads, OPFS quota…).
4. **Service worker** (`sw.js`): injects COOP/COEP (`credentialless`) so
   SharedArrayBuffer/WASM threads work on GitHub Pages; serves
   `/__stream/<id>` 206 ranges from OPFS.
5. **Diagnosis** (`js/diagnose.js`): structured log of every stage/technique;
   on failure a summary card ranks the likely reason (Cloudflare/CAPTCHA wall,
   Pixeldrain `hotlink_detected` / `*_rate_limited_captcha_required`, expired
   IP-bound token, CORS, no-Range, HTML interstitial, HEVC Main10 not exposed,
   AC3/DTS no decoder, worker token wrong, …) with evidence + next action.
   Copy/download full log buttons.

Vendored libraries (exact versions, licenses in `vendor/licenses/`):
mediabunny 1.66.8 (+ ac3/dts/truehd/aac-encoder WASM extensions, lazy-loaded
per codec), hls.js 1.7.5, jassub 2.5.39, matroska-subtitles 3.3.2.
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
- Extractors for GoFile API / MediaFire live button / Drive confirm flow are
  implemented but not live-tested (no sample links yet) — labelled in logs.

## Tests

```bash
node --test tests/*.test.mjs     # 77 unit/fixture tests
CHROME_BIN=<chrome> node tests/run-scenarios.mjs  # 8 headless scenarios, zero console errors asserted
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
