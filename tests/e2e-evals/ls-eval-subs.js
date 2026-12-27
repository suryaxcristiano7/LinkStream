(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  await sleep(2000);
  document.querySelector('#linkInput').value = 'http://127.0.0.1:8931/media/test-h264-eac3-ass.mkv';
  document.querySelector('#streamBtn').click();
  for (let i = 0; i < 20 && !(document.querySelector('#videoEl')?.currentTime > 0.5); i++) await sleep(1000);
  document.querySelector('#subsBtn').click(); await sleep(400);
  [...document.querySelectorAll('#subsMenu button')].find(b => /ass/i.test(b.textContent))?.click();
  await sleep(4000);
  document.querySelector('#videoEl').pause();
  await sleep(800);
  return { time: document.querySelector('#videoEl').currentTime,
    logTail: (document.querySelector('#logBody')?.innerText || '').slice(-1200) };
})()
