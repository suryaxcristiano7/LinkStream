#!/usr/bin/env python3
"""Generate the v1.0.3 growing-file fixture: a ~45 s multi-audio+subs MKV
(Cues at end, SeekHead at front — mkvmerge/ffmpeg shape, like Surya's
12 Strong file) wrapped in a deflate ZIP with data descriptor (GDrive ddl
shape). Output: tests/media/test-growing.mkv.zip (gitignored media)."""
import io, os, subprocess, zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, 'tests', 'media')
INNER = 'test-growing.mkv'
mkv = os.path.join(MEDIA, INNER)

# ASS cues spanning the whole file so subtitle rendering is checkable early.
ass = os.path.join(MEDIA, 'growing.ass')
with open(ass, 'w') as f:
    f.write('[Script Info]\nTitle: Growing\nScriptType: v4.00+\nPlayResX: 640\nPlayResY: 360\n'
            '[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n'
            'Style: Default,Arial,28,&H00FFFFFF,&H0000FFFF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,20,1\n'
            '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n')
    for i in range(0, 45, 5):
        f.write(f'Dialogue: 0,0:00:{i:02d}.00,0:00:{i + 4:02d}.00,Default,,0,0,0,,Growing ASS line at {i}s\n')
srt = os.path.join(MEDIA, 'growing.srt')
with open(srt, 'w') as f:
    for n, i in enumerate(range(0, 45, 5), 1):
        f.write(f'{n}\n00:00:{i:02d},000 --> 00:00:{i + 4:02d},000\nGrowing SRT line at {i}s\n\n')

subprocess.run([
    'ffmpeg', '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=45',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=45',
    '-f', 'lavfi', '-i', 'sine=frequency=660:duration=45',
    '-i', ass, '-i', srt,
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s', '-map', '4:s',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-g', '60',
    '-c:a:0', 'eac3', '-ac', '6', '-b:a:0', '256k',
    '-c:a:1', 'aac', '-ac', '1', '-b:a:1', '64k',
    '-c:s', 'copy',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:0', 'title=English EAC3 5.1',
    '-metadata:s:a:1', 'language=hin', '-metadata:s:a:1', 'title=Hindi AAC',
    '-metadata:s:s:0', 'language=eng', '-metadata:s:s:1', 'language=eng',
    mkv,
], check=True)

data = open(mkv, 'rb').read()
print(INNER, len(data))

class NonSeekable(io.RawIOBase):
    def __init__(self, f): self.f = f
    def writable(self): return True
    def write(self, b): return self.f.write(b)
    def seekable(self): return False

out = os.path.join(MEDIA, 'test-growing.mkv.zip')
with open(out, 'wb') as raw:
    with zipfile.ZipFile(NonSeekable(raw), 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr(INNER, data)
print('test-growing.mkv.zip', os.path.getsize(out))
