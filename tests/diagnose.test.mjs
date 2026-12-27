import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diagnose } from '../js/diagnose.js';

function top(events) {
  const ranked = diagnose(events);
  assert.ok(ranked.length >= 1);
  assert.ok(ranked[0].confidence > 0.5, JSON.stringify(ranked));
  assert.ok(ranked[0].evidence.length > 0);
  assert.ok(ranked[0].nextAction.length > 0);
  return ranked[0];
}

test('Cloudflare challenge is the top reason', () => {
  const result = top([{
    stage: 'resolve', host: 'site.example', status: 403,
    headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' },
    bodySnippet: '<title>Just a moment...</title>',
  }]);
  assert.match(result.reason, /Cloudflare challenge/);
  assert.ok(result.confidence >= 0.95);
});

test('CAPTCHA wall is the top reason', () => {
  const result = top([{
    stage: 'resolve', status: 200,
    bodySnippet: '<div class="g-recaptcha" data-sitekey="x"></div> Please verify',
  }]);
  assert.match(result.reason, /CAPTCHA/);
});

test('expired token 403 beats generic hotlink 403', () => {
  const ranked = diagnose([{
    stage: 'proxy-media', host: 'cdn.example.com', status: 403,
    url: 'https://cdn.example.com/movie.mp4?token=sekret123&expires=100',
    bodySnippet: 'Access denied: this signed link has expired',
  }]);
  assert.match(ranked[0].reason, /Expired or IP-bound/);
  assert.ok(!ranked[0].evidence.includes('sekret123'), 'evidence must redact tokens');
});

test('HTML interstitial on a media URL', () => {
  const result = top([{
    stage: 'media-probe', status: 200,
    url: 'https://cdn.example.com/movie.mp4',
    headers: { 'content-type': 'text/html; charset=utf-8' },
    bodySnippet: '<!doctype html><html><body>Your download will start soon</body></html>',
  }]);
  assert.match(result.reason, /HTML interstitial/);
});

test('Range unsupported: 200 instead of 206', () => {
  const result = top([{
    stage: 'range-probe', status: 200, rangeRequested: true,
    headers: { 'content-type': 'video/mp4', 'accept-ranges': 'none' },
    message: 'Range request returned 200, expected 206',
  }]);
  assert.match(result.reason, /Range requests unsupported/);
});

test('login, gone, rate-limit, and 5xx statuses', () => {
  assert.match(top([{ stage: 'resolve', status: 401, bodySnippet: 'Login required to download' }]).reason, /Login required/);
  assert.match(top([{ stage: 'proxy-media', status: 404, bodySnippet: '404 Not Found' }]).reason, /File gone/);
  assert.match(top([{ stage: 'resolve', status: 410, bodySnippet: 'Gone' }]).reason, /File gone/);
  assert.match(top([{ stage: 'resolve', status: 429, headers: { 'retry-after': '60' } }]).reason, /Rate limited/);
  assert.match(top([{ stage: 'proxy-media', status: 502, bodySnippet: 'Bad Gateway' }]).reason, /5xx/);
});

test('CORS, mixed content, DNS/TLS, offline', () => {
  assert.match(
    top([{ stage: 'resolve-fetch', error: 'CORS blocked and no proxy configured: Failed to fetch' }]).reason,
    /CORS block/,
  );
  assert.match(
    top([{ stage: 'playback', message: 'Mixed Content: page loaded over https but requested http://cdn.example.com/a.mp4' }]).reason,
    /Mixed content/,
  );
  assert.match(
    top([{ stage: 'resolve', error: 'getaddrinfo ENOTFOUND site.example' }]).reason,
    /DNS or TLS/,
  );
  assert.match(
    top([{ stage: 'playback', error: 'net::ERR_INTERNET_DISCONNECTED' }]).reason,
    /offline/,
  );
});

test('worker token and worker unreachable', () => {
  assert.match(
    top([{ stage: 'worker-resolve', host: 'linkstream-proxy.example.workers.dev', status: 401, message: 'Unauthorized: missing or wrong LinkStream token' }]).reason,
    /Worker token is wrong/,
  );
  assert.match(
    top([{ stage: 'worker-resolve', error: 'LinkStream Worker unreachable at https://w.example (Failed to fetch)' }]).reason,
    /Worker unreachable/,
  );
  assert.match(
    top([{ stage: 'worker-resolve', status: 500, message: 'LINKSTREAM_TOKEN secret is not configured on the Worker' }]).reason,
    /misconfigured/,
  );
});

test('codec/container/storage/player failures', () => {
  assert.match(
    top([{ stage: 'webcodecs', error: 'HEVC Main10 VideoDecoder config unsupported: isConfigSupported returned false' }]).reason,
    /HEVC Main10/,
  );
  assert.match(
    top([{ stage: 'audio', error: 'AC3 audio track: no decoder available' }]).reason,
    /AC3\/EAC3\/DTS/,
  );
  assert.match(
    top([{ stage: 'opfs-write', error: 'QuotaExceededError: OPFS quota exceeded' }]).reason,
    /quota/,
  );
  assert.match(
    top([{ stage: 'demux', error: 'moov atom not found; file truncated' }]).reason,
    /moov/,
  );
  assert.match(
    top([{ stage: 'playback', error: 'MediaError code 4 MEDIA_ERR_SRC_NOT_SUPPORTED' }]).reason,
    /MediaError/,
  );
  assert.match(
    top([{ stage: 'subtitle', error: 'Subtitle parse failed: invalid VTT cue timing' }]).reason,
    /Subtitle parse/,
  );
});

test('HLS manifest vs segment failures', () => {
  assert.match(
    top([{ stage: 'hls-manifest', status: 403, url: 'https://cdn.example.com/live.m3u8' }]).reason,
    /HLS manifest/,
  );
  assert.match(
    top([{ stage: 'hls-segment', status: 404, message: 'segment seg-42.ts returned 404' }]).reason,
    /HLS segment/,
  );
});

test('multiple events rank the specific cause first and merge evidence', () => {
  const ranked = diagnose([
    { stage: 'resolve', status: 403, bodySnippet: 'Forbidden' },
    { stage: 'resolve', status: 403, headers: { 'cf-mitigated': 'challenge' }, bodySnippet: 'Just a moment...' },
  ]);
  assert.match(ranked[0].reason, /Cloudflare/);
  assert.ok(ranked.length >= 2);
  assert.ok(ranked[0].confidence >= ranked[1].confidence);
});

test('unknown failures still return an actionable fallback', () => {
  const ranked = diagnose([{ stage: 'mystery', message: 'something odd happened' }]);
  assert.equal(ranked[0].reason, 'Unknown failure');
  assert.match(ranked[0].nextAction, /Retry|capture/);
  assert.equal(diagnose([])[0].reason, 'Unknown failure');
});

test('app-shaped log events (string status, detail, httpStatus) are understood', () => {
  const ranked = diagnose([
    { stage: 'resolve', technique: 'wall-detect', status: 'info', detail: 'no captcha/login/premium/DRM wall markers' },
    { stage: 'probe', technique: 'proxy-turbo', status: 'error', httpStatus: 403, kind: 'forbidden', detail: '403 — link token likely expired or IP-bound; re-resolve the link for a fresh URL' },
  ]);
  assert.match(ranked[0].reason, /Expired or IP-bound/);
  assert.ok(!ranked.some((r) => /CAPTCHA/.test(r.reason)), 'negated wall finding must not trigger CAPTCHA');
});

test('416 range-not-satisfiable from chunk engine kind', () => {
  const ranked = diagnose([
    { stage: 'chunk', status: 'error', httpStatus: 416, kind: 'range-not-satisfiable', detail: '416 — range not satisfiable; file size may have changed, re-probe' },
  ]);
  assert.match(ranked[0].reason, /416/);
});

test('pixeldrain hotlink_detected diagnosis', () => {
  const r = diagnose([{ stage: 'probe', status: 403, bodySnippet: '{"success":false,"value":"hotlink_detected"}' }]);
  assert.match(r[0].reason, /Pixeldrain cross-site embedding blocked/);
});
test('pixeldrain rate-limit captcha diagnosis', () => {
  const r = diagnose([{ stage: 'chunk', status: 403, bodySnippet: '{"success":false,"value":"file_rate_limited_captcha_required"}' }]);
  assert.match(r[0].reason, /Pixeldrain file rate limit/);
  assert.match(r[0].nextAction, /add the proxy URL \+ token in Settings/i);
  const r2 = diagnose([{ stage: 'chunk', status: 403, detail: 'ip_download_limited_captcha_required' }]);
  assert.match(r2[0].reason, /Pixeldrain per-IP daily limit/);
  assert.match(r2[0].nextAction, /proxy URL \+ token in Settings/);
  const r3 = diagnose([{ stage: 'resolve', status: 'error', httpStatus: 403, bodySnippet: '{"value":"hotlink_detected"}', detail: 'HTTP 403' }]);
  assert.match(r3[0].reason, /Pixeldrain cross-site embedding blocked/);
  assert.match(r3[0].nextAction, /add the proxy URL \+ token in Settings/i);
});
test('hevc main10 codec-string diagnosis beats audio mention in info logs', () => {
  const r = diagnose([
    { stage: 'decode', status: 'info', detail: '[player] tracks audio=[{"codec":"dts","canDecode":false}]' },
    { stage: 'webcodecs', status: 'error', detail: 'WebCodecs cannot decode hev1.2.4.L63.90' },
  ]);
  assert.match(r[0].reason, /HEVC Main10/);
});
