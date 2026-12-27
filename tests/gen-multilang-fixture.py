#!/usr/bin/env python3
"""v1.0.5 multi-language fixture: 60 s MKV shaped like Surya's R2 sample —
4 AAC audio tracks (hin/eng/tam/tel) all carrying the SAME site-tag title
("HDHub4u.Ag"), so language detection must come from the language code,
not the title. Plus eng/hin SRT subtitles. Output tests/media/
test-multilang.mkv (gitignored)."""
import os, subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, 'tests', 'media')
out = os.path.join(MEDIA, 'test-multilang.mkv')

for name, lang in [('ml-eng', 'English'), ('ml-hin', 'Hindi')]:
    with open(os.path.join(MEDIA, f'{name}.srt'), 'w') as f:
        for i in range(0, 60, 5):
            f.write(f'{i // 5 + 1}\n00:00:{i:02d},000 --> 00:00:{i + 4:02d},000\n{lang} subtitle line at {i}s\n\n')

cmd = ['ffmpeg', '-y', '-v', 'error',
       '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=60']
for freq in (330, 440, 550, 660):
    cmd += ['-f', 'lavfi', '-i', f'sine=frequency={freq}:duration=60']
cmd += ['-i', os.path.join(MEDIA, 'ml-eng.srt'),
        '-i', os.path.join(MEDIA, 'ml-hin.srt'),
        '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:a', '-map', '4:a',
        '-map', '5:s', '-map', '6:s',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-g', '60',
        '-c:a', 'aac', '-ac', '2', '-b:a', '96k', '-c:s', 'copy']
for i, lang in enumerate(['hin', 'eng', 'tam', 'tel']):
    cmd += [f'-metadata:s:a:{i}', f'language={lang}',
            f'-metadata:s:a:{i}', 'title=HDHub4u.Ag']
cmd += ['-metadata:s:s:0', 'language=eng', '-metadata:s:s:1', 'language=hin', out]
subprocess.run(cmd, check=True)
print('test-multilang.mkv', os.path.getsize(out))
