(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const snap = {};
  await sleep(2000);
  document.querySelector('#settingsBtn').click(); await sleep(300);
  const sel = document.querySelector('#chunkSizeSelect');
  sel.value = '1048576'; sel.dispatchEvent(new Event('change'));
  const conc = document.querySelector('#concurrencyInput');
  conc.value = '3'; conc.dispatchEvent(new Event('input'));
  document.querySelector('#settingsClose').click(); await sleep(300);
  snap.version = document.body.innerText.match(/v1\.0\.\d+/)?.[0];
  document.querySelector('#linkInput').value = 'http://127.0.0.1:8931/trackmedia/test-seek.mkv';
  document.querySelector('#streamBtn').click();
  // Wait for playback to actually start near 0.
  for (let i = 0; i < 120; i++) {
    await sleep(250);
    const v = document.querySelector('#videoEl');
    if (v && v.readyState >= 2 && v.currentTime > 0.3 && !v.paused) break;
  }
  snap.beforeSeekTime = document.querySelector('#videoEl')?.currentTime;
  snap.beforeSeekPercent = document.querySelector('#chunkPercent')?.textContent;
  // Seek to 80% (72s of 90s) long before sequential download reaches it.
  snap.seekAt = Date.now();
  const bar = document.querySelector('#seekBar');
  bar.value = '800';
  bar.dispatchEvent(new Event('input'));
  bar.dispatchEvent(new Event('change'));
  // Poll until playback is at the target and advancing.
  let lastT = 0;
  for (let i = 0; i < 160; i++) {
    await sleep(250);
    const v = document.querySelector('#videoEl');
    // MSE-remux time is offset+local; the seek bar (0-1000) is media time.
    snap.videoTime = Number(document.querySelector('#seekBar')?.value || 0) / 1000 * 90;
    snap.localTime = v?.currentTime;
    snap.paused = v?.paused;
    snap.percent = document.querySelector('#chunkPercent')?.textContent;
    if (v && snap.videoTime > 65 && !v.paused && snap.videoTime > lastT) {
      snap.targetPlayMs = Date.now() - snap.seekAt;
      snap.percentAtTargetPlay = snap.percent;
      break;
    }
    lastT = v?.currentTime || 0;
  }
  await sleep(1000);
  snap.videoTimeAfter = Number(document.querySelector('#seekBar')?.value || 0) / 1000 * 90;
  snap.diagnosis = document.querySelector('#diagnosisCard')?.hidden ? '' : document.querySelector('#diagnosisCard')?.innerText?.slice(0, 400);
  // Which ranges did the server see after the seek? Middle = chunks 2..6
  // (2-7 MiB); target = chunk 7+ (>=7 MiB). Middle requests before the
  // seek don't count; after the seek, target must come first.
  const reqs = await (await fetch('http://127.0.0.1:8931/__requests')).json();
  const after = reqs.filter(r => r.t >= snap.seekAt - 50);
  const starts = after.map(r => {
    const m = /bytes=(\d+)-/.exec(r.range);
    return m ? Number(m[1]) : -1;
  }).filter(s => s >= 0);
  snap.afterSeekStarts = starts;
  snap.targetChunkRequested = starts.some(s => s >= 7 * 1048576);
  const firstTargetIdx = starts.findIndex(s => s >= 7 * 1048576);
  snap.middleBeforeTarget = starts.slice(0, firstTargetIdx === -1 ? starts.length : firstTargetIdx)
    .filter(s => s >= 2 * 1048576 && s < 7 * 1048576).length;
  const log = document.querySelector('#logBody')?.innerText || '';
  snap.hasSeekPriorityLog = /seek-priority/.test(log);
  snap.hasError4Diag = /video element error code=4/.test(log) && !/suppressed/.test(log);
  return { snap, logTail: log.slice(-12000) };
})()
