#!/usr/bin/env python3
"""Generate ZIP-wrapped media fixtures (stored / deflate / deflate+descriptor),
mirroring the GDrive ddl-worker family. Output: tests/media/*.mkv.zip"""
import io, os, zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, 'tests', 'media')
INNER = 'test-h264-eac3-ass.mkv'
data = open(os.path.join(MEDIA, INNER), 'rb').read()

def write(name, compression, descriptor=False):
    path = os.path.join(MEDIA, name)
    if descriptor:
        class NonSeekable(io.RawIOBase):
            def __init__(self, f): self.f = f
            def writable(self): return True
            def write(self, b): return self.f.write(b)
            def seekable(self): return False
        with open(path, 'wb') as raw:
            with zipfile.ZipFile(NonSeekable(raw), 'w', compression) as z:
                z.writestr(INNER, data)
    else:
        with zipfile.ZipFile(path, 'w', compression) as z:
            z.writestr(INNER, data)
    print(name, os.path.getsize(path))

write('test-stored.mkv.zip', zipfile.ZIP_STORED)
write('test-deflate.mkv.zip', zipfile.ZIP_DEFLATED)
write('test-deflate-dd.mkv.zip', zipfile.ZIP_DEFLATED, descriptor=True)
