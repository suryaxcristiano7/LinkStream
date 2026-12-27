(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const snap = {};
  const mediaTime = () => Number(document.querySelector('#seekBar')?.value || 0) / 1000 * 60;
  const logText = () => document.querySelector('#logBody')?.innerText || '';
  await sleep(2000);
  snap.version = document.body.innerText.match(/v1\.0\.\d+/)?.[0];
  document.querySelector('#linkInput').value = 'http://127.0.0.1:8931/media/test-multilang.mkv';
  document.querySelector('#streamBtn').click();
  for (let i = 0; i < 160; i++) {
    await sleep(250);
    const v = document.querySelector('#videoEl');
    if (v && v.readyState >= 2 && mediaTime() > 2 && !v.paused) break;
  }
  snap.audioBtnBefore = document.querySelector('#audioBtn')?.textContent;
  snap.chips = document.querySelector('#trackChips')?.innerText || '';
  // Open audio menu: full language names, current (Hindi) checked.
  document.querySelector('#audioBtn').click(); await sleep(400);
  const menu = document.querySelector('#audioMenu');
  snap.audioMenu = menu?.innerText || '';
  snap.audioMenuOpen = !menu?.hidden;
  snap.selectedItem = menu?.querySelector('button.selected')?.innerText || '';
  snap.menuItemHeights = [...(menu?.querySelectorAll('button') || [])]
    .map(b => Math.round(b.getBoundingClientRect().height));
  // Switch Hindi -> Tamil mid-playback.
  snap.posBeforeSwitch = mediaTime();
  const tamilBtn = [...menu.querySelectorAll('button')]
    .find(b => /Tamil/.test(b.innerText));
  snap.foundTamilBtn = !!tamilBtn;
  tamilBtn?.click();
  for (let i = 0; i < 120; i++) {
    await sleep(250);
    if (/audio switched to Tamil/.test(logText())) break;
  }
  await sleep(1500);
  snap.posAfterSwitch = mediaTime();
  snap.pausedAfterSwitch = document.querySelector('#videoEl')?.paused;
  snap.audioBtnAfter = document.querySelector('#audioBtn')?.textContent;
  snap.hasSwitchLog = /audio switch Hindi -> Tamil/.test(logText());
  snap.hasSwitchedLog = /audio switched to Tamil/.test(logText());
  // Seek ahead to 45s; A/V sync: audio-start must not precede video frame.
  const bar = document.querySelector('#seekBar');
  bar.value = '750';
  bar.dispatchEvent(new Event('input'));
  bar.dispatchEvent(new Event('change'));
  for (let i = 0; i < 160; i++) {
    await sleep(250);
    const v = document.querySelector('#videoEl');
    if (mediaTime() > 43 && v && !v.paused) break;
  }
  await sleep(1000);
  snap.posAfterSeek = mediaTime();
  snap.pausedAfterSeek = document.querySelector('#videoEl')?.paused;
  const avLines = [...logText().matchAll(/video frame \+(\d+)ms, audio start \+(\d+)ms \((\w[\w-]*)\)/g)]
    .map(m => ({ videoFrameMs: +m[1], audioStartMs: +m[2], reason: m[3] }));
  snap.avSync = avLines;
  snap.avSyncOk = avLines.length > 0 && avLines.every(l => l.audioStartMs >= l.videoFrameMs);
  snap.hasAvSyncHoldLog = /av-sync hold/.test(logText());
  // Subs menu language names.
  document.querySelector('#subsBtn').click(); await sleep(400);
  snap.subsMenu = document.querySelector('#subsMenu')?.innerText || '';
  document.querySelector('#subsBtn').click(); await sleep(200);
  // Reopen audio menu for the screenshot (Tamil now selected).
  document.querySelector('#audioBtn').click(); await sleep(400);
  snap.audioMenuAfter = document.querySelector('#audioMenu')?.innerText || '';
  snap.selectedAfter = document.querySelector('#audioMenu button.selected')?.innerText || '';
  snap.audioMenuOpenAfter = !document.querySelector('#audioMenu')?.hidden;
  const mr = document.querySelector('#audioMenu')?.getBoundingClientRect();
  snap.menuInViewport = !!mr && mr.top >= 0 && mr.bottom <= innerHeight && mr.left >= 0 && mr.right <= innerWidth;
  snap.diagnosis = document.querySelector('#diagnosisCard')?.hidden ? '' : document.querySelector('#diagnosisCard')?.innerText?.slice(0, 400);
  snap.percent = document.querySelector('#chunkPercent')?.textContent;
  return { snap, logTail: logText().slice(-14000) };
})()
