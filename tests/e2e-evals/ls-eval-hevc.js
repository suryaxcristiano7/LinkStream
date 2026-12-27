(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  await sleep(2000);
  document.querySelector('#linkInput').value = 'http://127.0.0.1:8931/media/test-hevc10-dts.mkv';
  document.querySelector('#streamBtn').click();
  let snap = {};
  for (let i = 0; i < 25; i++) {
    await sleep(1500);
    snap = {
      time: document.querySelector('#timeLabel')?.textContent,
      chips: document.querySelector('#trackChips')?.innerText,
      percent: document.querySelector('#chunkPercent')?.textContent,
      diagnosis: document.querySelector('#diagnosisCard')?.hidden ? '' : document.querySelector('#diagnosisCard')?.innerText?.slice(0, 500),
      videoTime: document.querySelector('#videoEl')?.currentTime,
    };
    if (snap.percent === '100.0%' && snap.videoTime > 2) break;
    if (snap.diagnosis && i > 6) break;
  }
  return { snap, logTail: (document.querySelector('#logBody')?.innerText || '').slice(-2500) };
})()
