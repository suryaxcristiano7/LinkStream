// LinkStream service worker — two jobs:
//
// 1) Cross-origin isolation (COI) injection, coi-serviceworker style.
//    GitHub Pages cannot set COOP/COEP response headers, but WASM threads /
//    SharedArrayBuffer need crossOriginIsolated === true. So same-origin
//    document responses are re-issued with:
//      Cross-Origin-Opener-Policy: same-origin
//      Cross-Origin-Embedder-Policy: credentialless
//    "credentialless" (not "require-corp") is deliberate: cross-origin media
//    from file hosts almost never sends CORP headers, and require-corp would
//    block those loads outright. credentialless still gives us isolation
//    while letting no-cors cross-origin subresources load without credentials.
//    The page reloads itself once if it is not yet isolated (see app.js).
//
// 2) Virtual stream endpoint: GET /__stream/<id> with a Range header serves
//    bytes straight out of the OPFS file the chunk engine is filling, so a
//    plain <video> element can play the partially-downloaded file.
//    The app records {id -> {opfsName, size, contentType, chunkSize, bitmap}}
//    in IndexedDB 'linkstream-sw' and keeps the bitmap fresh.
//    Limitation (documented, by design): the SW cannot reliably wait for the
//    page's chunk engine to fetch a missing chunk — a fetch event that hangs
//    gets killed. So a range touching a missing chunk returns
//    503 + X-LinkStream-Missing: <byte offset of first missing chunk>, and
//    the app/player prioritizes that byte and retries. The WASM player path
//    (engine.read) does not have this limitation; this endpoint is the
//    <video> fallback.
//
// Caching: network-first for the same-origin static shell (cached copy is
// the offline fallback), versioned cache name. Cache-first here served a
// stale app.js indefinitely when only JS changed — never again. Bump
// CACHE_NAME on every release as well; app.js registers with
// updateViaCache:'none', checks reg.update() each load, and reloads once
// on controllerchange so a new shell actually runs.
// Cross-origin media is never cached (it would blow the quota and go stale
// behind expiring tokens anyway).

const CACHE_NAME = 'linkstream-shell-v1.0.5'; // bump every release
const SHELL_FILES = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './js/app.js',
  './js/chunk-engine.js',
  './js/resolver.js',
  './js/player.js',
  './js/languages.js',
  './js/opfs-worker.js',
  './js/capability.js',
  './js/diagnose.js',
  './js/zip.js',
  './js/zip-stream.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Add files individually: one missing optional module must not sink the
    // whole shell install (cache.addAll is atomic).
    await Promise.all(SHELL_FILES.map(async (file) => {
      // cache:'reload' bypasses the HTTP cache (Pages max-age=600) so the
      // precache cannot bake in the previous release's files.
      try { await cache.add(new Request(file, { cache: 'reload' })); } catch { /* module may not exist yet */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

function withCoiHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// --- IndexedDB: id -> stream mapping written by the app --------------------

function idbGetStream(id) {
  return new Promise((resolve) => {
    let req;
    try { req = indexedDB.open('linkstream-sw', 1); } catch { resolve(null); return; }
    req.onupgradeneeded = () => { req.result.createObjectStore('streams'); };
    req.onerror = () => resolve(null);
    req.onsuccess = () => {
      const db = req.result;
      try {
        const get = db.transaction('streams', 'readonly').objectStore('streams').get(id);
        get.onsuccess = () => resolve(get.result || null);
        get.onerror = () => resolve(null);
      } catch { resolve(null); }
    };
  });
}

// --- /__stream/<id> ---------------------------------------------------------

async function handleStream(request, id) {
  const mapping = await idbGetStream(id);
  if (!mapping || !mapping.opfsName) {
    return new Response('LinkStream: unknown stream id (mapping missing — reload the page and re-open the link)', {
      status: 404,
      headers: { 'Content-Type': 'text/plain', 'X-LinkStream-Error': 'unknown-stream' },
    });
  }
  if (!navigator.storage || !navigator.storage.getDirectory) {
    return new Response('LinkStream: OPFS is not available in this browser, virtual stream cannot be served', {
      status: 503,
      headers: { 'Content-Type': 'text/plain', 'X-LinkStream-Error': 'opfs-unavailable' },
    });
  }

  const size = mapping.size;
  let start = 0;
  let end = size - 1; // inclusive, HTTP style
  const range = request.headers.get('range');
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      if (m[1] === '' && m[2] !== '') {
        start = Math.max(0, size - Number(m[2])); // suffix range
      } else {
        start = Number(m[1] || 0);
        if (m[2] !== '') end = Math.min(size - 1, Number(m[2]));
      }
    }
  }
  if (start >= size || end < start) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' },
    });
  }

  // If the app has told us the chunk bitmap, refuse ranges that touch a
  // missing chunk instead of serving OPFS sparse-file zeroes as "video".
  if (mapping.bitmap && mapping.chunkSize) {
    const firstChunk = Math.floor(start / mapping.chunkSize);
    const lastChunk = Math.floor(end / mapping.chunkSize);
    for (let i = firstChunk; i <= lastChunk; i++) {
      if (mapping.bitmap[i] !== '1') {
        return new Response(`LinkStream: chunk ${i} not downloaded yet`, {
          status: 503,
          headers: {
            'Content-Type': 'text/plain',
            'X-LinkStream-Missing': String(i * mapping.chunkSize),
            'Retry-After': '2',
          },
        });
      }
    }
  }

  let file;
  try {
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle(mapping.opfsName);
    file = await handle.getFile();
  } catch (err) {
    return new Response(`LinkStream: OPFS file unreadable (${err && err.message})`, {
      status: 503,
      headers: { 'Content-Type': 'text/plain', 'X-LinkStream-Error': 'opfs-read-failed' },
    });
  }

  const slice = file.slice(start, end + 1);
  const headers = {
    'Content-Type': mapping.contentType || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Content-Length': String(end - start + 1),
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  if (range) {
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    return new Response(slice, { status: 206, headers });
  }
  return new Response(slice, { status: 200, headers });
}

// --- fetch routing ----------------------------------------------------------

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Cross-origin: never intercept, never cache (media, proxy, APIs).
  if (url.origin !== self.location.origin) return;

  const streamMatch = /\/__stream\/([^/]+)$/.exec(url.pathname);
  if (streamMatch && event.request.method === 'GET') {
    event.respondWith(handleStream(event.request, decodeURIComponent(streamMatch[1])));
    return;
  }

  if (event.request.method !== 'GET') return;

  const isDocument = event.request.mode === 'navigate' || event.request.destination === 'document';
  if (isDocument) {
    // Network-first for the document (fresh shell), COI headers injected,
    // cached shell as offline fallback.
    event.respondWith((async () => {
      try {
        const fresh = await fetch(event.request);
        const cache = await caches.open(CACHE_NAME);
        cache.put('./index.html', fresh.clone()).catch(() => {});
        return withCoiHeaders(fresh);
      } catch {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match('./index.html');
        if (cached) return withCoiHeaders(cached);
        return new Response('LinkStream is offline and no cached shell exists yet.', {
          status: 503, headers: { 'Content-Type': 'text/plain' },
        });
      }
    })());
    return;
  }

  // Same-origin static shell: network-first (fresh JS/CSS every load),
  // cached copy only as offline fallback.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const fresh = await fetch(event.request);
      if (fresh.ok) cache.put(event.request, fresh.clone()).catch(() => {});
      return withCoiHeaders(fresh);
    } catch {
      const cached = await cache.match(event.request, { ignoreSearch: true });
      if (cached) return withCoiHeaders(cached);
      throw new Error('offline and no cached shell file');
    }
  })());
});
