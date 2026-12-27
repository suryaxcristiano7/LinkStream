import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseLocalHeader, parseCentralDirectory, chooseMediaEntry,
  isZipContentType, looksLikeZipUrl,
} from '../js/zip.js';
import { resolveLink, probeZip } from '../js/resolver.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const media = (name) => path.join(root, 'tests', 'media', name);
if (!fs.existsSync(media('test-deflate-dd.mkv.zip'))) {
  execFileSync('python3', ['tests/gen-zip-fixtures.py'], { cwd: root, stdio: 'inherit' });
}
const innerSize = fs.statSync(media('test-h264-eac3-ass.mkv')).size;

/** Mock fetch serving a fixture file with Range support, recording calls. */
function rangeFetch(file, contentType = 'application/x-zip') {
  const data = fs.readFileSync(file);
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const m = /bytes=(\d+)-(\d*)/.exec(init.headers?.Range || '');
    if (m) {
      const start = Number(m[1]);
      const end = m[2] === '' ? data.length - 1 : Math.min(Number(m[2]), data.length - 1);
      return new Response(data.subarray(start, end + 1), {
        status: 206,
        headers: {
          'content-type': contentType,
          'content-range': `bytes ${start}-${end}/${data.length}`,
          'accept-ranges': 'bytes',
          'access-control-allow-origin': '*',
        },
      });
    }
    return new Response(data, {
      status: 200,
      headers: { 'content-type': contentType, 'content-length': String(data.length) },
    });
  };
  return { fetchImpl, calls, data };
}

test('zip parsers: stored/deflate/descriptor local headers + central directory', () => {
  for (const [name, method, descriptor] of [
    ['test-stored.mkv.zip', 0, false],
    ['test-deflate.mkv.zip', 8, false],
    ['test-deflate-dd.mkv.zip', 8, true],
  ]) {
    const bytes = fs.readFileSync(media(name));
    const local = parseLocalHeader(bytes, 0);
    assert.equal(local.method, method, name);
    assert.equal(local.filename, 'test-h264-eac3-ass.mkv');
    assert.equal(local.hasDataDescriptor, descriptor, name);
    assert.ok(local.dataOffset > 30 && local.dataOffset < 200, `${name} dataOffset ${local.dataOffset}`);
    const cd = parseCentralDirectory(bytes, 0);
    assert.equal(cd.entries.length, 1, name);
    assert.equal(cd.entries[0].uncompressedSize, innerSize, name);
    assert.equal(cd.entries[0].method, method, name);
    assert.equal(chooseMediaEntry(cd.entries).filename, 'test-h264-eac3-ass.mkv');
  }
  assert.equal(parseLocalHeader(new Uint8Array([1, 2, 3]), 0), null);
  assert.equal(isZipContentType('application/x-zip'), true);
  assert.equal(isZipContentType('application/zip'), true);
  assert.equal(looksLikeZipUrl('https://ddl.example/tok/movie.mkv.zip'), true);
});

test('probeZip: stored entry offset/sizes from central directory', async () => {
  const { fetchImpl } = rangeFetch(media('test-stored.mkv.zip'));
  const zip = await probeZip('https://ddl.example/tok/movie.mkv.zip', { fetchImpl });
  assert.equal(zip.method, 0);
  assert.equal(zip.innerFilename, 'test-h264-eac3-ass.mkv');
  assert.equal(zip.innerSize, innerSize);
  assert.equal(zip.compressedSize, innerSize);
  assert.ok(zip.dataOffset > 0);
});

test('probeZip: deflate+descriptor entry (GDrive ddl shape)', async () => {
  const logs = [];
  const { fetchImpl } = rangeFetch(media('test-deflate-dd.mkv.zip'));
  const zip = await probeZip('https://ddl.example/tok/movie.mkv.zip', {
    fetchImpl, say: (m) => logs.push(m),
  });
  assert.equal(zip.method, 8);
  assert.equal(zip.innerSize, innerSize);
  assert.ok(zip.compressedSize < innerSize);
  assert.ok(logs.some((l) => l.includes('data descriptor')));
  assert.ok(logs.some((l) => l.includes('sequential single-connection inflate')));
});

test('resolveLink: zip URL resolves as type zip, never page-parsed', async () => {
  const logs = [];
  const { fetchImpl, calls } = rangeFetch(media('test-deflate-dd.mkv.zip'));
  const result = await resolveLink('https://ddl.example/tok/12.Strong.mkv.zip', {
    fetchImpl, log: (m) => logs.push(m),
  });
  assert.equal(result.type, 'zip');
  assert.equal(result.zip.method, 8);
  assert.equal(result.filename, 'test-h264-eac3-ass.mkv');
  assert.equal(result.size, innerSize);
  assert.ok(!logs.some((l) => l.includes('generic-media-regex')), 'extractor ladder must not run on a zip');
  assert.ok(calls.every((c) => c.init.headers?.Range), 'every zip fetch is a range fetch, never a full-body GET');
});

test('resolveLink: huge binary body short-circuits, never read as page', async () => {
  const logs = [];
  let bodyRead = false;
  const fetchImpl = async () => {
    const stream = new ReadableStream({
      pull(controller) { bodyRead = true; controller.enqueue(new Uint8Array(1024)); },
    });
    return new Response(stream, {
      status: 206,
      headers: {
        'content-type': 'application/x-rar-compressed',
        'content-range': 'bytes 0-0/2739557458',
        'content-length': '2739557458',
      },
    });
  };
  await assert.rejects(
    () => resolveLink('https://ddl.example/tok/movie.rar', { fetchImpl, log: (m) => logs.push(m) }),
    /binary\/archive download.*refusing to read it as page text/,
  );
  assert.ok(logs.some((l) => l.includes('binary-body')));
});

test('resolveLink: page body read is capped at 4 MiB', async () => {
  const logs = [];
  const bigPage = `<html><body>${'x'.repeat(6 * 1024 * 1024)}<video src="https://cdn.example.com/late.mp4"></video></body></html>`;
  const fetchImpl = async (url, init = {}) => {
    if (init.headers?.Range) {
      return new Response('<', {
        status: 206,
        headers: { 'content-type': 'text/html', 'content-range': `bytes 0-0/${bigPage.length}` },
      });
    }
    return new Response(bigPage, {
      status: 200,
      headers: { 'content-type': 'text/html', 'content-length': String(bigPage.length) },
    });
  };
  await assert.rejects(
    () => resolveLink('https://site.example/huge', { fetchImpl, log: (m) => logs.push(m) }),
    /No playable link found/,
  );
  assert.ok(logs.some((l) => l.includes('page-cap')), 'cap decision must be logged');
});
