// LinkStream chunk engine — parallel Range downloader with OPFS/IndexedDB/memory
// storage, priority scheduling (urgent > playhead window > sequential fill),
// resume via a persisted bitmap, retries with backoff, and AIMD concurrency.
//
// Browser ESM, zero dependencies. Top-level code touches no browser APIs, so
// the pure helpers below can be imported and unit-tested under Node.
//
// Byte ranges in this module are [start, end) — end is EXCLUSIVE — except on
// the wire, where the HTTP Range header uses an inclusive end (end - 1).

export const DEFAULT_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB
export const MAX_GRID_CELLS = 600;
const MAX_ATTEMPTS = 5; // per chunk, stated in logs; only retryable failures use them

// ---------------------------------------------------------------------------
// Pure helpers (no browser APIs — covered by tests/chunk-engine.test.mjs)
// ---------------------------------------------------------------------------

/** All chunk ranges for a file: [{index, start, end, length}], end exclusive. */
export function chunkRanges(size, chunkSize) {
  if (!Number.isFinite(size) || size < 0) throw new RangeError(`bad size: ${size}`);
  if (!Number.isFinite(chunkSize) || chunkSize <= 0) throw new RangeError(`bad chunkSize: ${chunkSize}`);
  const out = [];
  for (let start = 0, index = 0; start < size; start += chunkSize, index++) {
    const end = Math.min(size, start + chunkSize);
    out.push({ index, start, end, length: end - start });
  }
  return out;
}

export function chunkCount(size, chunkSize) {
  return size <= 0 ? 0 : Math.ceil(size / chunkSize);
}

/** Indices of chunks covering [start, end). */
export function chunksForRange(start, end, chunkSize, totalChunks) {
  if (end <= start) return [];
  const first = Math.floor(start / chunkSize);
  const last = Math.min(totalChunks - 1, Math.floor((end - 1) / chunkSize));
  const out = [];
  for (let i = first; i <= last; i++) out.push(i);
  return out;
}

/** Merge a 0/1 bitmap into downloaded byte ranges [[start, endExclusive], …]. */
export function mergeRanges(bitmap, chunkSize, size) {
  const ranges = [];
  let runStart = -1;
  for (let i = 0; i < bitmap.length; i++) {
    if (bitmap[i] && runStart < 0) runStart = i;
    if ((!bitmap[i] || i === bitmap.length - 1) && runStart >= 0) {
      const lastIdx = bitmap[i] ? i : i - 1;
      ranges.push([runStart * chunkSize, Math.min(size, (lastIdx + 1) * chunkSize)]);
      runStart = -1;
    }
  }
  return ranges;
}

/**
 * Pick the next chunk to fetch, or -1 when nothing is schedulable.
 * Priority: urgent (read() waiters / explicit seek) first, then the playhead
 * window (next `windowSize` chunks from the playhead chunk), then fill
 * FORWARD from the playhead to end-of-file, and only then wrap around to
 * fill the skipped middle (v1.0.4 seek logic: skip ahead → that part
 * downloads and plays, the middle does NOT download before it; the fill
 * eventually wraps so the file still completes to 100%).
 * Already-downloaded and in-flight chunks are skipped, so a seek's urgent
 * chunks jump ahead of any queued sequential work.
 *
 * state: {bitmap, inFlight:Set|Array, urgent:Set|Array, playheadChunk, windowSize}
 */
export function pickNextChunk(state) {
  const { bitmap, playheadChunk = 0, windowSize = 8, fillHold = false } = state;
  const inFlight = state.inFlight instanceof Set ? state.inFlight : new Set(state.inFlight || []);
  const urgent = state.urgent instanceof Set ? state.urgent : new Set(state.urgent || []);
  const free = (i) => i >= 0 && i < bitmap.length && !bitmap[i] && !inFlight.has(i);

  for (const i of [...urgent].sort((a, b) => a - b)) if (free(i)) return i;
  const from = Math.max(0, Math.min(playheadChunk, Math.max(0, bitmap.length - 1)));
  for (let i = from; i < Math.min(bitmap.length, from + windowSize); i++) if (free(i)) return i;
  // Seek hold (v1.0.4): while urgent seek/demux chunks are pending,
  // sequential fill is paused — every slot serves the seek target.
  if (fillHold && urgent.size) return -1;
  // Fill forward from the seek/playhead point first — the skipped middle
  // must not download before the part the user jumped to (v1.0.4).
  for (let i = from; i < bitmap.length; i++) if (free(i)) return i;
  // Wrap: only once everything from the playhead to EOF is present do we
  // backfill the middle, so the file still completes to 100%.
  for (let i = 0; i < from; i++) if (free(i)) return i;
  return -1;
}

/** Serialize a bitmap to a compact "0101…" string for localStorage / SW mapping. */
export function serializeBitmap(bitmap) {
  let s = '';
  for (let i = 0; i < bitmap.length; i++) s += bitmap[i] ? '1' : '0';
  return s;
}

/**
 * Restore a persisted bitmap. Returns a Uint8Array only when the saved meta
 * matches this file exactly (same size + chunkSize + chunk count) and the
 * storage it described was persistent; otherwise null (start fresh).
 */
export function restoreBitmap(saved, { size, chunkSize, totalChunks }) {
  if (!saved || typeof saved !== 'object') return null;
  if (saved.size !== size || saved.chunkSize !== chunkSize) return null;
  if (saved.storageKind === 'memory') return null; // memory store died with the tab
  if (typeof saved.bitmap !== 'string' || saved.bitmap.length !== totalChunks) return null;
  const out = new Uint8Array(totalChunks);
  for (let i = 0; i < totalChunks; i++) out[i] = saved.bitmap[i] === '1' ? 1 : 0;
  return out;
}

/** Aggregate a bitmap to at most maxCells cells, each 0..1 (fraction present). */
export function aggregateBitmap(bitmap, maxCells = MAX_GRID_CELLS) {
  if (bitmap.length <= maxCells) return Array.from(bitmap, (b) => (b ? 1 : 0));
  const per = bitmap.length / maxCells;
  const out = new Array(maxCells).fill(0);
  for (let cell = 0; cell < maxCells; cell++) {
    const s = Math.floor(cell * per);
    const e = Math.max(s + 1, Math.floor((cell + 1) * per));
    let hit = 0;
    for (let i = s; i < e; i++) if (bitmap[i]) hit++;
    out[cell] = hit / (e - s);
  }
  return out;
}

/** Downloaded byte count implied by a bitmap (last chunk may be short). */
export function downloadedBytesFor(bitmap, chunkSize, size) {
  let bytes = 0;
  for (let i = 0; i < bitmap.length; i++) {
    if (bitmap[i]) bytes += Math.min(chunkSize, size - i * chunkSize);
  }
  return bytes;
}

/**
 * Classify an HTTP status for retry/diagnosis decisions.
 * Retry (with backoff) ONLY for 429 / 5xx / network — a 403 mid-download is
 * almost always an expired or IP-bound token and needs a re-resolve, not a
 * retry storm; 404/410 mean the file is gone.
 */
export function classifyHttpStatus(status) {
  if (status === 403 || status === 401) {
    return { kind: 'forbidden', retryable: false, hint: '403 — link token likely expired or IP-bound; re-resolve the link for a fresh URL' };
  }
  if (status === 404 || status === 410) {
    return { kind: 'not-found', retryable: false, hint: `${status} — file not found at this URL (deleted or link expired)` };
  }
  if (status === 429) {
    return { kind: 'rate-limited', retryable: true, hint: '429 — host is rate-limiting; backing off' };
  }
  if (status >= 500) {
    return { kind: 'server-error', retryable: true, hint: `${status} — host/server error; backing off` };
  }
  if (status === 416) {
    return { kind: 'range-not-satisfiable', retryable: false, hint: '416 — range not satisfiable; file size may have changed, re-probe' };
  }
  return { kind: 'http-error', retryable: false, hint: `HTTP ${status}` };
}

/** Small stable hash (FNV-1a) → hex, used to name OPFS files / storage keys. */
export function hashString(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/** Hostname of a URL for logs — never includes query strings (tokens live there). */
export function hostOf(url) {
  try { return new URL(url).hostname; } catch { return 'unknown-host'; }
}

/** Redact token-like query params from a URL before it goes anywhere near a log. */
export function redactUrl(url) {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (/token|key|sig|auth|pass|secret|expires?|hmac|policy/i.test(key)) {
        u.searchParams.set(key, 'REDACTED');
      }
    }
    return u.toString();
  } catch {
    return String(url).replace(/([?&][^=]*(?:token|key|sig|auth|secret)[^=]*=)[^&]*/gi, '$1REDACTED');
  }
}

export function proxyUrlFor(url, proxyBase, token) {
  const base = String(proxyBase).replace(/\/+$/, '');
  let out = `${base}/proxy?url=${encodeURIComponent(url)}`;
  if (token) out += `&token=${encodeURIComponent(token)}`;
  return out;
}

function filenameFrom(url, contentDisposition) {
  if (contentDisposition) {
    const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(contentDisposition);
    if (star) { try { return decodeURIComponent(star[1].trim()); } catch { /* fall through */ } }
    const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(contentDisposition);
    if (plain) return plain[1].trim();
  }
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    if (last) return decodeURIComponent(last);
  } catch { /* ignore */ }
  return 'video';
}

/** Emit a structured log event; tolerates log callbacks that expect strings. */
function emitLog(log, event) {
  if (typeof log !== 'function') return;
  try { log({ time: Date.now(), ...event }); } catch { /* logger must never break downloads */ }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Storage backends: OPFS (preferred) → IndexedDB → memory
// ---------------------------------------------------------------------------

class OpfsStore {
  constructor(name, log) {
    this.kind = 'opfs'; this.name = name; this.log = log;
    this._writeQueue = Promise.resolve();
    this._worker = null; this._rpcId = 0; this._rpcPending = new Map();
    this.syncWrites = false; // true once the sync-access worker proves out
  }
  async init() {
    this.dir = await navigator.storage.getDirectory();
    this.handle = await this.dir.getFileHandle(this.name, { create: true });
    // v1.0.4 throughput fix: main-thread createWritable({keepExistingData})
    // copies the whole existing file into a swap file on EVERY chunk
    // write — throughput decays O(file size) (Surya R2 test: 0.48 ->
    // 0.04 MB/s). Sync access handles in a dedicated worker write in
    // place at an offset, no copy. Fall back to the legacy path (labelled
    // in log) only if the worker/sync-handle probe fails.
    try {
      if (typeof Worker === 'undefined') throw new Error('Worker undefined');
      this._worker = new Worker(new URL('./opfs-worker.js', import.meta.url), { type: 'module' });
      this._worker.onmessage = (ev) => {
        const { id, ok, bytes, error, ms } = ev.data || {};
        const pending = this._rpcPending.get(id);
        if (!pending) return;
        this._rpcPending.delete(id);
        if (ok) pending.resolve({ bytes, ms });
        else pending.reject(new Error(error || 'opfs worker error'));
      };
      this._worker.onerror = (e) => {
        for (const p of this._rpcPending.values()) p.reject(new Error(`opfs worker error: ${e.message || 'unknown'}`));
        this._rpcPending.clear();
      };
      await this._rpc({ op: 'ping' }, 5000);
      this.syncWrites = true;
      emitLog(this.log, { stage: 'chunk', technique: 'storage', status: 'ok', detail: 'OPFS sync-access worker writes (in-place, no swap-file copy — throughput must not decay as file grows)' });
    } catch (err) {
      this.syncWrites = false;
      try { this._worker?.terminate(); } catch { /* ignore */ }
      this._worker = null;
      emitLog(this.log, { stage: 'chunk', technique: 'storage', status: 'warn', detail: `OPFS sync-access worker unavailable (${err.message}) — legacy swap-file writes, throughput may decay on large files` });
    }
    return this;
  }
  _rpc(msg, timeoutMs = 30000, transfer = []) {
    return new Promise((resolve, reject) => {
      const id = ++this._rpcId;
      const timer = setTimeout(() => {
        this._rpcPending.delete(id);
        reject(new Error(`opfs worker ${msg.op} timeout (${timeoutMs}ms)`));
      }, timeoutMs);
      this._rpcPending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this._worker.postMessage({ id, name: this.name, ...msg }, transfer);
    });
  }
  async existingSize() {
    try { return (await this.handle.getFile()).size; } catch { return 0; }
  }
  writeChunk(_index, start, bytes) {
    const job = async () => {
      if (this.syncWrites && this._worker) {
        // Transfer a copy; caller may reuse its buffer.
        const copy = bytes.slice();
        await this._rpc({ op: 'write', start, bytes: copy }, 60000, [copy.buffer]);
        return;
      }
      const writable = await this.handle.createWritable({ keepExistingData: true });
      try {
        await writable.seek(start);
        await writable.write(bytes);
      } finally {
        await writable.close();
      }
    };
    this._writeQueue = this._writeQueue.then(job, job);
    return this._writeQueue;
  }
  async readRange(start, end) {
    if (this.syncWrites && this._worker) {
      // Serialized with writes through the same queue: a read never races
      // a sync handle held by an in-flight write.
      const job = async () => {
        const { bytes } = await this._rpc({ op: 'read', start, end }, 60000);
        const out = new Uint8Array(end - start);
        if (bytes?.length) out.set(bytes.subarray(0, out.length));
        return out;
      };
      const result = this._writeQueue.then(job, job);
      this._writeQueue = result.catch(() => {});
      return result;
    }
    const file = await this.handle.getFile();
    return new Uint8Array(await file.slice(start, end).arrayBuffer());
  }
  async blob(size, contentType) {
    await this._writeQueue.catch(() => {});
    const file = await this.handle.getFile();
    return file.slice(0, size, contentType || file.type || 'application/octet-stream');
  }
  async clear() {
    await this._writeQueue.catch(() => {});
    if (this.syncWrites && this._worker) {
      try { await this._rpc({ op: 'clear' }, 10000); return; } catch { /* fall through */ }
    }
    try { await this.dir.removeEntry(this.name); } catch { /* already gone */ }
  }
}

function idbOpen(dbName, storeName) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(storeName); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function idbTx(db, storeName, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const req = fn(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

class IdbStore {
  constructor(prefix) { this.kind = 'indexeddb'; this.prefix = prefix; }
  async init() { this.db = await idbOpen('linkstream-chunks', 'chunks'); return this; }
  async existingSize() { return -1; } // unknown; bitmap is trusted for IDB
  writeChunk(index, _start, bytes) {
    const copy = bytes.slice().buffer;
    return idbTx(this.db, 'chunks', 'readwrite', (s) => s.put(copy, `${this.prefix}:${index}`));
  }
  async readChunk(index) {
    const buf = await idbTx(this.db, 'chunks', 'readonly', (s) => s.get(`${this.prefix}:${index}`));
    return buf ? new Uint8Array(buf) : null;
  }
  async clear() {
    const keys = await idbTx(this.db, 'chunks', 'readonly', (s) => s.getAllKeys());
    const mine = (keys || []).filter((k) => String(k).startsWith(`${this.prefix}:`));
    await Promise.all(mine.map((k) => idbTx(this.db, 'chunks', 'readwrite', (s) => s.delete(k))));
  }
}

class MemoryStore {
  constructor() { this.kind = 'memory'; this.map = new Map(); }
  async init() { return this; }
  async existingSize() { return 0; }
  async writeChunk(index, _start, bytes) { this.map.set(index, bytes.slice()); }
  async readChunk(index) { return this.map.get(index) || null; }
  async clear() { this.map.clear(); }
}

// ---------------------------------------------------------------------------
// ChunkEngine
// ---------------------------------------------------------------------------

export class ChunkEngine {
  /**
   * Probe a file URL: try a direct 1-byte Range request first (this doubles
   * as the CORS test); if that fails and a proxy is configured, retry through
   * {proxyBase}/proxy?url=…&token=…. Returns which route worked in `via` and
   * the URL to actually fetch chunks from in `fetchUrl`.
   */
  static async probe(url, { proxyBase, token, log } = {}) {
    const attempts = [];
    const routes = [{ via: 'direct', technique: 'direct-turbo', fetchUrl: url }];
    if (proxyBase) routes.push({ via: 'proxy', technique: 'proxy-turbo', fetchUrl: proxyUrlFor(url, proxyBase, token) });

    let lastError = null;
    for (const route of routes) {
      const t0 = Date.now();
      try {
        const res = await fetch(route.fetchUrl, {
          headers: { Range: 'bytes=0-0' },
          credentials: 'omit',
          redirect: 'follow',
          referrerPolicy: 'no-referrer',
        });
        const ms = Date.now() - t0;
        if (res.status === 206) {
          const cr = res.headers.get('content-range') || '';
          const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(cr);
          const size = m ? Number(m[1]) : NaN;
          await res.arrayBuffer().catch(() => {});
          if (!Number.isFinite(size) || size <= 0) {
            // 206 arrived, so CORS read itself works; the host just does not
            // expose Content-Range (no Access-Control-Expose-Headers), so JS
            // cannot read the total. Proxy route exposes it — correct fallback.
            const err = new Error('206 range OK but Content-Range total not readable cross-origin (host sends no Access-Control-Expose-Headers for Content-Range) — cannot chunk direct; proxy route exposes it');
            err.kind = 'range-not-exposed';
            throw err;
          }
          const info = {
            size,
            contentType: res.headers.get('content-type') || 'application/octet-stream',
            filename: filenameFrom(url, res.headers.get('content-disposition')),
            acceptRanges: true,
            via: route.via,
            fetchUrl: route.fetchUrl,
            url,
          };
          emitLog(log, { stage: 'probe', technique: route.technique, host: hostOf(url), status: 'ok', ms, detail: `206 range OK, ${(size / 1048576).toFixed(1)} MiB, via ${route.via}` });
          return info;
        }
        if (res.status === 200) {
          // Server ignored Range. Don't download the whole file just to probe.
          const len = Number(res.headers.get('content-length'));
          try { await res.body?.cancel(); } catch { /* ignore */ }
          if (!Number.isFinite(len) || len <= 0) {
            throw new Error('server ignored Range (200) and sent no Content-Length — size unknown, cannot stream');
          }
          const info = {
            size: len,
            contentType: res.headers.get('content-type') || 'application/octet-stream',
            filename: filenameFrom(url, res.headers.get('content-disposition')),
            acceptRanges: false,
            via: route.via,
            fetchUrl: route.fetchUrl,
            url,
          };
          emitLog(log, { stage: 'probe', technique: route.technique, host: hostOf(url), status: 'ok', ms, detail: `200 (Range ignored) — single-stream mode, ${(len / 1048576).toFixed(1)} MiB, via ${route.via}` });
          return info;
        }
        const cls = classifyHttpStatus(res.status);
        // Capture the error body snippet (JSON/text): hosts like Pixeldrain
        // put the real reason there (hotlink_detected, *_captcha_required)
        // and the diagnosis engine needs it — a bare "403" misdiagnoses.
        let bodySnippet = '';
        const errCt = res.headers.get('content-type') || '';
        if (/json|text/i.test(errCt)) {
          bodySnippet = (await res.text().catch(() => ''))
            .replace(/\s+/g, ' ').trim()
            .replace(/([?&](?:token|key|auth|sign|signature|expires|hash|access_token|api_key)=)[^&\s"'<>]+/gi, '$1REDACTED')
            .slice(0, 300);
        } else {
          try { await res.body?.cancel(); } catch { /* ignore */ }
        }
        const detail = bodySnippet ? `${cls.hint} · HTTP ${res.status} ${errCt} body: ${bodySnippet}` : cls.hint;
        const err = new Error(`${detail} (probe via ${route.via})`);
        err.status = res.status; err.kind = cls.kind; err.via = route.via; err.bodySnippet = bodySnippet;
        attempts.push({ technique: route.technique, status: res.status, detail });
        emitLog(log, { stage: 'probe', technique: route.technique, host: hostOf(url), status: 'error', ms, httpStatus: res.status, kind: cls.kind, bodySnippet, detail });
        lastError = err;
        // A definitive 404/410 won't be fixed by the proxy route either if the
        // direct route actually reached the host — but an IP-bound 403 might,
        // so only stop early on not-found from the last route.
        if (cls.kind === 'not-found' && route.via === 'direct' && !proxyBase) break;
      } catch (err) {
        const ms = Date.now() - t0;
        if (err && err.status) { lastError = err; continue; }
        // fetch() rejecting here is almost always CORS (direct) or network.
        const detail = err.kind === 'range-not-exposed'
          ? `direct route unusable: ${err.message}`
          : route.via === 'direct'
            ? `direct fetch failed (${err.message}) — likely CORS: host does not allow cross-origin reads`
            : `proxy fetch failed (${err.message}) — proxy unreachable or upstream blocked`;
        attempts.push({ technique: route.technique, status: 'network', detail });
        emitLog(log, { stage: 'probe', technique: route.technique, host: hostOf(url), status: 'warn', ms, kind: err.kind || (route.via === 'direct' ? 'cors-or-network' : 'network'), detail });
        const wrapped = new Error(detail + (proxyBase || route.via === 'proxy' ? '' : '; set a proxy base in Settings to route around CORS'));
        wrapped.kind = route.via === 'direct' ? 'cors-or-network' : 'network';
        wrapped.via = route.via;
        lastError = wrapped;
      }
    }
    if (lastError) { lastError.attempts = attempts; throw lastError; }
    throw new Error('probe failed for unknown reason');
  }

  constructor({ fetchUrl, size, filename = 'video', chunkSize = DEFAULT_CHUNK_SIZE, concurrency = 6, log, onProgress, acceptRanges = true, contentType = '', url, baseOffset = 0 } = {}) {
    if (!fetchUrl) throw new Error('ChunkEngine: fetchUrl required');
    if (!Number.isFinite(size) || size <= 0) throw new Error(`ChunkEngine: bad size ${size}`);
    this.fetchUrl = fetchUrl;
    this.url = url || fetchUrl;
    this.size = size;
    this.filename = filename;
    this.chunkSize = chunkSize;
    this.contentType = contentType;
    this.acceptRanges = acceptRanges;
    // Stored-ZIP mode: inner media is a byte range of the outer file, so wire
    // ranges are shifted by baseOffset while storage stays inner-relative.
    this.baseOffset = baseOffset || 0;
    this.log = log;
    this.onProgress = onProgress;

    this.totalChunks = chunkCount(size, chunkSize);
    this.hash = hashString(this.baseOffset ? `${this.url}|${size}|zip@${this.baseOffset}` : `${this.url}|${size}`);
    this.opfsName = `linkstream-${this.hash}.bin`;
    this.metaKey = `linkstream-bitmap-${this.hash}`;

    this.bitmap = new Uint8Array(this.totalChunks);
    this._restored = false;
    try {
      const raw = typeof localStorage !== 'undefined' && localStorage.getItem(this.metaKey);
      if (raw) {
        const restored = restoreBitmap(JSON.parse(raw), { size, chunkSize, totalChunks: this.totalChunks });
        if (restored) { this.bitmap = restored; this._restored = true; }
      }
    } catch { /* corrupt meta → fresh start */ }

    this.inFlight = new Set();
    this.urgent = new Set();
    this.waiters = [];
    this.controllers = new Map();
    this.playheadChunk = 0;
    this.windowSize = 8;

    this.baseConcurrency = Math.max(1, Math.min(8, concurrency | 0 || 6));
    this.concurrency = this.baseConcurrency;
    this._fastStreak = 0;

    this.started = false;
    this.paused = false;
    this.destroyed = false;
    // Growing-file frontier (sequential engines: zip-deflate inflate,
    // single-stream): contiguous bytes available from byte 0, including a
    // partial chunk not yet flushed to the bitmap. read() may serve bytes
    // up to the frontier instead of waiting for a whole 2 MiB chunk —
    // demux headers/tracks live in the first kilobytes.
    this._sequential = !acceptRanges;
    this._frontier = 0;
    this._partialStart = 0;
    this._partialParts = [];
    this.error = null; // terminal error (e.g. 403 token-expired) until setFetchUrl/resume
    this.storageKind = 'detecting';
    this._store = null;
    this._storeReady = null;
    this._speedEma = 0;
    this._lastProgressAt = 0;
    this._lastPersistAt = 0;
    this._singleStreamAbort = null;
  }

  // -- storage --------------------------------------------------------------

  async _initStore() {
    if (this._storeReady) return this._storeReady;
    this._storeReady = (async () => {
      let store = null;
      if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
        try { store = await new OpfsStore(this.opfsName, this.log).init(); } catch { store = null; }
      }
      if (!store && typeof indexedDB !== 'undefined') {
        try { store = await new IdbStore(this.hash).init(); } catch { store = null; }
      }
      if (!store) store = await new MemoryStore().init();
      this._store = store;
      this.storageKind = store.kind;

      if (this._restored) {
        // A restored bitmap is only trustworthy if the bytes are really there.
        const existing = await store.existingSize().catch(() => -1);
        if (store.kind === 'memory' || existing === 0) {
          this.bitmap = new Uint8Array(this.totalChunks);
          this._restored = false;
          emitLog(this.log, { stage: 'chunk', technique: 'resume', host: hostOf(this.url), status: 'info', detail: `saved progress discarded (storage=${store.kind}, existing bytes=${existing}) — starting fresh` });
        } else {
          const done = this.bitmap.reduce((a, b) => a + b, 0);
          if (done > 0) emitLog(this.log, { stage: 'chunk', technique: 'resume', host: hostOf(this.url), status: 'ok', detail: `resumed: ${done}/${this.totalChunks} chunks already stored (${store.kind})` });
        }
      }
      try { await navigator.storage?.persist?.(); } catch { /* best effort */ }
      this._emitProgress(true);
      return store;
    })();
    return this._storeReady;
  }

  async storageInfo() {
    await this._initStore();
    let persisted = null; let usage = null; let quota = null;
    try {
      if (navigator.storage?.persisted) persisted = await navigator.storage.persisted();
      if (navigator.storage?.estimate) {
        const est = await navigator.storage.estimate();
        usage = est.usage ?? null; quota = est.quota ?? null;
      }
    } catch { /* estimate is advisory only */ }
    return { kind: this.storageKind, persisted, usage, quota, opfsName: this.opfsName, hash: this.hash };
  }

  _persistMeta() {
    const now = Date.now();
    if (now - this._lastPersistAt < 1000) return;
    this._lastPersistAt = now;
    try {
      localStorage.setItem(this.metaKey, JSON.stringify({
        size: this.size,
        chunkSize: this.chunkSize,
        storageKind: this.storageKind,
        filename: this.filename,
        bitmap: serializeBitmap(this.bitmap),
        updatedAt: now,
      }));
    } catch { /* quota/private mode — resume just won't work */ }
  }

  // -- progress -------------------------------------------------------------

  get downloadedBytes() { return downloadedBytesFor(this.bitmap, this.chunkSize, this.size); }
  get complete() { return this.downloadedBytes >= this.size; }

  /** Contiguous bytes readable from byte 0 right now (frontier). */
  get availableBytes() {
    if (this.complete) return this.size;
    if (this._sequential) return Math.min(this.size, this._frontier);
    let n = 0;
    while (n < this.totalChunks && this.bitmap[n]) n++;
    return Math.min(this.size, n * this.chunkSize);
  }

  /** True while a sequential engine is still producing the file prefix. */
  get growing() { return this._sequential && !this.complete; }

  get availablePercent() { return this.size ? (this.availableBytes / this.size) * 100 : 0; }

  /** Sequential engines report each produced slice here. */
  _setFrontier(bytes, partialStart, partialParts) {
    this._frontier = Math.max(this._frontier, Math.min(this.size, bytes));
    if (partialParts) {
      this._partialStart = partialStart;
      this._partialParts = partialParts;
    }
    this._checkWaiters();
  }

  get progress() {
    const downloaded = this.downloadedBytes;
    return {
      downloadedBytes: downloaded,
      totalBytes: this.size,
      percent: this.size ? (downloaded / this.size) * 100 : 0,
      speedBps: Math.round(this._speedEma),
      activeChunks: this.inFlight.size,
      concurrency: this.concurrency,
      complete: this.complete,
      availableBytes: this.availableBytes,
      availablePercent: this.availablePercent,
      growing: this.growing,
      paused: this.paused,
      storageKind: this.storageKind,
      error: this.error ? { message: this.error.message, status: this.error.status, kind: this.error.kind } : null,
    };
  }

  downloadedRanges() { return mergeRanges(this.bitmap, this.chunkSize, this.size); }

  /** Windowed throughput for sequential engines (inflate/single-stream):
   *  accumulate bytes, recompute EMA at most every 500 ms. Per-read bps
   *  is burst noise and produced ETA ~0s in the seek queue. */
  _noteSequentialBytes(n) {
    const now = Date.now();
    this._seqBytes = (this._seqBytes || 0) + n;
    if (!this._seqWindowAt) { this._seqWindowAt = now; return; }
    const dt = (now - this._seqWindowAt) / 1000;
    if (dt < 0.5) return;
    const bps = this._seqBytes / dt;
    this._speedEma = this._speedEma === 0 ? bps : this._speedEma * 0.6 + bps * 0.4;
    this._seqBytes = 0;
    this._seqWindowAt = now;
  }

  _emitProgress(force = false) {
    if (typeof this.onProgress !== 'function') return;
    const now = Date.now();
    if (!force && now - this._lastProgressAt < 250) return; // ~4/s
    this._lastProgressAt = now;
    try {
      this.onProgress({
        ...this.progress,
        bitmap: aggregateBitmap(this.bitmap),
        rawBitmap: serializeBitmap(this.bitmap),
        totalChunks: this.totalChunks,
        chunkSize: this.chunkSize,
        downloadedRanges: this.downloadedRanges(),
      });
    } catch { /* UI callback must not break the engine */ }
  }

  // -- control --------------------------------------------------------------

  async start() {
    if (this.destroyed) throw new Error('engine destroyed');
    this.started = true;
    this.paused = false;
    await this._initStore();
    emitLog(this.log, { stage: 'chunk', technique: this.acceptRanges ? 'range-chunk' : 'single-stream', host: hostOf(this.url), status: 'info', detail: `download started: ${this.totalChunks} chunks × ${(this.chunkSize / 1048576).toFixed(1)} MiB, concurrency ${this.concurrency}, storage ${this.storageKind}` });
    if (this.acceptRanges) this._pump();
    else this._runSingleStream();
    this._emitProgress(true);
  }

  pause() {
    this.paused = true;
    for (const c of this.controllers.values()) { try { c.abort(); } catch { /* ignore */ } }
    try { this._singleStreamAbort?.abort(); } catch { /* ignore */ }
    this._emitProgress(true);
  }

  resume() {
    if (this.destroyed) return;
    this.paused = false;
    this.error = null;
    if (!this.started) { this.start(); return; }
    if (this.acceptRanges) this._pump();
    else this._runSingleStream();
    this._emitProgress(true);
  }

  /** Point the engine at a freshly re-resolved URL (e.g. after a 403) and continue. */
  setFetchUrl(fetchUrl, url) {
    this.fetchUrl = fetchUrl;
    if (url) this.url = url;
    this.error = null;
    emitLog(this.log, { stage: 'chunk', technique: 'range-chunk', host: hostOf(this.url), status: 'info', detail: 'fetch URL refreshed (re-resolved) — resuming download' });
    this.resume();
  }

  setPlayheadByte(n) {
    if (!Number.isFinite(n)) return;
    this.playheadChunk = Math.max(0, Math.min(this.totalChunks - 1, Math.floor(n / this.chunkSize)));
    if (this.started && !this.paused && this.acceptRanges) this._pump();
  }

  prioritizeByte(n) {
    if (!Number.isFinite(n)) return;
    const idx = Math.max(0, Math.min(this.totalChunks - 1, Math.floor(n / this.chunkSize)));
    // Urgent = the seek chunk plus a small lookahead so playback can start.
    for (let i = idx; i < Math.min(this.totalChunks, idx + 4); i++) {
      if (!this.bitmap[i]) this.urgent.add(i);
    }
    this.playheadChunk = idx;
    if (this.started && !this.paused && this.acceptRanges) this._pump();
  }

  /**
   * Explicit user seek to byte `n` (v1.0.4 — Surya's logic: "if user skips
   * to a part that's not downloaded yet, directly start fetching that part
   * chunks and play instantly; the middle chunks don't download, next ones
   * download"). Direct/stored files: the seek chunk + lookahead become
   * urgent, stale urgent marks from earlier positions are dropped,
   * in-flight chunks outside the seek neighbourhood are aborted so
   * concurrency slots free up immediately, and fill continues forward
   * from the seek point (pickNextChunk wraps to the middle only after
   * EOF). Sequential (deflate/single-stream) engines cannot jump — this
   * degrades to prioritizeByte's honest buffering notice.
   */
  seekToByte(n) {
    if (!Number.isFinite(n)) return -1;
    if (!this.acceptRanges) { this.prioritizeByte(n); return -1; }
    const idx = Math.max(0, Math.min(this.totalChunks - 1, Math.floor(n / this.chunkSize)));
    const keepFrom = Math.max(0, idx - 1);
    const keepTo = Math.min(this.totalChunks, idx + this.windowSize + 4);
    // Drop stale urgent marks (previous seek/read positions) — latest seek wins.
    for (const i of [...this.urgent]) {
      if (i < keepFrom || i >= keepTo) this.urgent.delete(i);
    }
    // Abort in-flight middle chunks so seek chunks start NOW, not after
    // the current batch drains.
    let aborted = 0;
    for (const [i, controller] of this.controllers) {
      if (i < keepFrom || i >= keepTo) {
        try { controller.abort(); aborted++; } catch { /* ignore */ }
      }
    }
    for (let i = idx; i < Math.min(this.totalChunks, idx + 4); i++) {
      if (!this.bitmap[i]) this.urgent.add(i);
    }
    this.playheadChunk = idx;
    this._fillHold = true; // sequential fill paused until urgent seek chunks land
    emitLog(this.log, {
      stage: 'chunk', technique: 'seek-priority', host: hostOf(this.url), status: 'info',
      detail: `seek to byte ${Math.floor(n)} (chunk ${idx}/${this.totalChunks}): seek chunks urgent, ${aborted} in-flight middle chunk(s) aborted, fill continues forward from seek point (middle backfills after EOF)`,
    });
    if (this.started && !this.paused) this._pump();
    return idx;
  }

  /**
   * Read [start, end) — prioritizes the covering chunks as urgent, waits for
   * them, and assembles the bytes from storage. Rejects on terminal error.
   */
  async read(start, end, { urgent = true } = {}) {
    start = Math.max(0, Math.floor(start));
    end = Math.min(this.size, Math.ceil(end));
    if (end <= start) return new Uint8Array(0);
    await this._initStore();
    const needed = chunksForRange(start, end, this.chunkSize, this.totalChunks);
    // Growing sequential file: bytes up to the frontier are readable even
    // when their chunk has not been flushed to the bitmap yet.
    const frontierCovers = () => this._sequential && end <= this.availableBytes;
    if (!frontierCovers() && needed.some((i) => !this.bitmap[i])) {
      if (this.error) throw this.error;
      // Background scans (subtitle extraction) pass urgent:false so they
      // never steal concurrency from the seek/playhead chunks (v1.0.4).
      if (urgent) for (const i of needed) if (!this.bitmap[i]) this.urgent.add(i);
      if (!this.started) await this.start();
      else if (!this.paused && this.acceptRanges) this._pump();
      await new Promise((resolve, reject) => {
        this.waiters.push({ needed, frontierEnd: this._sequential ? end : 0, resolve, reject });
        this._checkWaiters();
      });
    }
    return this._assembleRange(start, end, needed);
  }

  async _assembleRange(start, end, needed) {
    const out = new Uint8Array(end - start);
    if (this._store.kind === 'opfs') {
      const bytes = await this._store.readRange(start, end);
      out.set(bytes.subarray(0, out.length));
    } else {
      for (const idx of needed) {
        if (!this.bitmap[idx]) continue; // partial chunk: overlaid below
        const chunk = await this._store.readChunk(idx);
        if (!chunk) throw new Error(`chunk ${idx} marked present but missing from ${this._store.kind} storage`);
        const chunkStart = idx * this.chunkSize;
        const from = Math.max(start, chunkStart);
        const to = Math.min(end, chunkStart + chunk.length);
        out.set(chunk.subarray(from - chunkStart, to - chunkStart), from - start);
      }
    }
    // Overlay the not-yet-flushed partial chunk (growing sequential file).
    if (this._partialParts.length) {
      let pos = this._partialStart;
      for (const part of this._partialParts) {
        const from = Math.max(start, pos);
        const to = Math.min(end, pos + part.length);
        if (to > from) out.set(part.subarray(from - pos, to - pos), from - start);
        pos += part.length;
      }
    }
    return out;
  }

  _checkWaiters() {
    if (!this.waiters.length) return;
    const remaining = [];
    for (const w of this.waiters) {
      if (this.destroyed) w.reject(new Error('engine destroyed'));
      else if (w.frontierEnd && this.availableBytes >= w.frontierEnd) w.resolve();
      else if (this.error && w.needed.some((i) => !this.bitmap[i])) w.reject(this.error);
      else if (w.needed.every((i) => this.bitmap[i])) w.resolve();
      else remaining.push(w);
    }
    this.waiters = remaining;
  }

  // -- scheduler ------------------------------------------------------------

  _pump() {
    if (this.destroyed || this.paused || this.error || !this._store) return;
    while (this.inFlight.size < this.concurrency) {
      if (this._fillHold && !this.urgent.size) this._fillHold = false;
      const idx = pickNextChunk({
        bitmap: this.bitmap,
        inFlight: this.inFlight,
        urgent: this.urgent,
        playheadChunk: this.playheadChunk,
        windowSize: this.windowSize,
        fillHold: !!this._fillHold,
      });
      if (idx < 0) break;
      this.inFlight.add(idx);
      this._fetchChunk(idx)
        .catch(() => { /* handled inside; terminal errors set this.error */ })
        .finally(() => {
          this.inFlight.delete(idx);
          this.controllers.delete(idx);
          this._checkWaiters();
          this._emitProgress(this.complete);
          if (this.complete) {
            this._persistMeta();
            emitLog(this.log, { stage: 'chunk', technique: 'range-chunk', host: hostOf(this.url), status: 'ok', detail: `download complete: ${(this.size / 1048576).toFixed(1)} MiB stored (${this.storageKind})` });
          }
          this._pump();
        });
    }
  }

  async _fetchChunk(idx) {
    const start = idx * this.chunkSize;
    const end = Math.min(this.size, start + this.chunkSize);
    let lastErr = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (this.destroyed || this.paused) return;
      const controller = new AbortController();
      this.controllers.set(idx, controller);
      const t0 = Date.now();
      try {
        const res = await fetch(this.fetchUrl, {
          headers: { Range: `bytes=${this.baseOffset + start}-${this.baseOffset + end - 1}` },
          credentials: 'omit',
          redirect: 'follow',
          referrerPolicy: 'no-referrer',
          signal: controller.signal,
        });
        if (res.status !== 206) {
          try { await res.body?.cancel(); } catch { /* ignore */ }
          if (res.status === 200) {
            const err = new Error('server stopped honouring Range mid-download (200) — re-probe needed');
            err.kind = 'range-ignored'; err.status = 200; err.retryable = false;
            throw err;
          }
          const cls = classifyHttpStatus(res.status);
          const err = new Error(`chunk ${idx}: ${cls.hint}`);
          err.status = res.status; err.kind = cls.kind; err.retryable = cls.retryable;
          throw err;
        }
        const cr = res.headers.get('content-range') || '';
        const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(cr);
        if (m && Number(m[1]) !== this.baseOffset + start) {
          try { await res.body?.cancel(); } catch { /* ignore */ }
          const err = new Error(`chunk ${idx}: Content-Range start ${m[1]} != requested ${this.baseOffset + start}`);
          err.kind = 'range-mismatch'; err.retryable = true;
          throw err;
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        const fetchMs = Date.now() - t0; // headers + body
        if (buf.length !== end - start) {
          const err = new Error(`chunk ${idx}: got ${buf.length} bytes, expected ${end - start} (truncated?)`);
          err.kind = 'truncated'; err.retryable = true;
          throw err;
        }
        const writeT0 = Date.now();
        await this._store.writeChunk(idx, start, buf);
        const writeMs = Date.now() - writeT0;
        this._chunkTimingCount = (this._chunkTimingCount || 0) + 1;
        if (writeMs > 1000 || fetchMs > 10000 || this._chunkTimingCount % 25 === 0) {
          emitLog(this.log, {
            stage: 'chunk', technique: 'chunk-timing', host: hostOf(this.url),
            status: writeMs > 1000 ? 'warn' : 'info', chunk: idx,
            detail: `chunk ${idx} fetch=${fetchMs}ms write=${writeMs}ms (${(buf.length / 1048576).toFixed(1)} MiB, syncWrites=${!!this._store.syncWrites}, downloaded=${(this.downloadedBytes / 1048576).toFixed(0)} MiB)${writeMs > 1000 ? ' — storage write is the bottleneck' : ''}`,
          });
        }
        this.bitmap[idx] = 1;
        this.urgent.delete(idx);
        this._persistMeta();

        const secs = Math.max(0.001, (Date.now() - t0) / 1000);
        const bps = buf.length / secs;
        this._speedEma = this._speedEma === 0 ? bps : this._speedEma * 0.7 + bps * 0.3;
        this._adaptConcurrency(true, bps);
        this._checkWaiters();
        this._emitProgress(false);
        return;
      } catch (err) {
        if (this.destroyed || this.paused || err.name === 'AbortError') return;
        lastErr = err;
        const retryable = err.retryable !== undefined ? err.retryable : true; // network errors retry
        const kind = err.kind || 'network';
        emitLog(this.log, {
          stage: 'chunk', technique: 'range-chunk', host: hostOf(this.url),
          status: retryable && attempt < MAX_ATTEMPTS ? 'warn' : 'error',
          httpStatus: err.status, kind, chunk: idx, attempt, maxAttempts: MAX_ATTEMPTS,
          ms: Date.now() - t0,
          detail: `chunk ${idx} attempt ${attempt}/${MAX_ATTEMPTS} failed: ${err.message}`,
        });
        this._adaptConcurrency(false, 0);
        if (!retryable || attempt === MAX_ATTEMPTS) break;
        // Exponential backoff + jitter; honour Retry-After-ish pacing for 429.
        const base = kind === 'rate-limited' ? 2000 : 500;
        await sleep(Math.min(15000, base * 2 ** (attempt - 1)) + Math.random() * 400);
      }
    }

    if (lastErr && !this.destroyed && !this.paused) {
      // Terminal for now: stop the scheduler, surface a structured error so
      // the UI/diagnosis can offer re-resolve (403) instead of spinning.
      this.error = lastErr;
      emitLog(this.log, {
        stage: 'chunk', technique: 'range-chunk', host: hostOf(this.url), status: 'error',
        httpStatus: lastErr.status, kind: lastErr.kind || 'network', chunk: idx,
        detail: lastErr.kind === 'forbidden'
          ? 'download halted: 403 mid-download — token likely expired; use Re-resolve to fetch a fresh URL and resume'
          : `download halted at chunk ${idx}: ${lastErr.message}`,
      });
      this._checkWaiters();
      this._emitProgress(true);
    }
  }

  /**
   * AIMD concurrency: additive increase after a streak of fast chunks (up to
   * 8), multiplicative decrease on failure/timeout (floor 2). Keeps a good
   * host saturated without hammering a struggling one.
   */
  _adaptConcurrency(success, bps) {
    if (success) {
      if (bps > 512 * 1024) { // chunk arrived fast — probe for more parallelism
        this._fastStreak++;
        if (this._fastStreak >= this.concurrency && this.concurrency < 8) {
          this.concurrency++;
          this._fastStreak = 0;
        }
      } else {
        this._fastStreak = 0;
      }
    } else {
      this._fastStreak = 0;
      this.concurrency = Math.max(2, Math.floor(this.concurrency / 2));
    }
  }

  /**
   * Single-stream fallback for hosts that ignore Range: one sequential GET,
   * sliced into chunks as bytes arrive. Pause aborts; resume re-downloads
   * from byte 0 but skips writing chunks already stored.
   */
  async _runSingleStream() {
    if (this._singleStreamRunning || this.destroyed || this.paused || this.complete) return;
    this._singleStreamRunning = true;
    const controller = new AbortController();
    this._singleStreamAbort = controller;
    let attempt = 0;
    try {
      while (!this.destroyed && !this.paused && !this.complete) {
        attempt++;
        try {
          const res = await fetch(this.fetchUrl, { credentials: 'omit', redirect: 'follow', referrerPolicy: 'no-referrer', signal: controller.signal });
          if (!res.ok || !res.body) {
            const cls = classifyHttpStatus(res.status);
            const err = new Error(`single-stream: ${cls.hint}`);
            err.status = res.status; err.kind = cls.kind; err.retryable = cls.retryable;
            throw err;
          }
          const reader = res.body.getReader();
          let pos = 0;
          let pending = [];
          let pendingLen = 0;
          let chunkIdx = 0;
          const flushChunk = async (bytes) => {
            if (!this.bitmap[chunkIdx]) {
              await this._store.writeChunk(chunkIdx, chunkIdx * this.chunkSize, bytes);
              this.bitmap[chunkIdx] = 1;
              this.urgent.delete(chunkIdx);
              this._persistMeta();
              this._checkWaiters();
              this._emitProgress(false);
            }
            chunkIdx++;
          };
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (this.paused || this.destroyed) { try { await reader.cancel(); } catch { /* ignore */ } return; }
            const t0 = Date.now();
            pending.push(value); pendingLen += value.length; pos += value.length;
            this._setFrontier(pos, chunkIdx * this.chunkSize, pending.slice());
            while (pendingLen >= this.chunkSize || (pos >= this.size && pendingLen > 0)) {
              const want = Math.min(this.chunkSize, this.size - chunkIdx * this.chunkSize);
              if (pendingLen < want && pos < this.size) break;
              const joined = new Uint8Array(pendingLen);
              let off = 0;
              for (const p of pending) { joined.set(p, off); off += p.length; }
              await flushChunk(joined.subarray(0, want));
              const rest = joined.subarray(want);
              pending = rest.length ? [rest.slice()] : [];
              pendingLen = rest.length;
              if (chunkIdx >= this.totalChunks) break;
            }
            this._noteSequentialBytes(value.length);
          }
          if (pendingLen > 0 && chunkIdx < this.totalChunks) {
            const joined = new Uint8Array(pendingLen);
            let off = 0;
            for (const p of pending) { joined.set(p, off); off += p.length; }
            await flushChunk(joined);
          }
          if (!this.complete) throw new Error(`single-stream ended early at ${pos}/${this.size} bytes`);
          this._emitProgress(true);
          emitLog(this.log, { stage: 'chunk', technique: 'single-stream', host: hostOf(this.url), status: 'ok', detail: 'single-stream download complete' });
        } catch (err) {
          if (this.destroyed || this.paused || err.name === 'AbortError') return;
          const retryable = err.retryable !== undefined ? err.retryable : true;
          emitLog(this.log, { stage: 'chunk', technique: 'single-stream', host: hostOf(this.url), status: retryable && attempt < MAX_ATTEMPTS ? 'warn' : 'error', httpStatus: err.status, kind: err.kind || 'network', attempt, maxAttempts: MAX_ATTEMPTS, detail: `single-stream attempt ${attempt}/${MAX_ATTEMPTS} failed: ${err.message}` });
          if (!retryable || attempt >= MAX_ATTEMPTS) {
            this.error = err;
            this._checkWaiters();
            this._emitProgress(true);
            return;
          }
          await sleep(Math.min(15000, 1000 * 2 ** (attempt - 1)) + Math.random() * 400);
        }
      }
    } finally {
      this._singleStreamRunning = false;
    }
  }

  // -- output / teardown ----------------------------------------------------

  async assembleBlob() {
    if (!this.complete) {
      throw new Error(`cannot assemble: ${this.progress.percent.toFixed(1)}% downloaded`);
    }
    await this._initStore();
    if (this._store.kind === 'opfs') return this._store.blob(this.size, this.contentType);
    const parts = [];
    for (let i = 0; i < this.totalChunks; i++) {
      const chunk = await this._store.readChunk(i);
      if (!chunk) throw new Error(`chunk ${i} missing from ${this._store.kind} storage`);
      parts.push(chunk);
    }
    return new Blob(parts, { type: this.contentType || 'application/octet-stream' });
  }

  async clear() {
    this.pause();
    await this._initStore().catch(() => {});
    try { await this._store?.clear(); } catch { /* best effort */ }
    try { localStorage.removeItem(this.metaKey); } catch { /* ignore */ }
    this.bitmap = new Uint8Array(this.totalChunks);
    this.urgent.clear();
    this.error = null;
    this._speedEma = 0;
    this._emitProgress(true);
    emitLog(this.log, { stage: 'chunk', technique: 'range-chunk', host: hostOf(this.url), status: 'info', detail: 'cached chunks cleared' });
  }

  destroy() {
    this.destroyed = true;
    this.pause();
    this._checkWaiters();
  }
}
