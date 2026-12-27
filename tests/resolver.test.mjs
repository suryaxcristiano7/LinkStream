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
