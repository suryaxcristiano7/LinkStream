// LinkStream ZIP deflate-stream engine.
//
// A deflate (method 8) ZIP entry cannot be range-fetched in parallel: the
// compressed stream is sequential by construction. So this engine makes ONE
// connection, inflates sequentially (DecompressionStream('deflate-raw'),
// vendored fflate Inflate as fallback), and writes the inner media into the
// same chunk storage/bitmap the parallel engine uses — playback demuxes from
// the growing file, seek inside the inflated portion is instant, seek beyond
// it buffers until inflation reaches there. Inflation always runs to 100%
// regardless of pause/skip in the player (engine pause aborts the fetch;
// resume restarts inflation from byte 0 — labelled, no fake resume).
//
// Honest ceilings (logged + shown in UI): single-connection speed only, no
// parallel boost; seek-ahead limited to the inflated portion.

import { ChunkEngine, hostOf } from './chunk-engine.js';

function emit(log, event) {
  if (typeof log !== 'function') return;
  try { log({ time: Date.now(), ...event }); } catch { /* logger must never break inflation */ }
}

export class ZipInflateEngine extends ChunkEngine {
  constructor({ fetchUrl, url, filename, size, dataOffset, compressedSize = null, chunkSize, log, onProgress, contentType = '' }) {
    super({
      fetchUrl, url: url || fetchUrl, filename, size, chunkSize, log, onProgress,
      acceptRanges: false, contentType, concurrency: 1,
    });
    this.dataOffset = dataOffset || 0;
    this.compressedSize = compressedSize;
    this.inflatedBytes = 0;
    this._inflateAbort = null;
    this._inflateRunning = false;
    this._seekLogAt = 0;
    // Deflate has no resume: a restored bitmap from a previous session would
    // claim chunks this run has not verified. Start clean, say so in start().
    this._hadRestored = this._restored;
    this._restored = false;
    this.bitmap = new Uint8Array(this.totalChunks);
  }

  get progress() {
    return { ...super.progress, inflatedBytes: this.inflatedBytes, zipMode: 'deflate' };
  }

  async start() {
    if (this.destroyed) throw new Error('engine destroyed');
    this.started = true;
    this.paused = false;
    await this._initStore();
    emit(this.log, {
      stage: 'chunk', technique: 'zip-inflate', host: hostOf(this.url), status: 'info',
      detail: `zip deflate-stream started: single connection (parallel ranges cannot help deflate), inflating ${(this.size / 1048576).toFixed(1)} MiB inner file sequentially into ${this.storageKind}; seek works inside the inflated portion, seek-ahead buffers until inflation catches up${this._hadRestored ? '; previous partial inflate discarded — deflate restarts from byte 0 (no resume)' : ''}`,
    });
    this._runInflate();
    this._emitProgress(true);
  }

  pause() {
    this.paused = true;
    try { this._inflateAbort?.abort(); } catch { /* ignore */ }
    this._emitProgress(true);
  }

  resume() {
    if (this.destroyed) return;
    this.paused = false;
    this.error = null;
    if (!this.started) { this.start(); return; }
    if (!this.complete && !this._inflateRunning) {
      emit(this.log, {
        stage: 'chunk', technique: 'zip-inflate', host: hostOf(this.url), status: 'info',
        detail: 'resuming zip inflate: restarting deflate stream from byte 0 (already-inflated chunks are rewritten identically; no mid-stream resume exists for deflate)',
      });
      this._runInflate();
    }
    this._emitProgress(true);
  }

  setPlayheadByte() { /* sequential: playhead cannot steer inflation */ }

  prioritizeByte(n) {
    if (!Number.isFinite(n)) return;
    if (n > this.inflatedBytes && !this.complete) {
      const now = Date.now();
      if (now - this._seekLogAt > 5000) {
        this._seekLogAt = now;
        const pct = this.size ? ((this.inflatedBytes / this.size) * 100).toFixed(1) : '?';
        emit(this.log, {
          stage: 'chunk', technique: 'zip-inflate', host: hostOf(this.url), status: 'warn',
          detail: `seek target is beyond the inflated portion (${pct}% inflated) — buffering until sequential inflation reaches it; deflate cannot jump ahead`,
        });
      }
    }
  }

  /** Slice/limit transform: skip `skip` bytes, then pass at most `limit`. */
  _windowStream(body, skip, limit) {
    const reader = body.getReader();
    let skipped = 0;
    let passed = 0;
    return new ReadableStream({
      async pull(controller) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) { controller.close(); return; }
          let chunk = value;
          if (skipped < skip) {
            const drop = Math.min(chunk.length, skip - skipped);
            skipped += drop;
            chunk = chunk.subarray(drop);
            if (!chunk.length) continue;
          }
          if (limit != null) {
            if (passed >= limit) {
              try { await reader.cancel(); } catch { /* ignore */ }
              controller.close();
              return;
            }
            if (passed + chunk.length > limit) chunk = chunk.subarray(0, limit - passed);
          }
          passed += chunk.length;
          controller.enqueue(chunk);
          return;
        }
      },
      async cancel() { try { await reader.cancel(); } catch { /* ignore */ } },
    });
  }

  async _inflatedStream(body, skip) {
    const windowed = this._windowStream(body, skip, this.compressedSize);
    if (typeof DecompressionStream !== 'undefined') {
      try {
        return { stream: windowed.pipeThrough(new DecompressionStream('deflate-raw')), via: "DecompressionStream('deflate-raw')" };
      } catch { /* fall through to fflate */ }
    }
    // Fallback: vendored fflate Inflate (lazy — only loaded when needed).
    const fflate = await import('../vendor/fflate.mjs');
    const reader = windowed.getReader();
    let inflater;
    const stream = new ReadableStream({
      start(controller) {
        inflater = new fflate.Inflate((chunk, final) => {
          if (chunk?.length) controller.enqueue(chunk);
          if (final) controller.close();
        });
      },
      async pull() {
        const { done, value } = await reader.read();
        if (done) { inflater.push(new Uint8Array(0), true); return; }
        inflater.push(value, false);
      },
      async cancel() { try { await reader.cancel(); } catch { /* ignore */ } },
    });
    return { stream, via: 'vendored fflate Inflate (DecompressionStream unavailable)' };
  }

  async _runInflate() {
    if (this._inflateRunning || this.destroyed || this.paused || this.complete) return;
    this._inflateRunning = true;
    const controller = new AbortController();
    this._inflateAbort = controller;
    try {
      // One connection, starting at the entry data when the host honours
      // Range; a 200 means skip the header bytes in-stream instead.
      const res = await fetch(this.fetchUrl, {
        headers: this.dataOffset ? { Range: `bytes=${this.dataOffset}-` } : {},
        credentials: 'omit',
        redirect: 'follow',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const ct = res.headers.get('content-type') || '';
        let snippet = '';
        if (/json|text/i.test(ct)) {
          snippet = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
        } else {
          try { await res.body?.cancel(); } catch { /* ignore */ }
        }
        const err = new Error(`zip inflate fetch failed: HTTP ${res.status} ${ct}${snippet ? ` body: ${snippet}` : ''}`);
        err.status = res.status;
        err.bodySnippet = snippet;
        err.kind = res.status === 403 || res.status === 401 ? 'forbidden' : 'http-error';
        throw err;
      }
      const skip = res.status === 206 ? 0 : this.dataOffset;
      emit(this.log, {
        stage: 'chunk', technique: 'zip-inflate', host: hostOf(this.url), status: 'info',
        detail: `inflate connection: HTTP ${res.status}${res.status === 206 ? ` (range from data offset ${this.dataOffset})` : ` (range ignored; skipping ${skip} header bytes in-stream)`}${this.compressedSize ? `, compressed size ${this.compressedSize} bytes` : ', compressed size unknown — inflating until inner stream ends'}`,
      });
      const { stream, via } = await this._inflatedStream(res.body, skip);
      emit(this.log, {
        stage: 'chunk', technique: 'zip-inflate', host: hostOf(this.url), status: 'info',
        detail: `inflating via ${via}`,
      });

      const reader = stream.getReader();
      let pending = [];
      let pendingLen = 0;
      let chunkIdx = 0;
      this.inflatedBytes = 0;
      this._frontier = 0;
      this._partialStart = 0;
      this._partialParts = [];
      const flushChunk = async (bytes) => {
        await this._store.writeChunk(chunkIdx, chunkIdx * this.chunkSize, bytes);
        this.bitmap[chunkIdx] = 1;
        this.urgent.delete(chunkIdx);
        this._persistMeta();
        this._checkWaiters();
        this._emitProgress(false);
        chunkIdx++;
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (this.paused || this.destroyed) {
          try { await reader.cancel(); } catch { /* ignore */ }
          return;
        }
        const t0 = Date.now();
        let chunk = value;
        if (this.inflatedBytes + chunk.length > this.size) {
          chunk = chunk.subarray(0, this.size - this.inflatedBytes);
        }
        if (!chunk.length) continue;
        this.inflatedBytes += chunk.length;
        pending.push(chunk);
        pendingLen += chunk.length;
        // Frontier: header/tracks/first clusters are readable NOW, not
        // after a whole chunk flushes (v1.0.3 growing-file start).
        this._setFrontier(this.inflatedBytes, chunkIdx * this.chunkSize, pending.slice());
        while (pendingLen >= this.chunkSize || (this.inflatedBytes >= this.size && pendingLen > 0)) {
          const want = Math.min(this.chunkSize, this.size - chunkIdx * this.chunkSize);
          if (want <= 0) break;
          if (pendingLen < want && this.inflatedBytes < this.size) break;
          const joined = new Uint8Array(pendingLen);
          let off = 0;
          for (const p of pending) { joined.set(p, off); off += p.length; }
          await flushChunk(joined.subarray(0, want));
          const rest = joined.subarray(want);
          pending = rest.length ? [rest.slice()] : [];
          pendingLen = rest.length;
          if (chunkIdx >= this.totalChunks) break;
        }
        const bps = chunk.length / Math.max(0.001, (Date.now() - t0) / 1000);
        this._speedEma = this._speedEma === 0 ? bps : this._speedEma * 0.85 + bps * 0.15;
        if (this.inflatedBytes >= this.size) {
          try { await reader.cancel(); } catch { /* ignore */ }
          break;
        }
      }
      if (pendingLen > 0 && chunkIdx < this.totalChunks) {
        const joined = new Uint8Array(pendingLen);
        let off = 0;
        for (const p of pending) { joined.set(p, off); off += p.length; }
        await flushChunk(joined);
      }
      if (!this.complete) {
        throw new Error(`zip inflate ended early at ${this.inflatedBytes}/${this.size} inner bytes (truncated archive or wrong entry)`);
      }
      this._persistMeta();
      this._emitProgress(true);
      emit(this.log, {
        stage: 'chunk', technique: 'zip-inflate', host: hostOf(this.url), status: 'ok',
        detail: `zip inflate complete: ${(this.size / 1048576).toFixed(1)} MiB inner file stored (${this.storageKind})`,
      });
    } catch (err) {
      if (this.destroyed || this.paused || err.name === 'AbortError') return;
      this.error = err;
      emit(this.log, {
        stage: 'chunk', technique: 'zip-inflate', host: hostOf(this.url), status: 'error',
        httpStatus: err.status, kind: err.kind || 'network', bodySnippet: err.bodySnippet || '',
        detail: `zip inflate halted at ${this.inflatedBytes}/${this.size} inner bytes: ${err.message}`,
      });
      this._checkWaiters();
      this._emitProgress(true);
    } finally {
      this._inflateRunning = false;
    }
  }
}
