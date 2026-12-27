// Full headless scenario suite: starts the test server, runs every fixture
// scenario in headless Chrome (phone viewport), asserts playback/diagnosis
// expectations AND zero console errors / page exceptions.
// Usage: CHROME_BIN=<chrome> node tests/run-scenarios.mjs
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// ZIP fixtures are gitignored media; regenerate when missing.
if (!fs.existsSync(path.join(root, 'tests/media/test-deflate-dd.mkv.zip'))) {
  const { execFileSync } = await import('node:child_process');
  execFileSync('python3', ['tests/gen-zip-fixtures.py'], { cwd: root, stdio: 'inherit' });
}
if (!fs.existsSync(path.join(root, 'tests/media/test-seek.mkv'))) {
  const { execFileSync } = await import('node:child_process');
  execFileSync('python3', ['tests/gen-seek-fixture.py'], { cwd: root, stdio: 'inherit' });
}
if (!fs.existsSync(path.join(root, 'tests/media/test-multilang.mkv'))) {
  const { execFileSync } = await import('node:child_process');
  execFileSync('python3', ['tests/gen-multilang-fixture.py'], { cwd: root, stdio: 'inherit' });
}
if (!fs.existsSync(path.join(root, 'tests/media/test-growing.mkv.zip'))) {
  const { execFileSync } = await import('node:child_process');
  execFileSync('python3', ['tests/gen-growing-fixture.py'], { cwd: root, stdio: 'inherit' });
}
const server = spawn('node', ['tests/server.mjs', '8931'], { cwd: root, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 1200));

const scenarios = [
  { name: 'mp4', eval: 'ls-eval-mp4.js', expect: s => s.percent === '100.0%' && s.videoTime > 1 },
  { name: 'jw', eval: 'ls-eval-jw.js', expect: s => s.percent === '100.0%' && /mse-remux/.test(s.chips) },
  { name: 'base64', eval: 'ls-eval-base64.js', expect: s => s.percent === '100.0%' && s.videoTime > 1 },
  { name: 'form', eval: 'ls-eval-form.js', expect: s => s.percent === '100.0%' && s.videoTime > 1 },
  { name: 'captcha', eval: 'ls-eval-captcha.js', expect: s => /CAPTCHA wall/.test(s.diagnosis) },
  { name: 'hevc', eval: 'ls-eval-hevc.js', expect: s => s.percent === '100.0%' && /HEVC Main10/.test(s.diagnosis) },
  { name: 'subs', eval: 'ls-eval-subs.js', expect: (s, r) => /JASSUB \(libass WASM\) rendering/.test(r.logTail) },
  { name: 'interact', eval: 'ls-eval-interact.js', expect: (s, r) => r.t3 > 6 && r.percent === '100.0%' },
  { name: 'zip-stored', eval: 'ls-eval-zip-stored.js', expect: (s, r) => s.percent === '100.0%' && s.videoTime > 1 && /zip-stored|stored: parallel/.test(r.logTail) },
  { name: 'zip-deflate', eval: 'ls-eval-zip-deflate.js', expect: (s, r) => s.percent === '100.0%' && s.videoTime > 1 && /zip-inflate|deflate/.test(r.logTail) },
  { name: 'v102-tracks', eval: 'ls-eval-v102-tracks.js', expect: (s, r) =>
      s.version === 'v1.0.5' && s.percent === '100.0%' && s.videoTime > 2 && !s.diagnosis &&
      /zip-guard/.test(r.logTail) && /range-not-exposed|Content-Range total not readable/.test(r.logTail) &&
      /Hindi|English/.test(s.audioBtn) && !s.audioBtnDisabled &&
      /eac3/i.test(s.audioMenu) && /hin|hindi/i.test(s.audioMenu) &&
      /ass/i.test(s.subsMenu) && /srt|subrip|utf8/i.test(s.subsMenu) && /Load subtitle file/.test(s.subsMenu) &&
      /JASSUB \(libass WASM\) rendering/.test(r.logTail) && s.subsMenuOpen },
  // v1.0.3: throttled deflate-zip (cues-at-end MKV) must reach first frame
  // + track menus while inflated <25% (v1.0.2 stalled on tail Cues read).
  { name: 'v103-growing', eval: 'ls-eval-v103-growing.js', expect: (s, r) =>
      s.version === 'v1.0.5' && !s.diagnosis &&
      s.logFirstFrameInflated != null && s.logFirstFrameInflated < 25 &&
      s.logTracksInflated != null && s.logTracksInflated < 25 &&
      /Hindi|English/.test(s.firstFrameAudioBtn || '') &&
      /eac3/i.test(s.audioMenu) && /hin|hindi/i.test(s.audioMenu) &&
      s.afterAudioSwitchTime > 0 && !s.afterAudioSwitchPaused &&
      /ass/i.test(s.subsMenu) && /srt|subrip|utf8/i.test(s.subsMenu) &&
      /zero-filled/.test(r.logTail) &&
      /milestone first-frame/.test(r.logTail) },
  // v1.0.4: direct-file seek-ahead — target chunks fetched first, middle
  // skipped, playback at target before download completes.
  { name: 'v104-seek-direct', eval: 'ls-eval-v104-seek-direct.js', expect: (s, r) =>
      s.version === 'v1.0.5' && !s.diagnosis && s.hasSeekPriorityLog && !s.hasError4Diag &&
      s.videoTime > 65 && s.videoTimeAfter > s.videoTime &&
      s.targetChunkRequested && s.middleBeforeTarget === 0 &&
      parseFloat(s.percentAtTargetPlay) < 100 },
  // v1.0.4: deflate seek beyond frontier queues (no error 4), seek-back
  // cancels, re-queue auto-jumps when inflation reaches the target.
  { name: 'v104-seek-deflate', eval: 'ls-eval-v104-seek-deflate.js', expect: (s, r) =>
      s.version === 'v1.0.5' && !s.diagnosis && !s.queuedDiagnosis && !s.hasError4Diag &&
      /Seeking to 0:40/.test(s.queuedStatus || '') &&
      s.hasQueuedLog && s.hasCancelLog && s.hasDoneLog &&
      s.videoTime > 35 && s.videoTimeAfter > s.videoTime },
  { name: 'v104-seek-queue', eval: 'ls-eval-v104-seek-queue-shot.js', expect: (s, r) =>
      s.version === 'v1.0.5' && !s.diagnosis &&
      /Seeking to 0:40 — inflating/.test(s.stageStatus || '') && !s.paused },
  // v1.0.5: multi-language switch (hi/en/ta/te, identical site-tag titles),
  // full language names everywhere, position preserved, A/V sync on seek.
  { name: 'v105-multilang', eval: 'ls-eval-v105-multilang.js', expect: (s, r) =>
      s.version === 'v1.0.5' && !s.diagnosis &&
      /Hindi/.test(s.audioBtnBefore || '') &&
      /Hindi/.test(s.audioMenu) && /English/.test(s.audioMenu) &&
      /Tamil/.test(s.audioMenu) && /Telugu/.test(s.audioMenu) &&
      /Hindi/.test(s.selectedItem || '') &&
      s.menuItemHeights.every(h => h >= 48) &&
      s.foundTamilBtn && s.hasSwitchLog && s.hasSwitchedLog &&
      /Tamil/.test(s.audioBtnAfter || '') &&
      !s.pausedAfterSwitch &&
      s.posAfterSwitch >= s.posBeforeSwitch - 1.5 &&
      s.posAfterSwitch < s.posBeforeSwitch + 20 &&
      s.posAfterSeek > 43 && !s.pausedAfterSeek &&
      s.avSyncOk && s.hasAvSyncHoldLog &&
      /English/.test(s.subsMenu) && /Hindi/.test(s.subsMenu) &&
      /Tamil/.test(s.selectedAfter || '') && s.audioMenuOpenAfter && s.menuInViewport },
];

let failures = 0;
for (const sc of scenarios) {
  fs.rmSync('/tmp/linkstream-chrome-profile', { recursive: true, force: true });
  const out = await new Promise(resolve => {
    execFile('node', ['tests/e2e.mjs', 'http://127.0.0.1:8931/', `tests/e2e-evals/${sc.eval}`, `tests/shot-${sc.name}.png`, '2500'],
      { cwd: root, env: process.env, timeout: 120000 },
      (err, stdout) => resolve(stdout || String(err)));
  });
  let parsed;
  try { parsed = JSON.parse(out); } catch { console.log(`FAIL ${sc.name}: unparseable e2e output`); failures++; continue; }
  const consoleErrors = (parsed.consoleLogs || []).filter(l => /^(error|EXCEPTION)/i.test(l));
  const snap = parsed.result?.snap || parsed.result || {};
  const okExpect = (() => { try { return !!sc.expect(snap, parsed.result || {}); } catch { return false; } })();
  const ok = okExpect && !parsed.evalError && consoleErrors.length === 0;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${sc.name} expect=${okExpect} evalError=${parsed.evalError || 'none'} consoleErrors=${consoleErrors.length}` +
    (consoleErrors.length ? ' :: ' + consoleErrors.join(' | ') : ''));
  if (!ok) failures++;
}
server.kill('SIGKILL');
console.log(failures ? `${failures} scenario(s) FAILED` : `ALL ${scenarios.length} scenarios PASS, zero console errors`);
process.exit(failures ? 1 : 0);
