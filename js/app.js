// LinkStream app shell — link entry, structured log + diagnosis, player
// controls, chunk panel, settings. Consumes:
//   resolver.js   resolveLink(input, {proxyBase, token, log})
//                 -> {type:'file'|'hls'|'dash'|'wait', url, filename, candidates, via, attempts[]}
//   player.js     WasmPlayer({canvas, video, subtitleCanvas, log, onState})
//   capability.js probeCapabilities() -> [{name, ok, detail}]
//   diagnose.js   diagnose(events) -> ranked [{reason, confidence, evidence, nextAction}]
//   chunk-engine.js (this repo) ChunkEngine
//
// Resolver/player/capability/diagnose are loaded lazily so a missing or broken
// module degrades into a logged fallback (direct <video>, VLC/MX) instead of
// a dead page. Fallback ladder, every transition logged with its why:
//   direct-turbo → proxy-turbo → player ladder (MSE remux / WebCodecs)
//   → direct <video> (SW virtual stream or raw URL) → VLC/MX handoff.

import { ChunkEngine, redactUrl, hostOf, serializeBitmap } from './chunk-engine.js';
import { ZipInflateEngine } from './zip-stream.js';
import { languageName } from './languages.js';

const APP_VERSION = 'v1.0.5';

const $ = (id) => document.getElementById(id);
const els = {
  linkInput: $('linkInput'), pasteBtn: $('pasteBtn'), streamBtn: $('streamBtn'),
  waitBar: $('waitBar'), waitText: $('waitText'), waitCancelBtn: $('waitCancelBtn'),
  nowPlaying: $('nowPlaying'), trackChips: $('trackChips'),
  diagnosisCard: $('diagnosisCard'), diagnosisTitle: $('diagnosisTitle'),
  diagnosisReason: $('diagnosisReason'), diagnosisEvidence: $('diagnosisEvidence'),
  diagnosisAction: $('diagnosisAction'), diagnosisOthers: $('diagnosisOthers'),
  reresolveBtn: $('reresolveBtn'), vlcBtn: $('vlcBtn'), mxBtn: $('mxBtn'),
  diagnosisDismiss: $('diagnosisDismiss'),
  stage: $('stage'), video: $('videoEl'), canvas: $('videoCanvas'), subtitleCanvas: $('subtitleCanvas'),
  bigPlay: $('bigPlay'), stageStatus: $('stageStatus'),
  tapLeft: $('tapLeft'), tapRight: $('tapRight'),
  playBtn: $('playBtn'), playIcon: $('playIcon'), pauseIcon: $('pauseIcon'),
  seekBar: $('seekBar'), seekDownloaded: $('seekDownloaded'), seekPlayed: $('seekPlayed'),
  timeLabel: $('timeLabel'),
  speedBtn: $('speedBtn'), speedMenu: $('speedMenu'),
  audioBtn: $('audioBtn'), audioMenu: $('audioMenu'),
  subsBtn: $('subsBtn'), subsMenu: $('subsMenu'),
  pipBtn: $('pipBtn'), fsBtn: $('fsBtn'),
  chunkPercent: $('chunkPercent'), chunkGrid: $('chunkGrid'),
  chunkBytes: $('chunkBytes'), chunkSpeed: $('chunkSpeed'), chunkEta: $('chunkEta'),
  chunkStorage: $('chunkStorage'),
  pauseDlBtn: $('pauseDlBtn'), saveBtn: $('saveBtn'), clearBtn: $('clearBtn'),
  logToggle: $('logToggle'), logChevron: $('logChevron'), logBody: $('logBody'), logPre: $('logPre'),
  copyLogBtn: $('copyLogBtn'), downloadLogBtn: $('downloadLogBtn'),
  capBtn: $('capBtn'), capList: $('capList'),
  settingsBtn: $('settingsBtn'), settingsOverlay: $('settingsOverlay'), settingsClose: $('settingsClose'),
  proxyBaseInput: $('proxyBaseInput'), proxyTokenInput: $('proxyTokenInput'),
  concurrencyInput: $('concurrencyInput'), concurrencyVal: $('concurrencyVal'),
  chunkSizeSelect: $('chunkSizeSelect'), storageInfo: $('storageInfo'),
};

const isAndroid = /Android/i.test(navigator.userAgent);

// ---------------------------------------------------------------------------
// Settings (localStorage 'linkstream-settings')
// ---------------------------------------------------------------------------

const settings = (() => {
  const defaults = { proxyBase: '', token: '', concurrency: 6, chunkSize: 2 * 1024 * 1024 };
  try { return { ...defaults, ...JSON.parse(localStorage.getItem('linkstream-settings') || '{}') }; }
  catch { return defaults; }
})();
function saveSettings() {
  try { localStorage.setItem('linkstream-settings', JSON.stringify(settings)); } catch { /* private mode */ }
}

// ---------------------------------------------------------------------------
// Structured log: {time, stage, technique, host, status, detail, ms}
// ---------------------------------------------------------------------------

const logEvents = [];
let logExpanded = false;

function setLogExpanded(open) {
  logExpanded = open;
  els.logBody.hidden = !open;
  els.logToggle.setAttribute('aria-expanded', String(open));
  els.logChevron.textContent = open ? '▾' : '▸';
  if (open) els.logPre.scrollTop = els.logPre.scrollHeight;
}

function formatLogLine(e) {
  const t = new Date(e.time).toTimeString().slice(0, 8);
  const bits = [`[${t}]`, e.stage || 'app'];
  if (e.technique) bits.push(e.technique);
  if (e.host) bits.push(e.host);
  bits.push((e.status || 'info').toUpperCase());
  let line = `${bits.join(' · ')} — ${e.detail || ''}`;
  if (e.ms != null) line += ` (${Math.round(e.ms)} ms)`;
  return line;
}

function addLog(event) {
  const e = { time: Date.now(), stage: 'app', status: 'info', ...event };
  if (e.detail) e.detail = redactUrl(String(e.detail));
  logEvents.push(e);
  if (logEvents.length > 2000) logEvents.splice(0, logEvents.length - 2000);
  els.logPre.textContent += `${formatLogLine(e)}\n`;
  if (logExpanded) els.logPre.scrollTop = els.logPre.scrollHeight;
  if (e.status === 'error') setLogExpanded(true); // auto-expand on failure
  return e;
}

/** Log callback handed to resolver/player/engine; accepts objects or strings. */
function moduleLog(stage) {
  return (entry) => {
    if (entry && typeof entry === 'object') addLog({ stage, ...entry });
    else addLog({ stage, status: 'info', detail: String(entry) });
  };
}

function logText() {
  return logEvents.map(formatLogLine).join('\n') + '\n';
}

els.logToggle.addEventListener('click', () => setLogExpanded(!logExpanded));
els.copyLogBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(logText());
    els.copyLogBtn.textContent = 'Copied';
  } catch {
    els.copyLogBtn.textContent = 'Copy failed';
    setLogExpanded(true);
  }
  setTimeout(() => { els.copyLogBtn.textContent = 'Copy log'; }, 1600);
});
els.downloadLogBtn.addEventListener('click', () => {
  const blob = new Blob([logText()], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `linkstream-log-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

// ---------------------------------------------------------------------------
// Lazy module loaders (resolver / player / capability / diagnose)
// ---------------------------------------------------------------------------

const moduleCache = {};
async function loadModule(name, path) {
  if (moduleCache[name]) return moduleCache[name];
  try {
    moduleCache[name] = await import(path);
    return moduleCache[name];
  } catch (err) {
    addLog({ stage: 'app', technique: `load-${name}`, status: 'error', detail: `${path} failed to load: ${err.message}` });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Playback state
// ---------------------------------------------------------------------------

const state = {
  input: '',            // original pasted link (for re-resolve)
  resolved: null,       // resolver result
  probe: null,          // ChunkEngine.probe result
  engine: null,
  player: null,         // WasmPlayer instance
  mode: 'idle',         // 'wasm' | 'video' | 'hls' | 'idle'
  filename: '',
  directUrl: '',        // best raw URL for <video>/VLC/MX (proxy preferred if via proxy)
  streamId: '',
  rate: 1,
  audioTrackId: null,
  subtitleTrackId: null,
  waitTimer: null,
  seeking: false,
};

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${m}:${String(r).padStart(2, '0')}`;
}
function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GiB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}

function currentTime() {
  if (state.mode === 'wasm' && state.player) return state.player.currentTime || 0;
  return els.video.currentTime || 0;
}
function duration() {
  if (state.mode === 'wasm' && state.player && state.player.duration) return state.player.duration;
  return els.video.duration || 0;
}
function isPaused() {
  if (state.mode === 'wasm' && state.player) return !!state.player.paused;
  return els.video.paused;
}

function setStageStatus(text) {
  els.stageStatus.hidden = !text;
  els.stageStatus.textContent = text || '';
}

function refreshPlayUi() {
  const paused = isPaused();
  const dur = duration();
  const ended = dur > 0 && currentTime() >= dur - 0.3 && paused;
  els.playIcon.hidden = !paused;
  els.pauseIcon.hidden = paused;
  els.bigPlay.hidden = !paused || state.mode === 'idle';
  els.bigPlay.classList.toggle('is-replay', ended);
  els.bigPlay.setAttribute('aria-label', ended ? 'Replay' : 'Play');
}

// ---------------------------------------------------------------------------
// Diagnosis card
// ---------------------------------------------------------------------------

async function showDiagnosis({ title, partial = false, fallbackReason = '' }) {
  let ranked = [];
  const mod = await loadModule('diagnose', './diagnose.js');
  if (mod && typeof mod.diagnose === 'function') {
    try { ranked = mod.diagnose(logEvents) || []; }
    catch (err) {
      addLog({ stage: 'app', technique: 'diagnose', status: 'warn', detail: `diagnose() threw: ${err.message}` });
    }
  }
  const top = ranked[0];
  els.diagnosisCard.hidden = false;
  els.diagnosisCard.classList.toggle('partial', partial);
  els.diagnosisTitle.textContent = title;
  els.diagnosisReason.textContent = top ? top.reason : (fallbackReason || 'Playback failed — see the log for the exact stage that broke.');
  els.diagnosisEvidence.textContent = top && top.evidence
    ? `Evidence: ${Array.isArray(top.evidence) ? top.evidence.join('; ') : top.evidence}`
    : '';
  els.diagnosisAction.textContent = top && top.nextAction ? `Next: ${top.nextAction}` : '';
  els.diagnosisOthers.innerHTML = '';
  for (const r of ranked.slice(1, 4)) {
    const li = document.createElement('li');
    const conf = r.confidence != null ? ` (${Math.round(r.confidence * 100)}%)` : '';
    li.textContent = `${r.reason}${conf}${r.nextAction ? ` — ${r.nextAction}` : ''}`;
    els.diagnosisOthers.appendChild(li);
  }
  updateHandoffButtons();
  // Re-resolve is offered whenever we still have the original link and an engine.
  els.reresolveBtn.hidden = !(state.input && state.engine);
  setLogExpanded(true);
}

function hideDiagnosis() { els.diagnosisCard.hidden = true; }
els.diagnosisDismiss.addEventListener('click', hideDiagnosis);

/** VLC / MX Android intent handoff — surfaced in the failure card. */
function intentUrl(url, pkg) {
  try {
    const u = new URL(url);
    const rest = `${u.host}${u.pathname}${u.search}`;
    return `intent://${rest}#Intent;scheme=${u.protocol.replace(':', '')};package=${pkg};type=video/*;end`;
  } catch { return '#'; }
}
function updateHandoffButtons() {
  const show = isAndroid && !!state.directUrl;
  els.vlcBtn.hidden = !show;
  els.mxBtn.hidden = !show;
  if (show) {
    els.vlcBtn.href = intentUrl(state.directUrl, 'org.videolan.vlc');
    els.mxBtn.href = intentUrl(state.directUrl, 'com.mxtech.videoplayer.ad');
  }
}

// ---------------------------------------------------------------------------
// SW stream mapping (app → IndexedDB 'linkstream-sw' → sw.js /__stream/<id>)
// ---------------------------------------------------------------------------

function swDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('linkstream-sw', 1);
    req.onupgradeneeded = () => { req.result.createObjectStore('streams'); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function writeStreamMapping() {
  if (!state.engine || !state.streamId) return;
  try {
    const db = await swDb();
    const mapping = {
      opfsName: state.engine.opfsName,
      size: state.engine.size,
      contentType: state.engine.contentType || state.probe?.contentType || 'application/octet-stream',
      chunkSize: state.engine.chunkSize,
      bitmap: serializeBitmap(state.engine.bitmap),
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction('streams', 'readwrite');
      tx.objectStore('streams').put(mapping, state.streamId);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    addLog({ stage: 'app', technique: 'sw-stream', status: 'warn', detail: `could not write SW stream mapping: ${err.message}` });
  }
}
let lastMappingWrite = 0;
function writeStreamMappingThrottled() {
  const now = Date.now();
  if (now - lastMappingWrite < 2000) return;
  lastMappingWrite = now;
  writeStreamMapping();
}

// ---------------------------------------------------------------------------
// Chunk panel
// ---------------------------------------------------------------------------

function drawChunkGrid(cells) {
  const canvas = els.chunkGrid;
  const ctx = canvas.getContext('2d');
  const w = canvas.width; const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  if (!cells || !cells.length) return;
  // Single row until cells would get too narrow, then wrap into a grid.
  // (1 chunk must fill 100% width, not 1/cols of it.)
  const cols = Math.max(1, Math.min(cells.length, Math.floor(w / 8)));
  const rows = Math.ceil(cells.length / cols);
  const cw = w / cols; const ch = h / rows;
  for (let i = 0; i < cells.length; i++) {
    const x = (i % cols) * cw;
    const y = Math.floor(i / cols) * ch;
    const f = cells[i];
    ctx.fillStyle = f >= 1
      ? '#10d98a'
      : f > 0 ? `rgba(16,217,138,${0.25 + f * 0.55})` : 'rgba(255,255,255,0.09)';
    ctx.fillRect(x + 0.5, y + 0.5, Math.max(1, cw - 1), Math.max(1, ch - 1));
  }
}

function onEngineProgress(p) {
  // Growing sequential file: show inflated frontier %, not bitmap-chunk %
  // (a 2 MiB chunk bitmap reads 0% while the header is already playing).
  const shownPercent = p.growing ? p.availablePercent : p.percent;
  const shownBytes = p.growing ? p.availableBytes : p.downloadedBytes;
  els.chunkPercent.textContent = `${shownPercent.toFixed(1)}%`;
  els.chunkBytes.textContent = `${fmtBytes(shownBytes)} / ${fmtBytes(p.totalBytes)}${p.growing ? ' inflated' : ''}`;
  if (state.startingPlayer && p.growing) {
    setStageStatus(`Inflating ${p.availablePercent.toFixed(1)}% — starting playback…`);
  }
  els.chunkSpeed.textContent = p.complete ? 'complete' : `${(p.speedBps / 1048576).toFixed(2)} MB/s · ${p.activeChunks} active`;
  const remaining = p.totalBytes - p.downloadedBytes;
  els.chunkEta.textContent = !p.complete && p.speedBps > 0
    ? `ETA ${fmtTime(remaining / p.speedBps)}`
    : '';
  els.chunkStorage.textContent = `storage: ${p.storageKind}`;
  drawChunkGrid(p.bitmap);
  els.saveBtn.disabled = !p.complete;
  els.clearBtn.disabled = false;
  els.pauseDlBtn.disabled = p.complete;
  els.pauseDlBtn.textContent = p.paused || p.error ? 'Resume download' : 'Pause download';

  // Downloaded-ranges underlay on the seek bar: instant-seek territory is
  // visible. Growing (deflate) files also show the inflated frontier
  // (partial chunk included) as a brighter segment.
  if (p.totalBytes > 0) {
    els.seekDownloaded.innerHTML = '';
    for (const [s, e] of p.downloadedRanges) {
      const seg = document.createElement('div');
      seg.className = 'seg';
      seg.style.left = `${(s / p.totalBytes) * 100}%`;
      seg.style.width = `${((e - s) / p.totalBytes) * 100}%`;
      els.seekDownloaded.appendChild(seg);
    }
    if (p.growing && p.availableBytes > 0) {
      const seg = document.createElement('div');
      seg.className = 'seg frontier';
      seg.style.left = '0%';
      seg.style.width = `${(p.availableBytes / p.totalBytes) * 100}%`;
      els.seekDownloaded.appendChild(seg);
    }
  }
  // Queued deflate seek: keep the stage status honest and current.
  if (state.seekQueuedTarget != null) {
    const eta = state.seekQueuedEta;
    setStageStatus(`Seeking to ${fmtTime(state.seekQueuedTarget)} — inflating ${p.availablePercent.toFixed(1)}%${eta != null ? `, ETA ~${fmtTime(eta)}` : ''}`);
  }
  writeStreamMappingThrottled();

  if (p.error) {
    const is403 = p.error.status === 403 || p.error.kind === 'forbidden';
    showDiagnosis({
      title: is403 ? 'Download halted — link token expired' : 'Download halted',
      fallbackReason: p.error.message,
    });
  }
}

els.pauseDlBtn.addEventListener('click', () => {
  if (!state.engine) return;
  const p = state.engine.progress;
  if (p.paused || p.error) {
    addLog({ stage: 'chunk', technique: 'range-chunk', status: 'info', detail: 'download resumed by user' });
    state.engine.resume();
  } else {
    addLog({ stage: 'chunk', technique: 'range-chunk', status: 'info', detail: 'download paused by user' });
    state.engine.pause();
  }
});

els.saveBtn.addEventListener('click', async () => {
  if (!state.engine) return;
  try {
    const blob = await state.engine.assembleBlob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = state.filename || state.engine.filename || 'video';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    addLog({ stage: 'chunk', technique: 'save-file', status: 'ok', detail: `saved ${a.download} (${fmtBytes(blob.size)})` });
  } catch (err) {
    addLog({ stage: 'chunk', technique: 'save-file', status: 'error', detail: err.message });
  }
});

els.clearBtn.addEventListener('click', async () => {
  if (!state.engine) return;
  await state.engine.clear();
  drawChunkGrid([]);
  els.chunkPercent.textContent = '0.0%';
  els.saveBtn.disabled = true;
  writeStreamMapping();
});

// ---------------------------------------------------------------------------
// Track chips + menus
// ---------------------------------------------------------------------------

function channelLabel(ch) {
  return { 1: 'Mono', 2: 'Stereo', 6: '5.1', 8: '7.1' }[ch] || (ch ? `${ch}ch` : '');
}
/** Menu row for a track: full language name first (Hindi, not "hi"),
 *  codec/layout/title as the small detail line. The raw track title is
 *  often an identical site tag on every track ("HDHub4u.Ag") — it must
 *  never lead, or all languages look the same (v1.0.5). */
function trackMenuItem(t) {
  const name = t.languageName || languageName(t.language, t.label);
  const detail = [
    t.codec ? String(t.codec).toUpperCase() : '',
    channelLabel(t.channels),
    t.label && t.label !== name && t.label !== t.language ? t.label : '',
  ].filter(Boolean).join(' · ');
  return { id: t.id, title: name, detail };
}
function selectedAudioTrack() {
  const tracks = state.player?.tracks?.audio || [];
  return tracks.find((t) => t.id === state.audioTrackId)
    || tracks.find((t) => t.id === state.player?.selectedAudioId)
    || tracks[0] || null;
}

function renderTrackChips(tracks, mode) {
  // Audio button IS the language switch: it shows the current language
  // ("Hindi ▾") so multi-language videos are obvious and tappable.
  const nAudio = tracks?.audio?.length || 0;
  const nSubs = tracks?.subtitle?.length || 0;
  const cur = selectedAudioTrack();
  const curName = cur ? (cur.languageName || languageName(cur.language, cur.label)) : '';
  els.audioBtn.textContent = nAudio ? `${curName} ▾` : 'Audio';
  els.audioBtn.setAttribute('aria-label', nAudio
    ? `Audio language: ${curName}. Tap to switch language (${nAudio} available)`
    : 'Audio language');
  els.audioBtn.title = nAudio ? `Audio: ${curName} — tap to switch` : 'Audio';
  const curSub = (tracks?.subtitle || []).find((t) => t.id === state.subtitleTrackId);
  els.subsBtn.textContent = curSub
    ? `${curSub.languageName || languageName(curSub.language, curSub.label)} ▾`
    : (nSubs ? `Subs (${nSubs})` : 'Subs');
  els.audioBtn.disabled = !nAudio;
  els.audioBtn.classList.toggle('has-tracks', nAudio > 0);
  els.subsBtn.classList.toggle('has-tracks', nSubs > 0);
  els.trackChips.innerHTML = '';
  const add = (text, plain = false) => {
    const span = document.createElement('span');
    span.className = `chip${plain ? ' plain' : ''}`;
    span.textContent = text;
    els.trackChips.appendChild(span);
  };
  if (mode) add(mode);
  if (!tracks) return;
  for (const v of tracks.video || []) add(`Video ${v.codec || ''}${v.label ? ` · ${v.label}` : ''}`.trim());
  for (const a of tracks.audio || []) {
    const name = a.languageName || languageName(a.language, a.label);
    add(`Audio · ${name}${a.codec ? ` · ${String(a.codec).toUpperCase()}` : ''}${a.channels ? ` · ${channelLabel(a.channels)}` : ''}${cur && a.id === cur.id ? ' ✓' : ''}`);
  }
  for (const s of tracks.subtitle || []) {
    const name = s.languageName || languageName(s.language, s.label);
    add(`Subs · ${name}${s.codec ? ` · ${String(s.codec).toUpperCase()}` : ''}`, true);
  }
}

function buildMenu(menuEl, items, selectedId, onPick, emptyNote, header = '') {
  menuEl.innerHTML = '';
  if (header) {
    const h = document.createElement('div');
    h.className = 'menu-header';
    h.textContent = header;
    menuEl.appendChild(h);
  }
  if (!items.length) {
    const div = document.createElement('div');
    div.className = 'menu-note';
    div.textContent = emptyNote;
    menuEl.appendChild(div);
    return;
  }
  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitemradio');
    btn.setAttribute('aria-checked', item.id === selectedId ? 'true' : 'false');
    btn.className = item.id === selectedId ? 'selected' : '';
    const check = document.createElement('span');
    check.className = 'menu-check';
    check.textContent = item.id === selectedId ? '✓' : '';
    const body = document.createElement('span');
    body.className = 'menu-item-body';
    const title = document.createElement('span');
    title.className = 'menu-item-title';
    title.textContent = item.title ?? item.label ?? '';
    body.appendChild(title);
    if (item.detail) {
      const detail = document.createElement('span');
      detail.className = 'menu-item-detail';
      detail.textContent = item.detail;
      body.appendChild(detail);
    }
    btn.append(check, body);
    btn.addEventListener('click', () => { menuEl.hidden = true; onPick(item.id); });
    menuEl.appendChild(btn);
  }
}

function toggleMenu(menuEl) {
  for (const m of [els.speedMenu, els.audioMenu, els.subsMenu]) {
    if (m !== menuEl) m.hidden = true;
  }
  menuEl.hidden = !menuEl.hidden;
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('.menu-anchor')) {
    els.speedMenu.hidden = els.audioMenu.hidden = els.subsMenu.hidden = true;
  }
});

els.speedBtn.addEventListener('click', () => {
  const rates = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  buildMenu(els.speedMenu, rates.map((r) => ({ id: r, label: `${r}×` })), state.rate, (r) => {
    state.rate = r;
    els.speedBtn.textContent = `${r}×`;
    if (state.mode === 'wasm' && state.player) state.player.setRate(r);
    else els.video.playbackRate = r;
  });
  toggleMenu(els.speedMenu);
});

els.audioBtn.addEventListener('click', () => {
  const tracks = state.player?.tracks?.audio || [];
  const cur = selectedAudioTrack();
  buildMenu(els.audioMenu, tracks.map(trackMenuItem), cur?.id ?? state.audioTrackId, async (id) => {
    if (id === state.audioTrackId) return;
    const prevId = state.audioTrackId;
    const target = tracks.find((t) => t.id === id);
    const name = target?.languageName || languageName(target?.language, target?.label);
    state.audioTrackId = id;
    els.audioBtn.disabled = true;
    els.audioBtn.textContent = `${name} …`;
    addLog({ stage: 'decode', technique: 'audio-track', status: 'info', detail: `switching audio language → ${name}…` });
    try {
      const res = await state.player.setAudioTrack(id);
      addLog({ stage: 'decode', technique: 'audio-track', status: 'ok', detail: `audio language: ${name} (playing at ${fmtTime(res?.position ?? currentTime())}, position preserved)` });
    } catch (err) {
      state.audioTrackId = prevId;
      addLog({ stage: 'decode', technique: 'audio-track', status: 'error', detail: `audio switch to ${name} failed: ${err.message} (previous language restored)` });
    } finally {
      els.audioBtn.disabled = false;
      renderTrackChips(state.player?.tracks, state.player?.mode ? `mode: ${state.player.mode}` : '');
    }
  }, state.mode === 'wasm' ? 'No audio tracks reported yet' : 'Track switching needs the WASM player',
  'Audio language');
  toggleMenu(els.audioMenu);
});
const subFileInput = document.createElement('input');
subFileInput.type = 'file';
subFileInput.accept = '.srt,.vtt,.ass,.ssa,text/plain';
subFileInput.hidden = true;
document.body.appendChild(subFileInput);
subFileInput.addEventListener('change', async () => {
  const file = subFileInput.files?.[0];
  subFileInput.value = '';
  if (!file || !state.player) return;
  try {
    const id = await state.player.loadSubtitleFile(file);
    state.subtitleTrackId = id;
    renderTrackChips(state.player.tracks, state.player.mode ? `mode: ${state.player.mode}` : '');
    addLog({ stage: 'subtitle', technique: 'external-file', status: 'ok', detail: `external subtitles loaded: ${file.name}` });
  } catch (err) {
    addLog({ stage: 'subtitle', technique: 'external-file', status: 'error', detail: `external subtitle failed: ${err.message}` });
  }
});
els.subsBtn.addEventListener('click', () => {
  const tracks = state.player?.tracks?.subtitle || [];
  const items = [
    { id: null, title: 'Off' },
    ...tracks.map(trackMenuItem),
    { id: '__load_file__', title: 'Load subtitle file…' },
  ];
  buildMenu(els.subsMenu, items, state.subtitleTrackId, (id) => {
    if (id === '__load_file__') { subFileInput.click(); return; }
    state.subtitleTrackId = id;
    if (state.player) state.player.setSubtitleTrack(id);
    const sub = tracks.find((t) => t.id === id);
    addLog({ stage: 'subtitle', technique: 'subtitle-track', status: 'info', detail: `subtitles → ${id === null ? 'off' : (sub?.languageName || languageName(sub?.language, sub?.label))}` });
    renderTrackChips(state.player?.tracks, state.player?.mode ? `mode: ${state.player.mode}` : '');
  }, 'No subtitle tracks', 'Subtitles');
  toggleMenu(els.subsMenu);
});

// ---------------------------------------------------------------------------
// Transport controls
// ---------------------------------------------------------------------------

let playRejectLog = { msg: '', count: 0 };
function logPlayRejected(err) {
  // Cap identical play() rejection spam (v1.0.1 logged it on every tap/retry
  // while nothing was playable). First occurrence + a suppressed count.
  if (err.message === playRejectLog.msg) {
    playRejectLog.count++;
    if (playRejectLog.count === 3) {
      addLog({ stage: 'decode', technique: 'player-play', status: 'warn', detail: `play() still rejected (${err.message}) — further identical rejections suppressed` });
    }
    return;
  }
  playRejectLog = { msg: err.message, count: 1 };
  addLog({ stage: 'decode', technique: 'player-play', status: 'warn', detail: `play() rejected: ${err.message}` });
}
function play() {
  const dur = duration();
  if (dur > 0 && currentTime() >= dur - 0.3) seekTo(0); // replay from end
  if (state.mode === 'wasm' && state.player) Promise.resolve(state.player.play()).catch(logPlayRejected);
  else els.video.play().catch(logPlayRejected);
  requestWakeLock();
}
function pause() {
  if (state.mode === 'wasm' && state.player) state.player.pause();
  else els.video.pause();
}
function seekTo(sec) {
  const dur = duration();
  const target = Math.max(0, dur ? Math.min(dur, sec) : sec);
  // Engine first (v1.0.4): direct/stored files fetch the seek part NOW —
  // urgent chunks, in-flight middle aborted, fill forward from the seek
  // point. Deflate engines log the honest buffering notice instead.
  if (state.engine && dur > 0) {
    const byte = Math.floor((target / dur) * state.engine.size);
    if (state.engine.seekToByte) state.engine.seekToByte(byte);
    else { state.engine.prioritizeByte(byte); state.engine.setPlayheadByte(byte); }
  }
  if (state.mode === 'wasm' && state.player) {
    Promise.resolve(state.player.seek(target)).catch((err) => {
      addLog({ stage: 'decode', technique: 'player-seek', status: 'warn', detail: `seek to ${fmtTime(target)} failed: ${err.message} (player recovery keeps previous position)` });
    });
  } else els.video.currentTime = target;
  refreshTimeUi();
}

els.playBtn.addEventListener('click', () => { isPaused() ? play() : pause(); refreshPlayUi(); });
els.bigPlay.addEventListener('click', () => { play(); refreshPlayUi(); });

els.seekBar.addEventListener('input', () => {
  state.seeking = true;
  const dur = duration();
  if (dur > 0) els.timeLabel.textContent = `${fmtTime((els.seekBar.value / 1000) * dur)} / ${fmtTime(dur)}`;
});
els.seekBar.addEventListener('change', () => {
  const dur = duration();
  state.seeking = false;
  if (dur > 0) seekTo((els.seekBar.value / 1000) * dur);
});

// Double-tap left/right = ∓10s (also dblclick for desktop).
for (const [zone, delta] of [[els.tapLeft, -10], [els.tapRight, 10]]) {
  let lastTap = 0;
  zone.addEventListener('click', () => {
    const now = Date.now();
    if (now - lastTap < 350) {
      seekTo(currentTime() + delta);
      zone.classList.add('flash');
      setTimeout(() => zone.classList.remove('flash'), 450);
      lastTap = 0;
    } else {
      lastTap = now;
      // Single tap toggles play after the double-tap window passes.
      setTimeout(() => { if (lastTap === now && state.mode !== 'idle') { isPaused() ? play() : pause(); refreshPlayUi(); } }, 360);
    }
  });
}

els.fsBtn.addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await els.stage.requestFullscreen();
    if (screen.orientation?.lock && document.fullscreenElement) {
      screen.orientation.lock('landscape').catch(() => {});
    }
  } catch (err) {
    addLog({ stage: 'app', technique: 'fullscreen', status: 'warn', detail: err.message });
  }
});

els.pipBtn.addEventListener('click', async () => {
  try {
    if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return; }
    if (els.video.src || els.video.srcObject) {
      await els.video.requestPictureInPicture();
    } else if (els.canvas.captureStream) {
      // Canvas (WASM) mode: mirror the canvas into the video element for PiP.
      els.video.srcObject = els.canvas.captureStream(30);
      await els.video.play();
      await els.video.requestPictureInPicture();
      addLog({ stage: 'app', technique: 'pip', status: 'info', detail: 'PiP via canvas captureStream (video only, no audio in PiP window)' });
    } else {
      addLog({ stage: 'app', technique: 'pip', status: 'warn', detail: 'PiP unavailable in this mode/browser' });
    }
  } catch (err) {
    addLog({ stage: 'app', technique: 'pip', status: 'error', detail: `PiP failed: ${err.message}` });
  }
});

// Time / playhead sync
function refreshTimeUi() {
  const cur = currentTime();
  const dur = duration();
  els.timeLabel.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
  if (!state.seeking && dur > 0) {
    els.seekBar.value = String(Math.round((cur / dur) * 1000));
    els.seekPlayed.style.width = `${(cur / dur) * 100}%`;
  }
  if (state.engine && dur > 0 && !isPaused()) {
    state.engine.setPlayheadByte(Math.floor((cur / dur) * state.engine.size));
  }
}
setInterval(() => { refreshTimeUi(); refreshPlayUi(); }, 500);
els.video.addEventListener('timeupdate', refreshTimeUi);
els.video.addEventListener('play', () => { refreshPlayUi(); requestWakeLock(); });
els.video.addEventListener('pause', refreshPlayUi);

// Wake lock + MediaSession
let wakeLock = null;
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch { /* denied/low battery — non-fatal */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !isPaused()) requestWakeLock();
});
function setMediaSession(title) {
  try {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: title || 'LinkStream', artist: 'LinkStream' });
    navigator.mediaSession.setActionHandler('play', play);
    navigator.mediaSession.setActionHandler('pause', pause);
    navigator.mediaSession.setActionHandler('seekbackward', () => seekTo(currentTime() - 10));
    navigator.mediaSession.setActionHandler('seekforward', () => seekTo(currentTime() + 10));
    navigator.mediaSession.setActionHandler('seekto', (d) => { if (d.seekTime != null) seekTo(d.seekTime); });
  } catch { /* MediaSession is best-effort */ }
}

// ---------------------------------------------------------------------------
// Player wiring
// ---------------------------------------------------------------------------

function onPlayerState(ev) {
  if (!ev || typeof ev !== 'object') return;
  if (ev.type === 'seek-queued') {
    state.seekQueuedTarget = ev.target;
    state.seekQueuedEta = ev.etaSeconds;
    setStageStatus(`Seeking to ${fmtTime(ev.target)} — inflating ${(ev.inflatedPercent ?? 0).toFixed(1)}%${ev.etaSeconds != null ? `, ETA ~${fmtTime(ev.etaSeconds)}` : ''}`);
  } else if (ev.type === 'seek-queue-done' || ev.type === 'seek-queue-cancelled') {
    state.seekQueuedTarget = null;
    state.seekQueuedEta = null;
    setStageStatus('');
    addLog({ stage: 'decode', technique: 'seek-queue', status: 'ok', detail: ev.type === 'seek-queue-done' ? `inflation reached ${fmtTime(ev.target)} — jumping to queued seek` : `queued seek to ${fmtTime(ev.target)} cancelled (${ev.reason})` });
  } else if (ev.type === 'seek-recovered') {
    addLog({ stage: 'decode', technique: 'seek-recovery', status: 'warn', detail: `seek to ${fmtTime(ev.target)} failed (${ev.error}) — playback recovered at ${fmtTime(ev.recoveredAt)}` });
  } else if (ev.type === 'time') refreshTimeUi();
  else if (ev.type === 'tracks') {
    // Player is source of truth for selection (default = first track);
    // syncing only-when-null desynced the menu checkmark from reality.
    if (ev.selectedAudioId != null) state.audioTrackId = ev.selectedAudioId;
    else if (state.player?.selectedAudioId != null) state.audioTrackId = state.player.selectedAudioId;
    renderTrackChips(state.player?.tracks, state.player?.mode ? `mode: ${state.player.mode}` : '');
  } else if (ev.type === 'audio-track-changed') {
    state.audioTrackId = ev.id;
    renderTrackChips(state.player?.tracks, state.player?.mode ? `mode: ${state.player.mode}` : '');
  } else if (ev.type === 'av-sync') {
    addLog({ stage: 'decode', technique: 'av-sync', status: 'ok', detail: `video frame +${ev.videoFrameMs}ms, audio start +${ev.audioStartMs}ms (${ev.reason}) — audio after picture` });
  } else if (ev.type === 'mode') {
    addLog({ stage: 'decode', technique: 'player-ladder', status: 'info', detail: `player mode: ${ev.mode || state.player?.mode}` });
    renderTrackChips(state.player?.tracks, `mode: ${ev.mode || state.player?.mode}`);
  } else if (ev.type === 'ended') {
    addLog({ stage: 'decode', technique: 'player', status: 'ok', detail: 'playback ended' });
    refreshPlayUi();
  } else if (ev.type === 'diagnostic') {
    addLog({ stage: ev.stage || 'decode', technique: ev.technique || 'player', status: 'error', kind: ev.kind, codec: ev.codec, mediaErrorCode: ev.mediaErrorCode, detail: ev.message || ev.detail || ev.error || 'diagnostic event' });
  } else if (ev.type === 'audio-error') {
    const detail = ev.message || ev.detail || 'audio track could not be decoded; video continues';
    addLog({ stage: 'decode', technique: ev.technique || 'audio', status: 'error', kind: 'audio-codec', codec: ev.codec, detail });
    showDiagnosis({ title: 'Audio problem — video continues', partial: true, fallbackReason: detail });
  } else if (ev.type === 'error') {
    const detail = ev.message || ev.detail || 'player error';
    addLog({ stage: ev.stage || 'decode', technique: ev.technique || 'player', status: 'error', kind: ev.kind, detail });
    if (ev.partial || ev.kind === 'audio-codec') {
      // Partial failure (e.g. undecodable audio): surface it, keep playing.
      showDiagnosis({ title: 'Partial failure — playback continues', partial: true, fallbackReason: detail });
    } else {
      showDiagnosis({ title: 'Playback failed', partial: false, fallbackReason: detail });
    }
  }
  refreshPlayUi();
}

async function createPlayer() {
  const mod = await loadModule('player', './player.js');
  if (!mod || typeof mod.WasmPlayer !== 'function') return null;
  if (state.player) { try { state.player.destroy(); } catch { /* ignore */ } }
  state.player = new mod.WasmPlayer({
    canvas: els.canvas,
    video: els.video,
    subtitleCanvas: els.subtitleCanvas,
    log: moduleLog('decode'),
    onState: onPlayerState,
  });
  return state.player;
}

/** Last in-page fallback: plain <video> on the SW stream or the raw URL. */
async function fallbackToVideoElement(reason) {
  addLog({ stage: 'decode', technique: 'direct-video', status: 'warn', detail: `falling back to <video> element: ${reason}` });
  state.mode = 'video';
  els.canvas.style.display = 'none';
  els.video.style.display = '';
  const swUrl = state.streamId && state.engine?.storageKind === 'opfs'
    ? `${location.pathname.replace(/[^/]*$/, '')}__stream/${encodeURIComponent(state.streamId)}`
    : '';
  const src = swUrl || state.directUrl;
  if (!src) throw new Error('no URL available for <video> fallback');
  addLog({ stage: 'decode', technique: swUrl ? 'sw-virtual-stream' : 'direct-video', host: hostOf(src), status: 'info', detail: swUrl ? 'playing from OPFS via service-worker /__stream (missing chunks return 503; engine keeps filling)' : 'playing raw URL directly (browser codec support decides)' });
  els.video.srcObject = null;
  els.video.src = src;
  els.video.playbackRate = state.rate;
  await els.video.play();
  refreshPlayUi();
}

els.video.addEventListener('error', () => {
  if (state.mode !== 'video' && state.mode !== 'hls') return;
  const err = els.video.error;
  const detail = err ? `media error code ${err.code}: ${err.message || 'decode/src not supported'}` : 'unknown media error';
  addLog({ stage: 'decode', technique: 'direct-video', status: 'error', kind: 'media-error', detail });
  showDiagnosis({
    title: 'Browser could not play this file',
    fallbackReason: `${detail}. The download may still complete — save the file or hand off to VLC/MX.`,
  });
});

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

function teardownPrevious() {
  if (state.player) { try { state.player.destroy(); } catch { /* ignore */ } state.player = null; }
  if (state.engine) { try { state.engine.destroy(); } catch { /* ignore */ } state.engine = null; }
  els.video.removeAttribute('src');
  els.video.srcObject = null;
  els.video.load();
  els.canvas.style.display = '';
  els.video.style.display = '';
  state.mode = 'idle';
  state.audioTrackId = null;
  state.subtitleTrackId = null;
  hideDiagnosis();
}

function cancelWait() {
  if (state.waitTimer) { clearInterval(state.waitTimer); state.waitTimer = null; }
  els.waitBar.hidden = true;
}
els.waitCancelBtn.addEventListener('click', () => {
  cancelWait();
  addLog({ stage: 'resolve', technique: 'wait-countdown', status: 'warn', detail: 'wait cancelled by user — not retrying' });
  setStageStatus('');
});

/** Host-imposed wait (countdown): show it, auto-retry once, cap 30s, cancellable. */
function handleWaitResult(result, input) {
  const seconds = Math.min(30, Math.max(1, Math.ceil(result.seconds ?? result.waitSeconds ?? result.retryAfter ?? 10)));
  addLog({ stage: 'resolve', technique: 'wait-countdown', host: hostOf(input), status: 'warn', detail: `host requires a ${seconds}s wait before the link is issued — auto-retrying once (cap 30s)` });
  els.waitBar.hidden = false;
  let left = seconds;
  els.waitText.textContent = `Host asks to wait ${left}s…`;
  setStageStatus(`Waiting ${left}s (host countdown)`);
  return new Promise((resolve) => {
    state.waitTimer = setInterval(async () => {
      left--;
      if (left > 0) {
        els.waitText.textContent = `Host asks to wait ${left}s…`;
        setStageStatus(`Waiting ${left}s (host countdown)`);
        return;
      }
      cancelWait();
      setStageStatus('Retrying after wait…');
      try {
        if (typeof result.retry === 'function') resolve(await result.retry());
        else resolve(null); // caller re-runs resolveLink once
      } catch (err) {
        addLog({ stage: 'resolve', technique: 'wait-countdown', status: 'error', detail: `retry after wait failed: ${err.message}` });
        resolve(null);
      }
    }, 1000);
    els.waitCancelBtn.onclick = () => { cancelWait(); setStageStatus(''); resolve('cancelled'); };
  });
}

function renderAttempts(attempts) {
  if (!Array.isArray(attempts)) return;
  for (const a of attempts) {
    addLog({
      stage: 'resolve',
      technique: a.technique || 'resolver',
      host: a.host,
      status: a.ok || a.status === 'ok' ? 'ok' : (a.status === 'error' || a.error ? 'error' : 'info'),
      ms: a.ms,
      detail: a.detail || a.outcome || a.error || JSON.stringify(a),
    });
  }
}

async function openLink(input, { isRetryAfterWait = false } = {}) {
  teardownPrevious();
  state.input = input;
  els.streamBtn.disabled = true;
  setStageStatus('Resolving link…');
  addLog({ stage: 'resolve', technique: 'resolve-link', host: hostOf(input), status: 'info', detail: `resolving ${redactUrl(input)}` });

  try {
    const resolver = await loadModule('resolver', './resolver.js');
    let resolved;
    if (resolver && typeof resolver.resolveLink === 'function') {
      const t0 = Date.now();
      resolved = await resolver.resolveLink(input, {
        proxyBase: settings.proxyBase || undefined,
        token: settings.token || undefined,
        log: moduleLog('resolve'),
      });
      renderAttempts(resolved?.attempts);
      addLog({ stage: 'resolve', technique: resolved?.via || 'resolver', host: hostOf(resolved?.url || input), status: 'ok', ms: Date.now() - t0, detail: `resolved as ${resolved?.type}${resolved?.filename ? `: ${resolved.filename}` : ''}` });
    } else {
      addLog({ stage: 'resolve', technique: 'resolver', status: 'warn', detail: 'resolver module unavailable — treating input as a direct file URL' });
      resolved = { type: 'file', url: input, via: 'direct-input' };
    }

    if (resolved?.type === 'wait') {
      if (isRetryAfterWait) throw new Error('host asked to wait again after one auto-retry — giving up (open the link in a browser once, then paste again)');
      const retryResult = await handleWaitResult(resolved, input);
      if (retryResult === 'cancelled') return;
      if (retryResult && retryResult.type && retryResult.type !== 'wait') {
        resolved = retryResult;
        renderAttempts(resolved.attempts);
      } else {
        els.streamBtn.disabled = false;
        return openLink(input, { isRetryAfterWait: true });
      }
    }
    if (!resolved || !resolved.url) throw new Error('resolver returned no playable URL');
    // ZIP guarantee layer (v1.0.2): whatever path produced this candidate
    // (proxy-file, direct, known-host), a .zip/.mkv.zip wrapper is probed
    // and routed to zip mode here — archive bytes never reach the demuxer.
    if (resolver?.ensureZipResolved) {
      resolved = await resolver.ensureZipResolved(resolved, {
        proxyBase: settings.proxyBase || undefined,
        token: settings.token || undefined,
        say: (m) => addLog({ stage: 'resolve', technique: 'zip-guard', host: hostOf(resolved.url), status: 'info', detail: String(m).replace(/^\[[a-z]+\]\s*/, '') }),
      });
    }
    state.resolved = resolved;
    state.filename = resolved.filename || '';
    state.directUrl = resolved.url;
    els.nowPlaying.hidden = false;
    els.nowPlaying.textContent = state.filename || redactUrl(resolved.url);
    setMediaSession(state.filename);

    if (resolved.type === 'hls' || resolved.type === 'dash') {
      addLog({ stage: 'resolve', technique: resolved.type, host: hostOf(resolved.url), status: 'info', detail: `${resolved.type.toUpperCase()} stream — no chunk engine (segments stream directly), player handles it` });
      state.mode = 'hls';
      const player = await createPlayer();
      if (!player) {
        await fallbackToVideoElement('player module unavailable for HLS/DASH');
        return;
      }
      try {
        await player.load({
          engine: null, url: resolved.url, filename: state.filename,
          kind: resolved.type, proxyBase: settings.proxyBase || undefined, token: settings.token || undefined,
        });
        state.mode = 'wasm';
        play();
      } catch (err) {
        addLog({ stage: 'decode', technique: 'player-ladder', status: 'error', detail: `player.load(${resolved.type}) failed: ${err.message}` });
        await fallbackToVideoElement(`player failed on ${resolved.type}: ${err.message}`);
      }
      return;
    }

    // File (or ZIP-wrapped file): probe, then engine.
    setStageStatus('Probing file…');
    let probe;
    if (resolved.type === 'zip' && resolved.zip) {
      // Resolver already parsed the ZIP entry headers. Stored = parallel
      // chunks at an offset; deflate = sequential single-connection inflate.
      const z = resolved.zip;
      if (!z.innerSize) throw new Error('ZIP entry inner size unknown (no central directory) — cannot stream safely; download/extract it manually or hand off to VLC/MX');
      // Route the archive fetch like any file: ddl hosts don't expose
      // Content-Range cross-origin, so direct chunking can't verify ranges;
      // ChunkEngine.probe picks direct vs proxy accordingly.
      let zipFetchUrl = resolved.url;
      try {
        const outer = await ChunkEngine.probe(resolved.url, {
          proxyBase: settings.proxyBase || undefined,
          token: settings.token || undefined,
          log: moduleLog('probe'),
        });
        zipFetchUrl = outer.fetchUrl;
      } catch (err) {
        addLog({ stage: 'probe', technique: 'zip-stream', host: hostOf(resolved.url), status: 'warn', detail: `outer archive probe failed (${err.message}); fetching archive direct` });
      }
      probe = {
        size: z.innerSize,
        contentType: /\.mkv$/i.test(z.innerFilename) ? 'video/x-matroska' : 'video/mp4',
        filename: z.innerFilename,
        acceptRanges: z.method === 0,
        via: z.method === 0 ? 'zip-stored' : 'zip-deflate',
        fetchUrl: zipFetchUrl,
        url: resolved.url,
      };
      addLog({ stage: 'probe', technique: 'zip-stream', host: hostOf(resolved.url), status: 'ok', detail: `ZIP ${z.method === 0 ? 'stored: parallel chunks with offset shift, full seek' : 'deflate: sequential inflate on one connection (no parallel boost possible), seek inside inflated portion only'} · inner "${z.innerFilename}" ${(z.innerSize / 1048576).toFixed(1)} MiB · data offset ${z.dataOffset}` });
    } else {
      probe = await ChunkEngine.probe(resolved.url, {
        proxyBase: settings.proxyBase || undefined,
        token: settings.token || undefined,
        log: moduleLog('probe'),
      });
    }
    state.probe = probe;
    state.filename = resolved.filename || probe.filename;
    els.nowPlaying.textContent = state.filename;
    setMediaSession(state.filename);
    state.directUrl = probe.fetchUrl; // proxy URL when via proxy (CORS-safe for <video>/VLC)
    renderTrackChips(null, `${fmtBytes(probe.size)} · via ${probe.via}${probe.acceptRanges ? '' : ' · single-stream'}`);

    const engine = resolved.type === 'zip' && resolved.zip?.method === 8
      ? new ZipInflateEngine({
          fetchUrl: probe.fetchUrl,
          url: resolved.url,
          filename: state.filename,
          size: probe.size,
          dataOffset: resolved.zip.dataOffset,
          compressedSize: resolved.zip.compressedSize,
          chunkSize: settings.chunkSize,
          contentType: probe.contentType,
          log: moduleLog('chunk'),
          onProgress: onEngineProgress,
        })
      : new ChunkEngine({
          fetchUrl: probe.fetchUrl,
          url: resolved.url,
          size: probe.size,
          filename: state.filename,
          chunkSize: settings.chunkSize,
          concurrency: settings.concurrency,
          acceptRanges: probe.acceptRanges,
          baseOffset: resolved.type === 'zip' ? resolved.zip.dataOffset : 0,
          contentType: probe.contentType,
          log: moduleLog('chunk'),
          onProgress: onEngineProgress,
        });
    state.engine = engine;
    state.streamId = engine.hash;
    setStageStatus('Downloading first chunks…');
    await engine.start(); // full download runs regardless of playback
    await writeStreamMapping();
    const info = await engine.storageInfo();
    els.chunkStorage.textContent = `storage: ${info.kind}${info.persisted ? ' (persisted)' : ''}`;
    addLog({ stage: 'chunk', technique: 'storage', status: 'info', detail: `storage=${info.kind}, persisted=${info.persisted}, usage=${info.usage != null ? fmtBytes(info.usage) : '?'}, quota=${info.quota != null ? fmtBytes(info.quota) : '?'}` });

    // Wait for the header chunk (demuxers need it) before handing to player,
    // but don't block forever — the player can wait on engine.read itself.
    try {
      await Promise.race([
        engine.read(0, Math.min(probe.size, 256 * 1024)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('header chunk not ready in 20s')), 20000)),
      ]);
      addLog({ stage: 'chunk', technique: 'range-chunk', status: 'ok', detail: `header bytes ready — handing to player${engine.growing ? ` (inflated ${engine.availablePercent.toFixed(1)}%)` : ''}` });
    } catch (err) {
      addLog({ stage: 'chunk', technique: 'range-chunk', status: 'warn', detail: `${err.message} — handing to player anyway (it can wait on reads)` });
    }

    const player = await createPlayer();
    if (!player) {
      await fallbackToVideoElement('player module unavailable');
      return;
    }
    setStageStatus(engine.growing
      ? `Inflating ${engine.availablePercent.toFixed(1)}% — starting playback…`
      : 'Starting player…');
    state.startingPlayer = true;
    try {
      await player.load({
        engine, url: probe.fetchUrl, filename: state.filename, kind: 'file',
        proxyBase: settings.proxyBase || undefined, token: settings.token || undefined,
      });
      state.mode = 'wasm';
      state.startingPlayer = false;
      setStageStatus('');
      addLog({ stage: 'decode', technique: 'player-ladder', status: 'ok', detail: `player loaded (mode: ${player.mode || 'unknown'}) — download continues in background` });
      renderTrackChips(player.tracks, player.mode ? `mode: ${player.mode}` : '');
      play();
    } catch (err) {
      state.startingPlayer = false;
      addLog({ stage: 'decode', technique: 'player-ladder', status: 'error', detail: `player.load failed: ${err.message} — next rung: direct <video>` });
      try {
        await fallbackToVideoElement(`WASM/MSE player failed: ${err.message}`);
        setStageStatus('');
      } catch (videoErr) {
        addLog({ stage: 'decode', technique: 'direct-video', status: 'error', detail: `<video> fallback failed: ${videoErr.message} — last rung: VLC/MX handoff` });
        setStageStatus('');
        await showDiagnosis({
          title: 'Could not play in browser',
          fallbackReason: `Player: ${err.message}. <video>: ${videoErr.message}. Download continues — save the file when complete, or hand off to VLC/MX.`,
        });
      }
    }
  } catch (err) {
    setStageStatus('');
    renderAttempts(err?.attempts);
    addLog({ stage: 'resolve', technique: 'open-link', host: hostOf(input), status: 'error', kind: err.kind, httpStatus: err.status, bodySnippet: err.bodySnippet || '', detail: err.message });
    await showDiagnosis({ title: 'Could not open this link', fallbackReason: err.message });
  } finally {
    els.streamBtn.disabled = false;
    refreshPlayUi();
    updateHandoffButtons();
  }
}

/** Re-resolve the original link for a fresh URL and resume the same engine. */
els.reresolveBtn.addEventListener('click', async () => {
  if (!state.input || !state.engine) return;
  // Only re-resolve on an actual chunk 401/403 (expired/IP-bound token).
  // Player errors / healthy downloads must not trigger it (v1.0.1 log:
  // re-resolve fired while chunks were downloading fine).
  const engErr = state.engine.error;
  if (!engErr || ![401, 403].includes(engErr.status)) {
    addLog({ stage: 'resolve', technique: 're-resolve', status: 'warn', detail: `re-resolve skipped: no chunk 401/403 recorded (download ${engErr ? `error: ${engErr.message}` : 'healthy'}) — re-resolve only fixes expired/IP-bound tokens` });
    return;
  }
  els.reresolveBtn.disabled = true;
  try {
    addLog({ stage: 'resolve', technique: 're-resolve', host: hostOf(state.input), status: 'info', detail: 're-resolving original link for a fresh URL (403/token-expired recovery)' });
    const resolver = await loadModule('resolver', './resolver.js');
    const resolved = resolver?.resolveLink
      ? await resolver.resolveLink(state.input, { proxyBase: settings.proxyBase || undefined, token: settings.token || undefined, log: moduleLog('resolve') })
      : { type: 'file', url: state.input };
    renderAttempts(resolved?.attempts);
    if (!resolved?.url || resolved.type === 'wait') throw new Error('re-resolve did not return a file URL');
    const probe = await ChunkEngine.probe(resolved.url, {
      proxyBase: settings.proxyBase || undefined, token: settings.token || undefined, log: moduleLog('probe'),
    });
    if (probe.size === state.engine.size) {
      state.probe = probe;
      state.directUrl = probe.fetchUrl;
      state.engine.setFetchUrl(probe.fetchUrl, resolved.url);
      hideDiagnosis();
      addLog({ stage: 'chunk', technique: 're-resolve', status: 'ok', detail: 'fresh URL accepted, size matches — download resumed from saved chunks' });
    } else {
      addLog({ stage: 'chunk', technique: 're-resolve', status: 'warn', detail: `size changed (${fmtBytes(state.engine.size)} → ${fmtBytes(probe.size)}) — restarting as a new download` });
      await openLink(state.input);
    }
  } catch (err) {
    addLog({ stage: 'resolve', technique: 're-resolve', status: 'error', detail: `re-resolve failed: ${err.message}` });
    await showDiagnosis({ title: 'Re-resolve failed', fallbackReason: err.message });
  } finally {
    els.reresolveBtn.disabled = false;
  }
});

els.streamBtn.addEventListener('click', () => {
  const input = els.linkInput.value.trim();
  if (!input) {
    addLog({ stage: 'app', technique: 'open-link', status: 'warn', detail: 'no link entered' });
    els.linkInput.focus();
    return;
  }
  openLink(input);
});
els.linkInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') els.streamBtn.click();
});
els.pasteBtn.addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      els.linkInput.value = text.trim();
      addLog({ stage: 'app', technique: 'paste', status: 'ok', detail: 'link pasted from clipboard' });
    } else {
      addLog({ stage: 'app', technique: 'paste', status: 'warn', detail: 'clipboard was empty' });
    }
  } catch (err) {
    addLog({ stage: 'app', technique: 'paste', status: 'warn', detail: `clipboard read blocked (${err.message}) — long-press the field to paste manually` });
    els.linkInput.focus();
  }
});

// ---------------------------------------------------------------------------
// Settings sheet
// ---------------------------------------------------------------------------

function syncSettingsUi() {
  els.proxyBaseInput.value = settings.proxyBase;
  els.proxyTokenInput.value = settings.token;
  els.concurrencyInput.value = String(settings.concurrency);
  els.concurrencyVal.textContent = String(settings.concurrency);
  els.chunkSizeSelect.value = String(settings.chunkSize);
}
els.settingsBtn.addEventListener('click', async () => {
  syncSettingsUi();
  els.settingsOverlay.hidden = false;
  try {
    const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : null;
    const est = navigator.storage?.estimate ? await navigator.storage.estimate() : {};
    els.storageInfo.textContent = `Storage: ${state.engine ? state.engine.storageKind : 'OPFS/IndexedDB (chosen per download)'} · persisted: ${persisted ?? '?'} · used ${est.usage != null ? fmtBytes(est.usage) : '?'} of ${est.quota != null ? fmtBytes(est.quota) : '?'}`;
  } catch {
    els.storageInfo.textContent = 'Storage: estimate unavailable in this browser';
  }
});
els.settingsClose.addEventListener('click', () => { els.settingsOverlay.hidden = true; });
els.settingsOverlay.addEventListener('click', (e) => {
  if (e.target === els.settingsOverlay) els.settingsOverlay.hidden = true;
});
els.proxyBaseInput.addEventListener('change', () => {
  settings.proxyBase = els.proxyBaseInput.value.trim().replace(/\/+$/, '');
  saveSettings();
  addLog({ stage: 'app', technique: 'settings', status: 'info', detail: settings.proxyBase ? `proxy base set: ${hostOf(settings.proxyBase)}` : 'proxy base cleared (direct only)' });
});
els.proxyTokenInput.addEventListener('change', () => {
  settings.token = els.proxyTokenInput.value.trim(); // trailing space on paste caused a real 401 (v1.0.3 phone log)
  saveSettings();
  addLog({ stage: 'app', technique: 'settings', status: 'info', detail: settings.token ? 'proxy token saved on this device' : 'proxy token cleared' });
});
els.concurrencyInput.addEventListener('input', () => {
  settings.concurrency = Number(els.concurrencyInput.value);
  els.concurrencyVal.textContent = els.concurrencyInput.value;
  saveSettings();
});
els.chunkSizeSelect.addEventListener('change', () => {
  settings.chunkSize = Number(els.chunkSizeSelect.value);
  saveSettings();
});

// ---------------------------------------------------------------------------
// Capability panel
// ---------------------------------------------------------------------------

async function runCapabilities() {
  els.capList.innerHTML = '<p class="muted">Checking…</p>';
  const mod = await loadModule('capability', './capability.js');
  if (!mod || typeof mod.probeCapabilities !== 'function') {
    els.capList.innerHTML = '<p class="muted">Capability probe module unavailable.</p>';
    return;
  }
  try {
    const results = await mod.probeCapabilities();
    els.capList.innerHTML = '';
    for (const r of results) {
      const row = document.createElement('div');
      row.className = 'cap-row';
      const dot = document.createElement('span');
      dot.className = `cap-dot ${r.ok ? 'ok' : 'no'}`;
      const name = document.createElement('span');
      name.className = 'cap-name';
      name.textContent = r.name;
      const detail = document.createElement('span');
      detail.className = 'cap-detail';
      detail.textContent = r.detail || '';
      row.append(dot, name, detail);
      els.capList.appendChild(row);
    }
    const okCount = results.filter((r) => r.ok).length;
    addLog({ stage: 'app', technique: 'capability-probe', status: 'info', detail: `${okCount}/${results.length} capabilities OK; crossOriginIsolated=${window.crossOriginIsolated}` });
  } catch (err) {
    els.capList.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = `Capability probe failed: ${err.message}`;
    els.capList.appendChild(p);
    addLog({ stage: 'app', technique: 'capability-probe', status: 'error', detail: err.message });
  }
}
els.capBtn.addEventListener('click', runCapabilities);

// ---------------------------------------------------------------------------
// Service worker + COI reload-once
// ---------------------------------------------------------------------------

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    addLog({ stage: 'app', technique: 'service-worker', status: 'warn', detail: 'service workers unsupported — no COI headers, no virtual stream; WASM threads may be unavailable' });
    return;
  }
  try {
    const hadController = Boolean(navigator.serviceWorker.controller);
    // updateViaCache:'none' — always fetch sw.js fresh (GitHub Pages serves
    // max-age=600; a cached sw.js would hide new versions for 10 min), and
    // check for an update on every load. The shell cache is cache-first, so
    // without this a stale app.js could be served indefinitely.
    const reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
    reg.update().catch(() => { /* offline: keep current shell */ });
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      // A new SW took over (skipWaiting + claim). Reload once so the page
      // runs the new shell instead of the stale modules already in memory.
      // Guarded: only when replacing an existing controller (not first
      // install — the COI reload below covers that) and once per session.
      if (!hadController || sessionStorage.getItem('linkstream-sw-reloaded')) return;
      sessionStorage.setItem('linkstream-sw-reloaded', '1');
      addLog({ stage: 'app', technique: 'service-worker', status: 'info', detail: 'new version installed — reloading once to run the updated shell' });
      location.reload();
    });
    addLog({ stage: 'app', technique: 'service-worker', status: 'ok', detail: `registered (scope ${new URL(reg.scope).pathname}); crossOriginIsolated=${window.crossOriginIsolated}` });
    if (!window.crossOriginIsolated && !sessionStorage.getItem('linkstream-coi-reloaded')) {
      // First visit: the SW now injects COOP/COEP, but this document was
      // loaded without them. Reload once (guarded) to gain isolation.
      sessionStorage.setItem('linkstream-coi-reloaded', '1');
      await navigator.serviceWorker.ready;
      addLog({ stage: 'app', technique: 'coi', status: 'info', detail: 'not cross-origin isolated yet — reloading once so COOP/COEP apply (WASM threads)' });
      location.reload();
    }
  } catch (err) {
    addLog({ stage: 'app', technique: 'service-worker', status: 'error', detail: `registration failed: ${err.message}` });
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

syncSettingsUi();
refreshPlayUi();
addLog({ stage: 'app', technique: 'boot', status: 'info', detail: `LinkStream ${APP_VERSION} ready · crossOriginIsolated=${window.crossOriginIsolated} · proxy ${settings.proxyBase ? hostOf(settings.proxyBase) : 'not set'} · concurrency ${settings.concurrency}` });
registerServiceWorker();
runCapabilities();
