import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  extractCandidates,
  isBlockedHost,
  rewriteHls,
} from '../worker/src/index.js';

const ENV = { LINKSTREAM_TOKEN: 'test-token-123' };

function mockFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test('SSRF guard blocks private, loopback, link-local, metadata, local names', () => {
  const blocked = [
    'localhost', 'api.localhost', 'printer.local', 'metadata.google.internal',
    '127.0.0.1', '127.5.0.9', '10.0.0.5', '172.16.0.1', '172.31.255.255',
    '192.168.1.1', '169.254.169.254', '169.254.1.1', '0.0.0.0', '0.1.2.3',
    '100.64.0.1', '198.18.0.1', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '2130706433', '0x7f000001', '::1', '::', 'fe80::1', 'febf::1',
    'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '[::1]', '',
  ];
  for (const host of blocked) assert.equal(isBlockedHost(host), true, host);
  const allowed = ['example.com', 'cdn.example.co.in', '8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111'];
  for (const host of allowed) assert.equal(isBlockedHost(host), false, host);
});

test('extractCandidates: JW config, og:video, base64 blob', () => {
  const b64 = Buffer.from('https://cdn.example.com/from-base64.mp4').toString('base64');
  const html = `<html><head><title>Watch</title>
    <meta property="og:video" content="https://cdn.example.com/og.mp4"></head>
    <body><script>jwplayer('p').setup({file:"https://cdn.example.com/jw-1080.mp4"})</script>
    <script>var payload="${b64}";</script></body></html>`;
  const candidates = extractCandidates(html, 'https://site.example/watch/1');
  const urls = candidates.map((c) => c.url);
  assert.ok(urls.includes('https://cdn.example.com/jw-1080.mp4'));
  assert.ok(urls.includes('https://cdn.example.com/og.mp4'));
  assert.ok(urls.includes('https://cdn.example.com/from-base64.mp4'));
  assert.equal(candidates[0].url, 'https://cdn.example.com/jw-1080.mp4');
  assert.equal(candidates[0].quality, '1080');
  assert.ok(candidates.every((c) => c.kind && typeof c.score === 'number' && c.technique));
});

test('rewriteHls rewrites segments, keys, and nested playlists', () => {
  const manifest = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-MEDIA:TYPE=AUDIO,URI="audio/en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000',
    '720/index.m3u8',
    '#EXTINF:6.0,',
    'seg-1.ts',
    '#EXTINF:6.0,',
    'https://other.example.com/seg-2.ts?token=abc',
  ].join('\n');
  const out = rewriteHls(manifest, 'https://cdn.example.com/live/master.m3u8', 'https://worker.example.com', 'tok123');
  assert.match(out, /URI="https:\/\/worker\.example\.com\/proxy\?url=https%3A%2F%2Fcdn\.example\.com%2Flive%2Fkey\.bin&token=tok123"/);
  assert.match(out, /URI="https:\/\/worker\.example\.com\/hls\?url=https%3A%2F%2Fcdn\.example\.com%2Flive%2Faudio%2Fen\.m3u8&token=tok123"/);
  assert.match(out, /https:\/\/worker\.example\.com\/hls\?url=https%3A%2F%2Fcdn\.example\.com%2Flive%2F720%2Findex\.m3u8&token=tok123/);
  assert.match(out, /https:\/\/worker\.example\.com\/proxy\?url=https%3A%2F%2Fcdn\.example\.com%2Flive%2Fseg-1\.ts&token=tok123/);
  assert.match(out, /proxy\?url=https%3A%2F%2Fother\.example\.com%2Fseg-2\.ts%3Ftoken%3Dabc&token=tok123/);
});

test('health is open; protected routes require the configured token', async () => {
  const health = await worker.fetch(new Request('https://w.example/health'), ENV);
  assert.equal(health.status, 200);
  assert.deepEqual((await health.json()).ok, true);

  const noToken = await worker.fetch(
    new Request('https://w.example/resolve?url=https://example.com/page'), ENV);
  assert.equal(noToken.status, 401);

  const wrong = await worker.fetch(
    new Request('https://w.example/proxy?url=https://example.com/a.mp4', {
      headers: { 'X-LinkStream-Token': 'wrong' },
    }), ENV);
  assert.equal(wrong.status, 401);

  const unset = await worker.fetch(
    new Request('https://w.example/resolve?url=https://example.com/page', {
      headers: { Authorization: 'Bearer anything' },
    }), {});
  assert.equal(unset.status, 500);
  assert.match((await unset.json()).error, /LINKSTREAM_TOKEN/);
});

test('proxy rejects SSRF targets without fetching', async () => {
  const { calls, restore } = mockFetch(() => { throw new Error('must not fetch'); });
  try {
    const res = await worker.fetch(
      new Request('https://w.example/proxy?url=http://169.254.169.254/latest/meta-data/', {
        headers: { 'X-LinkStream-Token': ENV.LINKSTREAM_TOKEN },
      }), ENV);
    assert.equal(res.status, 400);
    assert.equal(calls.length, 0);
  } finally { restore(); }
});

test('proxy forwards Range/UA, clean headers (no Referer), streams 206 with CORS/CORP', async () => {
  const { calls, restore } = mockFetch(async () => new Response('partial-bytes', {
    status: 206,
    headers: {
      'content-type': 'video/mp4',
      'content-length': '13',
      'content-range': 'bytes 100-112/1000',
      'accept-ranges': 'bytes',
      'x-secret-upstream': 'must-not-leak',
    },
  }));
  try {
    const res = await worker.fetch(
      new Request('https://w.example/proxy?url=https://cdn.example.com/movie.mp4', {
        headers: { Range: 'bytes=100-112', 'X-LinkStream-Token': ENV.LINKSTREAM_TOKEN },
      }), ENV);
    assert.equal(res.status, 206);
    assert.equal(await res.text(), 'partial-bytes');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.headers.Range, 'bytes=100-112');
    assert.equal(calls[0].init.headers.Referer, undefined);
    assert.equal(res.headers.get('x-linkstream-upstream-variant'), 'clean');
    assert.match(calls[0].init.headers['User-Agent'], /Mozilla/);
    assert.equal(res.headers.get('content-range'), 'bytes 100-112/1000');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.match(res.headers.get('access-control-expose-headers'), /Content-Range/);
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(res.headers.get('x-secret-upstream'), null);
  } finally { restore(); }
});

test('OPTIONS preflight and HEAD proxy', async () => {
  const preflight = await worker.fetch(new Request('https://w.example/proxy', { method: 'OPTIONS' }), ENV);
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers'), /X-LinkStream-Token/);

  const { calls, restore } = mockFetch(async () => new Response(null, {
    status: 200,
    headers: { 'content-type': 'video/mp4', 'content-length': '42' },
  }));
  try {
    const res = await worker.fetch(
      new Request(`https://w.example/proxy?url=https://cdn.example.com/a.mp4&token=${ENV.LINKSTREAM_TOKEN}`, { method: 'HEAD' }), ENV);
    assert.equal(res.status, 200);
    assert.equal(calls[0].init.method, 'HEAD');
    assert.equal(await res.text(), '');
  } finally { restore(); }
});

test('resolve page: candidates validated by probe, attempts logged, tokens redacted', async () => {
  const { restore } = mockFetch(async (url, init) => {
    if (url === 'https://site.example/watch') {
      return new Response(
        `<html><head><title>Movie</title></head><body>
         <video src="https://cdn.example.com/movie-720.mp4?token=sekret123"></video>
         <track src="/subs/en.vtt" srclang="en" label="English">
         </body></html>`,
        { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url.startsWith('https://cdn.example.com/movie-720.mp4')) {
      assert.equal(init.method, 'HEAD');
      assert.equal(init.headers.Referer, 'https://site.example/watch');
      return new Response(null, {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': '123456', 'accept-ranges': 'bytes' },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  try {
    const res = await worker.fetch(
      new Request('https://w.example/resolve?url=https://site.example/watch', {
        headers: { Authorization: `Bearer ${ENV.LINKSTREAM_TOKEN}` },
      }), ENV);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.type, 'page');
    assert.equal(data.title, 'Movie');
    assert.equal(data.best.validated, true);
    assert.equal(data.best.size, 123456);
    assert.equal(data.best.rangeSupported, true);
    assert.equal(data.subtitles[0].url, 'https://site.example/subs/en.vtt');
    assert.ok(data.attempts.some((a) => a.technique === 'candidate-validation' && a.outcome === 'found'));
    assert.ok(data.attempts.some((a) => a.technique === 'html-video-source'));
    assert.ok(!JSON.stringify(data.attempts).includes('sekret123'), 'attempts must redact tokens');
  } finally { restore(); }
});

test('resolve direct file records redirect hops', async () => {
  const { restore } = mockFetch(async (url) => {
    if (url === 'https://site.example/dl') {
      return new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/final.mkv' } });
    }
    return new Response('x', {
      status: 200,
      headers: {
        'content-type': 'video/x-matroska',
        'content-length': '999',
        'content-disposition': 'attachment; filename="Final Movie.mkv"',
      },
    });
  });
  try {
    const res = await worker.fetch(
      new Request(`https://w.example/resolve?url=https://site.example/dl&token=${ENV.LINKSTREAM_TOKEN}`), ENV);
    const data = await res.json();
    assert.equal(data.type, 'file');
    assert.equal(data.url, 'https://cdn.example.com/final.mkv');
    assert.equal(data.filename, 'Final Movie.mkv');
    assert.equal(data.size, 999);
    assert.equal(data.hops.length, 1);
    assert.equal(data.hops[0].status, 302);
  } finally { restore(); }
});

test('POST /resolve follows a generic download form', async () => {
  const seen = [];
  const { restore } = mockFetch(async (url, init) => {
    seen.push({ url, init });
    if (url === 'https://site.example/get') {
      assert.equal(init.method, 'POST');
      assert.match(String(init.body), /id=42/);
      assert.match(String(init.body), /op=download/);
      return new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/form-file.mp4' } });
    }
    return new Response('x', { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '7' } });
  });
  try {
    const res = await worker.fetch(new Request('https://w.example/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LinkStream-Token': ENV.LINKSTREAM_TOKEN },
      body: JSON.stringify({
        url: 'https://site.example/page',
        form: { action: 'https://site.example/get', fields: { id: '42', op: 'download' } },
      }),
    }), ENV);
    const data = await res.json();
    assert.equal(data.type, 'file');
    assert.equal(data.url, 'https://cdn.example.com/form-file.mp4');
    assert.equal(data.via, 'form-follow');
    assert.ok(seen.length >= 2);
  } finally { restore(); }
});

test('/hls endpoint rewrites manifest with the supplied token', async () => {
  const { restore } = mockFetch(async () => new Response(
    '#EXTM3U\n#EXTINF:6,\nseg.ts\n',
    { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }));
  try {
    const res = await worker.fetch(
      new Request(`https://w.example/hls?url=https://cdn.example.com/live.m3u8&token=${ENV.LINKSTREAM_TOKEN}`), ENV);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /mpegurl/);
    const text = await res.text();
    assert.match(text, /https:\/\/w\.example\/proxy\?url=https%3A%2F%2Fcdn\.example\.com%2Fseg\.ts&token=test-token-123/);
  } finally { restore(); }
});

test('resolve zip: deflate+descriptor archive returns type zip, never page-parsed', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { execFileSync } = await import('node:child_process');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const file = path.join(root, 'tests', 'media', 'test-deflate-dd.mkv.zip');
  if (!fs.existsSync(file)) execFileSync('python3', ['tests/gen-zip-fixtures.py'], { cwd: root });
  const data = fs.readFileSync(file);
  const { calls, restore } = mockFetch(async (url, init = {}) => {
    const m = /bytes=(\d+)-(\d*)/.exec(init.headers?.Range || '');
    assert.ok(m, `worker zip fetch must be a range request, got ${JSON.stringify(init.headers)}`);
    const start = Number(m[1]);
    const end = m[2] === '' ? data.length - 1 : Math.min(Number(m[2]), data.length - 1);
    return new Response(data.subarray(start, end + 1), {
      status: 206,
      headers: {
        'content-type': 'application/x-zip',
        // Exact v1.0.1 miss: ddl serves attachment disposition, which used
        // to make isMediaResponse() win over the zip check -> type:'file'.
        'content-disposition': 'attachment',
        'content-range': `bytes ${start}-${end}/${data.length}`,
        'accept-ranges': 'bytes',
      },
    });
  });
  try {
    const res = await worker.fetch(
      new Request('https://w.example/resolve?url=' + encodeURIComponent('https://ddl.example/tok/movie.mkv.zip'), { headers: { 'X-LinkStream-Token': ENV.LINKSTREAM_TOKEN } }), ENV);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.type, 'zip');
    assert.equal(body.zip.method, 8);
    assert.equal(body.zip.innerFilename, 'test-h264-eac3-ass.mkv');
    assert.ok(body.zip.innerSize > 0);
    assert.ok(calls.length >= 2, 'head + tail range fetches');
  } finally { restore(); }
});

test('resolve pixeldrain /api/file/ 403 JSON: httpError short-circuit, no ladder', async () => {
  const { restore } = mockFetch(async () => new Response(
    JSON.stringify({ success: false, value: 'hotlink_detected', message: 'Upgrade to premium' }),
    { status: 403, headers: { 'content-type': 'application/json' } }));
  try {
    const res = await worker.fetch(
      new Request('https://w.example/resolve?url=' + encodeURIComponent('https://pixeldrain.dev/api/file/drEDMf8v'), { headers: { 'X-LinkStream-Token': ENV.LINKSTREAM_TOKEN } }), ENV);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.httpError.code, 'hotlink_detected');
    assert.match(body.httpError.reason, /cross-site embedding blocked/);
    assert.ok(!body.attempts.some((a) => a.technique === 'generic-media-regex'));
    assert.ok(!body.walls.some((w) => w.type === 'premium-required'));
  } finally { restore(); }
});

test('resolve zip: octet-stream + attachment + PK magic, media filename -> type zip', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const data = fs.readFileSync(path.join(root, 'tests', 'media', 'test-deflate-dd.mkv.zip'));
  const { restore } = mockFetch(async (url, init = {}) => {
    const m = /bytes=(\d+)-(\d*)/.exec(init.headers?.Range || '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] !== '' ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
    return new Response(data.subarray(start, end + 1), {
      status: 206,
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="movie.mkv"',
        'content-range': `bytes ${start}-${end}/${data.length}`,
      },
    });
  });
  try {
    const res = await worker.fetch(
      new Request('https://w.example/resolve?url=' + encodeURIComponent('https://ddl.example/tok/movie.mkv'), { headers: { 'X-LinkStream-Token': ENV.LINKSTREAM_TOKEN } }), ENV);
    const body = await res.json();
    assert.equal(body.type, 'zip');
    assert.equal(body.zip.innerFilename, 'test-h264-eac3-ass.mkv');
  } finally { restore(); }
});

test('proxy upstream headers clean: no sec-fetch/origin/referer (Pixeldrain hygiene)', async () => {
  const { calls, restore } = mockFetch(async () => new Response('x', {
    status: 206, headers: { 'content-type': 'video/x-matroska', 'content-range': 'bytes 0-0/100' },
  }));
  try {
    const res = await worker.fetch(new Request(
      'https://w.example/proxy?url=' + encodeURIComponent('https://pixeldrain.dev/api/file/abc'),
      { headers: { 'X-LinkStream-Token': ENV.LINKSTREAM_TOKEN, Range: 'bytes=0-0', Referer: 'https://suryaxcristiano7.github.io/', Origin: 'https://suryaxcristiano7.github.io', 'Sec-Fetch-Site': 'cross-site' } }), ENV);
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('x-linkstream-upstream-variant'), 'clean');
    const sent = Object.keys(calls[0].init.headers).map((k) => k.toLowerCase());
    assert.ok(!sent.some((k) => k.startsWith('sec-fetch-')), sent.join(','));
    assert.ok(!sent.includes('origin') && !sent.includes('referer'), sent.join(','));
  } finally { restore(); }
});

test('pixeldrain 403: header variants tried and logged before wall', async () => {
  const { calls, restore } = mockFetch(async () => new Response(
    JSON.stringify({ success: false, value: 'hotlink_detected', message: 'hotlinking not allowed' }),
    { status: 403, headers: { 'content-type': 'application/json' } }));
  try {
    const res = await worker.fetch(new Request(
      'https://w.example/resolve?url=' + encodeURIComponent('https://pixeldrain.dev/u/abc123'),
      { headers: { 'X-LinkStream-Token': ENV.LINKSTREAM_TOKEN } }), ENV);
    const body = await res.json();
    const details = (body.attempts || []).map((a) => a.detail).join('\n');
    assert.match(details, /clean server fetch.*403/);
    assert.match(details, /variant mobile-ua-clean -> HTTP 403/);
    assert.match(details, /variant desktop-ua-same-origin-referer -> HTTP 403/);
    assert.match(details, /ASN\/IP is likely flagged/);
    assert.ok(calls.length >= 3, 'clean + 2 variants');
    for (const c of calls) {
      const sent = Object.keys(c.init.headers).map((k) => k.toLowerCase());
      assert.ok(!sent.some((k) => k.startsWith('sec-fetch-') || k === 'origin'), sent.join(','));
    }
    assert.match(body.httpError?.reason || '', /cross-site embedding blocked/);
    assert.doesNotMatch(body.httpError?.nextAction || '', /captcha/i);
  } finally { restore(); }
});
