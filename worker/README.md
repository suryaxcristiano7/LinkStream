# LinkStream Worker (resolver + proxy)

Plain-JS Cloudflare Worker, no dependencies. It resolves download/watch page
links to direct media URLs, proxies media with Range passthrough, and rewrites
HLS manifests so segments flow through the proxy with the right headers.

**Personal use only.** This is a private helper for playing links you already
have access to. It does not bypass CAPTCHA, Cloudflare challenges, logins,
premium gates, or DRM — those walls are detected and reported. Respect the
terms of service of sites you resolve and of Cloudflare; do not share your
Worker URL/token or run it as a public proxy.

## Deploy

```sh
cd worker
npm i -g wrangler        # or: npx wrangler ...
wrangler login
wrangler secret put LINKSTREAM_TOKEN   # paste a long random token
wrangler deploy
```

Then put the deployed URL (e.g. `https://linkstream-proxy.<account>.workers.dev`)
and the same token into LinkStream Settings. Verify with:

```sh
curl https://linkstream-proxy.<account>.workers.dev/health
# {"ok":true,"service":"linkstream-proxy"}
```

Until `LINKSTREAM_TOKEN` is set, every protected route returns HTTP 500 with
an explanatory message — the Worker never runs as an open proxy. No secret is
committed in `wrangler.toml`.

## Endpoints

Auth on all routes except `/health` and `OPTIONS`: `Authorization: Bearer
<token>`, `X-LinkStream-Token: <token>`, or `?token=<token>` (the query form
exists because `<video>` elements and HLS segment URLs cannot set headers).

| Route | Purpose |
|---|---|
| `GET /health` | `{ok:true}` liveness check |
| `GET /resolve?url=` | Resolve a page/direct link (see ladder below) |
| `POST /resolve` JSON `{url, form:{action, fields, method?}}` | Submit a generic download form, then resolve the result |
| `GET|HEAD /proxy?url=&referer=` | Streaming Range passthrough with browser UA + Referer, CORS + `Cross-Origin-Resource-Policy: cross-origin` |
| `GET|HEAD /hls?url=&referer=` | Fetch an HLS manifest and rewrite segment/variant/key URIs to `/proxy` / `/hls` |

`/resolve` returns either `{type:"file", url, contentType, filename, size,
via, attempts, hops, candidates, subtitles}` for a direct media response, or
`{type:"page", url, status, title, captcha, walls, candidates, best,
subtitles, forms, iframes, apiEndpoints, buttons, wait, attempts, hops}`.
Candidates are `{url, kind: file|hls|dash, score, technique, techniques,
quality?, label?, validated?, status?, contentType?, size?, rangeSupported?,
finalUrl?}`. Every technique tried is reported in
`attempts:[{technique, outcome, detail}]`; token-like query parameters
(`token`, `key`, `auth`, `sign`, `expires`, `hash`, …) are redacted in all
attempt details and logs.

## Extractor ladder

Tried in order, first **validated** success wins (a regex hit alone is never
treated as success — top candidates are probed with HEAD, falling back to a
`Range: bytes=0-0` GET, with desktop-UA+Referer, mobile-UA+Referer, and
desktop-UA-no-Referer header variants, sharing a per-resolve cookie jar):

1. Known-host patterns: Google Drive id → `uc?export=download` (confirm
   form/link followed generically if Drive returns one), Dropbox `dl=0→dl=1`,
   Pixeldrain `/u/<id>` → `/api/file/<id>`, GoFile (contents API tried once;
   token/login walls reported), MediaFire download-button scoring.
2. Direct URL sniff by content-type / content-disposition, recording the
   manual redirect chain (max 5 hops, SSRF-checked at every hop).
3. HTML `<video>/<source>/<audio>` src, `<track>` subtitles.
4. `og:video` / `twitter:player:stream` meta.
5. JSON-LD `contentUrl`/`embedUrl` (recursive JSON search).
6. `data-src/data-file/data-url/data-video/...` attributes.
7. Player configs: JWPlayer, Clappr, Video.js, Plyr, Flowplayer, hls.js
   `loadSource`, dash.js `initialize`, Shaka `player.load`, generic
   `file:/source:/sources:/src:` keys.
8. `__NEXT_DATA__`, Nuxt/`window.*` config objects.
9. Generic media-URL regex (`.m3u8/.mpd/.mp4/.mkv/.webm/.mov/…`) handling
   `\/` escapes, `\uXXXX`, `&amp;`, and URL-encoded URLs, with quality-label
   scoring (480/720/1080/4K).
10. Base64 blobs (≥40 chars) decoded and rescanned, hex strings and `\xNN`
    escapes decoded and rescanned, packed-JS `(p,a,c,k,e,d)` unpacker —
    all recursion depth-limited.
11. Iframe/embed recursion (depth ≤ 3, cycle-guarded).
12. API endpoints found in scripts (`fetch`/axios/jQuery/`url:`), followed
    once; JSON responses searched recursively for
    `file/url/src/link/download/stream` keys.
13. Generic download-form follower (GET/POST, hidden inputs; login/search
    forms are never auto-submitted).
14. Meta-refresh follow; download/watch/server button scoring and follow.
15. Labelled URL mutations probed as candidates: https upgrade,
    `?download=1`, `?dl=1`.
16. Countdown pages: wait seconds are detected and returned as `wait`
    (the Worker does not sleep; the frontend may wait and retry once).
17. Subtitle links (`.srt/.vtt/.ass`, `<track>`, caption keys) are collected
    alongside candidates.
18. Wall detection: Cloudflare challenge, reCAPTCHA, hCaptcha, Turnstile,
    login-required, premium-required, DRM markers → reported in `walls`,
    never bypassed.

The same extractor registry is mirrored in `js/resolver.js` for the no-proxy
path, and `js/diagnose.js` turns structured failure events into ranked
reasons with next actions.

### Tested vs untested (honest labels)

Fixture-tested in `tests/` (`node --test tests/`): SSRF guard, auth,
Range passthrough header forwarding, HLS rewriting, and extractor families
for video/source, og:video, JSON-LD, data-attrs, player configs (JW-style),
`__NEXT_DATA__`, base64, hex, packed JS, forms, iframe discovery, meta
refresh, countdown, button scoring, subtitles, and the Drive/Dropbox/
Pixeldrain transforms; diagnosis fixtures for Cloudflare challenge, CAPTCHA,
expired-token 403, HTML interstitial, and no-Range.

**Not live-tested** against real hosts (no deploy, no real sample links yet):
GoFile contents API, MediaFire's live button, Drive's confirm flow, real
iframe/API/form hosts, packed-JS variants beyond the standard shape, and
candidate validation against hosts that reject HEAD. Treat those as
implemented-but-unproven until tried on Surya's actual links.

## Limits and safety notes

- HTML/manifest reads are capped (2 MB / 5 MB); candidate probing is capped
  (top 6, ≤3 header variants) to stay within Worker subrequest/CPU limits.
  A single resolve can still make dozens of subrequests on hostile pages —
  the free plan's per-request subrequest limit is the practical ceiling.
- `/proxy` streams the upstream body untouched (no buffering) and forwards
  `Range`/`If-Range`, so seeking and parallel chunks work when the origin
  supports Range. It does not transcode or remux.
- SSRF guard: only `http`/`https`; localhost, `*.local`, `*.internal`,
  private/loopback/link-local/reserved IPv4 (including `169.254.169.254`
  metadata and CGNAT), and IPv6 loopback/link-local/ULA are blocked, and
  every redirect hop is re-checked. **Limitation:** the guard checks the
  hostname/IP literal only — it cannot see DNS answers, so DNS rebinding
  (a public name resolving to a private address) is not fully prevented.
  Cloudflare's own fetch protections reduce this risk, but keep the token
  secret and treat the Worker as personal infrastructure.
- The cookie jar lives only for one `/resolve` call; nothing is stored.
- Signed URLs are often IP-bound: resolve and play from the same network,
  and expect to re-resolve when a link expires (see `js/diagnose.js`).
