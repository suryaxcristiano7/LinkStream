// LinkStream ZIP-stream helpers — pure byte parsing, no browser APIs.
// The GDrive "ddl worker" host family serves a real streaming ZIP around the
// media file (application/x-zip, PK\x03\x04, deflate + data descriptor).
// Stored (method 0) entries are a plain byte range of the outer file, so the
// parallel chunk engine works with an offset shift. Deflate (method 8)
// entries must be inflated sequentially — see zip-stream.js.

const MEDIA_EXTS = new Set([
  'mp4', 'mkv', 'webm', 'mov', 'm4v', 'avi', 'mpg', 'mpeg', 'wmv', 'flv',
  '3gp', 'ts', 'mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav', 'flac',
]);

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
