// OPFS sync-access worker (v1.0.4 throughput fix).
//
// Root cause of proxy speed decay (0.48 -> 0.04 MB/s on Surya's R2 test):
// main-thread OPFS createWritable({keepExistingData:true}) writes through
// a swap file — the existing file is copied into the swap on every chunk
// write, so each 2 MiB chunk costs O(file size) and throughput decays as
// the download grows. FileSystemSyncAccessHandle writes IN PLACE at an
// offset with no copy, but is only available in a dedicated worker.
//
// Protocol: {id, op:'write'|'read'|'clear', name, start, end, bytes}
// Reply:    {id, ok, bytes?|error, ms}
// The sync handle is opened and closed per operation so the main thread /
// service worker can still getFile() the same OPFS file between ops.

let dirPromise = null;
function getDir() {
  dirPromise ??= navigator.storage.getDirectory();
  return dirPromise;
}

async function withHandle(name, create, fn) {
  const dir = await getDir();
  const fileHandle = await dir.getFileHandle(name, { create });
  const access = await fileHandle.createSyncAccessHandle();
  try {
    return await fn(access);
  } finally {
    try { access.close(); } catch { /* already closed */ }
  }
}

self.onmessage = async (ev) => {
  const { id, op, name, start = 0, end = 0, bytes } = ev.data || {};
  const t0 = performance.now();
  try {
    if (op === 'write') {
      const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      await withHandle(name, true, (access) => {
        access.write(data, { at: start });
        access.flush();
      });
      self.postMessage({ id, ok: true, ms: performance.now() - t0 });
    } else if (op === 'read') {
      const length = Math.max(0, end - start);
      const out = new Uint8Array(length);
      const read = await withHandle(name, true, (access) => access.read(out, { at: start }));
      const slice = read === length ? out : out.subarray(0, read);
      self.postMessage({ id, ok: true, bytes: slice, ms: performance.now() - t0 }, [slice.buffer]);
    } else if (op === 'clear') {
      const dir = await getDir();
      try { await dir.removeEntry(name); } catch { /* already gone */ }
      self.postMessage({ id, ok: true, ms: performance.now() - t0 });
    } else if (op === 'ping') {
      // Capability probe: sync access handles exist in this worker.
      const dir = await getDir();
      const fh = await dir.getFileHandle('linkstream-opfs-probe', { create: true });
      const access = await fh.createSyncAccessHandle();
      access.close();
      try { await dir.removeEntry('linkstream-opfs-probe'); } catch { /* ignore */ }
      self.postMessage({ id, ok: true, ms: performance.now() - t0 });
    } else {
      throw new Error(`unknown op ${op}`);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message ?? err), ms: performance.now() - t0 });
  }
};
