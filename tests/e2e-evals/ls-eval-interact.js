(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  await sleep(2000);
  const capList = document.querySelector('#capList')?.innerText?.slice(0, 900) || '';
  document.querySelector('#linkInput').value = 'http://127.0.0.1:8931/media/test-h264-eac3-ass.mkv';
  document.querySelector('#streamBtn').click();
  for (let i = 0; i < 20 && !(document.querySelector('#videoEl')?.currentTime > 1.5); i++) await sleep(1000);
  const t1 = document.querySelector('#videoEl').currentTime;
  // switch audio to Hindi AAC (second item)
  document.querySelector('#audioBtn').click(); await sleep(400);
  const audioItems = [...document.querySelectorAll('#audioMenu button')].map(b => b.textContent);
  document.querySelectorAll('#audioMenu button')[1]?.click();
  await sleep(2500);
  const t2 = document.querySelector('#videoEl').currentTime;
  // select ASS subtitles (first non-off item)
  document.querySelector('#subsBtn').click(); await sleep(400);
  const subItems = [...document.querySelectorAll('#subsMenu button')].map(b => b.textContent);
  [...document.querySelectorAll('#subsMenu button')].find(b => /ass/i.test(b.textContent))?.click();
  await sleep(2500);
  // seek to 80%
  const bar = document.querySelector('#seekBar');
  bar.value = '800'; bar.dispatchEvent(new Event('input', { bubbles: true }));
  bar.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(3000);
  const t3 = document.querySelector('#videoEl').currentTime;
  return { capList, t1, audioItems, t2, subItems, t3,
    time: document.querySelector('#timeLabel')?.textContent,
    percent: document.querySelector('#chunkPercent')?.textContent,
    logTail: (document.querySelector('#logBody')?.innerText || '').slice(-1800) };
})()
