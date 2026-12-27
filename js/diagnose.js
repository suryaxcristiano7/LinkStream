// LinkStream diagnosis engine. Pure function, no dependencies, node-testable.
// Input: structured log events {stage, technique, host, status, headers,
// bodySnippet, error, message, url?, contentType?, rangeRequested?}.
// Output: ranked [{reason, confidence, evidence, nextAction}].

function redact(text) {
  return String(text ?? '')
    .replace(/([?&](?:token|key|auth|sign|signature|expires|expiry|hash|access_token|api_key|apikey|password|secret|session)=)[^&\s"'<>]+/gi, '$1REDACTED')
    .replace(/(Authorization:\s*Bearer\s+)[^\s]+/gi, '$1REDACTED')
    .replace(/(X-LinkStream-Token:\s*)[^\s]+/gi, '$1REDACTED');
}

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) return String(v);
  }
  return '';
}

function normalizeEvent(ev) {
  if (typeof ev === 'string') return { message: ev };
  if (!ev || typeof ev !== 'object') return {};
  let status = null;
  if (typeof ev.status === 'number') status = ev.status;
  else if (typeof ev.httpStatus === 'number') status = ev.httpStatus;
  else if (typeof ev.statusCode === 'number') status = ev.statusCode;
  else {
    const m = String(ev.detail || ev.message || ev.error || '').match(/\bHTTP\s*(\d{3})\b/i);
    if (m) status = Number(m[1]);
  }
  return { ...ev, status, level: typeof ev.status === 'string' ? ev.status.toLowerCase() : null, message: ev.message || ev.detail || '' };
}

function eventText(ev) {
  const headers = ev.headers && typeof ev.headers === 'object' && typeof ev.headers.get !== 'function'
    ? Object.entries(ev.headers).map(([k, v]) => `${k}: ${v}`).join('\n')
    : '';
  return [
    ev.stage, ev.technique, ev.host, ev.url, ev.message, ev.detail, ev.error, ev.kind, ev.codec,
    ev.bodySnippet, ev.contentType, headers,
    headerValue(ev.headers, 'content-type'),
    headerValue(ev.headers, 'cf-mitigated'),
    headerValue(ev.headers, 'server'),
    headerValue(ev.headers, 'accept-ranges'),
    headerValue(ev.headers, 'content-range'),
  ].filter(Boolean).join('\n');
}

function evidenceFor(ev, pattern) {
  const bits = [];
  if (ev.stage) bits.push(`stage=${ev.stage}`);
  if (ev.technique) bits.push(`technique=${ev.technique}`);
  if (ev.host) bits.push(`host=${ev.host}`);
  if (ev.status) bits.push(`HTTP ${ev.status}`);
  const ct = ev.contentType || headerValue(ev.headers, 'content-type');
  if (ct) bits.push(`content-type=${ct}`);
  const text = eventText(ev);
  const match = pattern ? text.match(pattern) : null;
  if (match) {
    const idx = Math.max(0, match.index - 40);
    bits.push(`"${redact(text.slice(idx, match.index + match[0].length + 60).replace(/\s+/g, ' '))}"`);
  } else if (ev.error || ev.message) {
    bits.push(`"${redact(String(ev.error || ev.message).slice(0, 160))}"`);
  }
  return bits.join(' · ');
}

const MEDIA_STAGE = /media|proxy|stream|playback|video|file|download|engine|range/i;
const MEDIA_URL = /\.(mp4|mkv|webm|mov|m4v|avi|m3u8|mpd)(?:[?#]|$)/i;

// Each rule: test(ev, text) -> confidence 0..1 or 0 for no match.
const RULES = [
  {
    reason: 'Pixeldrain cross-site embedding blocked (403 hotlink_detected)',
    pattern: /hotlink_detected/i,
    test: (ev, text) => (/hotlink_detected/i.test(text) ? 0.98 : 0),
    nextAction: 'Add the proxy URL + token in Settings if not set. Free Pixeldrain files block cross-site browser embedding (Sec-Fetch-Site: cross-site — always sent, cannot be removed); the viewer page plays because it is same-origin, no captcha involved. Route via the LinkStream proxy (server-side fetch, no Sec-Fetch headers); if the proxy also 403s, Cloudflare egress is ASN-flagged — use another mirror/ddl link.',
  },
  {
    reason: 'Pixeldrain file rate limit — captcha required (file_rate_limited_captcha_required)',
    pattern: /file_rate_limited_captcha_required/i,
    test: (ev, text) => (/file_rate_limited_captcha_required/i.test(text) ? 0.98 : 0),
    nextAction: 'This file has used its free transfer allowance. Retry via the LinkStream proxy (different IP) — if no proxy is set, add the proxy URL + token in Settings and retry — or open the viewer page and solve its captcha there, or wait for the limit to reset. LinkStream does not solve captchas.',
  },
  {
    reason: 'Pixeldrain per-IP daily limit — captcha required (ip_download_limited_captcha_required)',
    pattern: /ip_download_limited_captcha_required/i,
    test: (ev, text) => (/ip_download_limited_captcha_required/i.test(text) ? 0.98 : 0),
    nextAction: 'Your IP has used its free daily transfer allowance (6 GB/day). Retry via the LinkStream proxy (different IP) — if no proxy is set, add the proxy URL + token in Settings and retry — or open the viewer page and solve its captcha there, or wait for the daily limit to reset. LinkStream does not solve captchas.',
  },
  {
    reason: 'ZIP deflate stream interrupted (sequential inflate)',
    pattern: /zip inflate/i,
    test: (ev, text) => (/zip inflate (halted|ended early|fetch failed)/i.test(text) ? 0.93 : 0),
    nextAction: 'Deflate ZIP entries inflate sequentially on one connection — no parallel boost and no mid-stream resume. Retry the link (inflation restarts from byte 0), prefer a stored-zip or direct-file version if the host offers one, or hand off to VLC/MX.',
  },
  {
    reason: 'Cloudflare challenge wall',
    pattern: /cf-mitigated|just a moment|attention required|challenge-platform|cf-chl|checking your browser|cloudflare.*challenge/i,
    test: (ev, text) =>
      headerValue(ev.headers, 'cf-mitigated') ? 0.98
      : /just a moment|attention required|challenge-platform|cf-chl|checking your browser/i.test(text) ? 0.96
      : /cloudflare/i.test(text) && /challenge|captcha|verify you are human/i.test(text) ? 0.9
      : 0,
    nextAction: 'Open the original page in your browser and complete the Cloudflare check there, then paste the direct file link. LinkStream does not bypass Cloudflare challenges.',
  },
  {
    reason: 'CAPTCHA wall (reCAPTCHA/hCaptcha/Turnstile)',
    pattern: /g-recaptcha|recaptcha|h-captcha|hcaptcha|cf-turnstile|turnstile|i am not a robot|verify you are human/i,
    test: (ev, text) =>
      /g-recaptcha|h-captcha|cf-turnstile/i.test(text) ? 0.97
      : /recaptcha|hcaptcha|turnstile/i.test(text) ? 0.93
      : /captcha/i.test(text) ? 0.88
      : 0,
    nextAction: 'Solve the CAPTCHA on the original site manually, then copy the direct download/stream link it reveals. LinkStream does not solve CAPTCHAs.',
  },
  {
    reason: 'LinkStream Worker token is wrong or missing',
    pattern: /unauthorized|wrong.*token|missing or wrong|invalid token/i,
    test: (ev, text) =>
      (/worker|linkstream/i.test(`${ev.stage} ${ev.technique} ${ev.host}`) && (ev.status === 401 || ev.status === 403) && /unauthorized|wrong[^.]*token|invalid token|missing or wrong/i.test(text)) ? 0.96
      : /missing or wrong linkstream token/i.test(text) ? 0.97
      : 0,
    nextAction: 'Check the token in LinkStream Settings matches the Worker secret exactly (wrangler secret put LINKSTREAM_TOKEN), with no extra spaces.',
  },
  {
    reason: 'LinkStream Worker is misconfigured (LINKSTREAM_TOKEN secret not set)',
    pattern: /LINKSTREAM_TOKEN secret is not configured/i,
    test: (ev, text) => (/LINKSTREAM_TOKEN secret is not configured/i.test(text) ? 0.97 : 0),
    nextAction: 'Run `wrangler secret put LINKSTREAM_TOKEN` in the worker folder, redeploy, and put the same token in LinkStream Settings.',
  },
  {
    reason: 'LinkStream Worker unreachable',
    pattern: /worker unreachable|failed to fetch|networkerror/i,
    test: (ev, text) =>
      /worker unreachable/i.test(text) ? 0.94
      : (/worker|linkstream-proxy/i.test(`${ev.stage} ${ev.host} ${ev.url || ''}`) && /failed to fetch|network|timeout|unreachable/i.test(text)) ? 0.85
      : 0,
    nextAction: 'Check the Worker URL in Settings (https://linkstream-proxy.<account>.workers.dev), confirm it is deployed, and open <worker>/health in a browser — it should return {"ok":true}.',
  },
  {
    reason: 'Login required',
    pattern: /login required|sign in to|you must be logged in|please log ?in|authentication required/i,
    test: (ev, text) =>
      /login required|sign in to (download|continue|watch)|you must be logged in|please log ?in/i.test(text) ? 0.93
      : ev.status === 401 && /login|sign in|auth/i.test(text) ? 0.88
      : ev.status === 401 ? 0.72
      : 0,
    nextAction: 'Log in on the original site in your browser, start the download/stream there, and paste the direct link it uses. LinkStream does not bypass logins.',
  },
  {
    reason: 'Expired or IP-bound signed link (403)',
    pattern: /expired|token.*invalid|invalid.*token|signature|ip address|link has expired|access denied.*expir/i,
    test: (ev, text) =>
      (ev.status === 403 || /403/.test(text)) && /expired|link has expired|token (is )?invalid|invalid token|signature (does not match|invalid)|ip address (mismatch|changed|not allowed)/i.test(text) ? 0.95
      : /expired|signature/i.test(text) && MEDIA_STAGE.test(ev.stage || '') ? 0.8
      : 0,
    nextAction: 'Generate a fresh link from the original page and paste it immediately — signed URLs often expire in minutes and may be bound to the IP that created them, so resolve and play from the same network.',
  },
  {
    reason: 'HLS manifest blocked or missing',
    pattern: /manifest|playlist|m3u8/i,
    test: (ev, text) =>
      (/hls|manifest|playlist/i.test(`${ev.stage} ${ev.technique}`) || /\.m3u8/i.test(text)) &&
      [401, 403, 404, 410].includes(ev.status) &&
      !/segment/i.test(`${ev.stage} ${ev.technique}`) ? 0.92
      : 0,
    nextAction: 'Re-copy a fresh .m3u8 link from the source page (manifest URLs are often signed and short-lived) and make sure the Worker proxy is configured so the manifest is fetched with the right Referer.',
  },
  {
    reason: 'HLS segment blocked or missing',
    pattern: /segment|\.ts\b/i,
    test: (ev, text) =>
      /segment/i.test(`${ev.stage} ${ev.technique} ${text}`) && [401, 403, 404, 410].includes(ev.status) ? 0.92 : 0,
    nextAction: 'The playlist loaded but its segments are refused — usually an expired/IP-bound token or hotlink protection. Re-resolve the original page link so a fresh manifest and segments are fetched through the Worker.',
  },
  {
    reason: 'Hotlink/referer protection (403)',
    pattern: /hotlink|referer|forbidden/i,
    test: (ev, text) =>
      ev.status === 403 && /hotlink|referer|direct linking/i.test(text) ? 0.93
      : ev.status === 403 && MEDIA_STAGE.test(ev.stage || '') ? 0.78
      : ev.status === 403 ? 0.62
      : 0,
    nextAction: 'Retry via the LinkStream proxy (different IP, page as Referer) — if no proxy is set, add the proxy URL + token in Settings and retry. If it still 403s, the link is probably signed/IP-bound — generate a fresh one.',
  },
  {
    reason: 'File gone (404/410)',
    pattern: /not found|gone|no longer available|file (was )?deleted|removed/i,
    test: (ev, text) =>
      (ev.status === 404 || ev.status === 410) && /not found|gone|deleted|removed|no longer/i.test(text) ? 0.93
      : ev.status === 404 || ev.status === 410 ? 0.85
      : 0,
    nextAction: 'The file was deleted, moved, or the link was mistyped. Check the original page for a new link; there is nothing to recover from a 404/410.',
  },
  {
    reason: 'Rate limited (429)',
    pattern: /too many requests|rate limit|retry-after/i,
    test: (ev, text) =>
      ev.status === 429 ? 0.95 : /too many requests|rate limit/i.test(text) ? 0.85 : 0,
    nextAction: 'Wait a few minutes before retrying and avoid parallel downloads from that host. If the host offers a slower free route, use it.',
  },
  {
    reason: 'Upstream server error (5xx)',
    pattern: /internal server error|bad gateway|service unavailable|gateway timeout/i,
    test: (ev) => (ev.status >= 500 && ev.status <= 599 ? 0.88 : 0),
    nextAction: 'The host (or its CDN) is failing, not your link. Retry later; if only the Worker returns 502, check the Worker logs with `wrangler tail`.',
  },
  {
    reason: 'HTML interstitial instead of media',
    pattern: /text\/html|<!doctype html|<html/i,
    test: (ev, text) => {
      const ct = (ev.contentType || headerValue(ev.headers, 'content-type')).toLowerCase();
      const mediaContext = MEDIA_STAGE.test(ev.stage || '') || MEDIA_URL.test(ev.url || '') || MEDIA_URL.test(text);
      if (mediaContext && (ct.includes('text/html') || /<!doctype html|<html[\s>]/i.test(ev.bodySnippet || ''))) return 0.94;
      return 0;
    },
    nextAction: 'That URL returns a web page (download/wait/ad page), not the file. Paste the page link into LinkStream to resolve it, or copy the final direct file link from the page.',
  },
  {
    reason: 'Range not satisfiable (416) — file size changed',
    pattern: /416|range not satisfiable/i,
    test: (ev, text) => (ev.status === 416 || /range-not-satisfiable|range not satisfiable/i.test(text) ? 0.93 : 0),
    nextAction: 'The file size changed since probing (or the link now points elsewhere). Re-resolve and re-probe the link, then restart the download.',
  },
  {
    reason: 'Range requests unsupported (200 instead of 206)',
    pattern: /range|206|accept-ranges/i,
    test: (ev, text) => {
      const acceptRanges = headerValue(ev.headers, 'accept-ranges').toLowerCase();
      if (ev.rangeRequested && ev.status === 200) return 0.94;
      if (/range[- ](not supported|unsupported|ignored)|expected 206|got 200.*range|200 \(range ignored\)/i.test(text)) return 0.93;
      if (acceptRanges === 'none' && MEDIA_STAGE.test(ev.stage || '')) return 0.85;
      return 0;
    },
    nextAction: 'Seeking/parallel chunks will not work with this host. Use single-stream sequential playback, download the file fully first, or hand off to VLC/MX Player.',
  },
  {
    reason: 'CORS block (no proxy configured)',
    pattern: /cors|access-control-allow-origin|cross-origin/i,
    test: (ev, text) =>
      /cors blocked/i.test(text) ? 0.96
      : /access-control-allow-origin|cors|cross-origin/i.test(text) ? 0.92
      : /failed to fetch/i.test(text) && /resolve|fetch|page/i.test(ev.stage || '') ? 0.66
      : 0,
    nextAction: 'Configure the LinkStream Worker proxy in Settings so pages and media are fetched server-side with CORS headers, or paste a direct file/stream link.',
  },
  {
    reason: 'Mixed content blocked (http media on https page)',
    pattern: /mixed content/i,
    test: (ev, text) =>
      /mixed content/i.test(text) ? 0.96
      : (/^https:/i.test(ev.pageUrl || '') && /^http:/i.test(ev.url || '')) ? 0.85
      : 0,
    nextAction: 'Route the http:// link through the Worker proxy (which serves it over https), or use the https:// version of the link if the host supports it.',
  },
  {
    reason: 'DNS or TLS failure',
    pattern: /enotfound|err_name_not_resolved|dns|certificate|tls|ssl|err_cert/i,
    test: (ev, text) =>
      /enotfound|err_name_not_resolved|name_not_resolved|dns (lookup|resolution)/i.test(text) ? 0.93
      : /certificate|err_cert|tls handshake|ssl.*(error|handshake)/i.test(text) ? 0.92
      : 0,
    nextAction: 'Check the hostname is spelled correctly and the site is up. For TLS errors the host certificate may be expired or the network is intercepting traffic — try another network.',
  },
  {
    reason: 'Device offline / network disconnected',
    pattern: /offline|internet_disconnected|network.*disconnected|no internet/i,
    test: (ev, text) =>
      /err_internet_disconnected|navigator.*offline|device offline|no internet/i.test(text) ? 0.94
      : ev.online === false ? 0.9
      : 0,
    nextAction: 'Reconnect to Wi-Fi/mobile data and retry. If you are on mobile data, check the carrier is not blocking the host or port.',
  },
  {
    reason: 'OPFS/storage quota exceeded',
    pattern: /quotaexceeded|quota|opfs|storage.*full|no space/i,
    test: (ev, text) =>
      /quotaexceedederror|quota exceeded/i.test(text) ? 0.96
      : /opfs/i.test(text) && /quota|full|space/i.test(text) ? 0.9
      : 0,
    nextAction: 'Free space: delete cached/downloaded files in LinkStream or clear site storage, then retry. Large files need roughly their own size free in browser storage.',
  },
  {
    reason: 'HEVC Main10 not decodable via WebCodecs on this device',
    pattern: /hevc|h\.?265|main10|hev1\.2\.4|hvc1\.2\.4/i,
    test: (ev, text) =>
      /hev1\.2\.4|hvc1\.2\.4/i.test(text) && /webcodecs|videodecoder|not supported|unsupported|isconfigsupported|cannot decode/i.test(text) ? 0.96
      : /hevc|h\.?265/i.test(text) && /main ?10|10-?bit/i.test(text) && /webcodecs|videodecoder|not supported|unsupported|isconfigsupported/i.test(text) ? 0.95
      : /hevc|h\.?265|hev1\./i.test(text) && /unsupported|not supported|no decoder|cannot decode/i.test(text) ? 0.86
      : 0,
    nextAction: 'This device/browser cannot hardware-decode HEVC Main10 in WebCodecs. Use an H.264/AV1 version of the file, or hand off to MX Player/VLC which use the phone decoder directly.',
  },
  {
    reason: 'AC3/EAC3/DTS audio has no decoder here',
    pattern: /ac-?3|eac-?3|dts|dolby digital/i,
    test: (ev, text) =>
      /\b(ac-?3|eac-?3|dts)\b/i.test(text) && /no decoder|unsupported|not supported|decode/i.test(text) ? 0.94
      : /\b(ac-?3|eac-?3|dts)\b/i.test(text) && /audio/i.test(`${ev.stage} ${text}`) ? 0.78
      : 0,
    nextAction: 'Pick another audio track if the file has AAC/Opus, or hand off to MX Player/VLC. Browsers ship no AC3/EAC3/DTS decoder; LinkStream needs its WASM audio path for these.',
  },
  {
    reason: 'Missing moov/index or truncated file',
    pattern: /moov|truncated|unexpected eof|index missing|invalid.*box|demux.*(eof|truncat)/i,
    test: (ev, text) =>
      /moov/i.test(text) && /missing|not found|no moov/i.test(text) ? 0.95
      : /truncated|unexpected eof|file too small|index missing/i.test(text) ? 0.9
      : 0,
    nextAction: 'The download is incomplete or the MP4 index (moov) is at the end and was not fetched. Let the chunk engine finish downloading, or re-download the file fully before playing.',
  },
  {
    reason: 'Unsupported container/codec for browser playback',
    pattern: /unsupported (container|codec|format)|format not supported|demuxer_error|matroska|mkv/i,
    test: (ev, text) =>
      /unsupported (container|codec|format)|format not supported|demuxer_error/i.test(text) ? 0.9
      : /\.mkv/i.test(text) && /mse|mediasource|not supported/i.test(text) ? 0.84
      : 0,
    nextAction: 'Use LinkStream\'s demuxer/WebCodecs path instead of plain MSE, pick an MP4/WebM version, or hand off to MX Player/VLC.',
  },
  {
    reason: 'WebCodecs decode error',
    pattern: /videodecoder|webcodecs|encodingerror|decode error/i,
    test: (ev, text) =>
      /videodecoder/i.test(text) && /error|failed|encodingerror/i.test(text) ? 0.92
      : /webcodecs/i.test(text) && /decode.*(error|fail)/i.test(text) ? 0.9
      : 0,
    nextAction: 'The hardware decoder rejected the stream (profile/level or corrupt frames). Try a lower resolution/quality version, or hand off to MX Player/VLC.',
  },
  {
    reason: 'MediaError from the player element',
    pattern: /mediaerror|media_err/i,
    test: (ev, text) => {
      const m = text.match(/media_?error[^0-9]*code[^0-9]*([1-4])|media_err_(aborted|network|decode|src_not_supported)/i);
      if (m) return 0.9;
      return /mediaerror/i.test(text) ? 0.8 : 0;
    },
    nextAction: 'MediaError codes: 1=aborted, 2=network (check proxy/link), 3=decode (codec problem), 4=src not supported (container/codec). Match the code to the fix, or hand off to MX Player/VLC.',
  },
  {
    reason: 'Subtitle parse failure',
    pattern: /subtitle|caption|\.srt|\.vtt|\.ass/i,
    test: (ev, text) =>
      /subtitle|caption/i.test(`${ev.stage} ${text}`) && /parse|invalid|failed|malformed/i.test(text) ? 0.92 : 0,
    nextAction: 'The subtitle file is malformed or in an unsupported encoding/format. Try another subtitle track, or convert it to UTF-8 WebVTT/SRT.',
  },
];

export function diagnose(events) {
  const list = (Array.isArray(events) ? events : [events])
    .filter(Boolean)
    .map(normalizeEvent)
    // Negated findings ("no captcha/login wall markers", "[none] ...") are
    // evidence a wall is absent, not present.
    .filter((ev) => !/^\[none\]/i.test(String(ev.detail || ev.message || '').trim()))
    .filter((ev) => !/no [^.]*wall markers|no captcha/i.test(String(ev.detail || ev.message || '')))
    // INFO/OK log lines mention codec names etc. but are not failures;
    // only let them count when they carry an HTTP error or a body snippet.
    .filter((ev) => !(['info', 'ok', 'found', 'none'].includes(ev.level) && !(ev.status >= 400) && !ev.bodySnippet));
  const byReason = new Map();
  for (const ev of list) {
    const text = eventText(ev);
    for (const rule of RULES) {
      let confidence = 0;
      try { confidence = rule.test(ev, text) || 0; } catch { confidence = 0; }
      if (!confidence) continue;
      const existing = byReason.get(rule.reason);
      const evidence = evidenceFor(ev, rule.pattern);
      if (!existing || confidence > existing.confidence) {
        byReason.set(rule.reason, {
          reason: rule.reason,
          confidence: Math.min(0.99, confidence + (existing ? 0.02 : 0)),
          evidence: existing && existing.evidence !== evidence
            ? `${existing.evidence} | ${evidence}`
            : evidence,
          nextAction: rule.nextAction,
        });
      } else if (existing && !existing.evidence.includes(evidence)) {
        existing.confidence = Math.min(0.99, existing.confidence + 0.02);
        existing.evidence = `${existing.evidence} | ${evidence}`;
      }
    }
  }
  const ranked = [...byReason.values()].sort((a, b) => b.confidence - a.confidence);
  if (ranked.length) return ranked;
  const summary = list
    .map((ev) => evidenceFor(ev, null))
    .filter(Boolean)
    .join(' | ')
    .slice(0, 400);
  return [{
    reason: 'Unknown failure',
    confidence: 0.2,
    evidence: summary || 'no diagnostic events supplied',
    nextAction: 'Retry once and capture the full log (stage, status, content-type, first bytes of the response). Check the link in a browser tab to see what the host actually returns.',
  }];
}

export default diagnose;
