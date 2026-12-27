(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const snap = {};
  const seekToPct = (pct) => {
    const bar = document.querySelector('#seekBar');
    bar.value = String(Math.round(pct * 10));
    bar.dispatchEvent(new Event('input'));
    bar.dispatchEvent(new Event('change'));
  };
  await sleep(2000);
  document.querySelector('#settingsBtn').click(); await sleep(300);
  const sel = document.querySelector('#chunkSizeSelect');
  sel.value = '1048576'; sel.dispatchEvent(new Event('change'));
  document.querySelector('#settingsClose').click(); await sleep(300);
  snap.version = document.body.innerText.match(/v1\.0\.\d+/)?.[0];
  document.querySelector('#linkInput').value = 'http://127.0.0.1:8931/slowmedia/test-growing.mkv.zip';
  document.querySelector('#streamBtn').click();
  for (let i = 0; i < 120; i++) {
    await sleep(250);
    const v = document.querySelector('#videoEl');
    if (v && v.readyState >= 2 && v.currentTime > 0.3 && !v.paused) break;
  }
  snap.beforeSeekTime = document.querySelector('#videoEl')?.currentTime;
  snap.beforeSeekPercent = document.querySelector('#chunkPercent')?.textContent;
  // 1) Seek far beyond frontier (40s of 45s): must QUEUE, not error.
  seekToPct(89);
  await sleep(1500);
  snap.queuedStatus = document.querySelector('#stageStatus')?.textContent;
  snap.queuedDiagnosis = document.querySelector('#diagnosisCard')?.hidden ? '' : document.querySelector('#diagnosisCard')?.innerText?.slice(0, 300);
  snap.timeWhileQueued = document.querySelector('#videoEl')?.currentTime;
  snap.pausedWhileQueued = document.querySelector('#videoEl')?.paused;
  // 2) Seek back inside frontier: cancels queue instantly.
  seekToPct(4);
  await sleep(2000);
  snap.afterCancelStatus = document.querySelector('#stageStatus')?.textContent;
  snap.afterCancelTime = document.querySelector('#videoEl')?.currentTime;
  // 3) Seek beyond frontier again: auto-jump when inflation reaches it.
  seekToPct(89);
  await sleep(800);
  snap.requeuedStatus = document.querySelector('#stageStatus')?.textContent;
  for (let i = 0; i < 200; i++) {
    await sleep(250);
    const v = document.querySelector('#videoEl');
    snap.videoTime = Number(document.querySelector('#seekBar')?.value || 0) / 1000 * 45; // MSE offset+local
    snap.percent = document.querySelector('#chunkPercent')?.textContent;
    snap.stageStatus = document.querySelector('#stageStatus')?.textContent;
    if (v && snap.videoTime > 35 && !v.paused) break;
  }
  await sleep(1000);
  snap.videoTimeAfter = Number(document.querySelector('#seekBar')?.value || 0) / 1000 * 45;
  snap.diagnosis = document.querySelector('#diagnosisCard')?.hidden ? '' : document.querySelector('#diagnosisCard')?.innerText?.slice(0, 400);
  const log = document.querySelector('#logBody')?.innerText || '';
  snap.hasQueuedLog = /seek to \d+s queued/.test(log);
  snap.hasCancelLog = /queued seek to \d+s cancelled/.test(log);
  snap.hasDoneLog = /inflation reached queued seek target/.test(log);
  snap.hasError4Diag = /\[diagnostic\][^\n]*video element error code=4/.test(log);
  return { snap, logTail: log.slice(-14000) };
})()
