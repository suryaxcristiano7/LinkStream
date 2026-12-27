import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractAll,
  extractCandidates,
  knownHostTransform,
  unpackPackedJs,
} from '../worker/src/index.js';
import { extractCandidates as resolverExtract } from '../js/resolver.js';

const BASE = 'https://site.example/watch/42';
const urls = (html, base = BASE) => extractCandidates(html, base).map((c) => c.url);

test('video/source elements and track subtitles', () => {
  const out = extractAll(
    `<video src="/media/movie.mp4"><source src="https://cdn.example.com/alt.webm">
     <track src="/subs/hi.vtt" srclang="hi" label="Hindi"></video>`, BASE);
  assert.ok(out.candidates.some((c) => c.url === 'https://site.example/media/movie.mp4'));
  assert.ok(out.candidates.some((c) => c.url === 'https://cdn.example.com/alt.webm'));
  assert.deepEqual(out.subtitles.map((s) => s.lang), ['hi']);
});

test('og:video and twitter:player:stream', () => {
  const found = urls(
    `<meta property="og:video:secure_url" content="https://cdn.example.com/og.mp4">
     <meta name="twitter:player:stream" content="https://cdn.example.com/tw.m3u8">`);
  assert.ok(found.includes('https://cdn.example.com/og.mp4'));
  assert.ok(found.includes('https://cdn.example.com/tw.m3u8'));
});

test('JSON-LD contentUrl', () => {
  const found = urls(
    `<script type="application/ld+json">{"@type":"VideoObject","contentUrl":"https://cdn.example.com/ld.mp4"}</script>`);
  assert.ok(found.includes('https://cdn.example.com/ld.mp4'));
});

test('data-* attributes', () => {
  const found = urls(
    `<div data-file="https://cdn.example.com/data-file.mp4"></div>
     <div data-video="https://cdn.example.com/data-video"></div>
     <img data-src="https://cdn.example.com/poster.jpg">`);
  assert.ok(found.includes('https://cdn.example.com/data-file.mp4'));
  assert.ok(found.includes('https://cdn.example.com/data-video'));
  assert.ok(!found.some((u) => u.endsWith('poster.jpg')));
});

test('iframe discovery for recursion', () => {
  const out = extractAll(
    `<iframe src="https://embed.example.com/e/abc"></iframe><iframe src="/embed/local"></iframe>`, BASE);
  assert.deepEqual(out.iframes, ['https://embed.example.com/e/abc', 'https://site.example/embed/local']);
  assert.ok(out.attempts.some((a) => a.technique === 'iframe-src' && a.outcome === 'found'));
});

test('player configs: JW, Clappr, Video.js, Plyr, Flowplayer, hls.js, dash.js, Shaka', () => {
  const html = `<script>
    jwplayer('a').setup({file: "https://cdn.example.com/jw.mp4"});
    new Clappr.Player({source: "https://cdn.example.com/clappr.m3u8"});
    videojs('v', {sources: [{src: "https://cdn.example.com/vjs.mpd"}]});
    new Plyr('#p', {sources: [{src: "https://cdn.example.com/plyr.mp4"}]});
    flowplayer('#f', {clip: {sources: [{src: "https://cdn.example.com/flow.webm"}]}});
    hls.loadSource("https://cdn.example.com/hlsjs.m3u8");
    dashPlayer.initialize(videoEl, "https://cdn.example.com/dash.mpd", true);
    shakaPlayer.load("https://cdn.example.com/shaka.mpd");
  </script>`;
  const found = urls(html);
  for (const name of ['jw.mp4', 'clappr.m3u8', 'vjs.mpd', 'plyr.mp4', 'flow.webm', 'hlsjs.m3u8', 'dash.mpd', 'shaka.mpd']) {
    assert.ok(found.some((u) => u.endsWith(name)), name);
  }
});

test('generic regex handles escaped slashes, unicode escapes, URL-encoding', () => {
  const html = `<script>
    var a = "https:\\/\\/cdn.example.com\\/escaped.mp4";
    var b = "https:\\u002F\\u002Fcdn.example.com\\u002Funicode.mp4";
    var c = "https%3A%2F%2Fcdn.example.com%2Fencoded.mp4";
  </script>`;
  const found = urls(html);
  assert.ok(found.includes('https://cdn.example.com/escaped.mp4'));
  assert.ok(found.includes('https://cdn.example.com/unicode.mp4'));
  assert.ok(found.includes('https://cdn.example.com/encoded.mp4'));
});

test('base64 blob decoded and rescanned', () => {
  const blob = Buffer.from('{"file":"https://cdn.example.com/b64-json.mp4"}').toString('base64');
  const out = extractAll(`<script>var payload="${blob}";</script>`, BASE);
  assert.ok(out.candidates.some((c) => c.url === 'https://cdn.example.com/b64-json.mp4'));
  assert.ok(out.attempts.some((a) => a.technique === 'base64-rescan'));
});

test('hex string decoded and rescanned', () => {
  const hex = Buffer.from('https://cdn.example.com/from-hex.mp4', 'utf8').toString('hex');
  const found = urls(`<script>var h="${hex}";</script>`);
  assert.ok(found.includes('https://cdn.example.com/from-hex.mp4'));
});

test('packed JS (p,a,c,k,e,d) unpacker', () => {
  const packed = `<script>eval(function(p,a,c,k,e,d){return p}('0 1={2:"3"};',10,4,'var|x|file|https://cdn.example.com/packed.mp4'.split('|'),0,{}))</script>`;
  assert.deepEqual(unpackPackedJs(packed), ['var x={file:"https://cdn.example.com/packed.mp4"};']);
  assert.ok(urls(packed).includes('https://cdn.example.com/packed.mp4'));
});

test('__NEXT_DATA__ and Nuxt/window config', () => {
  const next = `<script id="__NEXT_DATA__" type="application/json">
    {"props":{"pageProps":{"video":{"file":"https://cdn.example.com/next.mp4"}}}}</script>`;
  assert.ok(urls(next).includes('https://cdn.example.com/next.mp4'));

  const nuxt = `<script>window.__NUXT__={data:[{stream:"https://cdn.example.com/nuxt.m3u8"}]};</script>`;
  assert.ok(urls(nuxt).includes('https://cdn.example.com/nuxt.m3u8'));
});

test('API endpoints in scripts are queued', () => {
  const out = extractAll(
    `<script>fetch("/api/video/42/sources").then(r=>r.json());
     axios.get("https://api.example.com/stream?id=42");</script>`, BASE);
  assert.ok(out.apiEndpoints.includes('https://site.example/api/video/42/sources'));
  assert.ok(out.apiEndpoints.some((u) => u.startsWith('https://api.example.com/stream')));
});

test('form extraction with hidden fields and download scoring', () => {
  const out = extractAll(
    `<form action="/get-file" method="post">
       <input type="hidden" name="id" value="42">
       <input type="hidden" name="op" value="download">
       <button>Free Download</button>
     </form>
     <form action="/login" method="post">
       <input type="password" name="pw"><button>Login</button>
     </form>`, BASE);
  assert.equal(out.forms[0].action, 'https://site.example/get-file');
  assert.equal(out.forms[0].method, 'POST');
  assert.deepEqual(out.forms[0].fields, { id: '42', op: 'download' });
  assert.ok(out.forms[0].score >= 50);
  assert.equal(out.forms[1].hasPassword, true);
  assert.ok(out.forms[1].score < 0);
});

test('meta refresh and countdown detection', () => {
  const out = extractAll(
    `<meta http-equiv="refresh" content="5; url=/download/ready">
     <p>Please wait 12 seconds for your download link</p>`, BASE);
  assert.deepEqual(out.metaRefresh, { delay: 5, url: 'https://site.example/download/ready' });
  assert.equal(out.countdown.seconds, 12);
  assert.equal(out.countdown.cappedSeconds, 12);
});

test('button scoring, quality labels, subtitle anchors', () => {
  const out = extractAll(
    `<a href="https://cdn.example.com/movie-1080.mp4">Download 1080p</a>
     <a href="/server/2">Watch on Server 2</a>
     <a href="https://cdn.example.com/subs/en.srt">English subtitles</a>`, BASE);
  const movie = out.candidates.find((c) => c.url.endsWith('movie-1080.mp4'));
  assert.ok(movie);
  assert.equal(movie.quality, '1080');
  assert.ok(out.buttons.some((b) => /Server 2/.test(b.text) && b.score > 0));
  assert.ok(out.subtitles.some((s) => s.url.endsWith('en.srt')));
});

test('known hosts: Drive, Dropbox, Pixeldrain transforms', () => {
  assert.equal(
    knownHostTransform('https://drive.google.com/file/d/ABC123/view?usp=sharing').url,
    'https://drive.google.com/uc?export=download&id=ABC123',
  );
  assert.match(
    knownHostTransform('https://www.dropbox.com/s/xyz/movie.mp4?dl=0').url,
    /dl=1/,
  );
  assert.equal(
    knownHostTransform('https://pixeldrain.com/u/AbC123').url,
    'https://pixeldrain.com/api/file/AbC123',
  );
  // extractAll applies the transform for the page URL itself.
  const out = extractAll('<html></html>', 'https://pixeldrain.com/u/AbC123');
  assert.ok(out.candidates.some((c) => c.url === 'https://pixeldrain.com/api/file/AbC123'));
});

test('known hosts: GoFile API queued, MediaFire button scored, no bypass claims', () => {
  const gofile = knownHostTransform('https://gofile.io/d/AbCdEf');
  assert.equal(gofile.url, null);
  assert.equal(gofile.apiUrl, 'https://api.gofile.io/contents/AbCdEf');

  const out = extractAll(
    `<a id="downloadButton" href="https://download1234.mediafire.com/xyz/movie.mp4">Download</a>`,
    'https://www.mediafire.com/file/xyz/movie.mp4/file',
  );
  assert.ok(out.candidates.some((c) => c.url.includes('download1234.mediafire.com')));
  assert.ok(out.buttons[0].score >= 90);
});

test('walls: captcha, login, premium, DRM detected and reported', () => {
  const captcha = extractAll('<div class="g-recaptcha"></div>', BASE);
  assert.equal(captcha.captcha, true);
  assert.ok(captcha.walls.some((w) => w.type === 'recaptcha'));

  const cf = extractAll('<title>Just a moment...</title>', BASE);
  assert.ok(cf.walls.some((w) => w.type === 'cloudflare-challenge'));

  const login = extractAll('<p>Please login to download this file. Premium only for high speed.</p>', BASE);
  assert.ok(login.walls.some((w) => w.type === 'login-required'));
  assert.ok(login.walls.some((w) => w.type === 'premium-required'));

  const drm = extractAll('<script>licenseServer: "https://license.example.com/widevine"</script>', BASE);
  assert.ok(drm.walls.some((w) => w.type === 'drm'));
});

test('attempts cover the ladder and redact token-like params', () => {
  const out = extractAll(
    `<video src="https://cdn.example.com/m.mp4?token=sekret&expires=999"></video>`, BASE);
  const techniques = out.attempts.map((a) => a.technique);
  for (const expected of [
    'known-host', 'html-video-source', 'og-video', 'json-ld', 'data-attrs',
    'iframe-src', 'player-config', 'next-nuxt-window-config',
    'generic-media-regex', 'api-endpoints', 'base64-rescan', 'hex-rescan',
    'packed-js', 'form-scan', 'meta-refresh', 'button-scoring',
    'subtitle-scan', 'countdown-detect', 'wall-detect',
  ]) {
    assert.ok(techniques.includes(expected), expected);
  }
  assert.ok(!JSON.stringify(out.attempts).includes('sekret'));
});

test('resolver mirror agrees on a mixed fixture', () => {
  const html = `<meta property="og:video" content="https://cdn.example.com/og.mp4">
    <script>jwplayer('p').setup({file:"https://cdn.example.com/jw.mp4"})</script>`;
  const workerUrls = urls(html).sort();
  const resolverUrls = resolverExtract(html, BASE).map((c) => c.url).sort();
  assert.deepEqual(resolverUrls, workerUrls);
});
