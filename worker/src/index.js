// LinkStream proxy/resolver Worker. Plain JS module worker, no dependencies.
// Personal-use resolver: no captcha, login, premium, or DRM bypass. Walls are
// detected and reported; only public/generic extraction techniques are used.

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
  if (isBlockedHost(u.hostname)) throw new Error(`Blocked host (SSRF guard): ${u.hostname}`);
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
    if (isBlockedHost(u.hostname)) return null;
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

// ------------------------------------------------------------- ZIP parsing
// (mirrored from js/zip.js — keep in sync)
export function isZipContentType(contentType = '') {
  return /application\/(x-)?zip\b|application\/x-zip-compressed/i.test(String(contentType));
}

export function looksLikeZipUrl(url = '', disposition = '') {
  if (/filename\*?=[^;]*\.zip/i.test(String(disposition))) return true;
  try {
    return /\.zip$/i.test(new URL(String(url)).pathname);
  } catch {
    return /\.zip(?:[?#]|$)/i.test(String(url));
  }
}

export function isMediaFilename(name = '') {
  const ext = String(name).split('.').pop().toLowerCase();
  return MEDIA_EXTS.has(ext);
}

function u16(bytes, off) { return bytes[off] | (bytes[off + 1] << 8); }
function u32(bytes, off) {
  return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}
function u64(bytes, off) {
  // ZIP64 sizes/offsets: exact up to 2^53, plenty for media files.
  return u32(bytes, off) + u32(bytes, off + 4) * 2 ** 32;
}

function parseZip64Extra(extra, fields) {
  // Extra field 0x0001: values appear only for header fields set to 0xFFFFFFFF,
  // in order uncompressed, compressed, local offset, disk.
  let off = 0;
  const out = { ...fields };
  while (off + 4 <= extra.length) {
    const id = u16(extra, off);
    const len = u16(extra, off + 2);
    const data = extra.subarray(off + 4, off + 4 + len);
    if (id === 0x0001) {
      let p = 0;
      if (out.uncompressedSize === 0xffffffff && p + 8 <= data.length) { out.uncompressedSize = u64(data, p); p += 8; }
      if (out.compressedSize === 0xffffffff && p + 8 <= data.length) { out.compressedSize = u64(data, p); p += 8; }
      if (out.localHeaderOffset === 0xffffffff && p + 8 <= data.length) { out.localHeaderOffset = u64(data, p); p += 8; }
    }
    off += 4 + len;
  }
  return out;
}

/**
 * Parse a ZIP local file header at `offset` within `bytes`.
 * Returns null when the PK\x03\x04 signature is absent / header truncated.
 * dataOffset is relative to the start of `bytes` (add the fetch offset).
 */
export function parseLocalHeader(bytes, offset = 0) {
  if (!bytes || bytes.length < offset + 30) return null;
  if (u32(bytes, offset) !== 0x04034b50) return null;
  const flags = u16(bytes, offset + 6);
  const method = u16(bytes, offset + 8);
  const compressedSize = u32(bytes, offset + 18);
  const uncompressedSize = u32(bytes, offset + 22);
  const nameLen = u16(bytes, offset + 26);
  const extraLen = u16(bytes, offset + 28);
  if (bytes.length < offset + 30 + nameLen + extraLen) return null;
  const nameBytes = bytes.subarray(offset + 30, offset + 30 + nameLen);
  const filename = new TextDecoder('utf-8').decode(nameBytes);
  const extra = bytes.subarray(offset + 30 + nameLen, offset + 30 + nameLen + extraLen);
  const sizes = parseZip64Extra(extra, { compressedSize, uncompressedSize, localHeaderOffset: offset });
  return {
    method,
    flags,
    hasDataDescriptor: Boolean(flags & 0x08),
    filename,
    // With a data descriptor (flag bit 3) local sizes are 0 — real sizes live
    // in the central directory / descriptor after the data.
    compressedSize: sizes.compressedSize || null,
    uncompressedSize: sizes.uncompressedSize || null,
    extraLength: extraLen,
    dataOffset: offset + 30 + nameLen + extraLen,
  };
}

/**
 * Parse the central directory from a tail slice of the archive.
 * `bytes` is the tail, `tailStart` its absolute offset in the outer file.
 * Returns {entries, cdOffset, cdSize, totalEntries} or null when no EOCD
 * (or ZIP64 EOCD locator) is present in the slice.
 */
export function parseCentralDirectory(bytes, tailStart = 0) {
  if (!bytes || bytes.length < 22) return null;
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (u32(bytes, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  let totalEntries = u16(bytes, eocd + 10);
  let cdSize = u32(bytes, eocd + 12);
  let cdOffset = u32(bytes, eocd + 16);
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || totalEntries === 0xffff) {
    // ZIP64: locator sits 20 bytes before the EOCD, record before that.
    const loc = eocd - 20;
    if (loc >= 0 && u32(bytes, loc) === 0x07064b50) {
      const recAbs = u64(bytes, loc + 8);
      const rec = recAbs - tailStart;
      if (rec >= 0 && rec + 56 <= bytes.length && u32(bytes, rec) === 0x06064b50) {
        totalEntries = u64(bytes, rec + 32);
        cdSize = u64(bytes, rec + 40);
        cdOffset = u64(bytes, rec + 48);
      }
    }
  }
  const entries = [];
  let p = cdOffset - tailStart;
  if (p < 0) return { entries, cdOffset, cdSize, totalEntries, cdInTail: false };
  while (p + 46 <= bytes.length && u32(bytes, p) === 0x02014b50) {
    const flags = u16(bytes, p + 8);
    const method = u16(bytes, p + 10);
    const compressedSize = u32(bytes, p + 20);
    const uncompressedSize = u32(bytes, p + 24);
    const nameLen = u16(bytes, p + 28);
    const extraLen = u16(bytes, p + 30);
    const commentLen = u16(bytes, p + 32);
    const localHeaderOffset = u32(bytes, p + 42);
    if (p + 46 + nameLen + extraLen > bytes.length) break;
    const filename = new TextDecoder('utf-8').decode(bytes.subarray(p + 46, p + 46 + nameLen));
    const extra = bytes.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
    const fixed = parseZip64Extra(extra, { compressedSize, uncompressedSize, localHeaderOffset });
    entries.push({
      filename,
      method,
      flags,
      compressedSize: fixed.compressedSize || null,
      uncompressedSize: fixed.uncompressedSize || null,
      localHeaderOffset: fixed.localHeaderOffset,
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, cdOffset, cdSize, totalEntries, cdInTail: true };
}

/** Largest media entry wins; otherwise largest entry; null for empty. */
export function chooseMediaEntry(entries = []) {
  if (!entries.length) return null;
  const media = entries.filter((e) => isMediaFilename(e.filename));
  const pool = media.length ? media : entries;
  return [...pool].sort((a, b) => (b.uncompressedSize || 0) - (a.uncompressedSize || 0))[0];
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

// --------------------------------------------------------------- networking
class CookieJar {
  constructor() {
    this.byHost = new Map();
  }
  absorb(url, headers) {
    let cookies = [];
    try {
      if (typeof headers.getSetCookie === 'function') cookies = headers.getSetCookie();
    } catch { /* fall through */ }
    if (!cookies.length) {
      const single = headers.get?.('set-cookie');
      if (single) cookies = [single];
    }
    if (!cookies.length) return;
    const host = new URL(url).hostname;
    if (!this.byHost.has(host)) this.byHost.set(host, new Map());
    const jar = this.byHost.get(host);
    for (const cookie of cookies) {
      const pair = String(cookie).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  headerFor(url) {
    const host = new URL(url).hostname;
    const parts = [];
    for (const [jarHost, jar] of this.byHost) {
      if (host === jarHost || host.endsWith(`.${jarHost}`)) {
        for (const [k, v] of jar) parts.push(`${k}=${v}`);
      }
    }
    return parts.join('; ');
  }
}

async function fetchManual(rawUrl, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = undefined,
    jar = null,
    hops = null,
    maxRedirects = 5,
    timeoutMs = 20000,
    allowReferer = false,
  } = options;
  let current = validateTargetUrl(rawUrl).toString();
  let currentMethod = method.toUpperCase();
  let currentBody = body;
  for (let hop = 0; ; hop++) {
    // Header hygiene (proven 2026-12-28): Pixeldrain 403 hotlink_detected
    // triggers on Sec-Fetch-Site: cross-site. Server fetches must send NO
    // Sec-Fetch-*/Origin, and Referer only on explicit variant retries.
    const finalHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      const lk = k.toLowerCase();
      if (lk.startsWith('sec-fetch-') || lk === 'origin') continue;
      if (lk === 'referer' && !allowReferer) continue;
      finalHeaders[k] = v;
    }
    if (jar) {
      const cookie = jar.headerFor(current);
      if (cookie && !finalHeaders.Cookie) finalHeaders.Cookie = cookie;
    }
    const init = { method: currentMethod, headers: finalHeaders, redirect: 'manual' };
    if (currentBody !== undefined && currentMethod !== 'GET' && currentMethod !== 'HEAD') init.body = currentBody;
    if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      try { init.signal = AbortSignal.timeout(timeoutMs); } catch { /* older runtime */ }
    }
    const response = await fetch(current, init);
    if (jar) jar.absorb(current, response.headers);
    const location = response.headers.get('location');
    const isRedirect = [301, 302, 303, 307, 308].includes(response.status) && location;
    if (!isRedirect) return { response, finalUrl: current };
    const next = new URL(location, current);
    validateTargetUrl(next.toString()); // SSRF-check every hop
    if (hops) hops.push({ from: redactUrl(current), to: redactUrl(next.toString()), status: response.status });
    try { await response.body?.cancel(); } catch { /* already consumed */ }
    if (hop >= maxRedirects) throw new Error(`Too many redirects (>${maxRedirects}) starting at ${redactUrl(rawUrl)}`);
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET';
      currentBody = undefined;
      delete headers['Content-Type'];
      delete headers['Content-Length'];
    }
    current = next.toString();
  }
}

async function readTextLimited(response, limit) {
  if (!response.body) return '';
  if (typeof response.body.getReader !== 'function') {
    return (await response.text()).slice(0, limit);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (total >= limit) {
        try { await reader.cancel(); } catch { /* ignore */ }
        break;
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return text.slice(0, limit);
}

function filenameFromDispositionOrUrl(url, disposition) {
  if (disposition) {
    const star = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (star) {
      try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { return star[1].trim(); }
    }
    const plain = disposition.match(/filename\s*=\s*"?([^";]+)"?/i);
    if (plain) return plain[1].trim();
  }
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    if (last) return decodeURIComponent(last);
  } catch { /* ignore */ }
  return 'download';
}

function isMediaResponse(response, url) {
  const ct = (response.headers.get('content-type') || '').toLowerCase();
  const disposition = response.headers.get('content-disposition') || '';
  // ZIP wrapper is never media, even with Content-Disposition: attachment
  // (the GDrive ddl family serves exactly that; v1.0.1 returned it as
  // type:'file' and the player choked on archive bytes).
  if (isZipContentType(ct) || looksLikeZipUrl(url, disposition)) return false;
  if (/attachment/i.test(disposition)) return true;
  if (/^(video|audio)\//.test(ct)) return true;
  if (/mpegurl|dash\+xml|octet-stream|x-matroska|mp4|webm/.test(ct)) return true;
  if ((ct === '' || ct.includes('application/octet-stream')) && mediaKind(url)) return true;
  return false;
}

async function probeCandidate(candidate, { pageUrl, jar, attempts }) {
  const variants = [
    { name: 'desktop-ua+referer', ua: DESKTOP_UA, referer: pageUrl },
    { name: 'mobile-ua+referer', ua: MOBILE_UA, referer: pageUrl },
    { name: 'desktop-ua-no-referer', ua: DESKTOP_UA, referer: null },
  ];
  let lastDetail = 'not probed';
  for (const variant of variants) {
    for (const mode of ['HEAD', 'range']) {
      try {
        const headers = { 'User-Agent': variant.ua, Accept: '*/*' };
        if (variant.referer) headers.Referer = variant.referer;
        if (mode === 'range') headers.Range = 'bytes=0-0';
        const { response, finalUrl } = await fetchManual(candidate.url, {
          method: mode === 'HEAD' ? 'HEAD' : 'GET',
          headers,
          jar,
          timeoutMs: 12000,
          allowReferer: Boolean(variant.referer),
        });
        const ct = response.headers.get('content-type') || '';
        const disposition = response.headers.get('content-disposition') || '';
        const rangeTotal = response.headers.get('content-range')?.match(/\/(\d+)$/)?.[1];
        const size = rangeTotal
          ? Number(rangeTotal)
          : mode === 'HEAD' && response.headers.get('content-length')
            ? Number(response.headers.get('content-length'))
            : null;
        const rangeSupported =
          response.status === 206 || /bytes/i.test(response.headers.get('accept-ranges') || '');
        // Capture JSON/text error bodies: the real reason lives there
        // (Pixeldrain hotlink_detected / *_captcha_required).
        let errorSnippet = '';
        if (response.status >= 400 && mode === 'range' && /json|text/i.test(ct)) {
          errorSnippet = bodySnippetOf(await readTextLimited(response, 64 * 1024).catch(() => ''));
        } else {
          try { await response.body?.cancel(); } catch { /* ignore */ }
        }
        const okStatus = response.status === 200 || response.status === 206;
        const zipLike = isZipContentType(ct) || looksLikeZipUrl(finalUrl, disposition);
        if (zipLike) { candidate.zipLike = true; candidate.contentType = ct || null; }
        const okType = !zipLike && (
          /^(video|audio)\//i.test(ct) ||
          /mpegurl|dash\+xml|octet-stream|x-matroska/i.test(ct) ||
          /attachment/i.test(disposition) ||
          ((ct === '' || /text\/plain/i.test(ct)) && Boolean(mediaKind(candidate.url))));
        lastDetail = `${variant.name} ${mode} -> HTTP ${response.status} ${ct || 'no content-type'}${size ? ` size ${size}` : ''}${rangeSupported ? ' range-ok' : ''}${errorSnippet ? ` body: ${errorSnippet}` : ''}`;
        if (okStatus && okType) {
          attempts.push({
            technique: 'candidate-validation',
            outcome: 'found',
            detail: redactText(`${redactUrl(candidate.url)} validated via ${lastDetail}`),
          });
          return {
            validated: true,
            status: response.status,
            contentType: ct || null,
            size: Number.isFinite(size) ? size : null,
            rangeSupported,
            finalUrl,
            variant: variant.name,
          };
        }
        if (response.status === 405 || response.status === 501) continue; // try range mode
        break; // other failures: try next header variant (403) or stop below
      } catch (err) {
        lastDetail = `${variant.name} ${mode} error: ${err?.message || err}`;
        break;
      }
    }
    if (!/HTTP (401|403|405|501)\b/.test(lastDetail) && !/error:/.test(lastDetail)) break;
  }
  attempts.push({
    technique: 'candidate-validation',
    outcome: 'none',
    detail: redactText(`${redactUrl(candidate.url)} not validated (${lastDetail})`),
  });
  return { validated: false, detail: lastDetail };
}

async function validateCandidates(candidates, context, limit = 6) {
  for (const candidate of candidates.slice(0, limit)) {
    if (candidate.validated) continue;
    const result = await probeCandidate(candidate, context);
    Object.assign(candidate, result);
    if (result.validated) candidate.score += 25;
  }
  candidates.sort((a, b) => Number(b.validated || false) - Number(a.validated || false) || b.score - a.score);
  return candidates.find((c) => c.validated) || null;
}

function mergeExtracted(target, extracted, prefix) {
  const map = new Map(target.candidates.map((c) => [c.url, c]));
  for (const c of extracted.candidates) {
    addCandidate(map, c.url, target.url, c.score, prefix ? `${prefix}>${c.technique}` : c.technique, c.label || '');
  }
  target.candidates = [...map.values()].sort((a, b) => b.score - a.score);
  const subUrls = new Set(target.subtitles.map((s) => s.url));
  for (const s of extracted.subtitles) {
    if (!subUrls.has(s.url)) target.subtitles.push(s);
  }
  for (const a of extracted.attempts) {
    target.attempts.push(prefix ? { ...a, technique: `${prefix}>${a.technique}` } : a);
  }
  if (!target.title && extracted.title) target.title = extracted.title;
  if (extracted.countdown && !target.countdown) target.countdown = extracted.countdown;
  for (const w of extracted.walls) {
    if (!target.walls.some((x) => x.type === w.type)) target.walls.push(w);
  }
  target.captcha = target.walls.some((w) => /captcha|turnstile|cloudflare/.test(w.type));
}


async function fetchRangeBytesWorker(url, start, end, jar) {
  const { response, finalUrl } = await fetchManual(url, {
    headers: { 'User-Agent': DESKTOP_UA, Range: `bytes=${start}-${end}`, Accept: '*/*' },
    jar, timeoutMs: 20000,
  });
  if (!response.ok && response.status !== 206) {
    const ct = response.headers.get('content-type') || '';
    const body = /json|text/i.test(ct) ? await readTextLimited(response, 64 * 1024).catch(() => '') : '';
    try { await response.body?.cancel(); } catch { /* ignore */ }
    const err = new Error(`range fetch ${start}-${end} -> HTTP ${response.status} ${ct}${body ? ` body: ${bodySnippetOf(body)}` : ''}`);
    err.status = response.status;
    err.bodySnippet = bodySnippetOf(body);
    throw err;
  }
  const total = Number((response.headers.get('content-range') || '').match(/\/(\d+)$/)?.[1])
    || Number(response.headers.get('content-length')) || null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { bytes: response.status === 200 ? bytes.subarray(start, end + 1) : bytes, total, finalUrl };
}

async function probeZipWorker(url, { jar, attempts }) {
  const say = (detail) => attempts.push({ technique: 'zip-stream', outcome: 'found', detail: redactText(detail) });
  const head = await fetchRangeBytesWorker(url, 0, 8191, jar);
  const first = parseLocalHeader(head.bytes, 0);
  if (!first) throw new Error(`ZIP probe failed: no PK local file header at byte 0 of ${redactUrl(url)}`);
  const outerSize = head.total;
  say(`zip-detect: PK archive${outerSize ? ` outer ${outerSize} bytes` : ''}; first entry "${first.filename}" method ${first.method}${first.hasDataDescriptor ? ' data-descriptor' : ''} data offset ${first.dataOffset}`);
  let entry = null;
  let entryCount = 1;
  if (outerSize && outerSize > 22) {
    try {
      const tailLen = Math.min(outerSize, 256 * 1024);
      const tailStart = outerSize - tailLen;
      const tail = await fetchRangeBytesWorker(url, tailStart, outerSize - 1, jar);
      let cd = parseCentralDirectory(tail.bytes, tailStart);
      if (cd && !cd.cdInTail && cd.cdOffset != null) {
        const cdBytes = await fetchRangeBytesWorker(url, cd.cdOffset, cd.cdOffset + Math.min(cd.cdSize, 1024 * 1024) - 1, jar);
        const eocd = new Uint8Array(22);
        const dv = new DataView(eocd.buffer);
        dv.setUint32(0, 0x06054b50, true);
        dv.setUint16(10, cd.totalEntries > 0xffff ? 0xffff : cd.totalEntries, true);
        dv.setUint32(12, cd.cdSize, true);
        dv.setUint32(16, cd.cdOffset, true);
        const joined = new Uint8Array(cdBytes.bytes.length + 22);
        joined.set(cdBytes.bytes, 0);
        joined.set(eocd, cdBytes.bytes.length);
        cd = parseCentralDirectory(joined, cd.cdOffset);
      }
      if (cd?.entries?.length) {
        entryCount = cd.entries.length;
        entry = chooseMediaEntry(cd.entries);
        say(`zip-central-directory: ${entryCount} entries; chose "${entry.filename}" method ${entry.method} compressed ${entry.compressedSize ?? 'unknown'} inner ${entry.uncompressedSize ?? 'unknown'}`);
      }
    } catch (err) {
      attempts.push({ technique: 'zip-stream', outcome: 'error', detail: `central directory: ${err?.message || err}; using first entry` });
    }
  }
  let dataOffset = first.dataOffset;
  if (entry && entry.localHeaderOffset > 0) {
    const local = await fetchRangeBytesWorker(url, entry.localHeaderOffset, entry.localHeaderOffset + 8191, jar);
    const parsed = parseLocalHeader(local.bytes, 0);
    if (!parsed) throw new Error(`ZIP probe failed: entry "${entry.filename}" local header unreadable`);
    dataOffset = entry.localHeaderOffset + parsed.dataOffset;
  }
  const innerFilename = entry?.filename || first.filename;
  const method = entry?.method ?? first.method;
  const compressedSize = entry?.compressedSize ?? first.compressedSize ?? null;
  const innerSize = entry?.uncompressedSize ?? first.uncompressedSize ?? null;
  if (!isMediaFilename(innerFilename)) throw new Error(`ZIP archive contains no media entry (chose "${innerFilename}")`);
  if (method !== 0 && method !== 8) throw new Error(`ZIP entry "${innerFilename}" uses compression method ${method} (only stored=0/deflate=8 supported)`);
  say(`zip-entry: "${innerFilename}" method ${method} data offset ${dataOffset} inner ${innerSize ?? 'unknown until inflated'} compressed ${compressedSize ?? 'unknown'}`);
  return { method, innerFilename, innerSize, compressedSize, dataOffset, outerSize, entryCount };
}

// PK\x03\x04 magic check for archive bodies hiding behind octet-stream /
// attachment with a media-looking filename (no .zip suffix to sniff).
async function hasZipMagic(url, contentType, disposition, jar) {
  const ct = String(contentType || '').toLowerCase();
  if (/^(video|audio)\//.test(ct) || /mpegurl|dash\+xml/.test(ct)) return false;
  if (!/octet-stream/.test(ct) && !/attachment/i.test(disposition || '')) return false;
  try {
    const { bytes } = await fetchRangeBytesWorker(url, 0, 3, jar);
    return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  } catch { return false; }
}

async function resolvePage(rawUrl, options = {}) {
  const {
    jar = new CookieJar(),
    attempts = [],
    hops = [],
    depth = 0,
    visited = new Set(),
    initialForm = null,
  } = options;
  const inputUrl = validateTargetUrl(rawUrl).toString();
  if (visited.has(inputUrl) && !initialForm) {
    attempts.push({ technique: 'cycle-guard', outcome: 'none', detail: `already visited ${redactUrl(inputUrl)}` });
    return null;
  }
  visited.add(inputUrl);

  const known = knownHostTransform(inputUrl);
  let effectiveUrl = inputUrl;
  if (known?.url) {
    attempts.push({ technique: known.technique, outcome: 'found', detail: `${known.detail}: ${redactUrl(known.url)}` });
    effectiveUrl = known.url;
    visited.add(effectiveUrl);
  } else if (known) {
    attempts.push({ technique: known.technique, outcome: 'none', detail: known.detail });
  }

  let response;
  let finalUrl;
  if (initialForm) {
    const action = validateTargetUrl(resolveUrl(initialForm.action, inputUrl) || initialForm.action).toString();
    const method = (initialForm.method || 'POST').toUpperCase();
    const fields = initialForm.fields || {};
    attempts.push({
      technique: 'form-follow',
      outcome: 'found',
      detail: `submitting ${method} form to ${redactUrl(action)} with fields [${Object.keys(fields).join(', ')}]`,
    });
    if (method === 'GET') {
      const u = new URL(action);
      for (const [k, v] of Object.entries(fields)) u.searchParams.set(k, String(v));
      ({ response, finalUrl } = await fetchManual(u.toString(), {
        headers: { 'User-Agent': DESKTOP_UA, Referer: inputUrl, Accept: 'text/html,application/xhtml+xml,*/*' },
        jar, hops, allowReferer: true,
      }));
    } else {
      ({ response, finalUrl } = await fetchManual(action, {
        method: 'POST',
        headers: {
          'User-Agent': DESKTOP_UA,
          Referer: inputUrl,
          Accept: 'text/html,application/xhtml+xml,*/*',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(Object.entries(fields).map(([k, v]) => [k, String(v)])).toString(),
        jar, hops, allowReferer: true,
      }));
    }
  } else {
    // Direct-sniff probe: 1-byte Range GET, never a bare full GET of what may
    // be a multi-GB media file. A 206 non-media body means "page" and is
    // re-fetched in full below; HEAD is the variant for 405/501 hosts.
    ({ response, finalUrl } = await fetchManual(effectiveUrl, {
      headers: {
        'User-Agent': DESKTOP_UA,
        Range: 'bytes=0-0',
        Accept: 'text/html,application/xhtml+xml,video/*,audio/*,application/vnd.apple.mpegurl,application/dash+xml,*/*;q=0.8',
      },
      jar, hops,
    }));
    if (response.status === 405 || response.status === 501) {
      attempts.push({ technique: 'direct-sniff', outcome: 'none', detail: `range probe -> HTTP ${response.status}; trying HEAD variant` });
      try { await response.body?.cancel(); } catch { /* ignore */ }
      const head = await fetchManual(effectiveUrl, {
        method: 'HEAD',
        headers: { 'User-Agent': DESKTOP_UA, Accept: '*/*' },
        jar, hops,
      });
      if (head.response.ok && isMediaResponse(head.response, head.finalUrl)) {
        response = head.response;
        finalUrl = head.finalUrl;
      } else {
        ({ response, finalUrl } = await fetchManual(effectiveUrl, {
          headers: { 'User-Agent': DESKTOP_UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
          jar, hops,
        }));
      }
    }
  }
  if (hops.length) {
    attempts.push({
      technique: 'redirect-chain',
      outcome: 'found',
      detail: hops.map((h) => `${h.status} ${h.from} -> ${h.to}`).join(' ; '),
    });
  } else {
    attempts.push({ technique: 'redirect-chain', outcome: 'none', detail: `no redirects; final ${redactUrl(finalUrl)}` });
  }

  // Known-host (Pixeldrain) 403: try header variants, logging each, before
  // declaring a wall. Clean server fetch (no Sec-Fetch/Origin/Referer) is
  // the default above; variants prove whether UA/referer matter vs ASN flag.
  if (known?.pixeldrainId && response.status === 403) {
    attempts.push({ technique: 'known-pixeldrain-probe', outcome: 'wall', detail: 'clean server fetch (desktop UA, no Sec-Fetch/Origin/Referer) -> HTTP 403' });
    const variants = [
      { name: 'mobile-ua-clean', headers: { 'User-Agent': MOBILE_UA, Range: 'bytes=0-0', Accept: '*/*' }, allowReferer: false },
      { name: 'desktop-ua-same-origin-referer', headers: { 'User-Agent': DESKTOP_UA, Range: 'bytes=0-0', Accept: '*/*', Referer: `${new URL(effectiveUrl).origin}/` }, allowReferer: true },
    ];
    for (const v of variants) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      const r = await fetchManual(effectiveUrl, { headers: v.headers, jar, hops, allowReferer: v.allowReferer });
      attempts.push({ technique: 'known-pixeldrain-probe', outcome: r.response.ok ? 'found' : 'wall', detail: `variant ${v.name} -> HTTP ${r.response.status}` });
      response = r.response; finalUrl = r.finalUrl;
      if (response.ok) break;
    }
    if (!response.ok) {
      attempts.push({ technique: 'known-pixeldrain-probe', outcome: 'wall', detail: 'all header variants 403 — not a header signal; Cloudflare egress ASN/IP is likely flagged by Pixeldrain' });
    }
  }

  let contentType = response.headers.get('content-type') || '';
  let disposition = response.headers.get('content-disposition') || '';
  if (response.ok && (isZipContentType(contentType) || looksLikeZipUrl(finalUrl, disposition)
      || await hasZipMagic(finalUrl, contentType, disposition, jar))) {
    try { await response.body?.cancel(); } catch { /* ignore */ }
    attempts.push({ technique: 'zip-stream', outcome: 'found', detail: `HTTP ${response.status} ${contentType} ZIP archive; probing entry headers (not parsing as page)` });
    const zip = await probeZipWorker(finalUrl, { jar, attempts });
    return {
      type: 'zip',
      url: finalUrl,
      filename: zip.innerFilename,
      ...(zip.innerSize ? { size: zip.innerSize } : {}),
      zip,
      via: 'zip-stream',
      attempts,
      hops,
      subtitles: [],
      candidates: [{ url: finalUrl, kind: 'file', score: 100, technique: 'zip-stream', techniques: ['zip-stream'], validated: true, filename: zip.innerFilename }],
    };
  }
  if (isMediaResponse(response, finalUrl) && response.status >= 200 && response.status < 300) {
    const sizeHeader = response.headers.get('content-range')?.match(/\/(\d+)$/)?.[1]
      || response.headers.get('content-length');
    try { await response.body?.cancel(); } catch { /* ignore */ }
    attempts.push({
      technique: 'direct-sniff',
      outcome: 'found',
      detail: `HTTP ${response.status} ${contentType || 'no content-type'}${disposition ? ` disposition ${disposition}` : ''} at ${redactUrl(finalUrl)}`,
    });
    return {
      type: 'file',
      url: finalUrl,
      contentType: contentType || null,
      filename: filenameFromDispositionOrUrl(finalUrl, disposition),
      size: sizeHeader ? Number(sizeHeader) : null,
      via: known?.url ? known.technique : initialForm ? 'form-follow' : 'direct-sniff',
      attempts,
      hops,
      subtitles: [],
      candidates: [{ url: finalUrl, kind: mediaKind(finalUrl) || 'file', score: 100, technique: 'direct-sniff', techniques: ['direct-sniff'], validated: true }],
    };
  }
  attempts.push({
    technique: 'direct-sniff',
    outcome: response.status >= 400 ? 'wall' : 'none',
    detail: `probe -> HTTP ${response.status} ${contentType || 'no content-type'}${response.headers.get('content-range') ? ` content-range ${response.headers.get('content-range')}` : ''}${response.headers.get('accept-ranges') ? ` accept-ranges ${response.headers.get('accept-ranges')}` : ''} is not media`,
  });

  if (response.ok && (/^(image|font)\//i.test(contentType) || /application\/(x-rar|x-7z|x-tar|gzip|x-bzip2|pdf)/i.test(contentType))) {
    const declared = Number(response.headers.get('content-length'));
    try { await response.body?.cancel(); } catch { /* ignore */ }
    const reason = `HTTP ${response.status} ${contentType}${Number.isFinite(declared) ? ` (${declared} bytes)` : ''} at ${redactUrl(finalUrl)} is a binary/archive download, not playable media or a page — refusing to read it as page text.`;
    attempts.push({ technique: 'binary-body', outcome: 'wall', detail: reason });
    return {
      type: 'page', url: finalUrl, status: response.status, title: null, captcha: false,
      walls: [], candidates: [], subtitles: [], forms: [], iframes: [], apiEndpoints: [],
      buttons: [], wait: null, countdown: null, attempts, hops,
      httpError: {
        status: response.status, contentType, bodySnippet: '', code: null, reason,
        nextAction: 'Paste the original download-page link, or extract the archive and stream the media file directly. (ZIP-wrapped media is handled automatically.)',
        url: finalUrl,
      },
    };
  }

  let preReadBody = null;
  if (response.status >= 400 && !initialForm) {
    // JSON/text error body: diagnose specifically and short-circuit. Running
    // the HTML extractor ladder over an API error (Pixeldrain 403 JSON) only
    // produces bogus walls.
    preReadBody = await readTextLimited(response, 64 * 1024);
    const isHtml = /text\/html/i.test(contentType) || /^\s*<(?:!doctype|html)/i.test(preReadBody);
    if (!isHtml) {
      const described = describeHttpError({
        status: response.status, contentType, body: preReadBody, url: finalUrl, proxyConfigured: true,
      });
      attempts.push({ technique: 'error-body', outcome: 'wall', detail: described.reason });
      attempts.push({ technique: 'extractor-ladder', outcome: 'none', detail: 'skipped: JSON/text error body, not an HTML page' });
      return {
        type: 'page',
        url: finalUrl,
        status: response.status,
        title: null,
        captcha: false,
        walls: [],
        candidates: [],
        subtitles: [],
        forms: [],
        iframes: [],
        apiEndpoints: [],
        buttons: [],
        wait: null,
        countdown: null,
        attempts,
        hops,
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
  } else if (response.status === 206 && !initialForm) {
    // Range honoured for a non-media body: probe got 1 byte of a page.
    try { await response.body?.cancel(); } catch { /* ignore */ }
    ({ response, finalUrl } = await fetchManual(effectiveUrl, {
      headers: { 'User-Agent': DESKTOP_UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      jar, hops,
    }));
    contentType = response.headers.get('content-type') || '';
    disposition = response.headers.get('content-disposition') || '';
  }

  const html = preReadBody ?? (await readTextLimited(response, HTML_LIMIT));
  const extracted = extractAll(html, finalUrl);
  // Header-based wall signals (e.g. cf-mitigated) supplement body markers.
  const headerWalls = detectWalls('', response.status, Object.fromEntries(response.headers.entries()));
  for (const w of headerWalls) {
    if (!extracted.walls.some((x) => x.type === w.type)) extracted.walls.push(w);
  }
  if (known?.apiUrl && !extracted.apiEndpoints.includes(known.apiUrl)) extracted.apiEndpoints.unshift(known.apiUrl);

  const page = {
    type: 'page',
    url: finalUrl,
    status: response.status,
    title: extracted.title,
    captcha: extracted.captcha || headerWalls.length > 0,
    walls: extracted.walls,
    candidates: extracted.candidates,
    subtitles: extracted.subtitles,
    forms: extracted.forms,
    iframes: extracted.iframes,
    apiEndpoints: extracted.apiEndpoints,
    buttons: extracted.buttons,
    wait: extracted.countdown,
    countdown: extracted.countdown,
    attempts: [...attempts],
    hops,
  };
  mergeExtracted(page, { ...extracted, candidates: [], subtitles: [] }, '');
  page.attempts = [...attempts, ...extracted.attempts];

  let winner = null;
  if (page.candidates.length) {
    winner = await validateCandidates(page.candidates, { pageUrl: finalUrl, jar, attempts: page.attempts });
  }

  // Technique ladder continues only while nothing has validated.
  if (!winner && depth < 3 && extracted.iframes.length) {
    for (const iframeUrl of extracted.iframes.slice(0, 3)) {
      if (visited.has(iframeUrl)) {
        page.attempts.push({ technique: 'iframe-recursion', outcome: 'none', detail: `cycle guard skipped ${redactUrl(iframeUrl)}` });
        continue;
      }
      page.attempts.push({ technique: 'iframe-recursion', outcome: 'found', detail: `following iframe ${redactUrl(iframeUrl)} at depth ${depth + 1}` });
      try {
        const sub = await resolvePage(iframeUrl, { jar, attempts: [], hops, depth: depth + 1, visited });
        if (sub?.type === 'file') {
          page.attempts.push(...sub.attempts.map((a) => ({ ...a, technique: `iframe>${a.technique}` })));
          mergeExtracted(page, { candidates: sub.candidates, subtitles: sub.subtitles || [], attempts: [], walls: [], title: null, countdown: null }, 'iframe');
          winner = page.candidates.find((c) => c.validated) || null;
          if (winner) break;
        } else if (sub) {
          mergeExtracted(page, { ...sub, attempts: sub.attempts }, 'iframe');
          winner = await validateCandidates(page.candidates, { pageUrl: finalUrl, jar, attempts: page.attempts });
          if (winner) break;
        }
      } catch (err) {
        page.attempts.push({ technique: 'iframe-recursion', outcome: 'error', detail: `${redactUrl(iframeUrl)}: ${err?.message || err}` });
      }
    }
  }

  if (!winner && extracted.apiEndpoints.length) {
    for (const apiUrl of extracted.apiEndpoints.slice(0, 3)) {
      page.attempts.push({ technique: 'api-follow', outcome: 'found', detail: `following API endpoint once: ${redactUrl(apiUrl)}` });
      try {
        const { response: apiRes, finalUrl: apiFinal } = await fetchManual(apiUrl, {
          headers: {
            'User-Agent': DESKTOP_UA,
            Referer: finalUrl,
            Accept: 'application/json,text/html,*/*',
            'X-Requested-With': 'XMLHttpRequest',
          },
          jar, hops, allowReferer: true,
        });
        const apiCt = apiRes.headers.get('content-type') || '';
        if (isMediaResponse(apiRes, apiFinal) && apiRes.status >= 200 && apiRes.status < 300) {
          try { await apiRes.body?.cancel(); } catch { /* ignore */ }
          const map = new Map(page.candidates.map((c) => [c.url, c]));
          addCandidate(map, apiFinal, finalUrl, 90, 'api-follow');
          page.candidates = [...map.values()];
        } else {
          const text = await readTextLimited(apiRes, HTML_LIMIT);
          let parsed = null;
          try { parsed = JSON.parse(text); } catch { /* HTML or plain text */ }
          if (parsed !== null) {
            const map = new Map(page.candidates.map((c) => [c.url, c]));
            const subMap = new Map(page.subtitles.map((s) => [s.url, s]));
            const found = recursiveJsonSearch(parsed, apiFinal, map, subMap, 'api-json-search');
            page.candidates = [...map.values()].sort((a, b) => b.score - a.score);
            page.subtitles = [...subMap.values()];
            page.attempts.push({ technique: 'api-json-search', outcome: found ? 'found' : 'none', detail: `${found} candidate(s) in JSON from ${redactUrl(apiUrl)} (HTTP ${apiRes.status} ${apiCt})` });
          } else {
            mergeExtracted(page, extractAll(text, apiFinal), 'api');
          }
        }
        winner = await validateCandidates(page.candidates, { pageUrl: finalUrl, jar, attempts: page.attempts });
        if (winner) break;
      } catch (err) {
        page.attempts.push({ technique: 'api-follow', outcome: 'error', detail: `${redactUrl(apiUrl)}: ${err?.message || err}` });
      }
    }
  }

  if (!winner && !initialForm) {
    const form = extracted.forms.find((f) => f.score >= 50 && !f.hasPassword);
    if (form) {
      page.attempts.push({ technique: 'form-follow', outcome: 'found', detail: `auto-following download form (score ${form.score}) ${form.method} ${redactUrl(form.action)}` });
      try {
        const sub = await resolvePage(finalUrl, {
          jar, attempts: [], hops, depth: depth + 1, visited: new Set(visited), initialForm: form,
        });
        if (sub?.type === 'file') {
          sub.attempts = [...page.attempts, ...sub.attempts];
          sub.subtitles = page.subtitles;
          return sub;
        }
        if (sub) {
          mergeExtracted(page, sub, 'form');
          if (sub.forms?.length) page.forms = sub.forms;
          winner = await validateCandidates(page.candidates, { pageUrl: finalUrl, jar, attempts: page.attempts });
        }
      } catch (err) {
        page.attempts.push({ technique: 'form-follow', outcome: 'error', detail: `${redactUrl(form.action)}: ${err?.message || err}` });
      }
    } else {
      page.attempts.push({ technique: 'form-follow', outcome: 'none', detail: extracted.forms.length ? 'forms present but none scored as a public download form' : 'no form to follow' });
    }
  }

  if (!winner && extracted.metaRefresh && depth < 3 && !visited.has(extracted.metaRefresh.url)) {
    page.attempts.push({ technique: 'meta-refresh-follow', outcome: 'found', detail: `following meta refresh to ${redactUrl(extracted.metaRefresh.url)}` });
    try {
      const sub = await resolvePage(extracted.metaRefresh.url, { jar, attempts: [], hops, depth: depth + 1, visited });
      if (sub?.type === 'file') {
        sub.attempts = [...page.attempts, ...sub.attempts];
        return sub;
      }
      if (sub) {
        mergeExtracted(page, sub, 'meta-refresh');
        winner = await validateCandidates(page.candidates, { pageUrl: finalUrl, jar, attempts: page.attempts });
      }
    } catch (err) {
      page.attempts.push({ technique: 'meta-refresh-follow', outcome: 'error', detail: `${err?.message || err}` });
    }
  }

  if (!winner && depth < 3) {
    const button = extracted.buttons.find((b) => b.score >= 40 && !mediaKind(b.url) && !visited.has(b.url));
    if (button) {
      page.attempts.push({ technique: 'button-follow', outcome: 'found', detail: `following scored button "${button.text}" (${button.score}) to ${redactUrl(button.url)}` });
      try {
        const sub = await resolvePage(button.url, { jar, attempts: [], hops, depth: depth + 1, visited });
        if (sub?.type === 'file') {
          sub.attempts = [...page.attempts, ...sub.attempts];
          return sub;
        }
        if (sub) {
          mergeExtracted(page, sub, 'button');
          winner = await validateCandidates(page.candidates, { pageUrl: finalUrl, jar, attempts: page.attempts });
        }
      } catch (err) {
        page.attempts.push({ technique: 'button-follow', outcome: 'error', detail: `${err?.message || err}` });
      }
    }
  }

  if (!winner) {
    // Labelled URL mutations, probed like any other candidate.
    const mutationSources = [finalUrl, page.candidates[0]?.url].filter(Boolean);
    const mutations = [];
    for (const source of mutationSources) {
      try {
        const u = new URL(source);
        if (u.protocol === 'http:') {
          const v = new URL(u.toString());
          v.protocol = 'https:';
          mutations.push({ url: v.toString(), label: 'https-upgrade' });
        }
        for (const [k, val] of [['download', '1'], ['dl', '1']]) {
          if (u.searchParams.get(k) !== val) {
            const v = new URL(u.toString());
            v.searchParams.set(k, val);
            mutations.push({ url: v.toString(), label: `?${k}=${val}` });
          }
        }
      } catch { /* ignore */ }
    }
    const seenMutations = new Set();
    for (const mutation of mutations.slice(0, 4)) {
      if (seenMutations.has(mutation.url) || page.candidates.some((c) => c.url === mutation.url)) continue;
      seenMutations.add(mutation.url);
      const probe = { url: mutation.url, kind: mediaKind(mutation.url) || 'file', score: 60, technique: `url-mutation:${mutation.label}`, techniques: [`url-mutation:${mutation.label}`] };
      const result = await probeCandidate(probe, { pageUrl: finalUrl, jar, attempts: page.attempts });
      page.attempts.push({
        technique: `url-mutation:${mutation.label}`,
        outcome: result.validated ? 'found' : 'none',
        detail: `${redactUrl(mutation.url)} ${result.validated ? 'validated' : 'did not validate'}`,
      });
      if (result.validated) {
        Object.assign(probe, result);
        page.candidates.unshift(probe);
        winner = probe;
        break;
      }
    }
  }

  page.candidates.sort((a, b) => Number(b.validated || false) - Number(a.validated || false) || b.score - a.score);
  page.best = page.candidates.find((c) => c.validated) || page.candidates[0] || null;
  if (page.countdown && !winner) {
    page.attempts.push({
      technique: 'countdown-wait',
      outcome: 'none',
      detail: `returning wait info (${page.countdown.seconds}s); frontend may retry after the wait`,
    });
  }
  return page;
}

// --------------------------------------------------------------------- HLS
export function rewriteHls(text, baseUrl, proxyBase = '', token = '') {
  let base = String(proxyBase || '').replace(/\/+$/, '');
  base = base.replace(/\/(proxy|hls)$/, '');
  const wrap = (rawUri) => {
    const uri = String(rawUri).trim();
    if (!uri || /^(data|blob):/i.test(uri)) return rawUri;
    let abs;
    try {
      abs = new URL(uri, baseUrl);
    } catch {
      return rawUri;
    }
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return rawUri;
    const route = abs.pathname.toLowerCase().endsWith('.m3u8') ? 'hls' : 'proxy';
    const tokenPart = token ? `&token=${encodeURIComponent(token)}` : '';
    return `${base}/${route}?url=${encodeURIComponent(abs.toString())}${tokenPart}`;
  };
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI=(["'])(.*?)\1/g, (_, quote, uri) => `URI=${quote}${wrap(uri)}${quote}`);
      }
      return wrap(trimmed);
    })
    .join('\n');
}

// -------------------------------------------------------------------- HTTP
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Authorization, X-LinkStream-Token, Content-Type',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, Content-Disposition',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
  });
}

function timingSafeEqual(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  let diff = left.length ^ right.length;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) {
    diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return diff === 0 && left.length > 0;
}

function suppliedToken(request, url) {
  const auth = request.headers.get('authorization') || '';
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return request.headers.get('x-linkstream-token') || url.searchParams.get('token') || '';
}

function checkAuth(request, url, env) {
  const expected = env?.LINKSTREAM_TOKEN;
  if (!expected) {
    return {
      error: jsonResponse(
        { error: 'LINKSTREAM_TOKEN secret is not configured on the Worker; refusing to run as an open proxy. Set it with: wrangler secret put LINKSTREAM_TOKEN' },
        500,
      ),
    };
  }
  const supplied = suppliedToken(request, url);
  if (!timingSafeEqual(supplied, expected)) {
    return { error: jsonResponse({ error: 'Unauthorized: missing or wrong LinkStream token' }, 401) };
  }
  return { token: supplied };
}

async function handleResolve(request, url, env) {
  const auth = checkAuth(request, url, env);
  if (auth.error) return auth.error;
  let target = url.searchParams.get('url');
  let form = null;
  if (request.method === 'POST') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'POST /resolve requires a JSON body {url, form?: {action, fields}}' }, 400);
    }
    target = body?.url || target;
    form = body?.form || null;
    if (form && (!form.action || typeof form.fields !== 'object' || form.fields === null)) {
      return jsonResponse({ error: 'form must be {action, fields:{...}}' }, 400);
    }
  }
  if (!target) return jsonResponse({ error: 'Missing required ?url= parameter' }, 400);
  try {
    validateTargetUrl(target);
    if (form) validateTargetUrl(resolveUrl(form.action, target) || form.action);
  } catch (err) {
    return jsonResponse({ error: err.message }, 400);
  }
  try {
    const result = await resolvePage(target, { initialForm: form });
    if (!result) return jsonResponse({ error: `Could not resolve ${redactUrl(target)} (cycle guard)` }, 502);
    return jsonResponse(result);
  } catch (err) {
    const status = /Blocked host|Only http|Invalid URL|embedded credentials/.test(err?.message || '') ? 400 : 502;
    return jsonResponse({ error: `Resolve failed for ${redactUrl(target)}: ${redactText(err?.message || err)}` }, status);
  }
}

async function handleProxy(request, url, env) {
  const auth = checkAuth(request, url, env);
  if (auth.error) return auth.error;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse({ error: 'Method not allowed: /proxy supports GET and HEAD' }, 405);
  }
  const target = url.searchParams.get('url');
  if (!target) return jsonResponse({ error: 'Missing required ?url= parameter' }, 400);
  let targetUrl;
  try {
    targetUrl = validateTargetUrl(target);
  } catch (err) {
    return jsonResponse({ error: err.message }, 400);
  }
  const refererParam = url.searchParams.get('referer');
  let referer = `${targetUrl.origin}/`;
  if (refererParam) {
    try {
      const r = new URL(refererParam);
      if ((r.protocol === 'http:' || r.protocol === 'https:') && !isBlockedHost(r.hostname)) referer = r.toString();
    } catch { /* keep origin referer */ }
  }
  const headers = {
    'User-Agent': DESKTOP_UA,
    Accept: request.headers.get('accept') || '*/*',
  };
  const range = request.headers.get('range');
  if (range) headers.Range = range;
  const ifRange = request.headers.get('if-range');
  if (ifRange) headers['If-Range'] = ifRange;
  try {
    // Clean server fetch first (no Sec-Fetch/Origin/Referer — Pixeldrain
    // hotlink trigger); same-origin Referer variant only on 403.
    let variant = 'clean';
    let { response } = await fetchManual(targetUrl.toString(), {
      method: request.method,
      headers,
      jar: new CookieJar(),
      timeoutMs: 0, // never abort a streaming body
    });
    if (response.status === 403) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      variant = 'same-origin-referer';
      ({ response } = await fetchManual(targetUrl.toString(), {
        method: request.method,
        headers: { ...headers, Referer: referer },
        jar: new CookieJar(),
        timeoutMs: 0,
        allowReferer: true,
      }));
    }
    const outHeaders = { ...CORS_HEADERS, 'x-linkstream-upstream-variant': variant };
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
      const value = response.headers.get(name);
      if (value) outHeaders[name] = value;
    }
    return new Response(request.method === 'HEAD' ? null : response.body, {
      status: response.status,
      headers: outHeaders,
    });
  } catch (err) {
    const status = /Blocked host|Only http|Invalid URL/.test(err?.message || '') ? 400 : 502;
    return jsonResponse({ error: `Proxy failed for ${redactUrl(target)}: ${redactText(err?.message || err)}` }, status);
  }
}

async function handleHls(request, url, env) {
  const auth = checkAuth(request, url, env);
  if (auth.error) return auth.error;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse({ error: 'Method not allowed: /hls supports GET and HEAD' }, 405);
  }
  const target = url.searchParams.get('url');
  if (!target) return jsonResponse({ error: 'Missing required ?url= parameter' }, 400);
  try {
    validateTargetUrl(target);
  } catch (err) {
    return jsonResponse({ error: err.message }, 400);
  }
  const refererParam = url.searchParams.get('referer');
  const headers = {
    'User-Agent': DESKTOP_UA,
    Accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,*/*',
  };
  if (refererParam) {
    try {
      const r = new URL(refererParam);
      if ((r.protocol === 'http:' || r.protocol === 'https:') && !isBlockedHost(r.hostname)) headers.Referer = r.toString();
    } catch { /* ignore bad referer */ }
  }
  try {
    const { Referer: _dropReferer, ...cleanHeaders } = headers;
    let { response, finalUrl } = await fetchManual(target, { headers: cleanHeaders, jar: new CookieJar() });
    if (response.status === 403 && headers.Referer) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      ({ response, finalUrl } = await fetchManual(target, { headers, jar: new CookieJar(), allowReferer: true }));
    }
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      const status = [401, 403, 404, 410, 429].includes(response.status) ? response.status : 502;
      return jsonResponse(
        { error: `HLS manifest fetch failed: upstream HTTP ${response.status} for ${redactUrl(target)}`, upstreamStatus: response.status },
        status,
      );
    }
    const text = await readTextLimited(response, MANIFEST_LIMIT);
    if (!text.includes('#EXTM3U')) {
      return jsonResponse(
        { error: `Upstream response for ${redactUrl(target)} is not an HLS manifest (no #EXTM3U; content-type ${response.headers.get('content-type') || 'unknown'})` },
        502,
      );
    }
    const rewritten = rewriteHls(text, finalUrl, url.origin, auth.token);
    return new Response(request.method === 'HEAD' ? null : rewritten, {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'private, no-store',
        ...CORS_HEADERS,
      },
    });
  } catch (err) {
    const status = /Blocked host|Only http|Invalid URL/.test(err?.message || '') ? 400 : 502;
    return jsonResponse({ error: `HLS failed for ${redactUrl(target)}: ${redactText(err?.message || err)}` }, status);
  }
}

export default {
  async fetch(request, env = {}, ctx = undefined) {
    void ctx;
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'Access-Control-Max-Age': '86400' } });
    }
    if (url.pathname === '/health') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return jsonResponse({ error: 'Method not allowed: /health supports GET' }, 405);
      }
      return jsonResponse({ ok: true, service: 'linkstream-proxy' });
    }
    if (url.pathname === '/resolve') {
      if (request.method !== 'GET' && request.method !== 'POST') {
        return jsonResponse({ error: 'Method not allowed: /resolve supports GET and POST' }, 405);
      }
      return handleResolve(request, url, env);
    }
    if (url.pathname === '/proxy') return handleProxy(request, url, env);
    if (url.pathname === '/hls') return handleHls(request, url, env);
    return jsonResponse({ error: `Unknown route ${url.pathname}; use /health, /resolve, /proxy, or /hls` }, 404);
  },
};
