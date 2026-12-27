(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  await sleep(2000);
  const snap = { version: document.body.innerText.match(/v1\.0\.\d+/)?.[0] };
  // Configure mock proxy (old Worker that mis-returns zip as file) via UI.
  document.querySelector('#settingsBtn').click(); await sleep(300);
  const set = (sel, val) => { const el = document.querySelector(sel); el.value = val; el.dispatchEvent(new Event('change')); };
  set('#proxyBaseInput', 'http://127.0.0.1:8931/mockproxy');
  set('#proxyTokenInput', 'test-token');
  document.querySelector('#settingsClose').click(); await sleep(300);
  // His exact path: ddl .mkv.zip, cross-origin, attachment, no CR expose.
  document.querySelector('#linkInput').value = 'http://localhost:8931/ddl/test-deflate-dd.mkv.zip';
  document.querySelector('#streamBtn').click();
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    snap.percent = document.querySelector('#chunkPercent')?.textContent;
    snap.videoTime = document.querySelector('#videoEl')?.currentTime;
    snap.chips = document.querySelector('#trackChips')?.innerText;
    if (snap.percent === '100.0%' && snap.videoTime > 2) break;
  }
  snap.audioBtn = document.querySelector('#audioBtn')?.textContent;
  snap.subsBtn = document.querySelector('#subsBtn')?.textContent;
  snap.audioBtnDisabled = document.querySelector('#audioBtn')?.disabled;
  // Audio menu: both tracks, switch to Hindi AAC.
  document.querySelector('#audioBtn').click(); await sleep(400);
  snap.audioMenu = document.querySelector('#audioMenu')?.innerText;
  [...document.querySelectorAll('#audioMenu button')].find(b => /hin|hindi/i.test(b.textContent))?.click();
  await sleep(2500);
  snap.afterAudioSwitchTime = document.querySelector('#videoEl')?.currentTime;
  // Subs menu: ASS + SRT + external file item; select ASS, expect JASSUB.
  document.querySelector('#subsBtn').click(); await sleep(400);
  snap.subsMenu = document.querySelector('#subsMenu')?.innerText;
  [...document.querySelectorAll('#subsMenu button')].find(b => /ass/i.test(b.textContent))?.click();
  await sleep(4000);
  snap.videoTime = document.querySelector('#videoEl')?.currentTime;
  // Reopen subs menu for the screenshot (menus + player visible).
  document.querySelector('#subsBtn').click(); await sleep(400);
  snap.subsMenuOpen = !document.querySelector('#subsMenu')?.hidden;
  snap.diagnosis = document.querySelector('#diagnosisCard')?.hidden ? '' : document.querySelector('#diagnosisCard')?.innerText?.slice(0, 400);
  return { snap, logTail: (document.querySelector('#logBody')?.innerText || '').slice(-12000) };
})()
