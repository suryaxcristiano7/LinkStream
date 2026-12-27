// LinkStream frontend resolver. Browser ESM, no dependencies.
// Mirrors the Worker's extractor registry for the no-proxy path; when a
// proxyBase is configured the Worker runs the same ladder server-side and
// this module logs every attempt it reports. No captcha/login/premium/DRM
// bypass: walls are detected and reported with descriptive errors.

import {
  parseLocalHeader, parseCentralDirectory, chooseMediaEntry,
  isZipContentType, looksLikeZipUrl, isMediaFilename,
} from './zip.js';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; TECNO POVA 6 Pro 5G) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const HTML_LIMIT = 2 * 1024 * 1024;
const MANIFEST_LIMIT = 5 * 1024 * 1024;
const MEDIA_EXTS = new Set([
  'mp4', 'mkv', 'webm', 'mov', 'm4v', 'avi', 'mpg', 'mpeg', 'wmv', 'flv',
  '3gp', 'ts', 'mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav', 'flac',
]);
const SUBTITLE_EXTS = new Set(['srt', 'vtt', 'ass', 'ssa', 'sbv']);
const TOKEN_PARAMS = /^(token|key|auth|sign|signature|expires|expiry|hash|access_token|api_key|apikey|password|secret|session|cookie)$/i;

export function mediaKind(url) {
  try {
    const ext = new URL(String(url)).pathname.split('.').pop().toLowerCase();
    if (ext === 'm3u8') return 'hls';
    if (ext === 'mpd') return 'dash';
    if (MEDIA_EXTS.has(ext)) return 'file';
    return null;
  } catch {
    const m = String(url).match(/\.(m3u8|mpd|mp4|mkv|webm|mov|m4v|avi|mpg|mpeg|wmv|flv|3gp|ts|mp3|m4a|aac|ogg|opus|wav|flac)(?:[?#]|$)/i);
    if (!m) return null;
    const ext = m[1].toLowerCase();
    return ext === 'm3u8' ? 'hls' : ext === 'mpd' ? 'dash' : 'file';
  }
}

export function redactUrl(value) {
  const text = String(value ?? '');
  try {
    const u = new URL(text);
    for (const k of [...u.searchParams.keys()]) {
      if (TOKEN_PARAMS.test(k)) u.searchParams.set(k, 'REDACTED');
    }
    if (u.username) u.username = 'REDACTED';
    if (u.password) u.password = 'REDACTED';
    return u.toString();
  } catch {
    return text.replace(/([?&](?:token|key|auth|sign|signature|expires|hash|access_token|api_key)=)[^&\s"'<>]+/gi, '$1REDACTED');
  }
}

export function redactText(text) {
  return String(text ?? '')
    .replace(/([?&](?:token|key|auth|sign|signature|expires|expiry|hash|access_token|api_key|apikey|password|secret|session)=)[^&\s"'<>]+/gi, '$1REDACTED')
    .replace(/(Authorization:\s*Bearer\s+)[^\s]+/gi, '$1REDACTED')
    .replace(/(X-LinkStream-Token:\s*)[^\s]+/gi, '$1REDACTED');
}

// ---------------------------------------------------------------- SSRF guard
function ipv4Parts(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

function isBlockedIpv4(parts) {
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // 0/8, private, loopback
  if (a === 169 && b === 254) return true; // link-local incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT shared space
  if (a === 192 && b === 0) return true; // 192.0.0/24 + TEST-NET-1 192.0.2/24
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return true; // benchmarking, TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

export function isBlockedHost(hostname) {
  let host = String(hostname ?? '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === 'metadata.google.internal') return true;

  // Numeric IPv4 spellings URL parsers may or may not normalise.
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    const n = /^0x/i.test(host) ? parseInt(host, 16) : Number(host);
    if (Number.isFinite(n) && n >= 0 && n <= 0xffffffff) {
      return isBlockedIpv4([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
    }
    return true;
  }

  const v4 = ipv4Parts(host);
  if (v4) return isBlockedIpv4(v4);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true; // malformed dotted quad

  if (host.includes(':')) {
    // IPv6 literal.
    if (host === '::1' || host === '::') return true;
    const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) {
      const p = ipv4Parts(mapped[1]);
      return p ? isBlockedIpv4(p) : true;
    }
    const first = host.split(':')[0];
    const firstVal = first ? parseInt(first, 16) : 0;
    if ((firstVal & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((firstVal & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((firstVal & 0xff00) === 0xff00) return true; // multicast
    if (host.startsWith('2001:db8:') || host === '2001:db8::') return true; // documentation
    if (host.startsWith('::ffff:')) return true; // other mapped forms: be safe
    return false;
  }
  return false;
}

function validateTargetUrl(raw) {
  let u;
  try {
    u = new URL(String(raw ?? ''));
  } catch {
    throw new Error(`Invalid URL: ${redactText(String(raw ?? '')).slice(0, 200)}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Only http/https URLs are allowed (got ${u.protocol})`);
  }
  if (u.username || u.password) throw new Error('URLs with embedded credentials are not allowed');
  // Frontend: LAN/localhost targets allowed (user's own browser/network).
  return u;
}

// ------------------------------------------------------------ URL cleaning
function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function cleanRawUrl(raw) {
  let s = decodeEntities(String(raw ?? '').trim());
  s = s.replace(/^["'`([{<\s]+/, '').replace(/["'`)\]}>,\s;]+$/, '');
  s = s.replace(/\\\//g, '/');
  s = s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  s = s.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  if (/https?%3a%2f%2f/i.test(s)) {
    try { s = decodeURIComponent(s); } catch { /* keep original */ }
  }
  return s.trim();
}

function resolveUrl(raw, baseUrl) {
  const cleaned = cleanRawUrl(raw);
  if (!cleaned || /^(data|blob|javascript|about):/i.test(cleaned)) return null;
  try {
    const u = baseUrl ? new URL(cleaned, baseUrl) : new URL(cleaned);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    // NOTE: no private-host block here — this runs in the user's browser and
    // LAN/localhost media (NAS, home server) is a legitimate source. The
    // Worker keeps its SSRF guard for server-side fetching.
    return u.toString();
  } catch {
    return null;
  }
}

function qualityOf(text) {
  const t = String(text ?? '');
  if (/\b(2160p?|4k|uhd)\b/i.test(t)) return '2160';
  if (/\b1080p?\b/i.test(t)) return '1080';
  if (/\b720p?\b/i.test(t)) return '720';
  if (/\b480p?\b/i.test(t)) return '480';
  if (/\b360p?\b/i.test(t)) return '360';
  return null;
}

function addCandidate(map, raw, baseUrl, score, technique, label = '') {
  const url = resolveUrl(raw, baseUrl);
  if (!url) return null;
  const quality = qualityOf(`${url} ${label}`);
  const bonus = quality === '2160' ? 6 : quality === '1080' ? 5 : quality === '720' ? 3 : quality === '480' ? 1 : 0;
  const finalScore = score + bonus;
  const existing = map.get(url);
  if (existing) {
    if (finalScore > existing.score) {
      existing.score = finalScore;
      existing.technique = technique;
    }
    if (!existing.techniques.includes(technique)) existing.techniques.push(technique);
    if (quality && !existing.quality) existing.quality = quality;
    if (label && !existing.label) existing.label = label.slice(0, 120);
    return existing;
  }
  const candidate = {
    url,
    kind: mediaKind(url) || 'file',
    score: finalScore,
    technique,
    techniques: [technique],
    ...(quality ? { quality } : {}),
    ...(label ? { label: String(label).slice(0, 120) } : {}),
  };
  map.set(url, candidate);
  return candidate;
}

function addSubtitle(map, raw, baseUrl, label = '', lang = '') {
  const url = resolveUrl(raw, baseUrl);
  if (!url) return;
  const ext = new URL(url).pathname.split('.').pop().toLowerCase();
  if (!SUBTITLE_EXTS.has(ext) && !/caption|subtitle/i.test(label)) return;
  if (!map.has(url)) {
    map.set(url, { url, kind: ext, ...(label ? { label: String(label).slice(0, 120) } : {}), ...(lang ? { lang } : {}) });
  }
}

function parseAttrs(tagInner) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`>]+))/g;
  let m;
  while ((m = re.exec(tagInner)) !== null) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function stripTags(html) {
  return decodeEntities(String(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// ------------------------------------------------------------- known hosts
export function knownHostTransform(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl)); } catch { return null; }
  const host = u.hostname.toLowerCase();

  if (host === 'drive.google.com' || host === 'docs.google.com') {
    const id =
      u.pathname.match(/\/file\/d\/([^/]+)/)?.[1] ||
      u.pathname.match(/\/d\/([^/]+)/)?.[1] ||
      u.searchParams.get('id');
    const already = u.pathname.includes('/uc') && u.searchParams.get('export') === 'download';
    if (id && !already) {
      return {
        url: `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`,
        technique: 'known-drive',
        detail: 'Google Drive file id rewritten to uc?export=download',
      };
    }
    return null;
  }
  if (host === 'dropbox.com' || host.endsWith('.dropbox.com')) {
    if (u.searchParams.get('dl') !== '1') {
      const v = new URL(u.toString());
      v.searchParams.set('dl', '1');
      v.searchParams.delete('raw');
      return { url: v.toString(), technique: 'known-dropbox', detail: 'Dropbox dl parameter set to 1' };
    }
    return null;
  }
  if (host === 'pixeldrain.com' || host.endsWith('.pixeldrain.com') || host === 'pixeldrain.dev' || host.endsWith('.pixeldrain.dev')) {
    // Viewer /u/{id}, direct /api/file/{id} (what users paste after copying a
    // download link), and /file/{id} all name the same file. /api/file/{id}/info
    // and /file/{id}/thumbnail etc. are metadata, not the file — excluded by
    // anchoring the id to end-of-path.
    const m = u.pathname.match(/^\/(u|api\/file|file)\/([A-Za-z0-9]+)\/?$/);
    if (m) {
      const id = m[2];
      return {
        url: `https://${u.hostname}/api/file/${encodeURIComponent(id)}`,
        technique: 'known-pixeldrain',
        detail: m[1] === 'u'
          ? 'Pixeldrain /u/ page rewritten to /api/file/'
          : `Pixeldrain /${m[1]}/ direct link recognised as known file candidate`,
        pixeldrainId: id,
        infoUrl: `https://${u.hostname}/api/file/${encodeURIComponent(id)}/info`,
        viewerUrl: `https://${u.hostname}/u/${encodeURIComponent(id)}`,
      };
    }
    return null;
  }
  if (host === 'gofile.io' || host.endsWith('.gofile.io')) {
    const code = u.pathname.match(/^\/d\/([A-Za-z0-9]+)/)?.[1];
    if (code) {
      return {
        url: null,
        technique: 'known-gofile',
        detail: 'GoFile has no public direct-file URL pattern; its contents API will be tried once and any login/token wall reported',
        apiUrl: `https://api.gofile.io/contents/${encodeURIComponent(code)}`,
      };
    }
    return null;
  }
  if (host === 'mediafire.com' || host.endsWith('.mediafire.com')) {
    return {
      url: null,
      technique: 'known-mediafire',
      detail: 'MediaFire: looking for the public download button on the page',
    };
  }
  return null;
}

// ------------------------------------------------------- HTTP error bodies
// A 4xx with a JSON/text body is an API error, not a web page: it must be
// captured into the log and diagnosed specifically (Pixeldrain error codes),
// never fed to the HTML extractor ladder where generic wall regexes misfire
// (e.g. hotlink JSON mentioning "premium" -> bogus premium-required wall).
export function isJsonErrorBody(contentType = '', body = '') {
  const ct = String(contentType || '').toLowerCase();
  if (/json/.test(ct)) return true;
  const text = String(body || '').trim();
  if (!text.startsWith('{') && !text.startsWith('[')) return false;
  try { JSON.parse(text); return true; } catch { return false; }
}

export function bodySnippetOf(body, limit = 300) {
  return redactText(String(body ?? '').replace(/\s+/g, ' ').trim()).slice(0, limit);
}

/**
 * Specific, actionable description of an HTTP error response.
 * Returns {code, reason, nextAction} — code is the host's machine error
 * code when one is recognised (Pixeldrain), else null.
 */
export function describeHttpError({ status = 0, contentType = '', body = '', url = '', proxyConfigured = false } = {}) {
  const text = String(body || '');
  const snippet = bodySnippetOf(text);
  const proxyHint = proxyConfigured
    ? 'Retry via the LinkStream proxy (different IP) — if the proxy route also fails, open the viewer page and solve any captcha there, or wait for the limit to reset.'
    : 'No proxy is configured: add your proxy URL + token in Settings and retry (the proxy fetches from a different IP, which clears per-IP limits), or open the viewer page and solve any captcha there / wait for the limit to reset.';
  if (/hotlink_detected/i.test(text)) {
    return {
      code: 'hotlink_detected',
      // Proven by header bisection (2026-12-28): the trigger is
      // Sec-Fetch-Site: cross-site, which browsers always send on
      // cross-origin fetch/<video> and cannot be removed (forbidden
      // header). Viewer page is same-origin, so it plays there; no
      // captcha is involved. Server-side fetch sends no Sec-Fetch-*.
      reason: `Pixeldrain cross-site embedding blocked (HTTP ${status} hotlink_detected): free Pixeldrain files refuse cross-site browser requests (Sec-Fetch-Site: cross-site, which the browser always sends from this site and cannot be removed). The Pixeldrain viewer page itself is same-origin, so it plays there — no captcha involved. Body: ${snippet}`,
      nextAction: (proxyConfigured ? '' : 'Add your proxy URL + token in Settings and retry. ') + 'Route through the LinkStream proxy: the Worker fetches server-side with no Sec-Fetch/Origin/Referer headers. If the proxy route also returns hotlink_detected, Cloudflare egress is ASN/IP-flagged by Pixeldrain — then use another mirror/ddl link for this file (a non-Cloudflare server fetch, e.g. the planned Oracle VPS, passes). Do not retry direct: browser cross-site playback of free Pixeldrain files is blocked by design.',
    };
  }
  if (/file_rate_limited_captcha_required/i.test(text)) {
    return {
      code: 'file_rate_limited_captcha_required',
      reason: `Pixeldrain file rate limit (HTTP ${status} file_rate_limited_captcha_required): this file has used its free transfer allowance, so Pixeldrain demands a captcha before more free downloads. Body: ${snippet}`,
      nextAction: proxyHint,
    };
  }
  if (/ip_download_limited_captcha_required/i.test(text)) {
    return {
      code: 'ip_download_limited_captcha_required',
      reason: `Pixeldrain per-IP daily limit (HTTP ${status} ip_download_limited_captcha_required): your IP has used its free daily transfer allowance (6 GB/day), so Pixeldrain demands a captcha. Body: ${snippet}`,
      nextAction: proxyHint,
    };
  }
  const generic = {
    401: 'authentication required — the host wants a login/session for this link',
    403: 'forbidden — hotlink/referer protection, an expired or IP-bound signed link, or a rate limit',
    404: 'not found — the file was deleted/moved or the link is mistyped',
    410: 'gone — the file was deleted',
    429: 'rate limited — too many requests from this IP',
  }[status];
  return {
    code: null,
    reason: `HTTP ${status}${contentType ? ` ${contentType}` : ''} from ${redactUrl(url)}${generic ? `: ${generic}` : ''}.${snippet ? ` Body: ${snippet}` : ''}`,
    nextAction: [401, 403, 429].includes(status)
      ? proxyHint
      : 'Check the link on the original page for a fresh URL.',
  };
}

// ------------------------------------------------------------------- walls
export function detectWalls(html = '', status = 0, headers = {}) {
  const text = String(html ?? '');
  const lower = text.toLowerCase();
  const headerText = Object.entries(headers || {})
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n')
    .toLowerCase();
  const walls = [];
  const add = (type, detail) => {
    if (!walls.some((w) => w.type === type)) walls.push({ type, detail });
  };
  // JSON API error bodies (e.g. Pixeldrain hotlink/rate-limit responses that
  // mention "premium"/"captcha" in prose) are not HTML walls — the specific
  // error code is diagnosed from the body snippet instead. Only a real
  // Cloudflare mitigation header still counts.
  if (isJsonErrorBody('', text)) {
    if (headerText.includes('cf-mitigated')) {
      add('cloudflare-challenge', 'Cloudflare challenge page detected; not bypassed');
    }
    return walls;
  }
  if (
    headerText.includes('cf-mitigated') ||
    lower.includes('just a moment') ||
    lower.includes('attention required') ||
    lower.includes('challenge-platform') ||
    lower.includes('cf-chl') ||
    lower.includes('checking your browser')
  ) add('cloudflare-challenge', 'Cloudflare challenge page detected; not bypassed');
  if (lower.includes('g-recaptcha') || lower.includes('recaptcha')) add('recaptcha', 'reCAPTCHA detected; not bypassed');
  if (lower.includes('h-captcha') || lower.includes('hcaptcha')) add('hcaptcha', 'hCaptcha detected; not bypassed');
  if (lower.includes('cf-turnstile') || lower.includes('turnstile')) add('turnstile', 'Cloudflare Turnstile detected; not bypassed');
  if (
    /login required|sign in to (download|continue|watch)|you must be logged in|please log ?in/.test(lower) ||
    (status === 401 && /login|sign in|auth/.test(lower))
  ) add('login-required', 'Page requires login; not bypassed');
  if (/premium (only|required|account)|upgrade to (premium|download)|paid members only/.test(lower)) {
    add('premium-required', 'Download appears premium-gated; not bypassed');
  }
  if (/widevine|playready|fairplay|license server|drm[- ]protected/.test(lower)) {
    add('drm', 'DRM markers detected; protected streams are not extracted');
  }
  return walls;
}

// ------------------------------------------------------------ packed JS
export function unpackPackedJs(text) {
  const results = [];
  const re =
    /eval\s*\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*d\s*\)\s*\{[\s\S]*?\}\s*\(\s*(['"])((?:\\.|(?!\1)[\s\S])*)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])((?:\\.|(?!\5)[\s\S])*)\5\.split\(\s*(['"])\|\7\s*\)/g;
  let m;
  while ((m = re.exec(String(text))) !== null) {
    try {
      const payload = m[2].replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      const radix = Number(m[3]);
      const count = Number(m[4]);
      const words = m[6].split('|');
      const encode = (c) => {
        const prefix = c < radix ? '' : encode(Math.floor(c / radix));
        const rem = c % radix;
        return prefix + (rem > 35 ? String.fromCharCode(rem + 29) : rem.toString(36));
      };
      const dict = {};
      for (let i = 0; i < count; i++) {
        dict[encode(i)] = words[i] || encode(i);
      }
      results.push(payload.replace(/\b\w+\b/g, (word) => dict[word] ?? word));
    } catch {
      // Malformed packed block: skip, caller records the attempt outcome.
    }
  }
  return results;
}

function decodeBase64Text(blob) {
  try {
    let s = String(blob).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const binary = atob(s);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    const printable = [...text].filter((ch) => ch >= ' ' || '\n\r\t'.includes(ch)).length;
    if (!text || printable / text.length < 0.9) return null;
    return text;
  } catch {
    return null;
  }
}

function decodeHexText(hex) {
  try {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    const printable = [...text].filter((ch) => ch >= ' ' || '\n\r\t'.includes(ch)).length;
    if (!text || printable / text.length < 0.9) return null;
    return text;
  } catch {
    return null;
  }
}

function recursiveJsonSearch(value, baseUrl, candMap, subMap, technique, depth = 0, keyHint = '') {
  if (depth > 8 || value == null) return 0;
  let found = 0;
  if (typeof value === 'string') {
    const isMediaKey = /^(file|url|src|link|download|stream|contenturl|embedurl|source|video|href)$/i.test(keyHint);
    const isSubKey = /caption|subtitle/i.test(keyHint);
    if (isSubKey) {
      const before = subMap.size;
      addSubtitle(subMap, value, baseUrl, keyHint);
      return subMap.size > before ? 1 : 0;
    }
    if (mediaKind(cleanRawUrl(value)) || (isMediaKey && /^(https?:)?\/\//i.test(cleanRawUrl(value))) || (isMediaKey && cleanRawUrl(value).startsWith('/'))) {
      if (addCandidate(candMap, value, baseUrl, isMediaKey ? 86 : 74, technique, keyHint)) found++;
    }
    return found;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 200)) found += recursiveJsonSearch(item, baseUrl, candMap, subMap, technique, depth + 1, keyHint);
    return found;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value).slice(0, 300)) {
      found += recursiveJsonSearch(v, baseUrl, candMap, subMap, technique, depth + 1, k);
    }
  }
  return found;
}

export function extractForms(html, baseUrl) {
  const forms = [];
  const re = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let m;
  while ((m = re.exec(String(html))) !== null) {
    const attrs = parseAttrs(m[1]);
    const inner = m[2];
    const fields = {};
    let hasPassword = false;
    const inputRe = /<input\b([^>]*)>/gi;
    let im;
    while ((im = inputRe.exec(inner)) !== null) {
      const ia = parseAttrs(im[1]);
      const type = (ia.type || 'text').toLowerCase();
      if (type === 'password') hasPassword = true;
      if (ia.name && (type === 'hidden' || type === 'submit')) fields[ia.name] = ia.value ?? '';
    }
    const action = resolveUrl(attrs.action || baseUrl, baseUrl) || baseUrl;
    const text = stripTags(inner).slice(0, 200);
    let score = 0;
    if (/download|free|get (link|file)|continue|proceed/i.test(`${action} ${text}`)) score += 50;
    if (Object.keys(fields).length) score += 20;
    if ((attrs.method || 'get').toLowerCase() === 'post') score += 10;
    if (hasPassword) score -= 100;
    if (/search|login|sign.?in|register/i.test(`${action} ${text}`)) score -= 60;
    forms.push({
      action,
      method: (attrs.method || 'get').toUpperCase(),
      fields,
      hiddenFields: fields,
      score,
      hasPassword,
      ...(text ? { text } : {}),
    });
  }
  return forms.sort((a, b) => b.score - a.score);
}

// --------------------------------------------------------- extractor ladder
export function extractAll(html = '', baseUrl = '', depth = 0) {
  const rawHtml = String(html ?? '');
  const unescaped = rawHtml
    .replace(/\\\//g, '/')
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/gi, '&');
  const candMap = new Map();
  const subMap = new Map();
  const attempts = [];
  const iframes = [];
  const apiEndpoints = [];
  const buttons = [];
  let metaRefresh = null;
  let countdown = null;

  const attempt = (technique, outcome, detail) =>
    attempts.push({ technique, outcome, detail: redactText(detail) });
  const run = (technique, fn) => {
    const before = candMap.size;
    try {
      const result = fn();
      const detail = typeof result === 'object' && result !== null ? result.detail : result;
      const found = typeof result === 'object' && result !== null ? result.found : undefined;
      const added = candMap.size - before;
      attempt(technique, added > 0 || found ? 'found' : 'none', detail || `${added} candidate(s)`);
      return added;
    } catch (err) {
      attempt(technique, 'error', `${technique} failed: ${err?.message || err}`);
      return 0;
    }
  };
  const merge = (sub, prefix) => {
    let added = 0;
    for (const c of sub.candidates) {
      if (addCandidate(candMap, c.url, baseUrl, c.score, `${prefix}>${c.technique}`, c.label || '')) added++;
    }
    for (const s of sub.subtitles) addSubtitle(subMap, s.url, baseUrl, s.label || '', s.lang || '');
    return added;
  };

  // Known-host pattern for the page URL itself.
  run('known-host', () => {
    const known = baseUrl ? knownHostTransform(baseUrl) : null;
    if (!known) return 'no known-host pattern for page URL';
    if (known.url) addCandidate(candMap, known.url, baseUrl, 95, known.technique, known.detail);
    if (known.apiUrl && !apiEndpoints.includes(known.apiUrl)) apiEndpoints.push(known.apiUrl);
    return known.detail;
  });

  run('html-video-source', () => {
    let n = 0;
    for (const m of rawHtml.matchAll(/<(video|source|audio)\b([^>]*)>/gi)) {
      const attrs = parseAttrs(m[2]);
      const src = attrs.src || attrs['data-src'];
      if (src && addCandidate(candMap, src, baseUrl, 90, 'html-video-source')) n++;
    }
    for (const m of rawHtml.matchAll(/<track\b([^>]*)>/gi)) {
      const attrs = parseAttrs(m[1]);
      if (attrs.src) addSubtitle(subMap, attrs.src, baseUrl, attrs.label || attrs.kind || 'subtitles', attrs.srclang || '');
    }
    return `${n} media element candidate(s), ${subMap.size} subtitle(s)`;
  });

  run('og-video', () => {
    let n = 0;
    for (const m of rawHtml.matchAll(/<meta\b([^>]*)>/gi)) {
      const attrs = parseAttrs(m[1]);
      const key = (attrs.property || attrs.name || '').toLowerCase();
      if (['og:video', 'og:video:url', 'og:video:secure_url', 'twitter:player:stream'].includes(key) && attrs.content) {
        if (addCandidate(candMap, attrs.content, baseUrl, 88, 'og-video', key)) n++;
      }
      if ((attrs['http-equiv'] || '').toLowerCase() === 'refresh' && attrs.content) {
        const rm = attrs.content.match(/^\s*(\d+(?:\.\d+)?)\s*;\s*url\s*=\s*(.+)$/i);
        if (rm) {
          const url = resolveUrl(rm[2], baseUrl);
          if (url) metaRefresh = { delay: Number(rm[1]), url };
        }
      }
    }
    return `${n} og/twitter stream candidate(s)${metaRefresh ? `; meta-refresh to ${redactUrl(metaRefresh.url)} after ${metaRefresh.delay}s` : ''}`;
  });

  run('json-ld', () => {
    let n = 0;
    for (const m of rawHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      const attrs = parseAttrs(m[1]);
      if ((attrs.type || '').toLowerCase() !== 'application/ld+json') continue;
      try {
        n += recursiveJsonSearch(JSON.parse(m[2].trim()), baseUrl, candMap, subMap, 'json-ld');
      } catch {
        for (const um of m[2].matchAll(/"(?:contentUrl|embedUrl|url)"\s*:\s*"([^"]+)"/gi)) {
          if (addCandidate(candMap, um[1], baseUrl, 84, 'json-ld')) n++;
        }
      }
    }
    return `${n} JSON-LD candidate(s)`;
  });

  run('data-attrs', () => {
    let n = 0;
    const re = /\b(data-(?:src|file|url|video|stream|download|href))\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
    for (const m of rawHtml.matchAll(re)) {
      const value = m[2] ?? m[3];
      const strong = /data-(file|video|stream|download)/i.test(m[1]);
      if ((mediaKind(cleanRawUrl(value)) || strong) && addCandidate(candMap, value, baseUrl, 80, 'data-attrs', m[1])) n++;
    }
    return `${n} data-* candidate(s)`;
  });

  run('iframe-src', () => {
    for (const m of rawHtml.matchAll(/<(?:iframe|embed)\b([^>]*)>/gi)) {
      const attrs = parseAttrs(m[1]);
      const src = resolveUrl(attrs.src || attrs['data-src'] || '', baseUrl);
      if (src && !iframes.includes(src) && iframes.length < 10) iframes.push(src);
    }
    return { detail: `${iframes.length} iframe/embed URL(s) queued for recursion: ${iframes.map(redactUrl).join(', ') || 'none'}`, found: iframes.length > 0 };
  });

  run('player-config', () => {
    let n = 0;
    const configRe =
      /\b(file|source|sources|src|stream|contentUrl|downloadUrl|hls|dash)\s*[:=]\s*["'`]([^"'`]{4,})["'`]/gi;
    for (const m of unescaped.matchAll(configRe)) {
      const value = m[2];
      const strongKey = /^(file|source|sources|stream|hls|dash)$/i.test(m[1]);
      if ((mediaKind(cleanRawUrl(value)) || (strongKey && /^(https?:)?\/\//i.test(cleanRawUrl(value))) || (strongKey && cleanRawUrl(value).startsWith('/'))) &&
          addCandidate(candMap, value, baseUrl, mediaKind(cleanRawUrl(value)) ? 92 : 82, 'player-config', m[1])) n++;
    }
    const callRe =
      /(?:loadSource|player\.load|\.load|initialize|setup)\s*\((?:[^)]*?,\s*)?["'`]([^"'`]{4,})["'`]/gi;
    for (const m of unescaped.matchAll(callRe)) {
      if ((mediaKind(cleanRawUrl(m[1])) || /^https?:\/\//i.test(cleanRawUrl(m[1]))) &&
          addCandidate(candMap, m[1], baseUrl, 90, 'player-config', 'loadSource/load/initialize')) n++;
    }
    return `${n} JWPlayer/Clappr/Video.js/Plyr/Flowplayer/hls.js/dash.js/Shaka config candidate(s)`;
  });

  run('next-nuxt-window-config', () => {
    let n = 0;
    let seen = 0;
    for (const m of rawHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      const attrs = parseAttrs(m[1]);
      const body = m[2].trim();
      if (attrs.id === '__NEXT_DATA__' || (attrs.type || '').toLowerCase() === 'application/json') {
        seen++;
        try { n += recursiveJsonSearch(JSON.parse(body), baseUrl, candMap, subMap, 'next-data'); } catch { /* regex pass covers it */ }
      } else if (/__NUXT__|window\.__|window\.[A-Za-z_$][\w$]*\s*=\s*\{/.test(body)) {
        seen++;
        const jsonStart = body.indexOf('{');
        if (jsonStart >= 0) {
          try { n += recursiveJsonSearch(JSON.parse(body.slice(jsonStart).replace(/;\s*$/, '')), baseUrl, candMap, subMap, 'nuxt-window-config'); } catch { /* JS object, not JSON */ }
        }
      }
    }
    return `${n} candidate(s) from ${seen} __NEXT_DATA__/Nuxt/window config block(s)`;
  });

  run('generic-media-regex', () => {
    let n = 0;
    const absRe =
      /\bhttps?:\/\/[^\s"'<>\\)\]]+?\.(?:m3u8|mpd|mp4|mkv|webm|mov|m4v|avi|mpg|mpeg|wmv|flv|3gp|mp3|m4a|aac|ogg|opus|wav|flac)(?:\?[^\s"'<>\\)\]]*)?/gi;
    for (const m of unescaped.matchAll(absRe)) {
      if (addCandidate(candMap, m[0].replace(/[.,;]+$/, ''), baseUrl, 70, 'generic-media-regex')) n++;
    }
    const relRe =
      /["'`]([^"'`\s]+?\.(?:m3u8|mpd|mp4|mkv|webm|mov|m4v|avi|mpg|mpeg|wmv|flv|3gp|mp3|m4a|aac|ogg|opus|wav|flac)(?:\?[^"'`\s]*)?)["'`]/gi;
    for (const m of unescaped.matchAll(relRe)) {
      if (/^https?:\/\//i.test(m[1]) || m[1].includes('://') || m[1].includes('|')) continue;
      if (addCandidate(candMap, m[1], baseUrl, 68, 'generic-media-regex')) n++;
    }
    // URL-encoded media URLs, e.g. https%3A%2F%2Fhost%2Ffile.mp4
    for (const m of rawHtml.matchAll(/https?%3A%2F%2F[^\s"'<>]+/gi)) {
      if (addCandidate(candMap, m[0], baseUrl, 66, 'generic-media-regex', 'url-encoded')) n++;
    }
    return `${n} generic media URL(s)`;
  });

  run('api-endpoints', () => {
    const patterns = [
      /(?:fetch|axios\.(?:get|post)|\$\.(?:getJSON|ajax|get|post))\s*\(\s*["'`]([^"'`]+)["'`]/gi,
      /\burl\s*[:=]\s*["'`]([^"'`]*(?:\/api\/|api\.|stream|download|video|source)[^"'`]*)["'`]/gi,
    ];
    for (const re of patterns) {
      for (const m of unescaped.matchAll(re)) {
        if (!/api|stream|download|video|file|source/i.test(m[1])) continue;
        const url = resolveUrl(m[1], baseUrl);
        if (url && !apiEndpoints.includes(url) && apiEndpoints.length < 8) apiEndpoints.push(url);
      }
    }
    return { detail: `${apiEndpoints.length} API endpoint(s) queued: ${apiEndpoints.map(redactUrl).join(', ') || 'none'}`, found: apiEndpoints.length > 0 };
  });

  if (depth < 2) {
    run('base64-rescan', () => {
      let decodedCount = 0;
      let n = 0;
      const blobs = [...new Set(rawHtml.match(/\b[A-Za-z0-9+/=_-]{40,}\b/g) || [])].slice(0, 80);
      for (const blob of blobs) {
        if (decodedCount >= 30) break;
        if (/\.(mp4|mkv|m3u8|mpd|webm)$/i.test(blob)) continue;
        const text = decodeBase64Text(blob);
        if (!text || !/https?:|file|source|\.(mp4|mkv|m3u8|mpd|webm|mov)/i.test(text)) continue;
        decodedCount++;
        const direct = cleanRawUrl(text.trim());
        if (/^https?:\/\//i.test(direct) && addCandidate(candMap, direct, baseUrl, 84, 'base64-rescan')) n++;
        n += merge(extractAll(text, baseUrl, depth + 1), 'base64');
      }
      return `${decodedCount} base64 blob(s) decoded, ${n} candidate(s) after rescan`;
    });

    run('hex-rescan', () => {
      let decodedCount = 0;
      let n = 0;
      const hexes = [...new Set(rawHtml.match(/\b(?:[0-9a-fA-F]{2}){20,}\b/g) || [])].slice(0, 40);
      for (const hex of hexes) {
        const text = decodeHexText(hex);
        if (!text || !/https?:|file|source|\.(mp4|mkv|m3u8|mpd|webm|mov)/i.test(text)) continue;
        decodedCount++;
        const direct = cleanRawUrl(text.trim());
        if (/^https?:\/\//i.test(direct) && addCandidate(candMap, direct, baseUrl, 82, 'hex-rescan')) n++;
        n += merge(extractAll(text, baseUrl, depth + 1), 'hex');
      }
      for (const m of rawHtml.matchAll(/(?:\\x[0-9a-fA-F]{2}){10,}/g)) {
        const text = m[0].replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
        if (/https?:|\.(mp4|mkv|m3u8|mpd|webm)/i.test(text)) {
          decodedCount++;
          n += merge(extractAll(text, baseUrl, depth + 1), 'hex-escape');
        }
      }
      return `${decodedCount} hex string(s) decoded, ${n} candidate(s) after rescan`;
    });

    run('packed-js', () => {
      const unpacked = unpackPackedJs(rawHtml);
      let n = 0;
      for (const code of unpacked) n += merge(extractAll(code, baseUrl, depth + 1), 'packed-js');
      return `${unpacked.length} packed (p,a,c,k,e,d) block(s) unpacked, ${n} candidate(s)`;
    });
  }

  const forms = extractForms(rawHtml, baseUrl);
  attempt(
    'form-scan',
    forms.length ? 'found' : 'none',
    forms.length
      ? `${forms.length} form(s); best score ${forms[0].score} action ${redactUrl(forms[0].action)} method ${forms[0].method}`
      : 'no forms on page',
  );

  attempt(
    'meta-refresh',
    metaRefresh ? 'found' : 'none',
    metaRefresh ? `refresh to ${redactUrl(metaRefresh.url)} after ${metaRefresh.delay}s` : 'no meta refresh',
  );

  run('button-scoring', () => {
    let n = 0;
    for (const m of rawHtml.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      const attrs = parseAttrs(m[1]);
      const href = resolveUrl(attrs.href || '', baseUrl);
      if (!href) continue;
      const text = stripTags(m[2]);
      let score = 0;
      if (/download/i.test(text)) score += 40;
      if (/free download|direct download|high speed/i.test(text)) score += 20;
      if (/watch|play now|stream/i.test(text)) score += 15;
      if (/server\s*\d|mirror/i.test(text)) score += 15;
      if (qualityOf(text)) score += 10;
      if (attrs.id === 'downloadButton' || /download/i.test(attrs.id || '')) score += 50;
      if (/mediafire\.com/i.test(baseUrl || '') && attrs.id === 'downloadButton') score += 30;
      if (score > 0) buttons.push({ url: href, text: text.slice(0, 120), score });
      const ext = new URL(href).pathname.split('.').pop().toLowerCase();
      if (SUBTITLE_EXTS.has(ext)) addSubtitle(subMap, href, baseUrl, text);
      if (mediaKind(href) && score >= 0) {
        if (addCandidate(candMap, href, baseUrl, 72 + Math.min(score, 20), 'button-scoring', text)) n++;
      } else if (score >= 40 && /download|dl|get-file|direct/i.test(href)) {
        if (addCandidate(candMap, href, baseUrl, 70 + Math.min(score, 15), 'button-scoring', text)) n++;
      }
    }
    buttons.sort((a, b) => b.score - a.score);
    return `${buttons.length} scored button(s), ${n} candidate(s); top: ${buttons[0] ? `${buttons[0].text} (${buttons[0].score})` : 'none'}`;
  });

  run('subtitle-scan', () => {
    for (const m of unescaped.matchAll(/\bhttps?:\/\/[^\s"'<>\\)\]]+?\.(?:srt|vtt|ass|ssa)(?:\?[^\s"'<>\\)\]]*)?/gi)) {
      addSubtitle(subMap, m[0], baseUrl);
    }
    return { detail: `${subMap.size} subtitle link(s)`, found: subMap.size > 0 };
  });

  // Countdown / wait pages: report, never sleep in the Worker.
  const countdownPatterns = [
    /(?:please\s+)?wait[^0-9]{0,30}(\d{1,3})\s*(?:s\b|sec|seconds)/i,
    /(\d{1,3})\s*seconds?\s*(?:remaining|left|to wait)/i,
    /(?:countdown|timer|wait_?time|seconds)\s*[:=]\s*(\d{1,3})\b/i,
    /data-countdown\s*=\s*["'](\d{1,3})["']/i,
  ];
  for (const re of countdownPatterns) {
    const m = rawHtml.match(re);
    if (m) {
      const seconds = Number(m[1]);
      if (seconds > 0 && seconds <= 600) {
        countdown = { seconds, cappedSeconds: Math.min(seconds, 30) };
        break;
      }
    }
  }
  attempt(
    'countdown-detect',
    countdown ? 'found' : 'none',
    countdown
      ? `page asks to wait ${countdown.seconds}s (frontend retry cap ${countdown.cappedSeconds}s); Worker does not sleep`
      : 'no countdown detected',
  );

  const walls = detectWalls(rawHtml);
  attempt(
    'wall-detect',
    walls.length ? 'wall' : 'none',
    walls.length ? walls.map((w) => `${w.type}: ${w.detail}`).join('; ') : 'no captcha/login/premium/DRM wall markers',
  );

  const title = stripTags(rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '') || null;
  const candidates = [...candMap.values()].sort((a, b) => b.score - a.score);
  return {
    candidates,
    subtitles: [...subMap.values()],
    forms,
    iframes,
    apiEndpoints,
    buttons: buttons.slice(0, 20),
    metaRefresh,
    countdown,
    walls,
    captcha: walls.some((w) => /captcha|turnstile|cloudflare/.test(w.type)),
    title,
    attempts,
  };
}

export function extractCandidates(html, baseUrl) {
  return extractAll(html, baseUrl).candidates;
}


// ------------------------------------------------------------- ZIP probing
const PAGE_CAP_BYTES = 4 * 1024 * 1024;

/** Read a response body as text with a hard cap — never a multi-GB "page". */
async function readTextCapped(response, cap, say, what) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > cap) {
    say(`[wall] page-cap: ${what} declares ${declared} bytes; reading at most ${cap} bytes as page text and aborting the rest`);
  }
  if (!response.body?.getReader) {
    return (await response.text()).slice(0, cap);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      chunks.push(value.subarray(0, value.length - (total - cap)));
      say(`[wall] page-cap: ${what} exceeded ${cap} bytes of page text; aborted body read (binary/huge bodies are never parsed as pages)`);
      try { await reader.cancel(); } catch { /* ignore */ }
      break;
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(Math.min(total, cap));
  let off = 0;
  for (const c of chunks) { joined.set(c.subarray(0, joined.length - off), off); off += c.length; }
  return new TextDecoder('utf-8', { fatal: false }).decode(joined);
}

async function fetchRangeBytes(fetchImpl, url, start, end) {
  const res = await fetchImpl(url, {
    headers: { Range: `bytes=${start}-${end}`, Accept: '*/*' },
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok && res.status !== 206) {
    const ct = res.headers.get('content-type') || '';
    const body = /json|text/i.test(ct) ? await res.text().catch(() => '') : '';
    try { await res.body?.cancel(); } catch { /* ignore */ }
    const err = new Error(`range fetch ${start}-${end} -> HTTP ${res.status} ${ct}${body ? ` body: ${bodySnippetOf(body)}` : ''}`);
    err.status = res.status;
    err.bodySnippet = bodySnippetOf(body);
    throw err;
  }
  const total = Number((res.headers.get('content-range') || '').match(/\/(\d+)$/)?.[1])
    || Number(res.headers.get('content-length')) || null;
  if (res.status === 200 && total && total > (end - start + 1) * 4 && res.body?.getReader) {
    // Range ignored on a huge file: read only the window we asked for.
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    let skip = start;
    while (got < end - start + 1) {
      const { done, value } = await reader.read();
      if (done) break;
      let chunk = value;
      if (skip > 0) {
        const drop = Math.min(skip, chunk.length);
        skip -= drop;
        chunk = chunk.subarray(drop);
      }
      if (chunk.length) { chunks.push(chunk); got += chunk.length; }
    }
    try { await reader.cancel(); } catch { /* ignore */ }
    const joined = new Uint8Array(Math.min(got, end - start + 1));
    let off = 0;
    for (const c of chunks) { joined.set(c.subarray(0, joined.length - off), off); off += c.length; }
    return { bytes: joined, total, status: res.status, finalUrl: res.url || url };
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { bytes: res.status === 200 ? bytes.subarray(start, end + 1) : bytes, total, status: res.status, finalUrl: res.url || url };
}

/**
 * Identify a streaming-ZIP download (GDrive ddl family): parse the first
 * local header, then the central directory from a tail range, pick the
 * largest media entry, and resolve its data offset/sizes.
 */
export async function probeZip(url, { fetchImpl, say = () => {} } = {}) {
  const head = await fetchRangeBytes(fetchImpl, url, 0, 8191);
  const first = parseLocalHeader(head.bytes, 0);
  if (!first) {
    throw new Error(`ZIP probe failed: no PK local file header at byte 0 of ${redactUrl(url)} (first bytes are not a zip archive)`);
  }
  const outerSize = head.total;
  say(`[found] zip-detect: PK zip archive${outerSize ? `, outer size ${outerSize} bytes` : ''}; first entry "${first.filename}" method ${first.method}${first.method === 0 ? ' (stored)' : first.method === 8 ? ' (deflate)' : ''}${first.hasDataDescriptor ? ', data descriptor' : ''}, data offset ${first.dataOffset}`);

  let entry = null;
  let entryCount = 1;
  if (outerSize && outerSize > 22) {
    try {
      const tailLen = Math.min(outerSize, 256 * 1024);
      const tailStart = outerSize - tailLen;
      const tail = await fetchRangeBytes(fetchImpl, url, tailStart, outerSize - 1);
      let cd = parseCentralDirectory(tail.bytes, tailStart);
      if (cd && !cd.cdInTail && cd.cdOffset != null) {
        const cdBytes = await fetchRangeBytes(fetchImpl, url, cd.cdOffset, cd.cdOffset + Math.min(cd.cdSize, 1024 * 1024) - 1);
        cd = parseCentralDirectory(
          // Re-frame: CD bytes followed by a synthetic EOCD pointing at them.
          (() => {
            const eocd = new Uint8Array(22);
            const dv = new DataView(eocd.buffer);
            dv.setUint32(0, 0x06054b50, true);
            dv.setUint16(10, cd.totalEntries > 0xffff ? 0xffff : cd.totalEntries, true);
            dv.setUint32(12, cd.cdSize, true);
            dv.setUint32(16, cd.cdOffset, true);
            const joined = new Uint8Array(cdBytes.bytes.length + 22);
            joined.set(cdBytes.bytes, 0);
            joined.set(eocd, cdBytes.bytes.length);
            return joined;
          })(),
          cd.cdOffset,
        );
      }
      if (cd?.entries?.length) {
        entryCount = cd.entries.length;
        entry = chooseMediaEntry(cd.entries);
        say(`[found] zip-central-directory: ${entryCount} entr${entryCount === 1 ? 'y' : 'ies'}; chose "${entry.filename}" (largest media entry, method ${entry.method}, compressed ${entry.compressedSize ?? 'unknown'}, inner ${entry.uncompressedSize ?? 'unknown'} bytes)`);
      } else {
        say('[none] zip-central-directory: no readable central directory in tail range; using first local entry');
      }
    } catch (err) {
      say(`[error] zip-central-directory: ${err?.message || err}; using first local entry`);
    }
  }

  let chosen = first;
  let dataOffset = first.dataOffset;
  if (entry && entry.localHeaderOffset > 0) {
    const local = await fetchRangeBytes(fetchImpl, url, entry.localHeaderOffset, entry.localHeaderOffset + 8191);
    const parsed = parseLocalHeader(local.bytes, 0);
    if (!parsed) throw new Error(`ZIP probe failed: entry "${entry.filename}" local header unreadable at offset ${entry.localHeaderOffset}`);
    chosen = parsed;
    dataOffset = entry.localHeaderOffset + parsed.dataOffset;
  }
  const innerFilename = entry?.filename || first.filename;
  const method = entry?.method ?? first.method;
  const compressedSize = entry?.compressedSize ?? first.compressedSize ?? null;
  const innerSize = entry?.uncompressedSize ?? first.uncompressedSize ?? null;
  if (!isMediaFilename(innerFilename)) {
    throw new Error(`ZIP archive contains no media entry (chose "${innerFilename}"); entries are not playable video/audio`);
  }
  if (method !== 0 && method !== 8) {
    throw new Error(`ZIP entry "${innerFilename}" uses compression method ${method} (only stored=0 and deflate=8 are supported)`);
  }
  say(`[found] zip-entry: "${innerFilename}" method ${method === 0 ? '0 stored — parallel chunk engine with offset shift, full seek' : '8 deflate — sequential single-connection inflate, seek inside inflated portion only'}; data offset ${dataOffset}; inner size ${innerSize ?? 'unknown until inflated'}; compressed ${compressedSize ?? 'unknown'}`);
  return {
    method, innerFilename, innerSize, compressedSize, dataOffset, outerSize, entryCount,
  };
}

// ------------------------------------------------------------- public API
export function filenameFromUrl(url, disposition) {
  if (disposition) {
    const star = String(disposition).match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (star) {
      try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { return star[1].trim(); }
    }
    const plain = String(disposition).match(/filename\s*=\s*"?([^";]+)"?/i);
    if (plain) return plain[1].trim();
  }
  try {
    const last = new URL(String(url)).pathname.split('/').filter(Boolean).pop();
    if (last) return decodeURIComponent(last);
  } catch { /* fall through */ }
  return 'download';
}

function pickCandidate(candidates) {
  if (!candidates?.length) return null;
  return [...candidates].sort(
    (a, b) => Number(b.validated || false) - Number(a.validated || false) || (b.score || 0) - (a.score || 0),
  )[0];
}

function resultFromCandidate(candidate, extra = {}) {
  return {
    type: candidate.kind || mediaKind(candidate.url) || 'file',
    url: candidate.url,
    contentType: candidate.contentType || null,
    zipLike: Boolean(candidate.zipLike),
    filename: extra.filename || candidate.filename || filenameFromUrl(candidate.url),
    ...(extra.size || candidate.size ? { size: extra.size || candidate.size } : {}),
    candidates: extra.candidates || [candidate],
    via: candidate.technique || extra.via || 'candidate',
    subtitles: extra.subtitles || [],
    attempts: extra.attempts || [],
    ...(extra.walls ? { walls: extra.walls } : {}),
    ...(extra.wait ? { wait: extra.wait } : {}),
    ...(extra.hops ? { hops: extra.hops } : {}),
    ...(extra.title ? { title: extra.title } : {}),
  };
}

// ---------------------------------------------------------------------------
// ZIP guarantee layer (v1.0.2): ANY resolved file candidate that looks like a
// ZIP wrapper (.zip/.mkv.zip name, zip mime, zipLike flag from the Worker)
// is zip-probed before it can reach the chunk engine / demuxer, regardless
// of which resolve path produced it (proxy-file, direct, known-host,
// candidate-pick). v1.0.1's Worker returned the ddl .mkv.zip as type:'file'
// (attachment disposition beat the zip check) and archive bytes hit demux.
export function looksLikeZipCandidate(resolved) {
  if (!resolved || resolved.type === 'zip' || resolved.type === 'hls' || resolved.type === 'dash') return false;
  if (resolved.zipLike) return true;
  if (isZipContentType(resolved.contentType || '')) return true;
  if (/\.zip$/i.test(String(resolved.filename || ''))) return true;
  return looksLikeZipUrl(resolved.url || '');
}

export async function ensureZipResolved(resolved, { proxyBase = '', token = '', fetchImpl = (...a) => fetch(...a), say = () => {} } = {}) {
  if (!looksLikeZipCandidate(resolved)) return resolved;
  const base = String(proxyBase || '').replace(/\/+$/, '');
  // Probe through the proxy when configured: ddl hosts serve CORS * but do
  // NOT expose Content-Range, so a direct probe cannot read the central
  // directory / inner size. The Worker /proxy route exposes it.
  const routedFetch = base
    ? (u, opts) => fetchImpl(String(u).startsWith(base) ? u
        : `${base}/proxy?url=${encodeURIComponent(u)}${token ? `&token=${encodeURIComponent(token)}` : ''}`, opts)
    : fetchImpl;
  say(`[found] zip-guard: resolved candidate "${resolved.filename || resolved.url}" looks like a ZIP wrapper (type=${resolved.type} via ${resolved.via || '?'}${resolved.contentType ? `, ${resolved.contentType}` : ''}) — probing archive headers before download${base ? ' via proxy' : ''}`);
  let zip;
  try {
    zip = await probeZip(resolved.url, { fetchImpl: routedFetch, say });
  } catch (err) {
    if (!base) throw err;
    say(`[error] zip-guard: proxy zip probe failed (${err?.message || err}); retrying direct`);
    zip = await probeZip(resolved.url, { fetchImpl, say });
  }
  say(`[found] zip-guard: inner "${zip.innerFilename}" method ${zip.method} — routing to ${zip.method === 0 ? 'stored parallel chunks' : 'deflate inflate engine'}, archive bytes will not reach the demuxer`);
  return {
    ...resolved,
    type: 'zip',
    filename: zip.innerFilename,
    ...(zip.innerSize ? { size: zip.innerSize } : {}),
    zip,
    via: 'zip-stream',
  };
}

export async function resolveLink(input, options = {}) {
  const {
    proxyBase = '',
    token = '',
    log = () => {},
    waitCapSeconds = 30, // frontend caps its auto-wait; kept for caller compatibility
    fetchImpl = (...args) => fetch(...args),
  } = options;
  const say = (message) => {
    try { log(redactText(message)); } catch { /* logging must never break resolving */ }
  };
  const logAttempts = (attempts = []) => {
    for (const a of attempts) say(`[${a.outcome}] ${a.technique}: ${a.detail}`);
  };

  const trimmed = String(input ?? '').trim();
  if (!trimmed) throw new Error('No link provided: paste a video or download-page URL first');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: "${redactText(trimmed).slice(0, 200)}" is not a valid http/https link`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme "${parsed.protocol}": only http/https links can be resolved`);
  }
  const url = parsed.toString();
  const base = String(proxyBase || '').replace(/\/+$/, '');
  say(`[found] input: resolving ${redactUrl(url)}${base ? ` via proxy ${base}` : ' without a proxy'}`);

  const known = knownHostTransform(url);
  if (known?.pixeldrainId) {
    // Known direct candidate: validate it (info + 1-byte range probe) instead
    // of trusting the URL pattern. Direct first even when a proxy is set —
    // Pixeldrain serves CORS * + Range when it is not rate-limiting this IP.
    // On 401/403/429 (hotlink / captcha rate limits are per-IP) retry through
    // the proxy before declaring failure.
    say(`[found] ${known.technique}: ${known.detail} -> ${redactUrl(known.url)}`);
    const attempts = [{ technique: known.technique, outcome: 'found', detail: known.detail }];
    let info = null;
    try {
      const infoRes = await fetchImpl(known.infoUrl, { headers: { Accept: 'application/json' } });
      const infoText = await infoRes.text().catch(() => '');
      if (infoRes.ok) {
        try { info = JSON.parse(infoText); } catch { info = null; }
      }
      if (info && info.success !== false && (info.name || info.size)) {
        say(`[found] known-pixeldrain-info: ${info.name || '(unnamed)'}${info.size ? ` · ${info.size} bytes` : ''}${info.mime_type ? ` · ${info.mime_type}` : ''}`);
        attempts.push({ technique: 'known-pixeldrain-info', outcome: 'found', detail: `${info.name || ''} ${info.size || ''} ${info.mime_type || ''}`.trim() });
      } else {
        say(`[none] known-pixeldrain-info: HTTP ${infoRes.status} ${bodySnippetOf(infoText, 160)}`);
        attempts.push({ technique: 'known-pixeldrain-info', outcome: 'none', detail: `HTTP ${infoRes.status} ${bodySnippetOf(infoText, 160)}` });
        info = null;
      }
    } catch (err) {
      say(`[error] known-pixeldrain-info: ${err?.message || err} (continuing to range probe)`);
      attempts.push({ technique: 'known-pixeldrain-info', outcome: 'error', detail: String(err?.message || err) });
    }

    let probeError = null;
    try {
      let probeRes = await fetchImpl(known.url, {
        headers: { Range: 'bytes=0-0', Accept: '*/*' },
        credentials: 'omit',
      });
      if (probeRes.status === 405 || probeRes.status === 501) {
        say(`[none] known-pixeldrain-probe: range GET -> HTTP ${probeRes.status}; trying HEAD variant`);
        try { await probeRes.body?.cancel(); } catch { /* ignore */ }
        probeRes = await fetchImpl(known.url, { method: 'HEAD', credentials: 'omit' });
      }
      const pct = probeRes.headers.get('content-type') || '';
      const pcr = probeRes.headers.get('content-range') || '';
      const par = probeRes.headers.get('accept-ranges') || '';
      const pdisp = probeRes.headers.get('content-disposition') || '';
      say(`[${probeRes.ok ? 'found' : 'wall'}] known-pixeldrain-probe: Range bytes=0-0 -> HTTP ${probeRes.status} ${pct || 'no content-type'}${pcr ? ` · content-range ${pcr}` : ''}${par ? ` · accept-ranges ${par}` : ''}`);
      if (probeRes.ok && (/^(video|audio)\//i.test(pct) || /octet-stream|matroska|mp4|webm|mpegurl|dash/i.test(pct) || /attachment/i.test(pdisp) || probeRes.status === 206)) {
        try { await probeRes.body?.cancel(); } catch { /* ignore */ }
        const rangeTotal = Number(pcr.match(/\/(\d+)$/)?.[1]) || null;
        const candidate = {
          url: known.url,
          kind: 'file',
          score: 100,
          technique: known.technique,
          techniques: [known.technique],
          validated: true,
          ...(info?.name ? { filename: info.name } : {}),
          ...(info?.size || rangeTotal ? { size: info?.size || rangeTotal } : {}),
        };
        attempts.push({ technique: 'known-pixeldrain-probe', outcome: 'found', detail: `HTTP ${probeRes.status} ${pct} ${pcr}`.trim() });
        return ensureZipResolved(resultFromCandidate(candidate, { via: known.technique, attempts }), { proxyBase: base, token, fetchImpl, say });
      }
      const body = await probeRes.text().catch(() => '');
      const described = describeHttpError({
        status: probeRes.status, contentType: pct, body, url: known.url, proxyConfigured: Boolean(base),
      });
      say(`[wall] known-pixeldrain-probe: ${described.reason}`);
      attempts.push({ technique: 'known-pixeldrain-probe', outcome: 'wall', detail: described.reason });
      probeError = new Error(`${described.reason} Next: ${described.nextAction} Viewer page: ${known.viewerUrl}`);
      probeError.status = probeRes.status;
      probeError.bodySnippet = bodySnippetOf(body);
      probeError.code = described.code;
      probeError.attempts = attempts;
    } catch (err) {
      if (err && err.status) {
        probeError = err;
      } else {
        say(`[error] known-pixeldrain-probe: direct fetch failed (${err?.message || err}) — likely CORS/network`);
        attempts.push({ technique: 'known-pixeldrain-probe', outcome: 'error', detail: String(err?.message || err) });
        probeError = new Error(
          `Could not probe Pixeldrain file directly (${err?.message || err}) — CORS or network blocked it.${base ? '' : ' No proxy is configured: add your proxy URL + token in Settings and retry.'} Viewer page: ${known.viewerUrl}`,
        );
        probeError.attempts = attempts;
      }
    }
    if (base && (!probeError.status || [401, 403, 429].includes(probeError.status))) {
      say(`[found] proxy-retry: direct Pixeldrain candidate failed${probeError.status ? ` with HTTP ${probeError.status}` : ''}; retrying resolve through the proxy (different IP) before giving up`);
      return proxyResolve(url, null, false);
    }
    throw probeError;
  }
  if (known?.url && !base) {
    say(`[found] ${known.technique}: ${known.detail} -> ${redactUrl(known.url)}`);
    const candidate = {
      url: known.url,
      kind: mediaKind(known.url) || 'file',
      score: 95,
      technique: known.technique,
      techniques: [known.technique],
    };
    return ensureZipResolved(resultFromCandidate(candidate, {
      via: known.technique,
      attempts: [{ technique: known.technique, outcome: 'found', detail: known.detail }],
    }), { proxyBase: base, token, fetchImpl, say });
  }
  if (known && !known.url) say(`[none] ${known.technique}: ${known.detail}`);

  const directKind = mediaKind(url);
  if (directKind && !known?.url) {
    say(`[found] direct-url: pathname is a ${directKind} URL; playback engine will probe it`);
    const candidate = { url, kind: directKind, score: 100, technique: 'direct-url', techniques: ['direct-url'] };
    return ensureZipResolved(resultFromCandidate(candidate, {
      via: 'direct-url',
      attempts: [{ technique: 'direct-url', outcome: 'found', detail: `${directKind} extension on ${redactUrl(url)}` }],
    }), { proxyBase: base, token, fetchImpl, say });
  }

  async function proxyResolve(targetUrl, form, isRetry) {
    const endpoint = form ? `${base}/resolve` : `${base}/resolve?url=${encodeURIComponent(targetUrl)}`;
    say(form
      ? `[found] form-follow: POSTing form ${redactUrl(form.action)} to the proxy`
      : `[found] proxy-resolve: asking Worker to resolve ${redactUrl(targetUrl)}`);
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: form ? 'POST' : 'GET',
        headers: {
          ...(token ? { 'X-LinkStream-Token': token } : {}),
          ...(form ? { 'Content-Type': 'application/json' } : {}),
          Accept: 'application/json',
        },
        ...(form ? { body: JSON.stringify({ url: targetUrl, form: { action: form.action, fields: form.fields || {}, method: form.method || 'POST' } }) } : {}),
      });
    } catch (err) {
      throw new Error(
        `LinkStream Worker unreachable at ${base} (${err?.message || err}). Check the Worker URL is deployed and reachable, or clear the proxy setting to try a direct fetch.`,
      );
    }
    let data = null;
    const text = await response.text().catch(() => '');
    try { data = JSON.parse(text); } catch { /* handled below */ }
    if (!response.ok || !data) {
      const reason = data?.error || text.slice(0, 300) || `HTTP ${response.status}`;
      if (response.status === 401) {
        throw new Error(`LinkStream Worker rejected the token (HTTP 401): ${reason}. Check the token in Settings matches the Worker's LINKSTREAM_TOKEN secret.`);
      }
      if (response.status === 500 && /LINKSTREAM_TOKEN/.test(reason)) {
        throw new Error(`LinkStream Worker is misconfigured (HTTP 500): ${reason}`);
      }
      throw new Error(`LinkStream Worker resolve failed (HTTP ${response.status}): ${redactText(reason)}`);
    }
    logAttempts(data.attempts || []);

    if (data.type === 'zip' && data.zip) {
      say(`[found] proxy-zip: ZIP entry "${data.zip.innerFilename}" method ${data.zip.method} at ${redactUrl(data.url)}`);
      return {
        type: 'zip',
        url: data.url,
        filename: data.filename || data.zip.innerFilename,
        ...(data.zip.innerSize ? { size: data.zip.innerSize } : {}),
        zip: data.zip,
        candidates: data.candidates?.length ? data.candidates : [{ url: data.url, kind: 'file', score: 100, technique: 'zip-stream', techniques: ['zip-stream'], validated: true }],
        via: 'zip-stream',
        subtitles: data.subtitles || [],
        attempts: data.attempts || [],
        hops: data.hops || [],
      };
    }

    if (data.type === 'file') {
      const kind = mediaKind(data.url) || (/mpegurl/i.test(data.contentType || '') ? 'hls' : /dash/i.test(data.contentType || '') ? 'dash' : 'file');
      say(`[found] proxy-file: ${kind} at ${redactUrl(data.url)} via ${data.via || 'proxy'}`);
      return ensureZipResolved({
        type: kind,
        url: data.url,
        contentType: data.contentType || null,
        zipLike: Boolean(data.zipLike),
        filename: data.filename || filenameFromUrl(data.url),
        candidates: data.candidates?.length ? data.candidates : [{ url: data.url, kind, score: 100, technique: data.via || 'proxy-file', techniques: [data.via || 'proxy-file'], validated: true }],
        via: data.via || 'proxy-resolve',
        subtitles: data.subtitles || [],
        attempts: data.attempts || [],
        hops: data.hops || [],
      }, { proxyBase: base, token, fetchImpl, say });
    }

    const candidate = pickCandidate(data.candidates || []);
    if (candidate) {
      say(`[found] candidate-pick: ${candidate.kind} score ${candidate.score}${candidate.validated ? ' (validated)' : ' (unvalidated; engine will probe)'} via ${candidate.technique}: ${redactUrl(candidate.url)}`);
      return ensureZipResolved(resultFromCandidate(candidate, {
        candidates: data.candidates,
        subtitles: data.subtitles || [],
        attempts: data.attempts || [],
        walls: data.walls || [],
        wait: data.wait || data.countdown || null,
        hops: data.hops || [],
        title: data.title || null,
      }), { proxyBase: base, token, fetchImpl, say });
    }

    const formToFollow = (data.forms || []).find((f) => !f.hasPassword);
    if (formToFollow && !form) {
      say(`[found] form-follow: no candidate yet; following form ${redactUrl(formToFollow.action)} once`);
      return proxyResolve(targetUrl, formToFollow, isRetry);
    }

    const wait = data.wait || data.countdown;
    if (wait?.seconds && !isRetry) {
      say(`[none] countdown-wait: page asks to wait ${wait.seconds}s; returning wait info for the frontend to retry after the wait`);
      return {
        type: 'wait',
        seconds: wait.seconds,
        waitSeconds: wait.seconds,
        wait,
        url: null,
        filename: null,
        candidates: [],
        subtitles: data.subtitles || [],
        via: 'countdown-wait',
        attempts: data.attempts || [],
        walls: data.walls || [],
      };
    }

    if (data.httpError) {
      const err = new Error(`${data.httpError.reason} Next: ${data.httpError.nextAction}`);
      err.status = data.httpError.status;
      err.bodySnippet = data.httpError.bodySnippet;
      err.code = data.httpError.code || null;
      err.attempts = data.attempts || [];
      throw err;
    }
    const wallText = (data.walls || []).map((w) => `${w.type}: ${w.detail}`).join('; ');
    if (data.captcha || wallText) {
      throw new Error(
        `No playable link found: the page is behind a wall (${wallText || 'captcha/challenge detected'}). LinkStream does not bypass captcha, login, premium, or DRM walls — open the page manually, complete any check there, and paste the direct file link if the site gives one.`,
      );
    }
    const tried = (data.attempts || []).map((a) => a.technique).join(', ');
    throw new Error(
      `No playable link found on ${redactUrl(targetUrl)} (HTTP ${data.status ?? 'unknown'}${data.title ? `, "${data.title}"` : ''}). Techniques tried: ${tried || 'none reported'}. The page may need JavaScript interaction, a login, or may have expired.`,
    );
  }

  if (base) return proxyResolve(url, null, false);

  // ---- No proxy: fetch the page directly (CORS permitting) and extract.
  async function localPage(pageUrl, depth, visited, form = null) {
    if (visited.has(pageUrl) && !form) {
      say(`[none] cycle-guard: already visited ${redactUrl(pageUrl)}`);
      return { candidates: [], subtitles: [], attempts: [], walls: [], forms: [] };
    }
    visited.add(pageUrl);
    let response;
    let preReadBody = null; // body already consumed by the probe/error path
    const mediaResult = (res, finalUrl, contentType, disposition) => {
      const kind = mediaKind(finalUrl) || (/mpegurl/i.test(contentType) ? 'hls' : /dash/i.test(contentType) ? 'dash' : 'file');
      const candidate = { url: finalUrl, kind, score: 100, technique: 'direct-sniff', techniques: ['direct-sniff'], validated: true };
      return {
        result: {
          type: kind,
          url: finalUrl,
          filename: filenameFromUrl(finalUrl, disposition),
          candidates: [candidate],
          via: 'direct-sniff',
          subtitles: [],
          attempts: [{ technique: 'direct-sniff', outcome: 'found', detail: `HTTP ${res.status} ${contentType}` }],
        },
        candidates: [candidate],
        subtitles: [],
        attempts: [],
        walls: [],
        forms: [],
      };
    };
    const isMediaType = (ct, disposition, u = '') =>
      !isZipContentType(ct) && !looksLikeZipUrl(u, disposition) &&
      (/^(video|audio)\//i.test(ct) || /mpegurl|dash\+xml|octet-stream|x-matroska/i.test(ct) || /attachment/i.test(disposition));
    // PK magic for archives hiding behind octet-stream/attachment + media name.
    const hasZipMagic = async (u, ct, disposition) => {
      if (/^(video|audio)\//i.test(ct) || /mpegurl|dash\+xml/i.test(ct)) return false;
      if (!/octet-stream/i.test(ct) && !/attachment/i.test(disposition || '')) return false;
      try {
        const { bytes } = await fetchRangeBytes(fetchImpl, u, 0, 3);
        return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
      } catch { return false; }
    };
    try {
      if (form) {
        const method = (form.method || 'POST').toUpperCase();
        say(`[found] form-follow: submitting ${method} form ${redactUrl(form.action)}`);
        if (method === 'GET') {
          const u = new URL(form.action);
          for (const [k, v] of Object.entries(form.fields || {})) u.searchParams.set(k, String(v));
          response = await fetchImpl(u.toString(), { headers: { Accept: 'text/html,*/*' } });
        } else {
          response = await fetchImpl(form.action, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html,*/*' },
            body: new URLSearchParams(Object.entries(form.fields || {}).map(([k, v]) => [k, String(v)])).toString(),
          });
        }
      } else {
        // Direct-sniff probe: 1-byte Range GET, never a bare full GET — the URL
        // may be a multi-GB media file. HEAD is the fallback variant when the
        // host rejects Range probes (405/501).
        say(`[found] direct-fetch: range probe GET ${redactUrl(pageUrl)} (Range: bytes=0-0, depth ${depth})`);
        response = await fetchImpl(pageUrl, {
          headers: { Range: 'bytes=0-0', Accept: 'text/html,application/xhtml+xml,video/*,audio/*,*/*;q=0.8' },
          credentials: 'omit',
        });
        if (response.status === 405 || response.status === 501) {
          say(`[none] direct-sniff: range probe -> HTTP ${response.status}; trying HEAD variant`);
          try { await response.body?.cancel(); } catch { /* ignore */ }
          const headRes = await fetchImpl(pageUrl, { method: 'HEAD', credentials: 'omit' });
          const hct = headRes.headers.get('content-type') || '';
          const hdisp = headRes.headers.get('content-disposition') || '';
          say(`[${headRes.ok ? 'found' : 'none'}] direct-sniff: HEAD -> HTTP ${headRes.status} ${hct || 'no content-type'}`);
          if (headRes.ok && isMediaType(hct, hdisp, headRes.url || pageUrl) && !(await hasZipMagic(headRes.url || pageUrl, hct, hdisp))) {
            return mediaResult(headRes, headRes.url || pageUrl, hct, hdisp);
          }
          // Not media per HEAD: fetch the page body (a page, not media).
          response = await fetchImpl(pageUrl, {
            headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
            credentials: 'omit',
          });
        }
      }
    } catch (err) {
      throw new Error(
        `CORS blocked and no proxy configured: the browser could not fetch ${redactUrl(pageUrl)} (${err?.message || err}). Add your proxy URL + token in Settings and retry, or paste a direct file/stream link instead.`,
      );
    }
    const finalUrl = response.url || pageUrl;
    const contentType = response.headers.get('content-type') || '';
    const disposition = response.headers.get('content-disposition') || '';
    const contentRange = response.headers.get('content-range') || '';
    const acceptRanges = response.headers.get('accept-ranges') || '';
    say(`[${response.ok ? 'found' : 'wall'}] direct-sniff: probe -> HTTP ${response.status} ${contentType || 'no content-type'}${contentRange ? ` · content-range ${contentRange}` : ''}${acceptRanges ? ` · accept-ranges ${acceptRanges}` : ''} at ${redactUrl(finalUrl)}`);
    if (response.ok && (isZipContentType(contentType) || looksLikeZipUrl(finalUrl, disposition) || await hasZipMagic(finalUrl, contentType, disposition))) {
      // Streaming-ZIP download (GDrive ddl family): NEVER read the archive
      // body as a page. Cancel the probe body and parse headers via small
      // range fetches instead.
      try { await response.body?.cancel(); } catch { /* ignore */ }
      say(`[found] zip-detect: HTTP ${response.status} ${contentType || 'no content-type'} looks like a ZIP archive; probing entry headers (not parsing as page)`);
      const zip = await probeZip(finalUrl, { fetchImpl, say });
      const candidate = {
        url: finalUrl, kind: 'file', score: 100, technique: 'zip-stream',
        techniques: ['zip-stream'], validated: true, filename: zip.innerFilename,
        ...(zip.innerSize ? { size: zip.innerSize } : {}),
      };
      return {
        result: {
          type: 'zip',
          url: finalUrl,
          filename: zip.innerFilename,
          ...(zip.innerSize ? { size: zip.innerSize } : {}),
          zip,
          candidates: [candidate],
          via: 'zip-stream',
          subtitles: [],
          attempts: [{ technique: 'zip-stream', outcome: 'found', detail: `method ${zip.method} entry "${zip.innerFilename}" data offset ${zip.dataOffset}` }],
        },
        candidates: [candidate],
        subtitles: [],
        attempts: [],
        walls: [],
        forms: [],
      };
    }
    if (response.ok && isMediaType(contentType, disposition, finalUrl)) {
      try { await response.body?.cancel(); } catch { /* never download the file to sniff it */ }
      return mediaResult(response, finalUrl, contentType, disposition);
    }
    if (response.ok && /^(image|font)\//i.test(contentType) ||
        response.ok && /application\/(x-rar|x-7z|x-tar|gzip|x-bzip2|pdf|vnd\.microsoft|octet-stream)/i.test(contentType) && !mediaKind(finalUrl)) {
      // Known binary/archive body: short-circuit with a diagnosis instead of
      // reading gigabytes as "page text" (the 2.74 GB zip-as-page failure).
      const declared = Number(response.headers.get('content-length'));
      try { await response.body?.cancel(); } catch { /* ignore */ }
      const reason = `HTTP ${response.status} ${contentType}${Number.isFinite(declared) ? ` (${declared} bytes)` : ''} at ${redactUrl(finalUrl)} is a binary/archive download, not a playable media file or page — refusing to read it as page text.`;
      say(`[wall] binary-body: ${reason}`);
      return {
        status: response.status,
        candidates: [], subtitles: [], walls: [], forms: [],
        attempts: [{ technique: 'binary-body', outcome: 'wall', detail: reason }],
        httpError: {
          status: response.status, contentType, bodySnippet: '', code: null,
          reason,
          nextAction: 'Paste the original download-page link so LinkStream can resolve the real media file, or extract the archive and stream the media file directly. (ZIP-wrapped media is handled automatically.)',
          url: finalUrl,
        },
      };
    }
    if (response.status >= 400) {
      // Capture the error body: JSON/text errors are diagnosed specifically
      // and short-circuit — running the HTML extractor ladder over an API
      // error body only produces bogus walls (the Pixeldrain 403 case).
      preReadBody = (await response.text().catch(() => '')).slice(0, 64 * 1024);
      const isHtml = /text\/html/i.test(contentType) || /^\s*<(?:!doctype|html)/i.test(preReadBody);
      if (!isHtml) {
        const described = describeHttpError({
          status: response.status, contentType, body: preReadBody, url: finalUrl, proxyConfigured: Boolean(base),
        });
        say(`[wall] error-body: ${described.reason}`);
        say(`[none] extractor-ladder: skipped — HTTP ${response.status} ${contentType || 'no content-type'} error body is not an HTML page`);
        return {
          status: response.status,
          candidates: [],
          subtitles: [],
          attempts: [
            { technique: 'direct-sniff', outcome: 'wall', detail: `HTTP ${response.status} ${contentType}` },
            { technique: 'error-body', outcome: 'wall', detail: described.reason },
            { technique: 'extractor-ladder', outcome: 'none', detail: 'skipped: JSON/text error body, not an HTML page' },
          ],
          walls: [],
          forms: [],
          httpError: {
            status: response.status,
            contentType,
            bodySnippet: bodySnippetOf(preReadBody),
            code: described.code,
            reason: described.reason,
            nextAction: described.nextAction,
            url: finalUrl,
          },
        };
      }
      // HTML error page (challenge/wall): fall through to extraction on it.
    } else if (response.status === 206 && !form) {
      // Range was honoured for a non-media body: the probe got 1 byte of a
      // page. Fetch the full page (pages are small; media never reaches here).
      try { await response.body?.cancel(); } catch { /* ignore */ }
      say(`[found] direct-fetch: probe says page (HTTP 206 ${contentType || 'no content-type'}); fetching full page`);
      response = await fetchImpl(pageUrl, {
        headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
        credentials: 'omit',
      });
      preReadBody = null;
    }
    say(`[none] direct-sniff: HTTP ${response.status} ${contentType || 'no content-type'} is not media; parsing as page`);
    const html = preReadBody ?? (await readTextCapped(response, PAGE_CAP_BYTES, say, redactUrl(finalUrl)));
    const extracted = extractAll(html, finalUrl);
    if (known?.apiUrl && depth === 0 && !extracted.apiEndpoints.includes(known.apiUrl)) {
      extracted.apiEndpoints.unshift(known.apiUrl);
    }
    logAttempts(extracted.attempts);
    const page = {
      status: response.status,
      title: extracted.title,
      candidates: extracted.candidates,
      subtitles: extracted.subtitles,
      forms: extracted.forms,
      walls: extracted.walls,
      captcha: extracted.captcha,
      wait: extracted.countdown,
      attempts: extracted.attempts,
    };
    const top = pickCandidate(page.candidates);
    if (top && top.score >= 70) return page;

    const mergeSub = (sub) => {
      if (!sub) return;
      const map = new Map(page.candidates.map((c) => [c.url, c]));
      for (const c of sub.candidates || []) addCandidate(map, c.url, finalUrl, c.score, c.technique, c.label || '');
      page.candidates = [...map.values()].sort((a, b) => b.score - a.score);
      const subUrls = new Set(page.subtitles.map((s) => s.url));
      for (const s of sub.subtitles || []) if (!subUrls.has(s.url)) page.subtitles.push(s);
      page.attempts.push(...(sub.attempts || []));
      for (const w of sub.walls || []) {
        if (!page.walls.some((x) => x.type === w.type)) page.walls.push(w);
      }
      if (sub.wait && !page.wait) page.wait = sub.wait;
    };

    if (depth < 3) {
      for (const iframeUrl of extracted.iframes.slice(0, 3)) {
        say(`[found] iframe-recursion: following iframe ${redactUrl(iframeUrl)} at depth ${depth + 1}`);
        try {
          const sub = await localPage(iframeUrl, depth + 1, visited);
          if (sub.result) return { ...page, result: sub.result };
          mergeSub(sub);
          if (pickCandidate(page.candidates)?.score >= 70) return page;
        } catch (err) {
          say(`[error] iframe-recursion: ${redactUrl(iframeUrl)}: ${err?.message || err}`);
        }
      }
      for (const apiUrl of extracted.apiEndpoints.slice(0, 3)) {
        say(`[found] api-follow: following API endpoint once: ${redactUrl(apiUrl)}`);
        try {
          const apiRes = await fetchImpl(apiUrl, { headers: { Accept: 'application/json,text/html,*/*' } });
          const text = (await apiRes.text()).slice(0, 2 * 1024 * 1024);
          let parsedJson = null;
          try { parsedJson = JSON.parse(text); } catch { /* not JSON */ }
          if (parsedJson !== null) {
            const map = new Map(page.candidates.map((c) => [c.url, c]));
            const subMap = new Map(page.subtitles.map((s) => [s.url, s]));
            const found = recursiveJsonSearch(parsedJson, apiUrl, map, subMap, 'api-json-search');
            page.candidates = [...map.values()].sort((a, b) => b.score - a.score);
            page.subtitles = [...subMap.values()];
            say(`[${found ? 'found' : 'none'}] api-json-search: ${found} candidate(s) from ${redactUrl(apiUrl)}`);
          } else {
            mergeSub(extractAll(text, apiUrl));
          }
          if (pickCandidate(page.candidates)) return page;
        } catch (err) {
          say(`[error] api-follow: ${redactUrl(apiUrl)}: ${err?.message || err} (likely CORS)`);
        }
      }
      const formToFollow = extracted.forms.find((f) => f.score >= 50 && !f.hasPassword);
      if (formToFollow && !form) {
        try {
          const sub = await localPage(finalUrl, depth + 1, new Set(visited), formToFollow);
          if (sub.result) return { ...page, result: sub.result };
          mergeSub(sub);
          if (sub.forms?.length) page.forms = sub.forms;
          if (pickCandidate(page.candidates)) return page;
        } catch (err) {
          say(`[error] form-follow: ${err?.message || err}`);
        }
      }
      if (extracted.metaRefresh && !visited.has(extracted.metaRefresh.url)) {
        say(`[found] meta-refresh-follow: ${redactUrl(extracted.metaRefresh.url)}`);
        try {
          const sub = await localPage(extracted.metaRefresh.url, depth + 1, visited);
          if (sub.result) return { ...page, result: sub.result };
          mergeSub(sub);
          if (pickCandidate(page.candidates)) return page;
        } catch (err) {
          say(`[error] meta-refresh-follow: ${err?.message || err}`);
        }
      }
      const button = extracted.buttons.find((b) => b.score >= 40 && !mediaKind(b.url) && !visited.has(b.url));
      if (button) {
        say(`[found] button-follow: "${button.text}" (${button.score}) -> ${redactUrl(button.url)}`);
        try {
          const sub = await localPage(button.url, depth + 1, visited);
          if (sub.result) return { ...page, result: sub.result };
          mergeSub(sub);
        } catch (err) {
          say(`[error] button-follow: ${err?.message || err}`);
        }
      }
    }
    return page;
  }

  let page = await localPage(url, 0, new Set());
  if (page.result) return page.result;
  let candidate = pickCandidate(page.candidates);
  if (!candidate && page.wait?.seconds) {
    say(`[none] countdown-wait: page asks to wait ${page.wait.seconds}s; returning wait info for the frontend to retry after the wait`);
    return {
      type: 'wait',
      seconds: page.wait.seconds,
      waitSeconds: page.wait.seconds,
      wait: page.wait,
      url: null,
      filename: null,
      candidates: [],
      subtitles: page.subtitles || [],
      via: 'countdown-wait',
      attempts: page.attempts || [],
      walls: page.walls || [],
    };
  }
  if (candidate) {
    say(`[found] candidate-pick: ${candidate.kind} score ${candidate.score} via ${candidate.technique}: ${redactUrl(candidate.url)} (engine will probe; no proxy validation)`);
    return ensureZipResolved(resultFromCandidate(candidate, {
      candidates: page.candidates,
      subtitles: page.subtitles,
      attempts: page.attempts,
      walls: page.walls,
      wait: page.wait || null,
      title: page.title || null,
    }), { proxyBase: base, token, fetchImpl, say });
  }
  if (page.httpError) {
    const err = new Error(`${page.httpError.reason} Next: ${page.httpError.nextAction}`);
    err.status = page.httpError.status;
    err.bodySnippet = page.httpError.bodySnippet;
    err.code = page.httpError.code;
    err.attempts = page.attempts || [];
    throw err;
  }
  const wallText = (page.walls || []).map((w) => `${w.type}: ${w.detail}`).join('; ');
  if (page.captcha || wallText) {
    throw new Error(
      `No playable link found: the page is behind a wall (${wallText || 'captcha/challenge detected'}). LinkStream does not bypass captcha, login, premium, or DRM walls — open the page manually and paste a direct file link if the site gives one.`,
    );
  }
  throw new Error(
    `No playable link found on ${redactUrl(url)} (HTTP ${page.status ?? 'unknown'}${page.title ? `, "${page.title}"` : ''}) and no proxy is configured. Configure the LinkStream Worker proxy for server-side extraction, or paste a direct file/stream link.`,
  );
}
