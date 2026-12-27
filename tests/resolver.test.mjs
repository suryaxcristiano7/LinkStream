import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractCandidates,
  filenameFromUrl,
  mediaKind,
  resolveLink,
} from '../js/resolver.js';

test('mediaKind classifies hls, dash, file, and unknown', () => {
  assert.equal(mediaKind('https://cdn.example.com/live.m3u8?token=x'), 'hls');
  assert.equal(mediaKind('https://cdn.example.com/manifest.mpd'), 'dash');
  assert.equal(mediaKind('https://cdn.example.com/movie.MKV'), 'file');
  assert.equal(mediaKind('https://cdn.example.com/song.mp3'), 'file');
  assert.equal(mediaKind('https://site.example/watch-page'), null);
  assert.equal(mediaKind('not a url'), null);
});

test('filenameFromUrl prefers disposition, then path, then fallback', () => {
  assert.equal(filenameFromUrl('https://x.example/a/b.mp4', 'attachment; filename="My Movie.mp4"'), 'My Movie.mp4');
  assert.equal(
    filenameFromUrl('https://x.example/a/b.mp4', "attachment; filename*=UTF-8''My%20Movie%20%E2%82%B9.mp4"),
    'My Movie ₹.mp4',
  );
  assert.equal(filenameFromUrl('https://x.example/a/My%20Movie.mkv?token=1'), 'My Movie.mkv');
  assert.equal(filenameFromUrl('https://x.example/'), 'download');
});

test('extractCandidates mirrors the worker registry', () => {
  const html = `<meta property="og:video" content="https://cdn.example.com/og.webm">
    <script>var player = new Clappr.Player({source: "https://cdn.example.com/clappr.m3u8"});</script>`;
  const candidates = extractCandidates(html, 'https://site.example/watch');
  assert.ok(candidates.some((c) => c.url.endsWith('/og.webm') && c.technique === 'og-video'));
  assert.ok(candidates.some((c) => c.url.endsWith('/clappr.m3u8') && c.kind === 'hls'));
});

test('resolveLink returns direct media without fetching', async () => {
  const logs = [];
  const result = await resolveLink('  https://cdn.example.com/live.m3u8?token=sekret  ', {
    log: (m) => logs.push(m),
    fetchImpl: async () => { throw new Error('must not fetch'); },
  });
  assert.equal(result.type, 'hls');
  assert.equal(result.via, 'direct-url');
  assert.ok(!logs.join('\n').includes('sekret'), 'logs must redact tokens');
});

test('resolveLink validates input descriptively', async () => {
  await assert.rejects(() => resolveLink(''), /No link provided/);
  await assert.rejects(() => resolveLink('not a url'), /Invalid URL/);
  await assert.rejects(() => resolveLink('ftp://example.com/file.mp4'), /Unsupported URL scheme/);
});

test('resolveLink transforms Dropbox links without a proxy', async () => {
  const result = await resolveLink('https://www.dropbox.com/s/abc/movie.mp4?dl=0');
  assert.equal(result.type, 'file');
  assert.match(result.url, /dl=1/);
  assert.equal(result.via, 'known-dropbox');
});

test('resolveLink via proxy picks the validated candidate and logs attempts', async () => {
  const logs = [];
  const fetchImpl = async (url, init) => {
    assert.match(String(url), /\/resolve\?url=/);
    assert.equal(init.headers['X-LinkStream-Token'], 'tok');
    return new Response(JSON.stringify({
      type: 'page',
      status: 200,
      title: 'Movie',
      candidates: [
        { url: 'https://cdn.example.com/low.mp4', kind: 'file', score: 70, technique: 'generic-media-regex' },
        { url: 'https://cdn.example.com/best-1080.mp4', kind: 'file', score: 117, technique: 'player-config', validated: true },
      ],
      subtitles: [{ url: 'https://cdn.example.com/en.vtt', kind: 'vtt' }],
      forms: [],
      attempts: [{ technique: 'player-config', outcome: 'found', detail: '1 candidate' }],
      hops: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const result = await resolveLink('https://site.example/watch', {
    proxyBase: 'https://worker.example.com/',
    token: 'tok',
    log: (m) => logs.push(m),
    fetchImpl,
  });
  assert.equal(result.url, 'https://cdn.example.com/best-1080.mp4');
  assert.equal(result.filename, 'best-1080.mp4');
  assert.equal(result.subtitles.length, 1);
  assert.ok(logs.some((l) => l.includes('player-config')));
});

test('resolveLink via proxy follows a form once when no candidate', async () => {
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls++;
    if (calls === 1) {
      return new Response(JSON.stringify({
        type: 'page', status: 200, candidates: [], subtitles: [], attempts: [], hops: [],
        forms: [{ action: 'https://site.example/get', method: 'POST', fields: { id: '9' }, score: 80 }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    assert.equal(init.method, 'POST');
    const body = JSON.parse(init.body);
    assert.equal(body.form.fields.id, '9');
    return new Response(JSON.stringify({
      type: 'file', url: 'https://cdn.example.com/form.mp4', contentType: 'video/mp4',
      filename: 'form.mp4', via: 'form-follow', attempts: [], hops: [], candidates: [], subtitles: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const result = await resolveLink('https://site.example/page', {
    proxyBase: 'https://worker.example.com', token: 'tok', fetchImpl,
  });
  assert.equal(result.type, 'file');
  assert.equal(result.url, 'https://cdn.example.com/form.mp4');
  assert.equal(calls, 2);
});

test('resolveLink reports wrong worker token descriptively', async () => {
  const fetchImpl = async () => new Response(
    JSON.stringify({ error: 'Unauthorized: missing or wrong LinkStream token' }),
    { status: 401, headers: { 'content-type': 'application/json' } });
  await assert.rejects(
    () => resolveLink('https://site.example/watch', { proxyBase: 'https://w.example', token: 'bad', fetchImpl }),
    /rejected the token.*LINKSTREAM_TOKEN/,
  );
});

test('resolveLink without proxy: CORS failure is explicit', async () => {
  const fetchImpl = async () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(
    () => resolveLink('https://site.example/watch', { fetchImpl }),
    /CORS blocked and no proxy configured/,
  );
});

test('resolveLink without proxy extracts from a fetched page', async () => {
  const fetchImpl = async () => new Response(
    `<html><head><title>T</title></head><body>
     <video src="https://cdn.example.com/direct-720.mp4"></video></body></html>`,
    { status: 200, headers: { 'content-type': 'text/html' } });
  const result = await resolveLink('https://site.example/watch', { fetchImpl });
  assert.equal(result.type, 'file');
  assert.equal(result.url, 'https://cdn.example.com/direct-720.mp4');
});

test('resolveLink returns wait info for countdown pages instead of sleeping', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({
    type: 'page', status: 200, candidates: [], subtitles: [], forms: [], walls: [],
    wait: { seconds: 12, cappedSeconds: 12 },
    attempts: [{ technique: 'countdown-detect', outcome: 'found', detail: 'page asks to wait 12s' }],
    hops: [],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const result = await resolveLink('https://site.example/page', {
    proxyBase: 'https://worker.example.com', token: 'tok', fetchImpl,
  });
  assert.equal(result.type, 'wait');
  assert.equal(result.seconds, 12);
  assert.equal(result.waitSeconds, 12);
});
test('pixeldrain.dev viewer rewrites to api file on same host', async () => {
  const { knownHostTransform } = await import('../js/resolver.js');
  const r = knownHostTransform('https://pixeldrain.dev/u/drEDMf8v');
  assert.equal(r.url, 'https://pixeldrain.dev/api/file/drEDMf8v');
});

// --- v1.0.1 regressions: Surya's Pixeldrain phone log (2026-12-28) ---
const PD_403 = (code) => JSON.stringify({
  success: false, value: code,
  message: 'Hotlinking is only available for premium users. Upgrade to premium to continue.',
});

test('known-host: Pixeldrain /api/file/{id} and /file/{id} recognised, /info excluded', async () => {
  const { knownHostTransform } = await import('../js/resolver.js');
  for (const u of [
    'https://pixeldrain.dev/api/file/drEDMf8v',
    'https://pixeldrain.dev/file/drEDMf8v',
    'https://pixeldrain.com/u/drEDMf8v',
  ]) {
    const r = knownHostTransform(u);
    assert.match(r.url, /\/api\/file\/drEDMf8v$/, u);
    assert.equal(r.pixeldrainId, 'drEDMf8v');
    assert.match(r.infoUrl, /\/api\/file\/drEDMf8v\/info$/);
    assert.match(r.viewerUrl, /\/u\/drEDMf8v$/);
  }
  assert.equal(knownHostTransform('https://pixeldrain.dev/api/file/drEDMf8v/info'), null);
  assert.equal(knownHostTransform('https://pixeldrain.dev/file/drEDMf8v/thumbnail'), null);
});

test('resolveLink Pixeldrain direct: info + range probe validate, name/size surfaced', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/info')) {
      return new Response(JSON.stringify({
        success: true, name: 'Movie.2026.1080p.mkv', size: 3516573052, mime_type: 'video/matroska',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    assert.equal(init.headers.Range, 'bytes=0-0', 'probe must be a 1-byte range request, never bare GET');
    return new Response(new Uint8Array([0x1a]), {
      status: 206,
      headers: {
        'content-type': 'video/matroska',
        'content-range': 'bytes 0-0/3516573052',
        'accept-ranges': 'bytes',
      },
    });
  };
  const logs = [];
  const result = await resolveLink('https://pixeldrain.dev/api/file/drEDMf8v', {
    fetchImpl, log: (m) => logs.push(m),
  });
  assert.equal(result.type, 'file');
  assert.equal(result.filename, 'Movie.2026.1080p.mkv');
  assert.equal(result.size, 3516573052);
  assert.equal(result.candidates[0].validated, true);
  assert.ok(logs.some((l) => l.includes('known-pixeldrain-info') && l.includes('Movie.2026')));
  assert.ok(logs.some((l) => l.includes('known-pixeldrain-probe') && l.includes('206')));
});

for (const [code, pattern] of [
  ['hotlink_detected', /cross-site embedding blocked.*hotlink_detected/],
  ['file_rate_limited_captcha_required', /file rate limit.*file_rate_limited_captcha_required/],
  ['ip_download_limited_captcha_required', /per-IP daily limit.*ip_download_limited_captcha_required/],
]) {
  test(`resolveLink Pixeldrain 403 ${code}: specific diagnosis, no ladder, settings hint`, async () => {
    const fetchImpl = async (url) => {
      if (String(url).endsWith('/info')) {
        return new Response(JSON.stringify({ success: true, name: 'M.mkv', size: 10, mime_type: 'video/matroska' }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(PD_403(code), { status: 403, headers: { 'content-type': 'application/json' } });
    };
    const logs = [];
    await assert.rejects(
      () => resolveLink('https://pixeldrain.dev/api/file/drEDMf8v', { fetchImpl, log: (m) => logs.push(m) }),
      (err) => {
        assert.match(err.message, pattern);
        assert.match(err.message, /add your proxy URL \+ token in Settings/i);
        assert.doesNotMatch(err.message, /premium-required/);
        assert.equal(err.status, 403);
        assert.equal(err.code, code);
        assert.match(err.bodySnippet, new RegExp(code));
        return true;
      },
    );
    assert.ok(!logs.some((l) => l.includes('generic-media-regex')), 'extractor ladder must not run');
    assert.ok(logs.some((l) => l.includes(code)), 'error code must be in the log');
  });
}

test('resolveLink Pixeldrain 403 with proxy configured: retries via proxy', async () => {
  const logs = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.startsWith('https://worker.example.com/resolve')) {
      return new Response(JSON.stringify({
        type: 'file', url: 'https://pixeldrain.dev/api/file/drEDMf8v',
        contentType: 'video/matroska', filename: 'M.mkv', via: 'known-pixeldrain',
        attempts: [], hops: [], candidates: [], subtitles: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.endsWith('/info')) {
      return new Response(JSON.stringify({ success: true, name: 'M.mkv', size: 10 }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(PD_403('ip_download_limited_captcha_required'),
      { status: 403, headers: { 'content-type': 'application/json' } });
  };
  const result = await resolveLink('https://pixeldrain.dev/api/file/drEDMf8v', {
    proxyBase: 'https://worker.example.com', token: 'tok', fetchImpl, log: (m) => logs.push(m),
  });
  assert.equal(result.type, 'file');
  assert.equal(result.filename, 'M.mkv');
  assert.ok(logs.some((l) => l.includes('proxy-retry')), 'transition must be logged');
});

test('resolveLink unknown URL 403 JSON: short-circuits, snippet logged, no ladder', async () => {
  const logs = [];
  const fetchImpl = async (url, init = {}) => {
    assert.equal(init.headers.Range, 'bytes=0-0', 'direct-sniff must range-probe first');
    return new Response(PD_403('hotlink_detected'), { status: 403, headers: { 'content-type': 'application/json' } });
  };
  await assert.rejects(
    () => resolveLink('https://cdn.example.com/get?id=9', { fetchImpl, log: (m) => logs.push(m) }),
    /cross-site embedding blocked/,
  );
  assert.ok(logs.some((l) => l.includes('extractor-ladder: skipped')));
  assert.ok(!logs.some((l) => l.includes('og-video')));
});

test('resolveLink range probe: 206 HTML page re-fetched in full and extracted', async () => {
  let calls = 0;
  const fetchImpl = async (url, init = {}) => {
    calls++;
    if (init.headers?.Range) {
      return new Response('<', {
        status: 206,
        headers: { 'content-type': 'text/html', 'content-range': 'bytes 0-0/120' },
      });
    }
    return new Response('<html><body><video src="https://cdn.example.com/a.mp4"></video></body></html>',
      { status: 200, headers: { 'content-type': 'text/html' } });
  };
  const result = await resolveLink('https://site.example/watch', { fetchImpl });
  assert.equal(result.url, 'https://cdn.example.com/a.mp4');
  assert.equal(calls, 2);
});

test('resolveLink range probe: media 206 sniffed without downloading body', async () => {
  const fetchImpl = async (url, init = {}) => {
    assert.equal(init.headers.Range, 'bytes=0-0');
    return new Response(new Uint8Array([0]), {
      status: 206,
      headers: { 'content-type': 'video/x-matroska', 'content-range': 'bytes 0-0/999' },
    });
  };
  const result = await resolveLink('https://cdn.example.com/get?id=1', { fetchImpl });
  assert.equal(result.type, 'file');
  assert.equal(result.via, 'direct-sniff');
});

test('wall-detect: JSON error body mentioning premium is not a premium wall', async () => {
  const { detectWalls, extractAll } = await import('../js/resolver.js');
  assert.deepEqual(detectWalls(PD_403('hotlink_detected'), 403), []);
  const out = extractAll(PD_403('hotlink_detected'), 'https://pixeldrain.dev/api/file/x');
  assert.ok(!out.walls.some((w) => w.type === 'premium-required'));
  // Real HTML premium wall still detected.
  assert.ok(detectWalls('<p>Premium only. Upgrade to premium.</p>').some((w) => w.type === 'premium-required'));
});

test('describeHttpError: generic 403 JSON keeps snippet, redacts tokens', async () => {
  const { describeHttpError } = await import('../js/resolver.js');
  const d = describeHttpError({
    status: 403, contentType: 'application/json',
    body: '{"error":"denied","link":"https://x.example/f?token=sekret123"}',
    url: 'https://x.example/f?token=sekret123', proxyConfigured: false,
  });
  assert.equal(d.code, null);
  assert.match(d.reason, /HTTP 403/);
  assert.ok(!d.reason.includes('sekret123'));
  assert.match(d.nextAction, /add your proxy URL \+ token in Settings/i);
});

// v1.0.2 regression: Surya's phone path — Worker (old) returned the ddl
// .mkv.zip as type:'file' with application/x-zip; frontend must zip-probe it
// through the proxy and return type:'zip', never file-to-demuxer.
test('proxy-file zip candidate is zip-probed via proxy -> type zip (v1.0.2)', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { execFileSync } = await import('node:child_process');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const file = path.join(root, 'tests', 'media', 'test-deflate-dd.mkv.zip');
  if (!fs.existsSync(file)) execFileSync('python3', ['tests/gen-zip-fixtures.py'], { cwd: root });
  const data = fs.readFileSync(file);
  const ddl = 'https://ddl2.example/tok/12.Strong.2018.mkv.zip';
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(String(url));
    if (String(url).startsWith('https://worker.example.com/resolve')) {
      return new Response(JSON.stringify({
        type: 'file', url: ddl, filename: '12.Strong.2018.mkv.zip',
        contentType: 'application/x-zip', via: 'direct-sniff', attempts: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    assert.ok(String(url).startsWith('https://worker.example.com/proxy?url='),
      `zip probe must route via proxy, got ${url}`);
    const m = /bytes=(\d+)-(\d*)/.exec(init.headers?.Range || '');
    assert.ok(m, 'zip probe must be a range request');
    const start = Number(m[1]);
    const end = m[2] === '' ? data.length - 1 : Math.min(Number(m[2]), data.length - 1);
    return new Response(data.subarray(start, end + 1), {
      status: 206,
      headers: {
        'content-type': 'application/x-zip',
        'content-disposition': 'attachment',
        'content-range': `bytes ${start}-${end}/${data.length}`,
      },
    });
  };
  const logs = [];
  const result = await resolveLink(ddl, {
    proxyBase: 'https://worker.example.com', token: 'tok', fetchImpl,
    log: (m) => logs.push(m),
  });
  assert.equal(result.type, 'zip');
  assert.equal(result.zip.method, 8);
  assert.equal(result.zip.innerFilename, 'test-h264-eac3-ass.mkv');
  assert.ok(result.zip.innerSize > 0);
  assert.match(logs.join('\n'), /zip-guard/);
});

test('ensureZipResolved leaves plain media untouched, catches .zip name', async () => {
  const { ensureZipResolved, looksLikeZipCandidate } = await import('../js/resolver.js');
  assert.equal(looksLikeZipCandidate({ type: 'file', url: 'https://x/movie.mkv', filename: 'movie.mkv' }), false);
  assert.equal(looksLikeZipCandidate({ type: 'file', url: 'https://x/movie.mkv.zip', filename: 'movie.mkv.zip' }), true);
  assert.equal(looksLikeZipCandidate({ type: 'file', url: 'https://x/dl', contentType: 'application/x-zip-compressed' }), true);
  assert.equal(looksLikeZipCandidate({ type: 'zip', url: 'https://x/movie.mkv.zip' }), false);
  const plain = { type: 'file', url: 'https://x/movie.mkv', filename: 'movie.mkv' };
  assert.equal(await ensureZipResolved(plain, { fetchImpl: async () => { throw new Error('no fetch'); } }), plain);
});
