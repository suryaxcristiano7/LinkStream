// Local test server: static site + media with Range, CORS toggle, landing-page fixtures.
// Usage: node tests/server.mjs [port]   (default 8931)
//   /                -> site root (repo root)
//   /media/<file>    -> tests/media/<file> WITH CORS + Range
//   /nocors/<file>   -> tests/media/<file> WITHOUT CORS (Range still on)
//   /norange/<file>  -> WITH CORS, Range ignored (200 full body)
//   /page/jw         -> landing page with JWPlayer config pointing at mkv
//   /page/base64     -> landing page with base64-obfuscated mp4 url
//   /page/form       -> download form page; POST /page/form-go -> 302 to mp4
//   /page/captcha    -> fake captcha wall
//   /page/interstitial -> HTML page at a .mp4-looking URL
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mediaDir = path.join(root, 'tests', 'media');
const port = Number(process.argv[2] || 8931);
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.ass': 'text/plain', '.srt': 'text/plain', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm', '.zip': 'application/x-zip' };

function sendFile(req, res, file, { cors = false, range = true, expose = true, disposition = null, throttleBps = 0 } = {}) {
  let stat;
  try { stat = fs.statSync(file); } catch { res.writeHead(404); return res.end('not found'); }
  const type = MIME[path.extname(file)] || 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': range ? 'bytes' : 'none' };
  if (disposition) headers['Content-Disposition'] = disposition;
  if (cors) Object.assign(headers, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Range,Authorization,X-LinkStream-Token',
    ...(expose ? { 'Access-Control-Expose-Headers': 'Content-Range,Content-Length,Accept-Ranges,Content-Disposition' } : {}),
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  if (req.method === 'OPTIONS') { res.writeHead(204, headers); return res.end(); }
  const m = range && /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (m) {
    let start = m[1] === '' ? stat.size - Number(m[2]) : Number(m[1]);
    let end = m[1] === '' || m[2] === '' ? stat.size - 1 : Math.min(Number(m[2]), stat.size - 1);
    if (start > end || start >= stat.size) { res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return pipeThrottled(fs.createReadStream(file, { start, end }), res, throttleBps);
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') return res.end();
  pipeThrottled(fs.createReadStream(file), res, throttleBps);
}

// Drip-feed at throttleBps (v1.0.3 growing-file regression: inflate is slow,
// player must start from the prefix, not wait for Cues at end-of-file).
function pipeThrottled(stream, res, throttleBps) {
  if (!throttleBps) return stream.pipe(res);
  const slice = 64 * 1024;
  const intervalMs = Math.max(10, (slice / throttleBps) * 1000);
  let buf = Buffer.alloc(0);
  let ended = false;
  const timer = setInterval(() => {
    if (buf.length) {
      const out = buf.subarray(0, slice);
      buf = buf.subarray(out.length);
      res.write(out);
    }
    if (ended && !buf.length) { clearInterval(timer); res.end(); }
  }, intervalMs);
  stream.on('data', (c) => { buf = Buffer.concat([buf, c]); });
  stream.on('end', () => { ended = true; });
  res.on('close', () => { clearInterval(timer); stream.destroy(); });
}

const requestLog = []; // v1.0.4 seek proof: which ranges were fetched when
const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${port}`);
  const p = decodeURIComponent(u.pathname);
  const base = `http://127.0.0.1:${port}`;
  if (p.startsWith('/trackmedia/')) requestLog.push({ t: Date.now(), path: p, range: req.headers.range || '' });
  if (p === '/__requests') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify(requestLog));
  }
  // v1.0.4: throttled + range-tracked direct file (seek-ahead proof).
  if (p.startsWith('/trackmedia/')) return sendFile(req, res, path.join(mediaDir, path.basename(p)), { cors: true, throttleBps: 512 * 1024 });
  if (p.startsWith('/media/')) return sendFile(req, res, path.join(mediaDir, path.basename(p)), { cors: true });
  // v1.0.3: throttled media (320 KiB/s) — growing-file player-start proof.
  if (p.startsWith('/slowmedia/')) return sendFile(req, res, path.join(mediaDir, path.basename(p)), { cors: true, throttleBps: 320 * 1024 });
  // v1.0.2 regression: GDrive ddl shape — x-zip + attachment, CORS * but
  // Content-Range NOT exposed (direct chunk probe cannot read total).
  if (p.startsWith('/ddl/')) return sendFile(req, res, path.join(mediaDir, path.basename(p)), { cors: true, expose: false, disposition: 'attachment' });
  // Mock OLD (v1.0.1) Worker: resolve mis-returns the zip as type:'file'.
  if (p === '/mockproxy/resolve') {
    const target = u.searchParams.get('url') || '';
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'X-LinkStream-Token' });
    return res.end(JSON.stringify({
      type: 'file', url: target, filename: '12.Strong.2018.mkv.zip',
      contentType: 'application/x-zip', via: 'direct-sniff',
      attempts: [{ technique: 'direct-sniff', outcome: 'found', detail: 'HTTP 206 application/x-zip disposition attachment' }],
    }));
  }
  if (p === '/mockproxy/proxy') {
    const target = u.searchParams.get('url') || '';
    return sendFile(req, res, path.join(mediaDir, path.basename(new URL(target).pathname)), { cors: true, disposition: 'attachment' });
  }
  if (p.startsWith('/nocors/')) return sendFile(req, res, path.join(mediaDir, path.basename(p)), { cors: false });
  if (p.startsWith('/norange/')) return sendFile(req, res, path.join(mediaDir, path.basename(p)), { cors: true, range: false });
  if (p === '/page/jw') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*' });
    return res.end(`<html><head><title>Watch Movie 1080p</title></head><body><div id="player"></div><script>jwplayer("player").setup({file: "${base}/media/test-h264-eac3-ass.mkv", title:"Test"});</script></body></html>`);
  }
  if (p === '/page/base64') {
    const b64 = Buffer.from(`${base}/media/test-h264-aac.mp4`).toString('base64');
    res.writeHead(200, { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*' });
    return res.end(`<html><body><script>var _d="${b64}";var src=atob(_d);</script></body></html>`);
  }
  if (p === '/page/form') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*' });
    return res.end(`<html><body><form method="POST" action="/page/form-go"><input type="hidden" name="id" value="abc123"><input type="hidden" name="op" value="download2"><button>Download Now</button></form></body></html>`);
  }
  if (p === '/page/form-go') {
    let body = ''; req.on('data', c => body += c); req.on('end', () => {
      if (body.includes('id=abc123')) { res.writeHead(302, { Location: '/media/test-h264-aac.mp4' }); res.end(); }
      else { res.writeHead(403); res.end('bad form'); }
    });
    return;
  }
  if (p === '/page/captcha') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*' });
    return res.end(`<html><head><title>Just a moment...</title></head><body><div class="cf-turnstile"></div><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>Checking your browser</body></html>`);
  }
  if (p === '/fake.mp4') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*' });
    return res.end(`<html><body><h1>Wait 10 seconds</h1><p>Your download will start shortly</p></body></html>`);
  }
  // static site
  let file = path.join(root, p === '/' ? 'index.html' : p);
  if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
  sendFile(req, res, file, { cors: true });
});
server.listen(port, '127.0.0.1', () => console.log(`linkstream test server http://127.0.0.1:${port}/`));
