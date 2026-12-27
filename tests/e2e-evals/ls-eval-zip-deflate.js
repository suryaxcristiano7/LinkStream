(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  await sleep(2000);
  document.querySelector('#linkInput').value = 'http://127.0.0.1:8931/tests/media/test-deflate-dd.mkv.zip';
  document.querySelector('#streamBtn').click();
  let snap = {};
  for (let i = 0; i < 30; i++) {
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
  // Seek within the (by now fully) inflated/stored portion must keep playing.
  const v = document.querySelector('#videoEl');
  const beforeSeek = v?.currentTime;
  try { if (v && v.duration > 10) v.currentTime = Math.min(5, v.duration / 2); } catch {}
  await sleep(2500);
  snap.seekTime = v?.currentTime;
  snap.beforeSeek = beforeSeek;
  return { snap, logTail: (document.querySelector('#logBody')?.innerText || '').slice(-12000) };
})()
