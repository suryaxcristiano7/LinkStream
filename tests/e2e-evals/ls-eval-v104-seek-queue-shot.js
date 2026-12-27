(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const snap = {};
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
  const bar = document.querySelector('#seekBar');
  bar.value = '890';
  bar.dispatchEvent(new Event('input'));
  bar.dispatchEvent(new Event('change'));
  await sleep(1800);
  snap.stageStatus = document.querySelector('#stageStatus')?.textContent;
  snap.percent = document.querySelector('#chunkPercent')?.textContent;
  snap.videoTime = document.querySelector('#videoEl')?.currentTime;
  snap.paused = document.querySelector('#videoEl')?.paused;
  snap.diagnosis = document.querySelector('#diagnosisCard')?.hidden ? '' : document.querySelector('#diagnosisCard')?.innerText?.slice(0, 300);
  const log = document.querySelector('#logBody')?.innerText || '';
  return { snap, logTail: log.slice(-8000) };
})()
