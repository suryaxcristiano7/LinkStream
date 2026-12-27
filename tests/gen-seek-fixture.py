#!/usr/bin/env python3
"""v1.0.4 direct-seek fixture: 90 s MKV, ~12+ MiB so 1 MiB chunks give a
real middle to skip. Output tests/media/test-seek.mkv (gitignored)."""
import os, subprocess
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
out = os.path.join(ROOT, 'tests', 'media', 'test-seek.mkv')
subprocess.run([
    'ffmpeg', '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=90',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=90',
    '-map', '0:v', '-map', '1:a',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-g', '60',
    '-c:a', 'aac', '-ac', '2', '-b:a', '96k',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:0', 'title=English AAC',
    out,
], check=True)
print('test-seek.mkv', os.path.getsize(out))
