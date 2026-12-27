(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const snap = {};
  await sleep(2000);
  // 1 MiB chunks so bitmap % moves during the throttled inflate.
  document.querySelector('#settingsBtn').click(); await sleep(300);
  const sel = document.querySelector('#chunkSizeSelect');
  sel.value = '1048576'; sel.dispatchEvent(new Event('change'));
  document.querySelector('#settingsClose').click(); await sleep(300);
  snap.version = document.body.innerText.match(/v1\.0\.\d+/)?.[0];
  document.querySelector('#linkInput').value = 'http://127.0.0.1:8931/slowmedia/test-growing.mkv.zip';
  const t0 = Date.now();
  document.querySelector('#streamBtn').click();
  // Poll fast: record inflated % the moment playback actually advances.
  for (let i = 0; i < 240; i++) {
    await sleep(250);
    const v = document.querySelector('#videoEl');
    snap.percent = document.querySelector('#chunkPercent')?.textContent;
    snap.stageStatus = document.querySelector('#stageStatus')?.textContent;
    snap.audioBtn = document.querySelector('#audioBtn')?.textContent;
    if (snap.firstFramePercent == null && v && v.readyState >= 2 && v.currentTime > 0.3 && !v.paused) {
      snap.firstFramePercent = parseFloat(snap.percent);
      snap.firstFrameMs = Date.now() - t0;
      snap.firstFrameAudioBtn = snap.audioBtn;
      snap.firstFrameStage = snap.stageStatus;
    }
    if (snap.firstFramePercent != null && snap.percent === '100.0%') break;
    if (snap.firstFramePercent != null && Date.now() - t0 > 45000) break;
  }
  snap.videoTime = document.querySelector('#videoEl')?.currentTime;
  // Audio menu + switch to Hindi while/after growing.
  document.querySelector('#audioBtn').click(); await sleep(400);
  snap.audioMenu = document.querySelector('#audioMenu')?.innerText;
  [...document.querySelectorAll('#audioMenu button')].find(b => /hin|hindi/i.test(b.textContent))?.click();
  await sleep(3000);
  snap.afterAudioSwitchTime = document.querySelector('#videoEl')?.currentTime;
  snap.afterAudioSwitchPaused = document.querySelector('#videoEl')?.paused;
  // Subs menu: ASS + SRT listed; select ASS (overlay while extracting,
  // JASSUB once extraction completes).
  document.querySelector('#subsBtn').click(); await sleep(400);
  snap.subsMenu = document.querySelector('#subsMenu')?.innerText;
  [...document.querySelectorAll('#subsMenu button')].find(b => /ass/i.test(b.textContent))?.click();
  await sleep(3000);
  snap.finalPercent = document.querySelector('#chunkPercent')?.textContent;
  snap.finalVideoTime = document.querySelector('#videoEl')?.currentTime;
  snap.diagnosis = document.querySelector('#diagnosisCard')?.hidden ? '' : document.querySelector('#diagnosisCard')?.innerText?.slice(0, 400);
  const log = document.querySelector('#logBody')?.innerText || '';
  const m = log.match(/milestone first-frame at \+\d+ms inflated=([\d.]+)%/);
  snap.logFirstFrameInflated = m ? parseFloat(m[1]) : null;
  const m2 = log.match(/milestone tracks-known at \+\d+ms inflated=([\d.]+)%/);
  snap.logTracksInflated = m2 ? parseFloat(m2[1]) : null;
  return { snap, logTail: log.slice(-14000) };
})()
