import { RATES, rateOf, parseTC, formatTC, tcFramesAt } from '../tc.js';
import { t, setLang, getLang, locale, applyStatic, guessLang } from './i18n.js';
import { ascii, fileSafe } from '../clean.js';

const $ = (id) => document.getElementById(id);
// The screening clock is the phone's clock (seconds), so the TC stays right even if the app
// goes to the background, and a screening can be picked up again after the app was closed.
const nowS = () => Date.now() / 1000;

/* ---------------- Small storage layer (IndexedDB) ---------------- */

let dbp = null;
function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open('tournage-notes', 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore('sessions', { keyPath: 'id' });
        // Audio of screenings made with the earlier version (kept so it can be deleted).
        d.createObjectStore('chunks', { keyPath: ['sid', 'i'] });
        d.createObjectStore('pcm', { keyPath: ['sid', 'seg'] });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}
async function store(name, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(name, mode);
    const st = tx.objectStore(name);
    let out;
    const r = fn(st);
    if (r && 'onsuccess' in r) r.onsuccess = () => { out = r.result; };
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
const put = (name, v) => store(name, 'readwrite', (s) => s.put(v));
const get = (name, k) => store(name, 'readonly', (s) => s.get(k));
const all = (name, range) => store(name, 'readonly', (s) => s.getAll(range));
const del = (name, range) => store(name, 'readwrite', (s) => s.delete(range));
const sidRange = (sid) => IDBKeyRange.bound([sid, -Infinity], [sid, Infinity]);

/* ---------------- Settings ---------------- */

function ls(key, fallback) {
  try { const v = localStorage.getItem('tn.' + key); return v === null ? fallback : v; } catch (_) { return fallback; }
}
function lsSet(key, v) { try { localStorage.setItem('tn.' + key, v); } catch (_) { /* private mode */ } }

const settings = {
  get title() { return $('title').value.trim(); },
  get director() { return $('director').value.trim(); },
  get day() { return $('day').value.trim(); },
  get recorder() { return $('recorder').value.trim(); },
  get gps() { return $('useGps').checked; },
  get keepAwake() { return $('keepAwakeChk').checked; },
  get rate() { return $('rate').value; },
  get showTC() { return $('showTC').checked; },
};

function initSettings() {
  const rateSel = $('rate');
  for (const [k, r] of Object.entries(RATES)) {
    const o = document.createElement('option');
    o.value = k; o.textContent = r.label + ' fps';
    rateSel.appendChild(o);
  }
  rateSel.value = ls('rate', '25');
  for (const b of $('langSeg').querySelectorAll('button')) {
    b.onclick = () => { lsSet('lang', b.dataset.lang); applyLang(); };
  }
  applyLang();
  $('syncTC').value = ls('syncTC', '01:00:00:00');
  // Fields remembered from one shooting day to the next.
  for (const id of ['title', 'director', 'day', 'recorder']) {
    $(id).value = ls(id, '');
    $(id).addEventListener('input', () => lsSet(id, $(id).value));
  }
  $('useGps').checked = ls('gps', '1') === '1';
  $('useGps').onchange = () => { lsSet('gps', $('useGps').checked ? '1' : '0'); if ($('useGps').checked) getFix(); };
  $('keepAwakeChk').checked = ls('keepAwake', '0') === '1';
  $('keepAwakeChk').onchange = () => lsSet('keepAwake', $('keepAwakeChk').checked ? '1' : '0');
  $('showTC').checked = ls('showTC', '1') === '1';
  $('dim').value = ls('dim2', '1'); // shooting outdoors: full brightness by default
  applyDim();

  rateSel.onchange = () => { lsSet('rate', rateSel.value); normalizeTCField($('syncTC')); };
  $('syncTC').onblur = () => normalizeTCField($('syncTC'));
  $('showTC').onchange = () => lsSet('showTC', $('showTC').checked ? '1' : '0');
  $('dim').oninput = () => { lsSet('dim2', $('dim').value); applyDim(); };
  renderKeyEditor();
  $('keyReset').onclick = () => { PAGES.forEach((p) => setKeys(p, defaultKeys(p))); renderKeyEditor(); };
}
function applyLang() {
  setLang('fr'); // French only for now
  for (const b of $('langSeg').querySelectorAll('button')) b.classList.toggle('sel', b.dataset.lang === getLang());
  applyStatic();
  if ($('keyEdit').childElementCount) renderKeyEditor();
  renderSessions();
  if (cur) renderSession();
}
function applyDim() { document.documentElement.style.setProperty('--dim', $('dim').value); }
// TC fields show the ":" while typing (0100 → 01:00) and read left to right:
// what is not typed counts as 00 (01:00 → 01:00:00:00).
const tcDigits = (v) => String(v || '').replace(/\D/g, '').slice(0, 8);
const maskTC = (d) => (d.match(/.{1,2}/g) || []).join(':');
const fullTC = (v) => { const d = tcDigits(v); return d ? maskTC(d.padEnd(8, '0')) : ''; };
function attachTCMask(input) {
  let prev = tcDigits(input.value);
  let fresh = false; // the first digit typed after focusing replaces the whole TC
  input.addEventListener('focus', () => { fresh = true; setTimeout(() => { if (fresh) try { input.select(); } catch (_) { /* ignore */ } }, 0); });
  input.addEventListener('input', (e) => {
    let d = tcDigits(input.value);
    if (fresh && e.inputType && e.inputType.startsWith('insert') && e.data) d = tcDigits(e.data);
    fresh = false;
    // Backspace on a ":" removes the digit before it.
    if (e.inputType && e.inputType.startsWith('delete') && d.length === prev.length && d.length) d = d.slice(0, -1);
    input.value = maskTC(d);
    prev = d;
    try { input.setSelectionRange(input.value.length, input.value.length); } catch (_) { /* ignore */ }
  });
  input.addEventListener('blur', () => { prev = tcDigits(input.value); });
}

function normalizeTCField(input) {
  const f = parseTC(fullTC(input.value), settings.rate);
  if (f !== null) {
    input.value = formatTC(f, settings.rate);
    if (input.id === 'syncTC') lsSet('syncTC', input.value);
  }
  return f;
}

/* ---------------- Who is taking notes (one identity per phone) ---------------- */

function autoTag(name) { return ascii(name).replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase(); }
function getUser() {
  const name = ls('userName', '').trim();
  const tag = (ls('userTag', '') || autoTag(name)).toUpperCase().slice(0, 5);
  return { name, tag };
}
function renderUser() {
  const u = getUser();
  $('userName').value = u.name;
  $('userTag').value = ls('userTag', '');
  $('userTag').placeholder = autoTag(u.name) || 'ABC';
}
function initUser() {
  $('userName').addEventListener('input', () => { lsSet('userName', $('userName').value); $('userTag').placeholder = autoTag($('userName').value) || 'ABC'; });
  $('userTag').addEventListener('input', () => lsSet('userTag', $('userTag').value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5)));
  $('userTag').addEventListener('blur', () => renderUser());
  renderUser();
}

/* ---------------- Shortcuts: three pages of 16 ---------------- */

// All in English. Page 1: Martin's own sound-report words (category, INT/EXT, time of day, what is heard).
const DEFAULT_KEYS = ['WT', 'AMB', 'FX', 'NG', 'INT', 'EXT', 'DAY', 'NIGHT', 'BIRDS', 'WIND', 'WATER', 'VOICES',
  'TRAFFIC', 'INSECTS', 'WALK', 'CIRCLED'];
// Page 2: problems on a take.
const DEFAULT_KEYS2 = ['FALSE START', 'PLANE', 'CAR', 'MOTORBIKE', 'DOG', 'LAV RUSTLE', 'CLIPPING', 'WIND ON MIC',
  'SET NOISE', 'GENERATOR', 'OFF MIC', 'OVERLAP', 'NO TC', 'MOS', 'RETAKE', 'SOUND OK'];
// Page 3: slate and production notes, more sounds.
const DEFAULT_KEYS3 = ['ROOM TONE', 'WILD LINES', 'TAIL SLATE', '2ND STICKS', 'PICKUP', 'PLAYBACK', 'MUSIC', 'ADR',
  'FOOTSTEPS', 'DOOR', 'ENGINE', 'CROWD', 'RAIN', 'BELLS', 'ROOSTERS', 'PHONE'];
const KEY_STORE = ['keys', 'keys2', 'keys3']; // page 1 under 'keys' (as before), then 'keys2', 'keys3'
const PAGES = [0, 1, 2];
const defaultKeys = (page) => [DEFAULT_KEYS, DEFAULT_KEYS2, DEFAULT_KEYS3][page].slice();
function getKeys(page = keyPage()) {
  try {
    const k = JSON.parse(ls(KEY_STORE[page], 'null'));
    // An all-empty page 2 was saved by the first two-page version: give it the defaults.
    if (Array.isArray(k) && k.length === 16 && (page === 0 || k.some((x) => x))) return k.map((x) => String(x || ''));
  } catch (_) { /* default */ }
  return defaultKeys(page);
}
function setKeys(page, arr) { lsSet(KEY_STORE[page], JSON.stringify(arr)); }
function keyPage() { const p = +ls('keyPage', '0'); return PAGES.includes(p) ? p : 0; }
function renderKeyEditor() {
  const box = $('keyEdit');
  box.textContent = '';
  for (const page of PAGES) {
    const h = document.createElement('div');
    h.className = 'keypage-title';
    h.textContent = t('preset_page', { n: page + 1 });
    box.appendChild(h);
    getKeys(page).forEach((k, i) => {
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.maxLength = 20;
      inp.value = k;
      inp.autocapitalize = 'characters';
      inp.setAttribute('aria-label', (page + 1) + '.' + (i + 1));
      inp.onchange = () => { const a = getKeys(page); a[i] = inp.value.trim(); setKeys(page, a); };
      box.appendChild(inp);
    });
  }
}

/* ---------------- Screens ---------------- */

function show(id) {
  for (const s of document.querySelectorAll('.screen')) s.classList.toggle('on', s.id === id);
  window.scrollTo(0, 0);
}

/* ---------------- Screening ---------------- */

let rec = null; // the screening in progress, while on the live screen

async function startScreening() {
  $('setupErr').textContent = '';
  const frames = normalizeTCField($('syncTC'));
  if (frames === null) { $('setupErr').textContent = t('err_tc'); return; }
  const now = new Date();
  const session = {
    id: 's' + now.getTime(),
    version: 2,
    title: settings.title,
    director: settings.director,
    day: settings.day,
    recorder: settings.recorder,
    place: ls('place', ''),
    user: getUser(),
    createdAt: now.toISOString(),
    rate: settings.rate,
    syncTC: formatTC(frames, settings.rate),
    syncs: [],
    offsetFrames: 0,
    segments: [],
    state: 'recording',
  };
  rec = { session, phase: 'wait', pending: frames, resyncing: false, noteStart: null, nextSeg: 1, saveQueue: Promise.resolve() };
  await put('sessions', session);
  enterLive();
}

// Picks up a screening that was interrupted (app closed, phone restarted).
function resumeScreening(session) {
  const last = session.syncs[session.syncs.length - 1];
  rec = {
    session,
    phase: last ? 'live' : 'wait',
    pending: last ? last.frames : parseTC(session.syncTC, session.rate) || 0,
    resyncing: false,
    noteStart: null,
    nextSeg: session.segments.reduce((m, x) => Math.max(m, x.id), 0) + 1,
    saveQueue: Promise.resolve(),
  };
  enterLive();
}

function save() {
  if (!rec) return;
  const s = rec.session;
  rec.saveQueue = rec.saveQueue.then(() => put('sessions', s)).catch((e) => warn(t('err_save', { msg: e.message || e })));
}

function syncNow() {
  if (!rec || rec.phase !== 'wait') return;
  applySync(nowS(), rec.pending);
}

// The picture showed TC `frames` at time `at` (seconds, same clock as nowS).
function applySync(at, frames, keepCam = false) {
  if (!rec) return;
  const s = rec.session;
  s.syncs.push({ t: at, frames });
  s.syncs.sort((a, b) => a.t - b.t);
  rec.pending = frames;
  rec.phase = 'live';
  rec.resyncing = false;
  buzz(30);
  warn(t('synced'));
  save();
  renderLive();
  if (!keepCam) focusNote();
}

async function stopScreening() {
  if (!rec) return;
  if (keyEdit) endKeyEdit(true);
  if (rec.phase === 'live' && $('noteInput').value.trim()) commitNote();
  { const open = rollingSeg(); if (open) { open.end = nowS(); rec.session.rollingId = null; } }
  try { $('noteInput').blur(); } catch (_) { /* ignore */ }
  const r = rec;
  const s = r.session;
  s.state = 'done';
  s.endedAt = new Date().toISOString();
  await r.saveQueue;
  await put('sessions', s);
  rec = null;
  releaseWake();
  cancelAnimationFrame(rafId);
  $('resync').classList.remove('on');
  try { document.fullscreenElement && document.exitFullscreen(); } catch (_) { /* ignore */ }
  await openSession(s.id);
}

/* ---------------- Live screen ---------------- */

let rafId = 0;
let wakeLock = null;

async function acquireWake() {
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
      return;
    }
  } catch (_) { /* fall back to the video trick */ }
  try { await $('keepAwake').play(); } catch (_) { /* ignore */ }
}
function releaseWake() {
  try { wakeLock && wakeLock.release(); } catch (_) { /* ignore */ }
  wakeLock = null;
  try { $('keepAwake').pause(); } catch (_) { /* ignore */ }
}

// Keeps the live screen inside the part of the screen the keyboard leaves visible.
function fitViewport() {
  const vv = window.visualViewport;
  const live = $('live');
  if (!vv) { live.style.height = ''; live.style.top = ''; return; }
  live.style.height = vv.height + 'px';
  live.style.top = vv.offsetTop + 'px';
  fitKeyTexts();
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', fitViewport);
  window.visualViewport.addEventListener('scroll', fitViewport);
}

// Tap a cell = insert its word. Hold it 2 s = edit it right here: the cell turns
// grey and the note field edits the preset until Enter / ✓ (tap a cell to cancel).
const KEY_HOLD_MS = 2000;
let keyEdit = null;

// Biggest font that fills the cell: at most 2 lines, never cutting a word (binary search 10–96 px).
function fitKeyText(b) {
  const span = b.firstElementChild;
  if (!span || !span.textContent || !b.clientWidth) return;
  const w = b.clientWidth - 6, h = b.clientHeight - 6;
  const fits = (px) => {
    b.style.fontSize = px + 'px';
    const r = span.getBoundingClientRect();
    return span.getClientRects().length <= 2 && r.width <= w && r.height <= h;
  };
  let lo = 10, hi = 96;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (fits(mid)) lo = mid; else hi = mid - 1; }
  b.style.fontSize = lo + 'px';
}
let fitKeysQueued = false;
function fitKeyTexts() {
  if (fitKeysQueued) return;
  fitKeysQueued = true;
  requestAnimationFrame(() => {
    fitKeysQueued = false;
    for (const b of $('keys').children) fitKeyText(b);
  });
}
// Refit whenever the grid changes size (sync → notes, keyboard up/down, rotation).
if (window.ResizeObserver) new ResizeObserver(() => fitKeyTexts()).observe($('keys'));
function setKeyText(b, text) {
  b.textContent = '';
  const span = document.createElement('span');
  span.textContent = text;
  b.appendChild(span);
}

function renderKeys() {
  const box = $('keys');
  box.textContent = '';
  const page = keyPage();
  for (const b of $('keyPages').querySelectorAll('button')) b.classList.toggle('sel', +b.dataset.page === page);
  getKeys(page).forEach((k, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    setKeyText(b, k);
    b.dataset.i = i;
    if (keyEdit && keyEdit.i === i) b.classList.add('editing');
    let timer = 0, fired = false, pid = null;
    const clear = () => { clearTimeout(timer); timer = 0; b.classList.remove('press'); };
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault(); // keeps the keyboard up
      if (pid !== null) return;
      pid = e.pointerId; fired = false;
      try { b.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      if (!keyEdit) b.classList.add('press');
      timer = setTimeout(() => { timer = 0; fired = true; beginKeyEdit(i); }, KEY_HOLD_MS);
    });
    b.addEventListener('pointerup', (e) => {
      if (e.pointerId !== pid) return;
      pid = null;
      const short = !fired;
      clear();
      if (short) {
        if (keyEdit) endKeyEdit(false);
        else if (k) insertKey(k);
      }
      if (document.activeElement !== $('noteInput')) focusNote();
    });
    b.addEventListener('pointercancel', (e) => { if (e.pointerId === pid) { pid = null; clear(); } });
    b.addEventListener('click', () => { if (document.activeElement !== $('noteInput')) focusNote(); });
    box.appendChild(b);
  });
  fitKeyTexts();
}

function beginKeyEdit(i) {
  if (!rec || rec.phase !== 'live') return;
  if (keyEdit) endKeyEdit(false);
  const inp = $('noteInput');
  keyEdit = {
    i,
    page: keyPage(),
    value: inp.value,
    noteStart: rec.noteStart,
    tc: $('noteTC').textContent,
    active: $('noteForm').classList.contains('active'),
  };
  inp.value = getKeys(keyPage())[i];
  inp.maxLength = 20;
  inp.placeholder = t('preset_ph');
  $('noteTC').textContent = t('preset_n', { n: (keyPage() ? keyPage() + 1 + '.' : '') + (i + 1) });
  $('noteForm').classList.add('editing');
  renderKeys();
  buzz(30);
  focusNote();
  try { inp.setSelectionRange(0, inp.value.length); } catch (_) { /* ignore */ }
}

function endKeyEdit(saveIt) {
  if (!keyEdit) return;
  const inp = $('noteInput');
  if (saveIt) {
    const a = getKeys(keyEdit.page);
    a[keyEdit.i] = inp.value.trim().slice(0, 20);
    setKeys(keyEdit.page, a);
    try { renderKeyEditor(); } catch (_) { /* ignore */ }
    buzz(15);
  }
  const st = keyEdit;
  keyEdit = null;
  inp.removeAttribute('maxlength');
  inp.placeholder = t('note_ph');
  inp.value = st.value;
  if (rec) rec.noteStart = st.noteStart;
  $('noteTC').textContent = st.tc;
  $('noteForm').classList.remove('editing');
  $('noteForm').classList.toggle('active', st.active);
  renderKeys();
}

function enterLive() {
  show('live');
  $('tc').classList.toggle('hidden-tc', !settings.showTC);
  renderKeys();
  resetNote();
  fitViewport();
  if (settings.keepAwake) acquireWake();
  // Ask for full screen on Android; ignored elsewhere.
  try { document.documentElement.requestFullscreen && document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {}); } catch (_) { /* ignore */ }
  renderLive();
  const tick = () => {
    rafId = requestAnimationFrame(tick);
    if (!rec) return;
    const s = rec.session;
    $('tc').textContent = rec.phase === 'wait' ? formatTC(rec.pending, s.rate) : formatTC(tcFramesAt(nowS(), s.syncs, s.rate), s.rate);
    if (listOpen) $('nlTC').textContent = $('tc').textContent;
  };
  cancelAnimationFrame(rafId);
  tick();
  if (rec.phase === 'live') focusNote();
}

function renderLive() {
  if (!rec) return;
  const s = rec.session;
  const wait = rec.phase === 'wait';
  $('live').classList.toggle('wait', wait);
  $('live').classList.toggle('resyncing', wait && rec.resyncing);
  if (wait) {
    $('liveHint').textContent = '';
    const p1 = document.createElement('div');
    p1.textContent = t('wait_sync', { tc: formatTC(rec.pending, s.rate) });
    const p2 = document.createElement('div');
    p2.style.fontSize = '13px';
    p2.style.marginTop = '6px';
    p2.textContent = t('wait_sync_2');
    $('liveHint').append(p1, p2);
    $('liveStatus').textContent = t('status_wait');
  } else {
    $('liveHint').textContent = '';
    const n = s.segments.length;
    $('liveStatus').textContent = n ? String(n) : '';
  }
}

let warnTimer = 0;
function warn(msg) {
  $('warn').textContent = msg;
  clearTimeout(warnTimer);
  warnTimer = setTimeout(() => { $('warn').textContent = ''; }, 5000);
}

function buzz(ms) { try { navigator.vibrate && navigator.vibrate(ms); } catch (_) { /* ignore */ } }

// Long-press helper with a progress ring.
function holdToFire(el, ms, onFire, onStart, onEnd) {
  let timer = 0, startT = 0, raf = 0;
  const circle = el.querySelector('circle');
  const reset = () => {
    clearTimeout(timer); cancelAnimationFrame(raf);
    if (circle) circle.style.strokeDashoffset = '201';
    onEnd && onEnd();
  };
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    startT = performance.now();
    onStart && onStart();
    const anim = () => {
      const p = Math.min(1, (performance.now() - startT) / ms);
      if (circle) circle.style.strokeDashoffset = String(201 * (1 - p));
      if (p < 1) raf = requestAnimationFrame(anim);
    };
    anim();
    timer = setTimeout(() => { reset(); onFire(); }, ms);
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(ev, (e) => { e.stopPropagation(); reset(); });
}

/* ---------------- Text notes ---------------- */

function focusNote() {
  if (!rec || rec.phase !== 'live' || listOpen) return;
  try { $('noteInput').focus({ preventScroll: true }); } catch (_) { /* ignore */ }
}

function resetNote() {
  if (keyEdit) { keyEdit = null; $('noteForm').classList.remove('editing'); $('noteInput').removeAttribute('maxlength'); $('noteInput').placeholder = t('note_ph'); }
  if (rec) rec.noteStart = null;
  $('noteInput').value = '';
  $('noteTC').textContent = '';
  $('noteForm').classList.remove('active');
}

// The note's TC is taken when the first character (or shortcut) goes in.
function startNoteIfNeeded() {
  if (!rec || rec.phase !== 'live') return false;
  if (rec.noteStart == null) {
    rec.noteStart = nowS();
    rec.noteId = rec.nextSeg++;
    noteGps(rec.noteId);
    const s = rec.session;
    $('noteTC').textContent = formatTC(tcFramesAt(rec.noteStart, s.syncs, s.rate), s.rate);
    $('noteForm').classList.add('active');
  }
  return true;
}

function insertKey(k) {
  if (!startNoteIfNeeded()) return;
  const inp = $('noteInput');
  const v = inp.value;
  inp.value = (v && !/\s$/.test(v) ? v + ' ' : v) + k + ' ';
  buzz(8);
}

function commitNote() {
  if (keyEdit) { endKeyEdit(true); return; }
  if (!rec) return;
  const text = $('noteInput').value.trim();
  if (!text || rec.noteStart == null) { resetNote(); return; }
  const s = rec.session;
  const seg = {
    id: rec.noteId, kind: 'text', start: rec.noteStart, end: rec.noteStart, text,
    scene: slate().scene, take: slate().take, place: ls('place', ''), tracks: getTracks().slice(),
    gps: gpsFor(rec.noteId),
  };
  Object.assign(seg, flagsOf(text));
  if (seg.circled) seg.done = true;
  s.segments.push(seg);
  const last = $('lastNote');
  last.textContent = '✓ ' + $('noteTC').textContent + '  ' + text;
  last.style.opacity = '1';
  clearTimeout(commitNote.timer);
  commitNote.timer = setTimeout(() => { last.style.opacity = '0'; }, 2500);
  resetNote();
  buzz(15);
  save();
  renderLive();
}

function initLive() {
  for (const ev of ['contextmenu', 'selectstart', 'dblclick', 'gesturestart']) {
    $('live').addEventListener(ev, (e) => { if (e.target.closest && e.target.closest('#noteList')) return; if (e.target !== $('noteInput') && e.target !== $('resyncTC') && e.target !== $('camTC') && e.target !== $('camZoom')) e.preventDefault(); });
  }
  $('live').addEventListener('touchmove', (e) => { if (e.target !== $('camZoom') && !(e.target.closest && e.target.closest('#noteList'))) e.preventDefault(); }, { passive: false });

  // Waiting for the sync: a tap anywhere is SYNC.
  $('zone').addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    e.preventDefault();
    syncNow();
  });
  $('cancelWait').addEventListener('click', () => {
    if (!rec || !rec.resyncing) return;
    rec.phase = 'live';
    rec.resyncing = false;
    renderLive();
    focusNote();
  });

  for (const b of $('keyPages').querySelectorAll('button')) {
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault(); // keeps the keyboard up
      if (keyEdit) endKeyEdit(false);
      lsSet('keyPage', b.dataset.page);
      renderKeys();
      buzz(10);
    });
    b.addEventListener('click', () => { if (document.activeElement !== $('noteInput')) focusNote(); });
  }
  $('noteInput').addEventListener('input', () => {
    if (keyEdit) {
      const cell = $('keys').querySelector('button.editing');
      if (cell) { setKeyText(cell, $('noteInput').value); fitKeyText(cell); }
      return;
    }
    if ($('noteInput').value.trim()) startNoteIfNeeded();
    else resetNote();
  });
  $('noteForm').addEventListener('submit', (e) => { e.preventDefault(); commitNote(); });
  $('noteInput').addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.keyCode === 13) && !e.isComposing) { e.preventDefault(); commitNote(); }
  });
  $('noteOk').addEventListener('pointerdown', (e) => { e.preventDefault(); commitNote(); });
  // −5 s: the note started earlier than the first tap (each tap moves it 5 s back).
  $('noteBack').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (!rec || rec.noteStart == null || keyEdit) return;
    rec.noteStart -= 5;
    const s = rec.session;
    const el = $('noteTC');
    el.textContent = formatTC(tcFramesAt(rec.noteStart, s.syncs, s.rate), s.rate);
    el.classList.remove('back');
    void el.offsetWidth; // restart the animation on each tap
    el.classList.add('back');
    buzz(10);
  });
  $('noteBack').addEventListener('click', (e) => e.preventDefault());
  $('noteOk').addEventListener('click', (e) => e.preventDefault());

  holdToFire($('stopBtn'), 1500, () => stopScreening(),
    () => $('live').classList.add('holding-stop'),
    () => $('live').classList.remove('holding-stop'));

  // RESYNC: enter a TC visible in the picture, then tap SYNC when it shows.
  $('resyncBtn').addEventListener('click', () => {
    if (!rec || rec.phase !== 'live') return;
    if (keyEdit) endKeyEdit(false);
    if ($('noteInput').value.trim()) commitNote();
    const s = rec.session;
    const last = s.syncs[s.syncs.length - 1];
    $('resyncTC').value = formatTC(last ? last.frames : parseTC(s.syncTC, s.rate) || 0, s.rate);
    $('resync').classList.add('on');
    try { $('resyncTC').focus(); } catch (_) { /* ignore */ }
  });
  $('resyncCancel').onclick = () => { $('resync').classList.remove('on'); focusNote(); };
  $('resyncPhoto').onclick = () => { askTilt(); $('resync').classList.remove('on'); openCam(); };
  $('photoBtn').addEventListener('click', () => { askTilt(); openCam(); });
  $('resyncGo').onclick = () => {
    if (!rec) return;
    const s = rec.session;
    const f = parseTC(fullTC($('resyncTC').value), s.rate);
    if (f === null) { $('resyncTC').focus(); return; }
    try { $('resyncTC').blur(); } catch (_) { /* ignore */ }
    rec.pending = f;
    rec.phase = 'wait';
    rec.resyncing = true;
    $('warn').textContent = '';
    $('resync').classList.remove('on');
    renderLive();
  };

  document.addEventListener('visibilitychange', () => {
    if (rec && document.visibilityState === 'visible' && !wakeLock && settings.keepAwake) acquireWake();
    if (rec && document.visibilityState === 'visible') { renderSlate(); if (settings.gps) getFix(); }
  });
  window.addEventListener('beforeunload', (e) => {
    if (rec) { e.preventDefault(); e.returnValue = ''; }
  });
}

/* ---------------- Notes list on the live screen: read and fix notes while the day goes on ----------------
   The text, the TC (typed, or -10 s / -5 s / +5 s), and delete. Changing the TC moves the note's moment. */
let listOpen = false;
function openList() {
  if (!rec || rec.phase !== 'live') return;
  if (keyEdit) endKeyEdit(false);
  if ($('noteInput').value.trim()) commitNote();
  try { $('noteInput').blur(); } catch (_) { /* ignore */ }
  listOpen = true;
  $('noteList').classList.add('on');
  renderList();
}
function closeList() {
  listOpen = false;
  try { document.activeElement && document.activeElement.blur(); } catch (_) { /* ignore */ }
  $('noteList').classList.remove('on');
  renderLive();
  focusNote();
}
function shiftSeg(seg, seconds) {
  seg.start += seconds;
  if (seg.end) seg.end += seconds;
}
function renderList() {
  if (!rec) return;
  const s = rec.session;
  const box = $('nlItems');
  box.textContent = '';
  const segs = s.segments.slice().sort((a, b) => b.start - a.start);
  if (!segs.length) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = t('no_notes'); box.appendChild(p); }
  for (const seg of segs) {
    const row = document.createElement('div');
    row.className = 'nl-row';
    const top = document.createElement('div');
    top.className = 'nl-top';
    const tc = document.createElement('input');
    tc.type = 'text';
    tc.inputMode = 'numeric';
    tc.className = 'nl-tc';
    tc.value = segTC(s, seg);
    attachTCMask(tc);
    tc.onchange = () => {
      const f = parseTC(fullTC(tc.value), s.rate);
      const cur0 = tcFramesAt(seg.start, s.syncs, s.rate, s.offsetFrames || 0);
      if (f === null || cur0 === null) { tc.value = segTC(s, seg); return; }
      let df = f - cur0;
      const day = 24 * 3600 * rateOf(s.rate).nominal;
      if (df > day / 2) df -= day; else if (df < -day / 2) df += day;
      shiftSeg(seg, df / rateOf(s.rate).fps);
      save();
      renderList();
    };
    top.appendChild(tc);
    for (const sec of [-10, -5, 5]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'nl-btn';
      b.textContent = (sec > 0 ? '+' : '−') + Math.abs(sec) + ' s';
      b.onclick = () => { shiftSeg(seg, sec); save(); renderList(); };
      top.appendChild(b);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'nl-btn nl-del';
    del.textContent = '✕';
    del.setAttribute('aria-label', t('delete'));
    del.onclick = () => {
      if (!confirm(t('confirm_delete_note'))) return;
      s.segments = s.segments.filter((x) => x !== seg);
      if (s.rollingId === seg.id) s.rollingId = null;
      save();
      renderList();
      renderRoll();
    };
    top.appendChild(del);
    const info = document.createElement('div');
    info.className = 'nl-info';
    info.textContent = segInfoShort(s, seg);
    const ta = document.createElement('textarea');
    ta.rows = 2;
    ta.value = seg.text || '';
    ta.onchange = () => {
      seg.text = ta.value.trim();
      const was = !!seg.circled;
      Object.assign(seg, flagsOf(seg.text));
      if (seg.circled && !was) seg.done = true;
      save();
      info.textContent = segInfoShort(s, seg);
    };
    row.append(top, info, ta);
    box.appendChild(row);
  }
}
function segInfoShort(s, seg) {
  const bits = [];
  if (seg.kind === 'rec') bits.push(seg.end ? 'REC → ' + segOutTC(s, seg) : 'REC…');
  if (seg.scene) bits.push('Sc ' + seg.scene);
  if (seg.take) bits.push('Pr ' + seg.take);
  for (const [k, l] of [['wild', 'WILD'], ['ng', 'NG'], ['falseStart', 'FALSE START'], ['done', 'CIRCLED']]) if (seg[k]) bits.push(l);
  if (seg.place) bits.push(seg.place);
  return bits.join(' · ');
}
function initList() {
  $('listBtn').addEventListener('click', openList);
  $('nlClose').addEventListener('click', closeList);
}

/* ---------------- Slate (scene / take), tracks, GPS, metadata flags ---------------- */

function slate() { return { scene: ls('scene', ''), take: ls('take', '1') }; }
function renderSlate() {
  const sl = slate();
  if (document.activeElement !== $('sceneIn')) $('sceneIn').value = sl.scene;
  $('takeVal').textContent = sl.take;
  $('tracksLive').textContent = ls('place', '') || 'DÉCOR';
  renderRoll();
}
// Camera REC / STOP marks, for takes where the recorder runs non-stop (picture car, truck):
// REC makes a note with the TC in, STOP gives it its TC out and moves to the next take.
function rollingSeg() {
  if (!rec || !rec.session.rollingId) return null;
  return rec.session.segments.find((x) => x.id === rec.session.rollingId) || null;
}
function toggleRoll() {
  if (!rec || rec.phase !== 'live') return;
  const s = rec.session;
  const open = rollingSeg();
  const now = nowS();
  if (open) {
    open.end = now;
    s.rollingId = null;
    setTake(+slate().take + 1);
    buzz([20, 40, 20]);
    warn('STOP ' + formatTC(tcFramesAt(now, s.syncs, s.rate), s.rate));
  } else {
    if ($('noteInput').value.trim()) commitNote();
    const id = rec.nextSeg++;
    noteGps(id);
    const seg = {
      id, kind: 'rec', start: now, end: null, text: 'REC',
      scene: slate().scene, take: slate().take, place: ls('place', ''), tracks: getTracks().slice(), gps: gpsFor(id),
      wild: false, ng: false, falseStart: false, circled: false,
    };
    s.segments.push(seg);
    s.rollingId = id;
    buzz(40);
    warn('REC ' + formatTC(tcFramesAt(now, s.syncs, s.rate), s.rate));
  }
  save();
  renderLive();
  renderRoll();
  focusNote();
}
function renderRoll() {
  const on = !!rollingSeg();
  $('recMark').classList.toggle('rolling', on);
  $('recMark').textContent = on ? '■ STOP' : '● REC';
}
function setTake(v) { lsSet('take', String(Math.max(1, v | 0))); renderSlate(); }
function initSlate() {
  $('sceneIn').addEventListener('input', () => {
    const v = $('sceneIn').value.trim().toUpperCase();
    if (v !== ls('scene', '')) { lsSet('scene', v); setTake(1); }
  });
  $('sceneIn').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); focusNote(); } });
  $('sceneIn').addEventListener('blur', () => renderSlate());
  const step = (d) => (e) => { e.preventDefault(); setTake(+slate().take + d); buzz(10); };
  $('takeMinus').addEventListener('pointerdown', step(-1));
  $('takePlus').addEventListener('pointerdown', step(1));
  $('tracksLive').addEventListener('click', () => openTracks('live'));
  $('recMark').addEventListener('pointerdown', (e) => { e.preventDefault(); toggleRoll(); });
  $('recMark').addEventListener('click', (e) => e.preventDefault());
  renderSlate();
}

// Track names: one list for the phone, copied into each note when it is taken.
function trackCount() { const n = +ls('trackCount', '8'); return n >= 1 && n <= 32 ? n : 8; }
function getTracks() {
  let a = [];
  try { a = JSON.parse(ls('tracks', '[]')); } catch (_) { /* none */ }
  if (!Array.isArray(a)) a = [];
  const n = trackCount();
  return Array.from({ length: n }, (_, i) => String(a[i] || '').trim());
}
let tracksFrom = 'setup';
function openTracks(from) {
  tracksFrom = from;
  if (from === 'live') { if (keyEdit) endKeyEdit(false); try { $('noteInput').blur(); } catch (_) { /* ignore */ } }
  renderTracks();
  show('tracks');
}
// Décors already used (this phone): pick one to write it exactly the same way every time.
function getPlaces() {
  try { const a = JSON.parse(ls('places', '[]')); return Array.isArray(a) ? a.filter((x) => typeof x === 'string' && x.trim()) : []; } catch (_) { return []; }
}
function rememberPlace(p) {
  p = (p || '').trim();
  if (!p) return;
  const a = getPlaces().filter((x) => x.toLowerCase() !== p.toLowerCase());
  a.unshift(p);
  lsSet('places', JSON.stringify(a.slice(0, 200)));
}
async function renderPlaces() {
  // Also the décors found in saved days (notes taken before this list existed).
  try {
    const known = new Set(getPlaces().map((x) => x.toLowerCase()));
    const extra = [];
    for (const s of await all('sessions')) {
      for (const seg of s.segments || []) {
        const p = (seg.place || '').trim();
        if (p && !known.has(p.toLowerCase())) { known.add(p.toLowerCase()); extra.push(p); }
      }
    }
    if (extra.length) lsSet('places', JSON.stringify(getPlaces().concat(extra).slice(0, 200)));
  } catch (_) { /* list only */ }
  const box = $('placeList');
  box.textContent = '';
  const q = $('placeIn').value.trim().toLowerCase();
  const cur = ls('place', '').toLowerCase();
  for (const p of getPlaces()) {
    if (q && q !== cur && !p.toLowerCase().includes(q)) continue;
    const row = document.createElement('div');
    row.className = 'pl-row';
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pl-pick' + (p.toLowerCase() === cur ? ' sel' : '');
    b.textContent = p;
    b.onclick = () => {
      $('placeIn').value = p;
      lsSet('place', p);
      rememberPlace(p);
      if (rec && tracksFrom === 'live') $('tracksDone').click();
      else renderPlaces();
    };
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'pl-del';
    x.textContent = '✕';
    x.setAttribute('aria-label', t('delete'));
    x.onclick = () => {
      if (!confirm(t('forget_place', { name: p }))) return;
      lsSet('places', JSON.stringify(getPlaces().filter((y) => y !== p)));
      renderPlaces();
    };
    row.append(b, x);
    box.appendChild(row);
  }
}
// Track name picker: buttons like the note shortcuts. Types first (MIX L, MIX R, BOOM, LAV…),
// then the words already used (characters' names). A tap adds the word to the track name
// ("LAV" then "Marie" = "LAV Marie"); ✕ empties the field.
const TRACK_TYPES = ['MIX L', 'MIX R', 'BOOM', 'BOOM 2', 'LAV', 'PLANT', 'ST L', 'ST R'];
function trackWords() {
  try { const a = JSON.parse(ls('trackWords', '[]')); return Array.isArray(a) ? a.filter((x) => typeof x === 'string' && x.trim()) : []; } catch (_) { return []; }
}
function rememberTrackWords(v) {
  const types = TRACK_TYPES.map((x) => x.toLowerCase());
  let rest = (v || '').trim();
  for (const ty of TRACK_TYPES) if (rest.toUpperCase().startsWith(ty + ' ')) { rest = rest.slice(ty.length).trim(); break; }
  if (!rest || types.includes(rest.toLowerCase())) return;
  const a = trackWords().filter((x) => x.toLowerCase() !== rest.toLowerCase());
  a.unshift(rest);
  lsSet('trackWords', JSON.stringify(a.slice(0, 80)));
}
// Validates the track name: closes the keyboard and the button panel.
function doneTrack(inp) {
  rememberTrackWords(inp.value);
  try { inp.blur(); } catch (_) { /* ignore */ }
  $('trkPicker').hidden = true;
}
function showTrackPicker(inp, lab) {
  const pk = $('trkPicker');
  pk.textContent = '';
  const add = (word, cls, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tp-btn ' + (cls || '');
    b.textContent = word;
    b.addEventListener('pointerdown', (e) => { e.preventDefault(); fn(); inp.dispatchEvent(new Event('input')); buzz(8); });
    pk.appendChild(b);
  };
  for (const w of TRACK_TYPES.concat(trackWords())) {
    add(w, TRACK_TYPES.includes(w) ? 'tp-type' : '', () => {
      const v = inp.value.trim();
      inp.value = v ? v + ' ' + w : w;
      rememberTrackWords(inp.value);
    });
  }
  add('✕', 'tp-clear', () => { inp.value = ''; });
  add('✓ OK', 'tp-ok', () => doneTrack(inp));
  lab.after(pk);
  pk.hidden = false;
}
function renderTracks() {
  $('trkPicker').hidden = true;
  document.body.appendChild($('trkPicker'));
  $('trackCount').value = String(trackCount());
  $('placeIn').value = ls('place', '');
  renderPlaces();
  const box = $('trackList');
  box.textContent = '';
  let saved = [];
  try { saved = JSON.parse(ls('tracks', '[]')); } catch (_) { /* none */ }
  getTracks().forEach((name, i) => {
    const lab = document.createElement('label');
    lab.className = 'trk';
    const n = document.createElement('span');
    n.textContent = String(i + 1);
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.value = name;
    inp.placeholder = t('track_n', { n: i + 1 });
    inp.autocomplete = 'off';
    inp.autocapitalize = 'characters';
    inp.oninput = () => {
      const a = Array.isArray(saved) ? saved : [];
      a[i] = inp.value.trim();
      saved = a;
      lsSet('tracks', JSON.stringify(a));
    };
    inp.onchange = () => rememberTrackWords(inp.value);
    inp.onfocus = () => showTrackPicker(inp, lab);
    inp.enterKeyHint = 'done';
    inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); doneTrack(inp); } };
    lab.append(n, inp);
    box.appendChild(lab);
  });
}
function initTracks() {
  const sel = $('trackCount');
  for (let i = 1; i <= 32; i++) { const o = document.createElement('option'); o.value = String(i); o.textContent = String(i); sel.appendChild(o); }
  sel.onchange = () => { lsSet('trackCount', sel.value); renderTracks(); };
  $('placeIn').addEventListener('input', () => { lsSet('place', $('placeIn').value.trim()); renderPlaces(); });
  $('placeIn').addEventListener('change', () => rememberPlace($('placeIn').value));
  $('placeIn').enterKeyHint = 'done';
  $('placeIn').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); rememberPlace($('placeIn').value); $('placeIn').blur(); } });
  $('tracksSetup').onclick = () => openTracks('setup');
  $('tracksDone').onclick = () => {
    rememberPlace($('placeIn').value);
    if (rec && tracksFrom === 'live') {
      show('live');
      fitViewport();
      renderSlate();
      focusNote();
    } else show('setup');
  };
}

// GPS: one position per note (no continuous tracking, it would drain the battery).
let lastFix = null;
let gpsDenied = false;
const gpsEarly = {};
function getFix(cb) {
  if (!navigator.geolocation) { cb && cb(null); return; }
  navigator.geolocation.getCurrentPosition((p) => {
    const c = p.coords;
    lastFix = {
      lat: +c.latitude.toFixed(6), lon: +c.longitude.toFixed(6),
      alt: c.altitude == null ? null : Math.round(c.altitude), acc: Math.round(c.accuracy), t: p.timestamp || Date.now(),
    };
    cb && cb(lastFix);
  }, (e) => {
    if (e && e.code === 1 && !gpsDenied) { gpsDenied = true; warn(t('gps_denied')); }
    cb && cb(null);
  }, { enableHighAccuracy: true, maximumAge: 30000, timeout: 20000 });
}
function noteGps(id) {
  if (!settings.gps) return;
  getFix((fix) => {
    if (!fix || !rec) return;
    const seg = rec.session.segments.find((x) => x.id === id);
    if (seg) { seg.gps = { ...fix }; save(); } else gpsEarly[id] = { ...fix };
  });
}
function gpsFor(id) {
  if (!settings.gps) return null;
  if (gpsEarly[id]) { const f = gpsEarly[id]; delete gpsEarly[id]; return f; }
  return lastFix && Date.now() - lastFix.t < 120000 ? { ...lastFix } : null;
}

// Words that also fill a metadata box of the sound file (iXML WILD_TRACK, NO_GOOD, FALSE_START, CIRCLED).
function flagsOf(text) {
  const u = ' ' + ascii(text).toUpperCase().replace(/[^A-Z0-9]+/g, ' ') + ' ';
  return {
    wild: / WT | WILD | WILDTRACK | SOUND ONLY | SON SEUL /.test(u),
    ng: / NG /.test(u),
    falseStart: / FAUX DEPART | FALSE START /.test(u),
    circled: / CERCLEE | CIRCLED /.test(u),
  };
}

/* ---------------- Session list & view ---------------- */

async function deleteSession(s) {
  await del('chunks', sidRange(s.id));
  await del('pcm', sidRange(s.id));
  await del('sessions', s.id);
}

function dayName(s) { return [s.title, s.day].filter(Boolean).join(' · ') || 'Tournage'; }
function notesLabel(n) { return n === 1 ? t('note_one') : t('notes_short', { n }); }

// Screenings ticked in the list, for sharing or deleting several at once.
const picked = new Set();
let listed = [];
function renderBulk() {
  for (const id of [...picked]) if (!listed.some((s) => s.id === id)) picked.delete(id);
  const n = picked.size;
  $('bulk').hidden = listed.length === 0;
  $('selAll').checked = n > 0 && n === listed.length;
  $('selAll').indeterminate = n > 0 && n < listed.length;
  $('bulkShare').disabled = $('bulkDelete').disabled = n === 0;
  $('bulkShare').textContent = t('bulk_share', { n });
  $('bulkDelete').textContent = t('bulk_delete', { n });
}
function initBulk() {
  $('selAll').onchange = () => {
    picked.clear();
    if ($('selAll').checked) for (const s of listed) picked.add(s.id);
    for (const c of $('sessions').querySelectorAll('.pick')) c.checked = picked.has(c.dataset.id);
    renderBulk();
  };
  $('bulkShare').onclick = async () => {
    $('bulkErr').textContent = '';
    const chosen = listed.filter((s) => picked.has(s.id));
    const names = new Set();
    const files = chosen.map((s) => {
      let name = baseName(s) + '.csv';
      for (let k = 2; names.has(name); k++) name = baseName(s) + '_' + k + '.csv';
      names.add(name);
      return { blob: buildCSV(s), name };
    });
    try { await shareFiles(files); } catch (e) { $('bulkErr').textContent = t('err_export', { msg: e.message || e }); }
  };
  $('bulkDelete').onclick = async () => {
    const chosen = listed.filter((s) => picked.has(s.id));
    if (!chosen.length || !confirm(t('confirm_delete_n', { n: chosen.length }))) return;
    for (const s of chosen) { await deleteSession(s); picked.delete(s.id); }
    renderSessions();
  };
}

async function renderSessions() {
  const list = $('sessions');
  const sessions = (await all('sessions')).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  list.textContent = '';
  const shown = sessions.filter((s) => !(rec && rec.session.id === s.id));
  listed = shown;
  renderBulk();
  if (shown.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.style.border = '0';
    li.textContent = t('none_yet');
    list.appendChild(li);
    return;
  }
  for (const s of shown) {
    const li = document.createElement('li');
    li.className = 'sess-row';
    const pick = document.createElement('input');
    pick.type = 'checkbox';
    pick.className = 'pick';
    pick.dataset.id = s.id;
    pick.checked = picked.has(s.id);
    pick.setAttribute('aria-label', dayName(s));
    pick.onchange = () => { if (pick.checked) picked.add(s.id); else picked.delete(s.id); renderBulk(); };
    const b = document.createElement('button');
    b.className = 'sess';
    const name = document.createElement('span');
    name.textContent = dayName(s);
    const meta = document.createElement('small');
    const d = new Date(s.createdAt);
    meta.textContent = `${d.toLocaleDateString(locale(), { day: 'numeric', month: 'short' })} ${d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })} · ${notesLabel(s.segments.length)}` + (s.state === 'recording' ? ' · ' + t('interrupted') : '');
    b.append(name, meta);
    b.onclick = () => openSession(s.id);
    const trash = document.createElement('button');
    trash.className = 'trash';
    trash.type = 'button';
    trash.setAttribute('aria-label', t('delete'));
    trash.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
    trash.onclick = async () => {
      if (!confirm(t('confirm_delete_named', { name: dayName(s) }))) return;
      await deleteSession(s);
      renderSessions();
    };
    li.append(pick, b, trash);
    list.appendChild(li);
  }
}

let cur = null; // session open in the session view

async function openSession(id) {
  const s = await get('sessions', id);
  if (!s) return;
  if (s.state === 'recording') {
    s.state = 'done';
    s.recovered = true;
    await put('sessions', s);
  }
  cur = s;
  show('session');
  renderSession();
}

// Notes in screening order. Screenings from the earlier version may also hold voice notes.
function sortedSegs(s) { return s.segments.slice().sort((a, b) => a.start - b.start); }
const isText = (seg) => seg.kind === 'text';
function segText(seg) { return (seg.text || '').trim() || (isText(seg) ? '' : t('voice_note')); }
function segOutTC(s, seg) {
  if (seg.kind !== 'rec' || !seg.end) return '';
  const f = tcFramesAt(seg.end, s.syncs, s.rate, s.offsetFrames || 0);
  return f === null ? '' : formatTC(f, s.rate);
}
function segTC(s, seg) {
  const f = tcFramesAt(seg.start, s.syncs, s.rate, s.offsetFrames || 0);
  return f === null ? '--:--:--:--' : formatTC(f, s.rate);
}
function segInfo(seg) {
  const d = new Date(seg.start * 1000);
  const bits = [d.toLocaleDateString(locale(), { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString(locale())];
  if (seg.kind === 'rec') bits.push(seg.end ? 'REC → ' + segOutTC(cur, seg) : 'REC en cours');
  if (seg.scene) bits.push('Sc ' + seg.scene);
  if (seg.take) bits.push('Pr ' + seg.take);
  if (seg.wild) bits.push('WILD');
  if (seg.ng) bits.push('NG');
  if (seg.falseStart) bits.push('FAUX DEP.');
  bits.push(seg.gps ? `📍 ${seg.gps.lat}, ${seg.gps.lon} (±${seg.gps.acc} m)` : '📍 —');
  return bits.join(' · ');
}
function syncLabel(s) { return s.syncTC || s.popTC || ''; }

function renderSession() {
  const s = cur;
  $('dlAudio').hidden = !s.mime; // screenings recorded with the earlier version still have their audio
  $('sTitle').textContent = dayName(s);
  const d = new Date(s.createdAt);
  const syncNote = s.syncs.length ? `${t('meta_sync')} ${syncLabel(s)}` : t('meta_no_sync');
  $('sMeta').textContent = `${d.toLocaleDateString(locale())} · ${rateOf(s.rate).label} fps · ${syncNote}` + (s.recovered ? ' · ' + t('meta_recovered') : '') + (s.user && s.user.name ? ` · ${s.user.name} (${s.user.tag})` : '') + (s.director ? ` · réal. ${s.director}` : '') + (s.recorder ? ` · ${s.recorder}` : '');
  const off = s.offsetFrames || 0;
  $('offVal').textContent = t((getLang() === 'fr' ? Math.abs(off) > 1 : Math.abs(off) !== 1) ? 'frames_n_pl' : 'frames_n', { n: (off > 0 ? '+' : '') + off });
  const nDone = s.segments.filter((x) => x.done).length;
  $('cHead').textContent = t('notes_n', { n: s.segments.length }) + (nDone ? ' · ' + (nDone === 1 ? t('done_one') : t('done_n', { n: nDone })) : '');
  const box = $('comments');
  box.textContent = '';
  if (s.segments.length === 0) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = t('no_notes');
    box.appendChild(p);
  }
  for (const seg of sortedSegs(s)) {
    const row = document.createElement('div');
    row.className = 'comment' + (seg.done ? ' done' : '');
    const h = document.createElement('label');
    h.className = 'h';
    const box2 = document.createElement('input');
    box2.type = 'checkbox';
    box2.className = 'fixed';
    box2.checked = !!seg.done;
    box2.onchange = async () => { seg.done = box2.checked; await put('sessions', s); renderSession(); };
    const tc = document.createElement('span');
    tc.className = 'tcv';
    tc.textContent = segTC(s, seg);
    const lab = document.createElement('span');
    lab.className = 'fixlabel';
    lab.textContent = seg.done ? t('fixed') : '';
    h.append(box2, tc, lab);
    const ta = document.createElement('textarea');
    ta.rows = 2;
    ta.value = seg.text || '';
    if (!isText(seg) && !seg.text) ta.placeholder = t('voice_note');
    ta.onchange = async () => {
      seg.text = ta.value;
      const was = !!seg.circled;
      Object.assign(seg, flagsOf(seg.text));
      if (seg.circled && !was) seg.done = true;
      await put('sessions', s);
      renderSession();
    };
    const info = document.createElement('div');
    info.className = 'segmeta';
    info.textContent = segInfo(seg);
    row.append(h, info, ta);
    box.appendChild(row);
  }
}

/* ---------------- Exports: CSV and text ---------------- */

function baseName(s) {
  const d = new Date(s.createdAt);
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}h${String(d.getMinutes()).padStart(2, '0')}`;
  const tag = s.user && s.user.tag ? '_' + fileSafe(s.user.tag) : '';
  return `SoundNotes_${fileSafe(s.title) || 'tournage'}${s.day ? '_' + fileSafe(s.day) : ''}${tag}_${stamp}`;
}

function csvCell(v, sep) {
  const x = String(v ?? '');
  return x.includes(sep) || x.includes('"') ? '"' + x.replace(/"/g, '""') + '"' : x;
}

// Plain ASCII, no BOM; ";" in French/Spanish, "," in English (what Excel expects).
// Header once (Title, Fps, Code, Author), an empty line, then one row per note: TC, Note, Fixed.
// The markers page and the Mac app find the columns by name, in any of the three languages.
function ymd(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function hms(d) { return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, '0')).join(':'); }
// Header once (project, director, mixer, day, date, recorder, fps), an empty line, then one row per note:
// the boxes of the sound file's metadata (scene, take, wild, circled, NG, false start, note, place, GPS, track names).
function buildCSVText(s) {
  const sep = ';';
  const u = s.user || {};
  const meta = t('csv_meta');
  const d0 = new Date(s.createdAt);
  const segs = sortedSegs(s);
  const nTracks = segs.reduce((m, x) => Math.max(m, (x.tracks || []).length), 0);
  const cols = t('csv_cols').concat(Array.from({ length: nTracks }, (_, i) => 'Piste ' + (i + 1)));
  const rows = [[meta[0], ascii(s.title)], [meta[1], ascii(s.director)], [meta[2], ascii(u.name)], [meta[3], ascii(u.tag)],
    [meta[4], ascii(s.day)], [meta[5], ymd(d0)], [meta[6], ascii(s.recorder)], [meta[7], s.rate], [], cols];
  for (const seg of segs) {
    const d = new Date(seg.start * 1000);
    const g = seg.gps || {};
    const yn = (v) => (v ? 'Y' : '');
    const tr = (seg.tracks || []).map(ascii);
    while (tr.length < nTracks) tr.push('');
    rows.push([ymd(d), hms(d), segTC(s, seg), segOutTC(s, seg), ascii(seg.scene || ''), ascii(seg.take || ''), yn(seg.wild), yn(seg.done), yn(seg.ng), yn(seg.falseStart),
      ascii(segText(seg)), ascii(seg.place || ''), g.lat ?? '', g.lon ?? '', g.alt ?? '', g.acc ?? ''].concat(tr));
  }
  return rows.map((r) => r.map((c) => csvCell(c, sep)).join(sep)).join('\r\n') + '\r\n';
}
function buildCSV(s) { return new Blob([buildCSVText(s)], { type: 'text/csv' }); }

function buildText(s) {
  const u = s.user || {};
  const d = new Date(s.createdAt);
  const who = u.name ? `${u.name}${u.tag ? ' (' + u.tag + ')' : ''}` : u.tag || '';
  const head = [dayName(s), s.director ? 'real. ' + s.director : '', who, s.recorder, rateOf(s.rate).label + ' fps', d.toLocaleDateString(locale())].filter(Boolean).join(' - ');
  const lines = [ascii(head), ''];
  for (const seg of sortedSegs(s)) {
    const sl = [seg.scene ? 'Sc ' + seg.scene : '', seg.take ? 'Pr ' + seg.take : ''].filter(Boolean).join(' ');
    lines.push(`${seg.done ? '(O)' : '   '} ${segTC(s, seg)}  ${ascii(sl)}${sl ? '  ' : ''}${ascii(segText(seg))}`);
  }
  return lines.join('\n') + '\n';
}

const isMobile = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
}

// The phone's share sheet (WhatsApp, mail, AirDrop…), or a download on a computer.
async function shareFile(blob, name) { return shareFiles([{ blob, name }]); }
async function shareFiles(list) {
  if (isMobile() && navigator.canShare) {
    const files = list.map(({ blob, name }) => new File([blob], name, { type: blob.type }));
    if (navigator.canShare({ files })) {
      try { await navigator.share(files.length === 1 ? { files, title: files[0].name } : { files }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
  }
  list.forEach(({ blob, name }, i) => setTimeout(() => download(blob, name), i * 300));
}

async function shareText(s) {
  const text = buildText(s);
  if (isMobile() && navigator.share) {
    try { await navigator.share({ title: ascii(dayName(s)), text }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(text); $('sStatus').textContent = t('copied'); } catch (_) { /* ignore */ }
  download(new Blob([text], { type: 'text/plain' }), baseName(s) + '.txt');
}

async function exportWith(fn) {
  $('sErr').textContent = '';
  $('sStatus').textContent = '';
  try { await fn(); } catch (e) { $('sErr').textContent = t('err_export', { msg: e.message || e }); }
}

/* ---------------- Wiring ---------------- */

function initSession() {
  $('back').onclick = async () => { cur = null; show('setup'); await renderSessions(); };
  $('shareCsv').onclick = () => exportWith(() => shareFile(buildCSV(cur), baseName(cur) + '.csv'));
  $('shareText').onclick = () => exportWith(() => shareText(cur));
  $('dlAudio').onclick = () => exportWith(async () => {
    const chunks = (await all('chunks', sidRange(cur.id))).sort((a, b) => a.i - b.i);
    if (!chunks.length) throw new Error('—');
    const blob = new Blob(chunks.map((c) => c.buf), { type: (cur.mime || 'audio/mp4').split(';')[0] });
    await shareFile(blob, baseName(cur) + '.' + (cur.ext || 'm4a'));
  });
  const shift = async (d) => { cur.offsetFrames = (cur.offsetFrames || 0) + d; await put('sessions', cur); renderSession(); };
  $('offMinus').onclick = () => shift(-1);
  $('offPlus').onclick = () => shift(1);
  $('delBtn').onclick = async () => {
    if (!confirm(t('confirm_delete'))) return;
    await deleteSession(cur);
    cur = null;
    show('setup');
    renderSessions();
  };
}

// A screening still marked as running (the app was closed during it): offer to pick it up.
async function offerResume() {
  const sessions = await all('sessions');
  const open = sessions.filter((s) => s.state === 'recording' && s.version === 2 && Date.now() - Date.parse(s.createdAt) < 20 * 3600e3)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (open && confirm(t('resume_q', { name: open.title || 'Screening' }))) resumeScreening(open);
}

/* ---------------- Sync by photo ----------------
   Take a photo of the screen while it shows the TC. The moment of the shot is the sync point;
   the TC is read on the photo (Tesseract OCR, files in ocr/, kept offline) and can be corrected by hand.
   Half a second of accuracy is enough for notes. */

const OCR_CACHE = 'sn-ocr-1';
const SIMD = (() => { try { return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])); } catch (_) { return false; } })();
const OCR_FILES = ['../ocr/tesseract.min.js', '../ocr/worker.min.js', SIMD ? '../ocr/tesseract-core-simd-lstm.wasm.js' : '../ocr/tesseract-core-lstm.wasm.js', '../ocr/eng.traineddata.gz'];

// Downloads the reader once (about 7 MB) so it also works offline in the cinema.
async function prefetchOCR() {
  if (!('caches' in window) || !navigator.onLine) return;
  try {
    const c = await caches.open(OCR_CACHE);
    for (const f of OCR_FILES) {
      const url = new URL(f, location.href).href;
      if (await c.match(url)) continue;
      const r = await fetch(url);
      if (r.ok) await c.put(url, r);
    }
  } catch (_) { /* next time */ }
}

let ocrReady = null;
function getOCR() {
  if (!ocrReady) {
    ocrReady = newOCR();
    ocrReady.catch(() => { ocrReady = null; });
  }
  return ocrReady;
}
// A second reader, so that two pictures are read at the same time (phones have several cores).
let ocrReady2 = null;
function getOCR2() {
  if (!ocrReady2) {
    ocrReady2 = newOCR();
    ocrReady2.catch(() => { ocrReady2 = null; });
  }
  return ocrReady2;
}
function newOCR() {
    return (async () => {
      if (!window.Tesseract) {
        await new Promise((res, rej) => {
          const sc = document.createElement('script');
          sc.src = '../ocr/tesseract.min.js'; sc.onload = res; sc.onerror = () => rej(new Error('ocr'));
          document.head.appendChild(sc);
        });
      }
      const base = new URL('../ocr/', location.href).href;
      const w = await window.Tesseract.createWorker('eng', 1, {
        workerPath: base + 'worker.min.js', corePath: base, langPath: base, workerBlobURL: false, cacheMethod: 'none', gzip: true,
      });
      await w.setParameters({ tessedit_char_whitelist: '0123456789:;.' });
      return w;
    })();
}

// Every plausible TC in the OCR text, as frames. Separated groups (10:00:12:07) anywhere first;
// only if there are none, 8 digits on their own (10001207 or 10 00 12 07).
function tcCandidates(text, rate) {
  const out = [];
  const nom = rateOf(rate).nominal;
  const add = (m) => {
    const [h, mi, s] = m.slice(1, 4);
    // A misread frame number costs less than a second: kept, within range.
    const f = String(Math.min(+m[4], nom - 1)).padStart(2, '0');
    if (+h < 24 && +mi < 60 && +s < 60) {
      const fr = parseTC(`${h}:${mi}:${s}:${f}`, rate);
      if (fr !== null && !out.includes(fr)) out.push(fr);
    }
  };
  const lines = String(text).split(/\n/).map((l) => l.replace(/\s*([:;.])\s*/g, '$1').replace(/\s+/g, ' '));
  for (const d of lines) for (const m of d.matchAll(/(?=(\d\d)[:;.](\d\d)[:;.](\d\d)[:;.](\d\d))/g)) add(m);
  if (!out.length) for (const d of lines) for (const m of d.matchAll(/(?:^|[^\d ])\s*(\d\d) ?(\d\d) ?(\d\d) ?(\d\d)(?![\d])/g)) add(m);
  return out;
}

// Prepares a part of the photo for reading: enlarged, grey, contrast stretched, text dark on light.
// mode 'white': keeps only near-white pixels bright (burnt-in TCs are white or grey, the picture is coloured).
function ocrCanvas(src, sx, sy, sw, sh, mode, angle = 0, maxW = 1600) {
  const k = Math.max(0.5, Math.min(3, maxW / sw));
  const c = document.createElement('canvas');
  c.width = Math.round(sw * k); c.height = Math.round(sh * k);
  const g = c.getContext('2d', { willReadFrequently: true });
  if (angle) {
    // Phone held a little crooked: straighten.
    g.fillStyle = mode === 'dark' ? '#fff' : '#000';
    g.fillRect(0, 0, c.width, c.height);
    g.translate(c.width / 2, c.height / 2); g.rotate(angle * Math.PI / 180); g.translate(-c.width / 2, -c.height / 2);
  }
  g.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
  g.setTransform(1, 0, 0, 1, 0, 0);
  const img = g.getImageData(0, 0, c.width, c.height); const p = img.data;
  const n = p.length / 4, v = new Float32Array(n), hist = new Uint32Array(256);
  const bright = mode === 'led' || mode === 'max';
  for (let i = 0, j = 0; j < n; i += 4, j++) {
    // white: only near-white pixels stay bright. led/max: any bright colour (green, red, amber LEDs).
    const lo3 = Math.min(p[i], p[i + 1], p[i + 2]), hi3 = Math.max(p[i], p[i + 1], p[i + 2]);
    // wsat / wbin: white and grey, not coloured (a white TC over a blue sky).
    const y = mode === 'white' ? lo3 : mode === 'wsat' || mode === 'wbin' ? lo3 - (hi3 - lo3) : bright ? hi3 : 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
    v[j] = y;
  }
  // LED displays: the dots of each digit are melted together, then cut black/white.
  if (mode === 'led' || mode === 'wbin') {
    const r = Math.max(1, Math.round(c.height / (mode === 'led' ? 70 : 140)));
    boxBlur(v, c.width, c.height, r);
    boxBlur(v, c.width, c.height, r);
    const th = otsu(v);
    for (let i = 0, j = 0; j < n; i += 4, j++) { const y = v[j] > th ? 0 : 255; p[i] = p[i + 1] = p[i + 2] = y; }
    g.putImageData(img, 0, 0);
    return c;
  }
  for (let j = 0; j < n; j++) hist[Math.max(0, Math.min(255, v[j])) | 0]++;
  // 1 % / 99.5 % levels → 0..255
  let lo = 0, hi = 255, acc = 0;
  for (; lo < 255 && (acc += hist[lo]) < n * 0.01; lo++);
  acc = 0;
  for (; hi > 0 && (acc += hist[hi]) < n * 0.005; hi--);
  const span = Math.max(16, hi - lo);
  const inv = mode !== 'dark';
  for (let i = 0, j = 0; j < n; i += 4, j++) {
    let y = Math.max(0, Math.min(255, (v[j] - lo) * 255 / span));
    if (inv) y = 255 - y;
    p[i] = p[i + 1] = p[i + 2] = y;
  }
  g.putImageData(img, 0, 0);
  return c;
}

function boxBlur(v, w, h, r) {
  const tmp = new Float32Array(v.length);
  for (let y = 0; y < h; y++) {
    let acc = 0; const row = y * w;
    for (let x = -r; x <= r; x++) acc += v[row + Math.max(0, Math.min(w - 1, x))];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = acc / (2 * r + 1);
      acc += v[row + Math.min(w - 1, x + r + 1)] - v[row + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmp[Math.max(0, Math.min(h - 1, y)) * w + x];
    for (let y = 0; y < h; y++) {
      v[y * w + x] = acc / (2 * r + 1);
      acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
}
function otsu(v) {
  const hist = new Float64Array(256);
  for (let i = 0; i < v.length; i++) hist[Math.max(0, Math.min(255, v[i])) | 0]++;
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sb = 0, wb = 0, best = 0, th = 128;
  for (let i = 0; i < 256; i++) {
    wb += hist[i]; if (!wb) continue;
    const wf = v.length - wb; if (!wf) break;
    sb += i * hist[i];
    const mb = sb / wb, mf = (sum - sb) / wf, between = wb * wf * (mb - mf) * (mb - mf);
    if (between > best) { best = between; th = i; }
  }
  return th;
}

// HH:MM:SS only, as TC seconds (the frames move too fast to be read on a photo of a display).
function secCandidates(text) {
  const out = [];
  const add = (h, m, s) => { if (+h < 24 && +m < 60 && +s < 60) { const v = (+h * 60 + +m) * 60 + +s; if (!out.includes(v)) out.push(v); } };
  const lines = String(text).split(/\n/).map((l) => l.replace(/\s*([:;.])\s*/g, '$1').replace(/\s+/g, ' ').trim());
  for (const d of lines) for (const m of d.matchAll(/(?=(?:^|\D)(\d\d)[:;.](\d\d)[:;.](\d\d))/g)) add(m[1], m[2], m[3]);
  if (!out.length) for (const d of lines) { const m = d.match(/^\D{0,2}(\d\d)[:;. ]?(\d\d)[:;. ]?(\d\d)/); if (m) add(m[1], m[2], m[3]); }
  return out;
}

// Returns the candidates, with .conf (the reader's confidence, 0-100).
async function readSecs(src, box, isCurrent = () => true, tries = [['led', '7'], ['max', '7'], ['light', '7']], worker = null, angle = 0) {
  const w = worker || await getOCR();
  const [sx, sy, sw, sh] = box;
  for (const [mode, psm] of tries) {
    if (!isCurrent()) return [];
    await w.setParameters({ tessedit_pageseg_mode: psm });
    const r = await w.recognize(ocrCanvas(src, sx, sy, sw, sh, mode, angle, 1000));
    const c = secCandidates(r.data.text);
    c.conf = r.data.confidence || 0;
    if (c.length) return c;
  }
  return [];
}

// `boxes`: parts of the picture to try in turn, [x, y, w, h] in pixels. Stops at the first TC found.
async function readTC(src, boxes, rate, expect, isCurrent = () => true) {
  const w = await getOCR();
  for (const [i, [sx, sy, sw, sh]] of boxes.entries()) {
    const tries = i ? [['white', '6'], ['white', '11']] : [['white', '6'], ['light', '6'], ['white', '11'], ['light', '3'], ['dark', '6']];
    for (const [mode, psm] of tries) {
      if (!isCurrent()) return null;
      await w.setParameters({ tessedit_pageseg_mode: psm });
      const r = await w.recognize(ocrCanvas(src, sx, sy, sw, sh, mode));
      const all = tcCandidates(r.data.text, rate);
      // Several numbers on the photo: the one closest to the expected TC.
      if (all.length) return all.sort((a, b) => Math.abs(a - expect) - Math.abs(b - expect))[0];
    }
  }
  return null;
}

// Reads the TC in one part of the photo (the frame of the viewfinder) with several image treatments.
// sure = two treatments agree (within half a second), else the single best guess.
async function readBand(src, box, rate, expect, isCurrent = () => true, quick = false) {
  const w = await getOCR();
  const [sx, sy, sw, sh] = box;
  const tol = Math.round(rateOf(rate).nominal / 2);
  const seen = [];
  const tries = [['led', '7', 0], ['max', '7', 0], ['light', '7', 0], ['white', '7', 0], ['led', '7', -5], ['led', '7', 5], ['light', '7', -5], ['light', '7', 5],
    ['white', '6', 0], ['dark', '7', 0], ['white', '11', 0], ['light', '11', 0]];
  for (const [mode, psm, angle] of quick ? tries.slice(0, 4) : tries) {
    if (!isCurrent()) return null;
    await w.setParameters({ tessedit_pageseg_mode: psm });
    const r = await w.recognize(ocrCanvas(src, sx, sy, sw, sh, mode, angle));
    for (const f of tcCandidates(r.data.text, rate)) {
      const twin = seen.find((x) => Math.abs(x - f) <= tol);
      if (twin !== undefined) return { f: twin, sure: true };
      seen.push(f);
    }
  }
  if (!seen.length) return null;
  return { f: seen.sort((a, b) => Math.abs(a - expect) - Math.abs(b - expect))[0], sure: false };
}

// Whole photo, then bands and tiles (where burnt-in TCs usually sit first), enlarged.
function autoBoxes(W, H) {
  const rel = [[0.15, 0, 0.7, 0.3], [0.15, 0.7, 0.7, 0.3], [0, 0.3, 1, 0.4]];
  for (const y of [0, 0.7, 0.175, 0.525, 0.35]) for (const x of [0.25, 0, 0.5]) rel.push([x, y, 0.5, 0.3]);
  return [[0, 0, W, H], ...rel.map(([x, y, w, h]) => [x * W, y * H, w * W, h * H])];
}

const cam = { stream: null, at: 0, shot: false, job: 0, zoom: false, scan: 0, hist: [], dz: 1, hwMax: 1, rot: +ls('camRot', '90') || 90 };

/* The phone is held sideways to aim, with screen rotation locked: the capture screen is drawn turned
   a quarter (rot = 90: top of the phone to the left; -90: to the right). The tilt sensor picks the side;
   the flip button corrects it (and remembers it if the sensor reads the other way on this phone). */
function askTilt() {
  try {
    if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function') {
      DeviceOrientationEvent.requestPermission().catch(() => {});
    }
  } catch (_) { /* no sensor */ }
}
function onTilt(e) {
  if (!$('cam').classList.contains('on') || e.gamma === null) return;
  const sign = +ls('camTiltSign', '1');
  if (Math.abs(e.gamma) < 50 || Math.abs(e.beta) > 50) return;
  const r = (e.gamma < 0 ? 90 : -90) * sign;
  if (r !== cam.rot) setRot(r);
}
function setRot(r) {
  cam.rot = r;
  lsSet('camRot', r);
  cam.hist = [];
  layoutCam();
}
function layoutCam() {
  const box = $('camBox'), W = $('cam').clientWidth, H = $('cam').clientHeight;
  box.style.width = H + 'px'; box.style.height = W + 'px';
  box.style.transform = `translate(-50%, -50%) rotate(${cam.rot}deg)`;
  // The video is drawn straight on the phone (counter-turned), so its box is the view's box turned too.
  const view = $('camView'), v = $('camVideo');
  const vw = view.offsetWidth, vh = view.offsetHeight;
  v.style.width = vh + 'px'; v.style.height = vw + 'px';
  v.style.left = (vw - vh) / 2 + 'px'; v.style.top = (vh - vw) / 2 + 'px';
  v.style.transform = `rotate(${-cam.rot}deg)` + (cam.dz > 1 ? ` scale(${cam.dz})` : '');
}
// The camera picture turned upright (as the person sees it), full size.
function uprightFrame(v) {
  const c = document.createElement('canvas');
  const w = v.videoWidth, h = v.videoHeight;
  c.width = h; c.height = w;
  const g = c.getContext('2d');
  g.translate(h / 2, w / 2); g.rotate(-cam.rot * Math.PI / 180); g.drawImage(v, -w / 2, -h / 2);
  return c;
}

function camMsg(key, vars) { $('camMsg').textContent = key ? t(key, vars) : ''; }

function camExpected(at) {
  const s = rec.session;
  return s.syncs.length ? tcFramesAt(at, s.syncs, s.rate) : rec.pending;
}

async function openCam() {
  if (!rec) return;
  if (keyEdit) endKeyEdit(false);
  if (rec.phase === 'live' && $('noteInput').value.trim()) commitNote();
  try { $('noteInput').blur(); } catch (_) { /* ignore */ }
  $('cam').classList.add('on');
  layoutCam();
  getOCR().catch(() => {});
  await startCamStream();
}

async function startCamStream() {
  cam.shot = false; cam.zoom = false; cam.job++; cam.hist = [];
  $('cam').classList.remove('shot');
  $('camShot').style.transform = '';
  $('camTC').value = '';
  camMsg('cam_hint');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { $('camFile').click(); return; }
  try {
    cam.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } } });
    const v = $('camVideo');
    v.srcObject = cam.stream;
    await v.play().catch(() => {});
    const track = cam.stream.getVideoTracks()[0];
    const caps = track && track.getCapabilities ? track.getCapabilities() : {};
    cam.hwMax = caps.zoom && caps.zoom.max > 1 ? caps.zoom.max : 1;
    setZoom(+ls('camZoom', '1'));
    scanLoop();
  } catch (e) {
    camMsg('cam_denied');
  }
}

function stopCamStream() {
  cam.scan++;
  if (cam.stream) cam.stream.getTracks().forEach((tr) => tr.stop());
  cam.stream = null;
  $('camVideo').srcObject = null;
}

function closeCam() {
  stopCamStream();
  cam.job++;
  $('cam').classList.remove('on', 'shot', 'refine');
  try { $('camTC').blur(); } catch (_) { /* ignore */ }
  if (rec && rec.phase === 'live') focusNote();
}

// Zoom: the camera's own zoom when the phone offers it, then digital zoom (the picture is cropped).
function setZoom(z) {
  z = Math.max(1, Math.min(10, Math.round(z * 10) / 10 || 1));
  lsSet('camZoom', z);
  $('camZoom').value = z;
  $('camZoomVal').textContent = (z < 10 && z % 1 ? z.toFixed(1) : z) + '×';
  const hw = Math.min(z, cam.hwMax);
  cam.dz = z / hw;
  layoutCam();
  const track = cam.stream && cam.stream.getVideoTracks()[0];
  if (track && cam.hwMax > 1) track.applyConstraints({ advanced: [{ zoom: hw }] }).catch(() => {});
  cam.hist = [];
}

// What the screen shows of the picture, in the picture's own pixels ("cover" plus digital zoom).
// Sizes are read without the quarter turn (offsetWidth), w × h is the upright picture.
function viewMap(w, h, dz = 1) {
  const view = { width: $('camView').offsetWidth, height: $('camView').offsetHeight };
  const k = Math.max(view.width / w, view.height / h) * dz;
  return { view, k, ox: (view.width - w * k) / 2, oy: (view.height - h * k) / 2 };
}

// The viewfinder frame (CSS: 12 % margins, 4:1, centred), in the picture's own pixels.
function guideBox(w, h, dz = 1) {
  const { view, k, ox, oy } = viewMap(w, h, dz);
  const gw = view.width * 0.76, gh = gw / 4, gx = view.width * 0.12, gy = (view.height - gh) / 2;
  let x = (gx - ox) / k, y = (gy - oy) / k, bw = gw / k, bh = gh / k;
  x = Math.max(0, x); y = Math.max(0, y); bw = Math.min(w - x, bw); bh = Math.min(h - y, bh);
  return bw > 20 && bh > 10 ? [x, y, bw, bh] : [0, 0, w, h];
}

// Done: the clock is set on the moment the picture was taken.
function camSynced(at, f, typed = false) {
  const s = rec.session;
  closeCam();
  applySync(at, f);
  buzz([30, 60, 30]);
  if (!typed) warn(t('cam_synced', { tc: formatTC(f, s.rate) }));
}

/* Live camera: reads HH:MM:SS on each picture, without the frames (too fast to be read on a display).
   Each reading of second S at time t says: the TC second started between t-1 and t, i.e. the offset
   TC - clock lies in [S - t, S + 1 - t]. Readings are voted: the offset that most readings agree on wins,
   misreads fall out, and the window narrows each time the seconds change.
   As soon as 2 readings agree (60 % of the recent ones) the sync is set (within half a second); the camera
   stays open a few seconds to refine it while the TC stays readable, then closes by itself. */
function secVote(reads) {
  const ev = [];
  for (const r of reads) { ev.push([r.S - r.at, 1]); ev.push([r.S + 1 - r.at, -1]); }
  ev.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  let n = 0, best = 0, lo = 0, hi = 0;
  for (let i = 0; i < ev.length; i++) {
    n += ev[i][1];
    if (n > best) { best = n; lo = ev[i][0]; hi = ev[i + 1] ? ev[i + 1][0] : lo; }
  }
  const agree = reads.filter((r) => r.S - r.at <= lo + 1e-6 && r.S + 1 - r.at >= hi - 1e-6);
  return { n: best, lo, hi, secs: new Set(agree.map((r) => r.S)).size };
}

// Picture treatments, tried in the order that has worked best so far (TC burnt in the picture, LED display…).
const SCAN_MODES = ['light', 'led', 'wbin', 'white', 'max', 'dark'];
const modeScore = {};
function rankedModes() {
  return SCAN_MODES.slice().sort((a, b) => (modeScore[b] || 0) - (modeScore[a] || 0));
}

async function scanLoop() {
  const id = ++cam.scan;
  const v = $('camVideo');
  const live = () => id === cam.scan && cam.stream && !cam.shot && rec;
  let workers;
  try {
    workers = [await getOCR()];
    getOCR2().then((w) => { if (live()) { workers.push(w); reader(w); } }).catch(() => {});
  } catch (_) { if (live()) camMsg('cam_no_ocr'); return; }
  const reads = [];
  const st = { entry: null, firstAt: 0, lastAgree: 0, turn: 0, upright: 0 };
  const rate = rec.session.rate;
  const nom = rateOf(rate).nominal;

  const finish = () => {
    const f = st.entry.frames;
    closeCam();
    buzz([30, 60, 30]);
    warn(t('cam_synced', { tc: formatTC(f, rate) }));
  };

  const onRead = (at, c) => {
    if (!live()) return;
    const now = nowS();
    if (c.length) {
      // Several numbers read: the one that fits the readings so far.
      let S = c[0];
      if (reads.length) {
        const vote = secVote(reads);
        const off = (vote.lo + vote.hi) / 2;
        S = c.reduce((b, x) => (Math.abs(x - at - off) < Math.abs(b - at - off) ? x : b), c[0]);
      }
      reads.push({ at, S });
      reads.sort((x, y) => x.at - y.at);
      while (reads.length > 20 || (reads.length && now - reads[0].at > 20)) reads.shift();
      const vote = secVote(reads);
      if (vote.n >= 2 && vote.n >= reads.length * 0.6) {
        const frames = Math.round(((vote.lo + vote.hi) / 2 + now) * nom);
        st.lastAgree = now;
        if (!st.entry) {
          // First sync: set now, keep refining.
          applySync(now, frames, true);
          st.entry = rec.session.syncs.find((x) => x.t === now && x.frames === frames);
          st.firstAt = now;
          buzz(40);
          $('cam').classList.add('refine');
        } else if (st.entry) {
          st.entry.t = now; st.entry.frames = frames;
          rec.session.syncs.sort((x, y) => x.t - y.t);
          save();
        }
        camMsg('cam_refine', { tc: formatTC(frames, rate).slice(0, 8), ms: Math.round((vote.hi - vote.lo) * 500) });
        if (vote.hi - vote.lo <= 0.15) { finish(); return; }
      } else if (!st.entry) {
        camMsg('cam_almost', { tc: formatTC(S * nom, rate).slice(0, 8) });
      }
    }
    // Refining stops after 3 s, or 1.5 s without a reading that agrees (TC no longer readable).
    if (st.entry && (now - st.firstAt > 3 || now - st.lastAgree > 1.5)) finish();
  };

  const reader = async (w) => {
    const grab = document.createElement('canvas');
    while (live()) {
      if (!v.videoWidth) { await new Promise((r) => setTimeout(r, 100)); continue; }
      const at = nowS();
      const up = uprightFrame(v);
      const [x, y, bw, bh] = guideBox(up.width, up.height, cam.dz);
      grab.width = Math.round(bw); grab.height = Math.round(bh);
      grab.getContext('2d').drawImage(up, x, y, bw, bh, 0, 0, grab.width, grab.height);
      // Best treatment so far, plus one other in turn (so a better one can be found).
      const ranked = rankedModes();
      const other = ranked[1 + (st.turn++ % (ranked.length - 1))];
      let c = [];
      let used = null;
      for (const mode of [ranked[0], other]) {
        try { c = await readSecs(grab, [0, 0, grab.width, grab.height], live, [[mode, '7']], w); } catch (_) { c = []; }
        if (c.length) { modeScore[mode] = (modeScore[mode] || 0) + 1; used = mode; break; }
        if (!live()) return;
      }
      // Until the side is confirmed: an upside-down TC can also look like a TC. Read it turned round too;
      // if that reads better, the picture was upside down: turn the screen round and start again.
      if (c.length && st.upright < 2) {
        let r = [];
        try { r = await readSecs(grab, [0, 0, grab.width, grab.height], live, [[used, '7']], w, 180); } catch (_) { r = []; }
        if (!live()) return;
        if (r.length && r.conf > c.conf + 5) {
          st.upright = 0; reads.length = 0;
          if (!st.entry) { setRot(-cam.rot); camMsg('cam_flipped'); }
          continue;
        }
        st.upright++;
      }
      onRead(at, c);
    }
  };
  reader(workers[0]);
}

function showShot(src, w, h, at, approx) {
  const c = $('camShot');
  c.width = w; c.height = h;
  c.getContext('2d').drawImage(src, 0, 0, w, h);
  cam.at = at; cam.shot = true; cam.zoom = false;
  c.style.transform = '';
  $('cam').classList.add('shot');
  if (approx) warn(t('cam_approx'));
  readShot(approx ? null : guideBox(w, h));
}

// A still photo: the viewfinder frame first, then the whole photo. Sure → synced at once.
async function readShot(box) {
  const job = ++cam.job;
  const s = rec.session;
  const c = $('camShot');
  const cur = () => job === cam.job;
  camMsg('cam_reading');
  try {
    const exp = camExpected(cam.at);
    let r = box ? await readBand(c, box, s.rate, exp, cur) : null;
    if (cur() && !(r && r.sure)) {
      const f = await readTC(c, autoBoxes(c.width, c.height), s.rate, exp, cur);
      if (f !== null && r && Math.abs(f - r.f) <= Math.round(rateOf(s.rate).nominal / 2)) r = { f: r.f, sure: true };
      else if (f !== null && !r) r = { f, sure: false };
    }
    if (!cur()) return;
    showRead(r);
  } catch (_) {
    if (cur()) camMsg('cam_no_ocr');
  }
}

function showRead(r) {
  const s = rec.session;
  if (!r) { camMsg('cam_unread'); return; }
  if (r.sure) { camSynced(cam.at, r.f); return; }
  $('camTC').value = formatTC(r.f, s.rate);
  camMsg('cam_read');
}

function snap() {
  const v = $('camVideo');
  if (!cam.stream || !v.videoWidth) return;
  const at = nowS();
  buzz(20);
  // Upright, and only what was on screen (digital zoom).
  const up = uprightFrame(v);
  const { view, k, ox, oy } = viewMap(up.width, up.height, cam.dz);
  const x = Math.max(0, -ox / k), y = Math.max(0, -oy / k);
  const w = Math.min(up.width - x, view.width / k), h = Math.min(up.height - y, view.height / k);
  const c = document.createElement('canvas');
  c.width = Math.round(w); c.height = Math.round(h);
  c.getContext('2d').drawImage(up, x, y, w, h, 0, 0, c.width, c.height);
  showShot(c, c.width, c.height, at, false);
  stopCamStream();
}

function initCam() {
  attachTCMask($('camTC'));
  $('camSnap').addEventListener('click', snap);
  $('camFlip').addEventListener('click', () => {
    if (cam.tiltSeen) lsSet('camTiltSign', -(+ls('camTiltSign', '1')));
    setRot(-cam.rot);
  });
  window.addEventListener('deviceorientation', (e) => { if (e.gamma !== null) cam.tiltSeen = true; onTilt(e); });
  window.addEventListener('resize', () => { if ($('cam').classList.contains('on')) layoutCam(); });
  $('camZoom').addEventListener('input', () => setZoom(+$('camZoom').value));
  $('camZoomIn').addEventListener('click', () => setZoom(+$('camZoom').value * 1.5));
  $('camZoomOut').addEventListener('click', () => setZoom(+$('camZoom').value / 1.5));
  // Pinch on the picture also zooms.
  let pinch = null;
  $('camView').addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) pinch = { d: Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY), z: +$('camZoom').value };
  }, { passive: true });
  $('camView').addEventListener('touchmove', (e) => {
    if (!pinch || e.touches.length !== 2 || cam.shot) return;
    const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    setZoom(pinch.z * d / pinch.d);
  }, { passive: true });
  $('camView').addEventListener('touchend', () => { pinch = null; }, { passive: true });
  $('camCancel').addEventListener('click', closeCam);
  $('camDone').addEventListener('click', closeCam);
  $('camCancel2').addEventListener('click', closeCam);
  $('camRetake').addEventListener('click', () => startCamStream());
  $('camOk').addEventListener('click', () => {
    if (!rec || !cam.shot) return;
    const f = parseTC(fullTC($('camTC').value), rec.session.rate);
    if (f === null || !/\d/.test($('camTC').value)) { camMsg('cam_need_tc'); $('camTC').focus(); return; }
    camSynced(cam.at, f, true);
  });
  // Tap the TC on the photo: zoom in there and read that part again.
  $('camShot').addEventListener('click', async (e) => {
    const c = $('camShot');
    if (cam.zoom) { cam.zoom = false; c.style.transform = ''; return; }
    const r = { width: c.offsetWidth, height: c.offsetHeight };
    const k = Math.max(r.width / c.width, r.height / c.height);
    const ox = (r.width - c.width * k) / 2, oy = (r.height - c.height * k) / 2;
    const x = (e.offsetX - ox) / k, y = (e.offsetY - oy) / k;
    if (x < 0 || y < 0 || x > c.width || y > c.height) return;
    cam.zoom = true;
    c.style.transformOrigin = `${e.offsetX}px ${e.offsetY}px`;
    c.style.transform = 'scale(3)';
    const bw = c.width * 0.5, bh = Math.min(c.height, bw / 3);
    const bx = Math.max(0, Math.min(c.width - bw, x - bw / 2)), by = Math.max(0, Math.min(c.height - bh, y - bh / 2));
    const job = ++cam.job;
    camMsg('cam_reading');
    try {
      const res = await readBand(c, [bx, by, bw, bh], rec.session.rate, camExpected(cam.at), () => job === cam.job);
      if (job === cam.job) showRead(res);
    } catch (_) { if (job === cam.job) camMsg('cam_no_ocr'); }
  });
  // No live camera (old browser): the phone's own camera app. The file's date is the moment of the shot.
  $('camFile').addEventListener('change', () => {
    const f = $('camFile').files[0];
    $('camFile').value = '';
    if (!f) { closeCam(); return; }
    const now = nowS();
    const lm = f.lastModified / 1000;
    const at = lm && lm <= now + 1 && now - lm < 600 ? lm : now;
    const img = new Image();
    img.onload = () => { showShot(img, img.naturalWidth, img.naturalHeight, at, true); URL.revokeObjectURL(img.src); };
    img.src = URL.createObjectURL(f);
  });
}

// Files left by the earlier version's audio exports.
async function clearOldExports() {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('exports', { recursive: true });
  } catch (_) { /* nothing to clear */ }
}

attachTCMask($('syncTC'));
attachTCMask($('resyncTC'));
initSettings();
initUser();
initLive();
initSession();
initBulk();
initCam();
initSlate();
initTracks();
initList();
setTimeout(prefetchOCR, 6000);
$('recBtn').onclick = () => { if (settings.gps) getFix(); startScreening(); };
$('recPhotoBtn').onclick = async () => { askTilt(); if (settings.gps) getFix(); await startScreening(); if (rec && rec.phase === 'wait') openCam(); };
renderSessions();
offerResume();
clearOldExports();
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});

// Test hook (used by the automated browser test only).
window.__sn = { flagsOf, getTracks, slate, get rec() { return rec; }, get cur() { return cur; }, buildCSV, buildCSVText, buildText, openSession, stopScreening, tcCandidates, secCandidates, readSecs, secVote, rankedModes, readTC, readBand, autoBoxes, setRot, cam, ocrCanvas, getOCR, applySync };
