import { RATES, rateOf, parseTC, formatTC, tcFramesAt, formatClock } from './tc.js';
import { t, setLang, getLang, locale, applyStatic, guessLang } from './i18n.js';

const $ = (id) => document.getElementById(id);
const SR16 = 16000;
const POST_ROLL = 0.45; // seconds the mic stays open after the finger is lifted
const CHUNK_MS = 10000; // the recording is saved to the phone every 10 s

/* ---------------- Small storage layer (IndexedDB) ---------------- */

let dbp = null;
function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open('screening-notes', 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore('sessions', { keyPath: 'id' });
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
  try { const v = localStorage.getItem('sn.' + key); return v === null ? fallback : v; } catch (_) { return fallback; }
}
function lsSet(key, v) { try { localStorage.setItem('sn.' + key, v); } catch (_) { /* private mode */ } }

const settings = {
  get title() { return $('title').value.trim(); },
  get rate() { return $('rate').value; },
  get mode() { return ls('mode', 'hold'); },
  get notesMode() { return ls('notes', 'text'); },
  get syncMode() { return ls('sync', 'auto'); },
  get autoPop() { return this.syncMode === 'auto'; },
  get showTC() { return $('showTC').checked; },
};

function initSettings() {
  const rateSel = $('rate');
  for (const [k, r] of Object.entries(RATES)) {
    const o = document.createElement('option');
    o.value = k; o.textContent = r.label + ' fps';
    rateSel.appendChild(o);
  }
  rateSel.value = ls('rate', '24');
  setLang(ls('lang', guessLang()));
  $('commentLang').value = ls('commentLang', '');
  $('commentLang').onchange = () => lsSet('commentLang', $('commentLang').value);
  for (const b of $('langSeg').querySelectorAll('button')) {
    b.onclick = () => { lsSet('lang', b.dataset.lang); applyLang(); };
  }
  applyLang();
  $('showTC').checked = ls('showTC', '1') === '1';
  $('dim').value = ls('dim', '0.32');
  $('engine').value = ls('engine', 'local-small');
  $('apiKey').value = ls('apiKey', '');
  applyDim();
  renderMode();
  renderEngine();

  rateSel.onchange = () => { lsSet('rate', rateSel.value); normalizePopField($('popTC')); };
  $('popTC').onblur = () => normalizePopField($('popTC'));
  for (const b of $('syncSeg').querySelectorAll('button')) {
    b.onclick = () => { normalizePopField($('popTC')); lsSet('sync', b.dataset.sync); renderSync(); };
  }
  $('showTC').onchange = () => lsSet('showTC', $('showTC').checked ? '1' : '0');
  $('dim').oninput = () => { lsSet('dim', $('dim').value); applyDim(); };
  $('engine').onchange = () => { lsSet('engine', $('engine').value); renderEngine(); };
  $('apiKey').onchange = () => lsSet('apiKey', $('apiKey').value.trim());
  for (const b of $('notesSeg').querySelectorAll('button')) {
    b.onclick = () => { lsSet('notes', b.dataset.notes); renderMode(); };
  }
  renderKeyEditor();
  $('keyReset').onclick = () => { setKeys(0, defaultKeys(0)); setKeys(1, defaultKeys(1)); renderKeyEditor(); };
  for (const b of $('modeSeg').querySelectorAll('button')) {
    b.onclick = () => { lsSet('mode', b.dataset.mode); renderMode(); };
  }
}
function applyLang() {
  setLang(ls('lang', guessLang()));
  for (const b of $('langSeg').querySelectorAll('button')) b.classList.toggle('sel', b.dataset.lang === getLang());
  applyStatic();
  if ($('keyEdit').childElementCount) renderKeyEditor();
  renderSync();
  renderSessions();
  if (cur) renderSession();
}

// The TC field holds the pop TC (auto) or the TC to sync on (manual); each mode remembers its own.
function tcKey() { return settings.syncMode === 'manual' ? 'syncTC' : 'popTC'; }
function renderSync() {
  const manual = settings.syncMode === 'manual';
  for (const b of $('syncSeg').querySelectorAll('button')) b.classList.toggle('sel', b.dataset.sync === settings.syncMode);
  $('popLabel').textContent = t(manual ? 'tc_sync' : 'tc_pop');
  $('popTC').value = ls(tcKey(), manual ? '01:00:00:00' : '00:59:58:00');
  $('syncHint').textContent = t(manual ? 'sync_hint_manual' : 'sync_hint_auto');
  $('recHint').textContent = t(manual ? 'rec_hint_manual' : 'rec_hint_auto');
}
function applyDim() { document.documentElement.style.setProperty('--dim', $('dim').value); }
/* ---------------- Who is taking notes (one identity per phone) ---------------- */

// Approximate look of Pro Tools' marker colour slots 1–16 (the exact shades depend on Pro Tools' palette).
const PT_COLORS = ['#c8463c', '#d9822b', '#d9b62b', '#9bbf3a', '#3fa34d', '#36a58f', '#3a9fc8', '#3d6fd1',
  '#6a55d6', '#9a4fd0', '#c64fb5', '#d1577e', '#8a6a4f', '#7d8a95', '#b9b9b9', '#5f6b4e'];
function autoTag(name) {
  const n = (name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]/g, '');
  return n.slice(0, 3).toUpperCase();
}
function hashColor(name) { let h = 0; for (const c of name || '') h = (h * 31 + c.charCodeAt(0)) >>> 0; return (h % 16) + 1; }
function getUser() {
  const name = ls('userName', '').trim();
  const tag = (ls('userTag', '') || autoTag(name)).toUpperCase().slice(0, 5);
  const color = Math.min(16, Math.max(1, +ls('userColor', '0') || hashColor(name)));
  return { name, tag, color };
}
function renderUser() {
  const u = getUser();
  $('userName').value = u.name;
  $('userTag').value = ls('userTag', '');
  $('userTag').placeholder = autoTag(u.name) || 'ABC';
  const box = $('colorPick');
  box.textContent = '';
  PT_COLORS.forEach((c, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.style.background = c;
    b.textContent = String(i + 1);
    b.setAttribute('aria-label', String(i + 1));
    b.classList.toggle('sel', u.color === i + 1);
    b.onclick = () => { lsSet('userColor', String(i + 1)); renderUser(); };
    box.appendChild(b);
  });
}
function initUser() {
  $('userName').addEventListener('input', () => { lsSet('userName', $('userName').value); $('userTag').placeholder = autoTag($('userName').value) || 'ABC'; if (!ls('userColor', '')) renderUser(); });
  $('userTag').addEventListener('input', () => lsSet('userTag', $('userTag').value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5)));
  $('userTag').addEventListener('blur', () => renderUser());
  renderUser();
}

const DEFAULT_KEYS = ['DX', 'FX', 'BG', 'MX', 'FLY', 'CLIC', 'NOISE', '+', '-', 'TRANSITION', '', '', '', '', '', ''];
// Two pages of 16 shortcuts: page 0 stored under 'keys' (as before), page 1 under 'keys2'.
const KEY_STORE = ['keys', 'keys2'];
const DEFAULT_KEYS2 = ['Bien', 'muy bien', 'fantástico', 'eres un genio', 'que maravilla', 'mas motor', 'mas moto', 'eres un mago',
  'que genialidad', 'Oh La La', 'perfecto', 'Sos un crack', 'De diez', 'Golazo', 'Bárbaro', 'Es una masa, che'];
const defaultKeys = (page) => (page === 0 ? DEFAULT_KEYS : DEFAULT_KEYS2).slice();
function getKeys(page = keyPage()) {
  try {
    const k = JSON.parse(ls(KEY_STORE[page], 'null'));
    // An all-empty page 2 was saved by the first two-page version: give it the defaults.
    if (Array.isArray(k) && k.length === 16 && (page === 0 || k.some((x) => x))) return k.map((x) => String(x || ''));
  } catch (_) { /* default */ }
  return defaultKeys(page);
}
function setKeys(page, arr) { lsSet(KEY_STORE[page], JSON.stringify(arr)); }
function keyPage() { return ls('keyPage', '0') === '1' ? 1 : 0; }
function renderKeyEditor() {
  const box = $('keyEdit');
  box.textContent = '';
  for (const page of [0, 1]) {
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
      inp.onchange = () => { const all = getKeys(page); all[i] = inp.value.trim(); setKeys(page, all); };
      box.appendChild(inp);
    });
  }
}

function renderMode() {
  for (const b of $('notesSeg').querySelectorAll('button')) b.classList.toggle('sel', b.dataset.notes === settings.notesMode);
  for (const b of $('modeSeg').querySelectorAll('button')) b.classList.toggle('sel', b.dataset.mode === settings.mode);
}
function renderEngine() { $('keyField').style.display = $('engine').value === 'openai' ? '' : 'none'; }
function normalizePopField(input) {
  const f = parseTC(input.value, settings.rate);
  if (f !== null) {
    input.value = formatTC(f, settings.rate);
    if (input.id === 'popTC') lsSet(tcKey(), input.value);
  }
  return f;
}

/* ---------------- Screens ---------------- */

function show(id) {
  for (const s of document.querySelectorAll('.screen')) s.classList.toggle('on', s.id === id);
  window.scrollTo(0, 0);
}

/* ---------------- Audio helpers ---------------- */

// Streaming linear-interpolation resampler to 16 kHz.
class Resampler {
  constructor(inRate) { this.step = inRate / SR16; this.pos = 0; this.last = 0; }
  // Returns { out, offset }: offset = input-sample position (relative to this block) of out[0].
  push(x) {
    const n = x.length;
    const count = Math.max(0, Math.floor((n - 1 - this.pos) / this.step) + 1);
    const out = new Float32Array(count);
    const offset = this.pos;
    let p = this.pos;
    for (let j = 0; j < count; j++, p += this.step) {
      const i0 = Math.floor(p);
      const fr = p - i0;
      const a = i0 < 0 ? this.last : x[i0];
      const b = x[i0 + 1] ?? a;
      out[j] = a + (b - a) * fr;
    }
    this.pos = p - n;
    this.last = x[n - 1];
    return { out, offset };
  }
}

// Finds the 1 kHz "2-pop" beep: a short (one frame) burst of pure 1 kHz tone that starts
// abruptly and stands well above the room noise. Long 1 kHz tones (line-up tone), voices,
// whistles and other sounds are rejected.
function goertzel(x, from, n, freq, sr) {
  const k = 2 * Math.cos((2 * Math.PI * freq) / sr);
  let s1 = 0, s2 = 0;
  for (let i = from; i < from + n; i++) { const s = x[i] + k * s1 - s2; s2 = s1; s1 = s; }
  return s1 * s1 + s2 * s2 - k * s1 * s2;
}

class PopDetector {
  constructor(sr, fps = 24) {
    this.sr = sr;
    this.N = Math.round(sr * 0.01);
    this.w = new Float32Array(this.N);
    this.n = 0;
    this.wStart = 0;
    this.floor = 0.003;
    this.run = 0;
    this.runStart = 0;
    this.runPeak = 0;
    this.preRms = 0;
    this.prevRatio = 0;
    this.prevRms = 0;
    this.prev2Rms = 0;
    this.prevW = new Float32Array(this.N); // previous window's samples, to find the exact onset
    this.runBuf = new Float32Array(Math.round(sr * 0.12));
    this.runLen = 0;
    this.minRun = Math.max(1, Math.floor(100 / fps) - 1); // full 10 ms windows inside one frame, minus one
    this.windows = 0;
    this.hist = []; // recent windows, for the manual tap
    this.level = 0;
  }
  push(x, t0) {
    let found = null;
    for (let i = 0; i < x.length; i++) {
      if (this.n === 0) this.wStart = t0 + i / this.sr;
      this.w[this.n++] = x[i];
      if (this.n === this.N) {
        this.n = 0;
        const r = this.evaluate();
        if (r !== null) found = r;
      }
    }
    return found;
  }
  evaluate() {
    const { w, N, sr } = this;
    let e = 0;
    for (let i = 0; i < N; i++) e += w[i] * w[i];
    const rms2 = e / N;
    const rms = Math.sqrt(rms2);
    const amp2 = (4 * goertzel(w, 0, N, 1000, sr)) / (N * N);
    const ratio = rms2 > 1e-12 ? Math.min(1, amp2 / 2 / rms2) : 0;
    this.level = Math.max(rms, this.level * 0.9);
    this.windows++;
    const tonal = this.windows > 30 && ratio > 0.7 && rms > Math.max(0.01, this.floor * 8);
    this.hist.push({ t: this.wStart, rms, ratio, tonal });
    if (this.hist.length > 400) this.hist.shift();
    let result = null;
    if (tonal) {
      if (this.run === 0) {
        // Exact onset: first sample (in the previous or this window) above 30 % of the tone's peak.
        const thr = 0.3 * Math.SQRT2 * rms;
        let k = null;
        for (let i = 0; i < N && k === null; i++) if (Math.abs(this.prevW[i]) > thr) k = i - N;
        for (let i = 0; i < N && k === null; i++) if (Math.abs(w[i]) > thr) k = i;
        this.runStart = this.wStart + (k === null ? 0 : k) / sr;
        // The window just before may already hold the start of the pop: also look one further back.
        this.preRms = Math.min(this.prevRms, this.prev2Rms);
        this.runPeak = 0;
        this.runLen = 0;
      }
      this.run++;
      this.runPeak = Math.max(this.runPeak, rms);
      const k = Math.min(N, this.runBuf.length - this.runLen);
      if (k > 0) { this.runBuf.set(w.subarray(0, k), this.runLen); this.runLen += k; }
    } else {
      // A pop is one frame; room echo can stretch it a little; line-up tone lasts seconds.
      if (this.run >= this.minRun && this.run <= 60 && this.confirm()) result = this.runStart;
      this.run = 0;
      // Room-noise floor: follows quiet moments quickly, louder ones slowly.
      this.floor = rms < this.floor ? this.floor * 0.9 + rms * 0.1 : this.floor * 0.998 + rms * 0.002;
    }
    this.prevRatio = ratio;
    this.prev2Rms = this.prevRms;
    this.prevRms = rms;
    this.prevW.set(w);
    return result;
  }
  confirm() {
    // Abrupt start: the room was clearly quieter just before.
    if (this.preRms > this.runPeak * 0.35) return false;
    // Fine frequency check over up to 40 ms: energy must sit at 1 kHz, not 60 Hz either side.
    const n = Math.min(this.runLen, Math.round(this.sr * 0.04));
    if (n < this.N) return true;
    const p0 = goertzel(this.runBuf, 0, n, 1000, this.sr);
    const side = Math.max(goertzel(this.runBuf, 0, n, 940, this.sr), goertzel(this.runBuf, 0, n, 1060, this.sr));
    return p0 > side * 6;
  }
  // Manual tap: snap to the latest 1 kHz burst in the last 1.5 s, if any.
  snap(tapT) {
    let best = null;
    for (let i = this.hist.length - 1; i >= 0; i--) {
      const h = this.hist[i];
      if (h.t < tapT - 1.5) break;
      if (h.t <= tapT && h.ratio > 0.4 && h.rms > this.floor * 3) {
        let j = i;
        while (j > 0 && this.hist[j - 1].ratio > 0.4) j--;
        best = this.hist[j].t;
        break;
      }
    }
    return best;
  }
}

function pickMime() {
  const opts = [
    ['audio/mp4;codecs=mp4a.40.2', 'm4a'],
    ['audio/webm;codecs=opus', 'webm'],
    ['audio/mp4', 'm4a'],
    ['audio/webm', 'webm'],
  ];
  if (typeof MediaRecorder === 'undefined') return null;
  for (const [m, ext] of opts) if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) return { mime: m, ext };
  return { mime: '', ext: 'm4a' };
}

// A continuous sample stream with a short history (ring), indexed on the recording clock.
class Tape {
  constructor(rate, ringSeconds) { this.rate = rate; this.ring = new Float32Array(Math.round(rate * ringSeconds)); this.g = 0; this.t0 = null; }
  push(out, tStart) {
    if (this.t0 === null) this.t0 = tStart;
    const g0 = this.g, ring = this.ring, L = ring.length;
    for (let j = 0; j < out.length; j++) ring[(g0 + j) % L] = out[j];
    this.g += out.length;
    return g0;
  }
  idx(t) { return Math.round((t - this.t0) * this.rate); }
  time(g) { return this.t0 + g / this.rate; }
  read(a, b) {
    a = Math.max(a, this.g - this.ring.length, 0);
    const out = new Float32Array(Math.max(0, b - a));
    for (let g = a; g < b; g++) out[g - a] = this.ring[g % this.ring.length];
    return { from: a, data: out };
  }
}

// A piece of a tape being kept: from sample gs up to ge (null while still open).
function capture(tape, gs, ge = null, withHistory = false) {
  const cap = { gs, ge, next: gs, parts: [] };
  if (withHistory && tape.t0 !== null) {
    const { from, data } = tape.read(gs, ge === null ? tape.g : Math.min(ge, tape.g));
    cap.gs = from;
    if (data.length) cap.parts.push(data);
    cap.next = from + data.length;
  }
  return cap;
}
function capFeed(cap, out, g0) {
  const a = Math.max(g0, cap.next);
  const b = cap.ge === null ? g0 + out.length : Math.min(g0 + out.length, cap.ge);
  if (b > a) { cap.parts.push(out.slice(a - g0, b - g0)); cap.next = b; }
}
const capDone = (cap, tape) => cap.ge !== null && tape.g >= cap.ge;
function capJoin(cap) {
  let n = 0;
  for (const p of cap.parts) n += p.length;
  const out = new Float32Array(n);
  let o = 0;
  for (const p of cap.parts) { out.set(p, o); o += p.length; }
  return out;
}
function toInt16(f) {
  const out = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) { const x = Math.max(-1, Math.min(1, f[i])); out[i] = x < 0 ? x * 32768 : x * 32767; }
  return out;
}

/* ---------------- Recording ---------------- */

let rec = null; // the live recording, while on the live screen

async function startRecording() {
  $('setupErr').textContent = '';
  const popFrames = normalizePopField($('popTC'));
  if (popFrames === null) {
    $('setupErr').textContent = t('err_tc', { what: settings.syncMode === 'manual' ? 'TC' : t('tc_pop') });
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $('setupErr').textContent = t('err_no_mic_api');
    return;
  }
  const fmt = pickMime();
  if (!fmt) {
    $('setupErr').textContent = t('err_no_recorder');
    return;
  }

  // AudioContext must be created inside the tap (iOS).
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC({ latencyHint: 'interactive' });
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 },
    });
  } catch (e) {
    ctx.close();
    $('setupErr').textContent = t('err_mic_denied');
    return;
  }
  try {
    await ctx.resume();
    await ctx.audioWorklet.addModule('worklet.js');
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    ctx.close();
    $('setupErr').textContent = t('err_audio_start', { msg: e.message || e });
    return;
  }

  const src = ctx.createMediaStreamSource(stream);
  const gate = ctx.createGain();
  gate.gain.value = 1; // open until the pop
  const dest = ctx.createMediaStreamDestination();
  src.connect(gate).connect(dest);
  const tap = new AudioWorkletNode(ctx, 'tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  const sink = ctx.createGain();
  sink.gain.value = 0;
  src.connect(tap).connect(sink).connect(ctx.destination);

  const now = new Date();
  const session = {
    id: 's' + now.getTime(),
    title: settings.title,
    user: getUser(),
    createdAt: now.toISOString(),
    rate: settings.rate,
    popTC: formatTC(popFrames, settings.rate),
    syncs: [],
    pendingSync: { frames: popFrames },
    syncMode: settings.syncMode,
    recStart: null,
    duration: 0,
    mime: fmt.mime,
    ext: fmt.ext,
    sampleRate: ctx.sampleRate,
    segments: [],
    popClip: null,
    offsetFrames: 0,
    state: 'recording',
    chunks: 0,
    interruptions: [],
  };

  let mr;
  try {
    mr = new MediaRecorder(dest.stream, fmt.mime ? { mimeType: fmt.mime, audioBitsPerSecond: 64000 } : { audioBitsPerSecond: 64000 });
  } catch (e) {
    mr = new MediaRecorder(dest.stream);
  }
  session.mime = mr.mimeType || fmt.mime || 'audio/mp4';
  session.ext = /webm/.test(session.mime) ? 'webm' : /ogg/.test(session.mime) ? 'ogg' : 'm4a';

  rec = {
    ctx, stream, src, gate, dest, tap, mr, session,
    resampler: new Resampler(ctx.sampleRate),
    det: new PopDetector(ctx.sampleRate, rateOf(settings.rate).fps),
    lo: new Tape(SR16, 10), // 16 kHz, for transcription
    hi: new Tape(ctx.sampleRate, 10), // full quality, for the WAV
    phase: 'wait',
    open: false,
    pointers: new Set(),
    closeTimer: null,
    cur: null, // segment being recorded
    clip: null, // pop clip being captured
    nextSeg: 1,
    saveQueue: Promise.resolve(),
    stopping: false,
    lastTick: performance.now(),
  };

  tap.port.onmessage = (ev) => onBlock(ev.data.frame, ev.data.samples);

  mr.ondataavailable = (ev) => {
    if (!ev.data || ev.data.size === 0) return;
    const i = session.chunks++;
    const blob = ev.data;
    rec && (rec.saveQueue = rec.saveQueue.then(async () => {
      const buf = await blob.arrayBuffer();
      await put('chunks', { sid: session.id, i, buf });
      session.bytes = (session.bytes || 0) + buf.byteLength;
      session.duration = ctx.currentTime - (session.recStart ?? ctx.currentTime);
      await put('sessions', session);
    }).catch((e) => warn(t('err_save', { msg: e.message || e }))));
  };
  mr.onstart = () => { if (session.recStart === null) session.recStart = ctx.currentTime; };
  mr.onerror = (e) => warn(t('err_rec', { msg: (e.error && e.error.message) || t('unknown') }));
  mr.start(CHUNK_MS);
  session.recStart = ctx.currentTime;
  await put('sessions', session);

  enterLive();
}

function onBlock(frame, samples) {
  if (!rec) return;
  // Keep every stream on the audio clock: if the audio thread skipped some frames,
  // fill the hole with silence (and drop any overlap) so later sounds keep their exact time.
  if (rec.nextFrame !== undefined && frame !== rec.nextFrame) {
    if (frame > rec.nextFrame) {
      let gap = frame - rec.nextFrame;
      const z = new Float32Array(Math.min(gap, 2048));
      while (gap > 0) { const k = Math.min(gap, z.length); onBlock(rec.nextFrame, k === z.length ? z : z.subarray(0, k)); gap -= k; }
    } else {
      const skip = rec.nextFrame - frame;
      if (skip >= samples.length) return;
      samples = samples.subarray(skip);
      frame = rec.nextFrame;
    }
  }
  rec.nextFrame = frame + samples.length;
  const t0 = frame / rec.ctx.sampleRate;

  // Pop detection while waiting.
  if (rec.phase === 'wait') {
    const hit = rec.det.push(samples, t0);
    if (hit !== null && rec.session.syncMode !== 'manual') setPop(hit, true);
  }

  const gHi = rec.hi.push(samples, t0);
  const { out, offset } = rec.resampler.push(samples);
  const gLo = out.length ? rec.lo.push(out, t0 + offset / rec.ctx.sampleRate) : rec.lo.g;

  for (const c of [rec.cur, rec.clip]) {
    if (!c) continue;
    if (c.end !== null && c.lo.ge === null) { c.lo.ge = rec.lo.idx(c.end); c.hi.ge = rec.hi.idx(c.end); }
    capFeed(c.hi, samples, gHi);
    if (out.length) capFeed(c.lo, out, gLo);
  }
  if (rec.cur && capDone(rec.cur.lo, rec.lo) && capDone(rec.cur.hi, rec.hi)) finishSegment();
  if (rec.clip && capDone(rec.clip.lo, rec.lo) && capDone(rec.clip.hi, rec.hi)) finishClip();
}

// Starts keeping both tapes from time t (history included when t is in the past).
function startCapture(t, end = null) {
  const c = { start: t, end };
  c.lo = capture(rec.lo, rec.lo.t0 === null ? 0 : Math.max(0, rec.lo.idx(t)), null, true);
  c.hi = capture(rec.hi, rec.hi.t0 === null ? 0 : Math.max(0, rec.hi.idx(t)), null, true);
  if (rec.lo.t0 !== null) c.start = rec.lo.time(c.lo.gs);
  return c;
}

function setPop(tPop, auto) {
  if (!rec || rec.phase !== 'wait') return;
  const s = rec.session;
  s.syncs.push({ t: tPop, frames: s.pendingSync.frames, auto });
  s.syncs.sort((a, b) => a.t - b.t);
  rec.phase = 'live';
  const now = rec.ctx.currentTime;
  rec.gate.gain.cancelScheduledValues(now);
  rec.gate.gain.setTargetAtTime(0, now + 0.3, 0.02); // keep a little room tone after the pop, then mute
  buzz(30);
  if (auto) warn(t('pop_detected'));
  // Keep ~6 s before and 3 s after the pop, to check the sync in an editor.
  if (!s.popClip && rec.lo.t0 !== null) {
    rec.clip = startCapture(tPop - 6, tPop + 3);
    s.popClip = { start: rec.clip.start };
  }
  save();
  renderLive();
}

function finishClip() {
  const c = rec.clip;
  rec.clip = null;
  return saveCapture(rec.session.id, 0, c);
}

function saveCapture(sid, seg, c) {
  const pcm = capJoin(c.lo);
  const hi = toInt16(capJoin(c.hi));
  const bytes = pcm.byteLength + hi.byteLength;
  rec.session.bytes = (rec.session.bytes || 0) + bytes;
  return put('pcm', { sid, seg, pcm, hi, hiRate: rec.hi.rate, hiStart: rec.hi.time(c.hi.gs) })
    .then(() => pcm)
    .catch((err) => { warn(t('err_save', { msg: err.message })); return pcm; });
}

function openMic() {
  if (!rec || rec.phase !== 'live' || rec.stopping) return;
  if (rec.closeTimer) { clearTimeout(rec.closeTimer); rec.closeTimer = null; }
  if (rec.cur && rec.cur.end === null) { setOpenUI(true); return; } // still in post-roll: same comment
  const now = rec.ctx.currentTime;
  rec.gate.gain.cancelScheduledValues(now);
  rec.gate.gain.setTargetAtTime(1, now, 0.004);
  rec.cur = startCapture(now);
  rec.cur.id = rec.nextSeg++;
  setOpenUI(true);
  buzz(12);
}

function closeMic(immediate) {
  if (!rec || !rec.cur || rec.cur.end !== null) return;
  setOpenUI(false);
  const doClose = () => {
    rec.closeTimer = null;
    if (!rec.cur || rec.cur.end !== null) return;
    const now = rec.ctx.currentTime;
    rec.gate.gain.cancelScheduledValues(now);
    rec.gate.gain.setTargetAtTime(0, now, 0.01);
    rec.cur.end = now;
  };
  if (rec.closeTimer) clearTimeout(rec.closeTimer);
  if (immediate) doClose(); else rec.closeTimer = setTimeout(doClose, POST_ROLL * 1000);
}

function finishSegment() {
  const c = rec.cur;
  rec.cur = null;
  const pcm = capJoin(c.lo);
  let e = 0;
  for (let i = 0; i < pcm.length; i++) e += pcm[i] * pcm[i];
  const rms = pcm.length ? Math.sqrt(e / pcm.length) : 0;
  const s = rec.session;
  s.segments.push({ id: c.id, start: c.start, end: c.end, rms, text: '', status: 'new' });
  saveCapture(s.id, c.id, c);
  save();
  renderLive();
}

function save() {
  if (!rec) return;
  const s = rec.session;
  s.duration = rec.ctx.currentTime - s.recStart;
  rec.saveQueue = rec.saveQueue.then(() => put('sessions', s)).catch(() => {});
}

async function stopRecording() {
  if (!rec || rec.stopping) return;
  if (keyEdit) endKeyEdit(true);
  if (rec.phase === 'live' && $('noteInput').value.trim()) commitNote();
  try { $('noteInput').blur(); } catch (_) { /* ignore */ }
  rec.stopping = true;
  if (rec.cur && rec.cur.end === null) closeMic(true);
  const r = rec;
  const s = r.session;
  // Let the last comment's audio arrive.
  await new Promise((res) => setTimeout(res, 250));
  if (r.cur) { if (r.cur.end === null) r.cur.end = r.ctx.currentTime; finishSegment(); }
  if (r.clip) await finishClip();
  s.duration = r.ctx.currentTime - s.recStart;
  await new Promise((res) => {
    if (r.mr.state === 'inactive') return res();
    r.mr.addEventListener('stop', () => res(), { once: true });
    try { r.mr.requestData(); } catch (_) { /* ignore */ }
    r.mr.stop();
  });
  await r.saveQueue;
  if (s.syncs.length === 0) {
    // No pop was ever marked: fall back to the start of the recording.
    s.syncs.push({ t: s.recStart, frames: s.pendingSync.frames, auto: false, fallback: true });
  }
  delete s.pendingSync;
  s.state = 'done';
  await put('sessions', s);
  r.stream.getTracks().forEach((t) => t.stop());
  try { await r.ctx.close(); } catch (_) { /* ignore */ }
  rec = null;
  releaseWake();
  cancelAnimationFrame(rafId);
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
// Refit whenever the grid changes size (pop → live, keyboard up/down, rotation).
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
  $('noteTC').textContent = t('preset_n', { n: (keyPage() ? '2.' : '') + (i + 1) });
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
    const all = getKeys(keyEdit.page);
    all[keyEdit.i] = inp.value.trim().slice(0, 20);
    setKeys(keyEdit.page, all);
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
  $('live').classList.toggle('textmode', settings.notesMode === 'text');
  $('tc').classList.toggle('hidden-tc', !settings.showTC);
  renderKeys();
  resetNote();
  fitViewport();
  acquireWake();
  // Ask for full screen on Android; ignored elsewhere.
  try { document.documentElement.requestFullscreen && document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {}); } catch (_) { /* ignore */ }
  renderLive();
  const tick = () => {
    rafId = requestAnimationFrame(tick);
    if (!rec) return;
    const s = rec.session;
    const now = rec.ctx.currentTime;
    // Detect a stall (screen locked, app in background, phone call).
    const pnow = performance.now();
    if (pnow - rec.lastTick > 2500 && !document.hidden) {
      s.interruptions.push({ t: now, gap: (pnow - rec.lastTick) / 1000 });
      warn(t('interruption'));
    }
    rec.lastTick = pnow;
    if (rec.phase === 'wait') {
      $('tc').textContent = formatTC(s.pendingSync.frames, s.rate);
      const lvl = Math.min(1, rec.det.level * 6);
      $('meter').firstChild.style.width = (lvl * 100).toFixed(0) + '%';
    } else {
      $('tc').textContent = formatTC(tcFramesAt(now, s.syncs, s.rate), s.rate);
    }
  };
  cancelAnimationFrame(rafId);
  tick();
}

function renderLive() {
  if (!rec) return;
  const s = rec.session;
  const n = s.segments.length + (rec.cur ? 1 : 0);
  const manual = s.syncMode === 'manual';
  $('live').classList.toggle('manual-wait', rec.phase === 'wait' && manual);
  $('live').classList.toggle('wait', rec.phase === 'wait');
  if (rec.phase === 'wait') {
    $('liveHint').innerHTML = '';
    const p1 = document.createElement('div');
    const p2 = document.createElement('div');
    p2.style.fontSize = '13px';
    p2.style.marginTop = '6px';
    if (manual) {
      p1.textContent = t('wait_manual', { tc: formatTC(s.pendingSync.frames, s.rate) });
      p2.textContent = t('wait_manual_2');
    } else {
      p1.textContent = t('wait_auto');
      p2.textContent = t('wait_auto_2');
    }
    const m = document.createElement('div');
    m.id = 'meter';
    m.appendChild(document.createElement('i'));
    $('liveHint').append(p1, p2, m);
    $('liveStatus').textContent = t(manual ? 'status_wait_manual' : 'status_wait_auto');
  } else {
    $('liveHint').textContent = '';
    $('liveStatus').textContent = n ? String(n) : '';
  }
}

function setOpenUI(on) {
  if (!rec) return;
  rec.open = on;
  $('live').classList.toggle('open', on);
}

let warnTimer = 0;
function warn(msg) {
  $('warn').textContent = msg;
  clearTimeout(warnTimer);
  warnTimer = setTimeout(() => { $('warn').textContent = ''; }, 8000);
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

// A tap while waiting: manual sync at the tap, or a pop marked by hand (snapped to the beep if heard).
function syncTap() {
  const tapT = rec.ctx.currentTime;
  if (rec.session.syncMode === 'manual') setPop(tapT, false);
  else setPop(rec.det.snap(tapT) ?? tapT, false);
  focusNote();
}

/* ---------------- Text notes ---------------- */

function focusNote() {
  if (!rec || rec.phase !== 'live' || settings.notesMode !== 'text') return;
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
    rec.noteStart = rec.ctx.currentTime;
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
  s.segments.push({ id: rec.nextSeg++, kind: 'text', start: rec.noteStart, end: rec.noteStart, text, status: 'typed' });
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

function changeDim(d) {
  const v = Math.max(0.08, Math.min(0.9, (+ls('dim', '0.32')) + d));
  lsSet('dim', v.toFixed(2));
  $('dim').value = v.toFixed(2);
  applyDim();
}

// Push-to-talk on an element: hold (or tap to toggle, per setting) opens the mic.
function pushToTalk(el, allowSyncTap) {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault(); // also keeps the keyboard up
    if (!rec) return;
    if (rec.phase === 'wait') { if (allowSyncTap) syncTap(); return; }
    if (settings.mode === 'toggle') {
      if (rec.cur && rec.cur.end === null && rec.open) closeMic(); else openMic();
      return;
    }
    rec.pointers.add(e.pointerId);
    try { el.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    openMic();
  });
  const up = (e) => {
    if (!rec || settings.mode === 'toggle') return;
    rec.pointers.delete(e.pointerId);
    if (rec.pointers.size === 0) closeMic();
  };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
}

function initLive() {
  pushToTalk($('zone'), true);
  pushToTalk($('micBtn'), false);
  for (const ev of ['contextmenu', 'selectstart', 'dblclick', 'gesturestart']) {
    $('live').addEventListener(ev, (e) => { if (e.target !== $('noteInput') && e.target !== $('resyncTC')) e.preventDefault(); });
  }
  $('live').addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });

  for (const [id, d] of [['dimDown', -0.06], ['dimUp', 0.06]]) {
    $(id).addEventListener('pointerdown', (e) => { e.preventDefault(); changeDim(d); });
  }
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
  $('noteOk').addEventListener('click', (e) => e.preventDefault());

  holdToFire($('stopBtn'), 1500, () => stopRecording(),
    () => $('live').classList.add('holding-stop'),
    () => $('live').classList.remove('holding-stop'));

  // Long-press the TC to re-sync on the next pop (reel change, missed pop).
  let tcTimer = 0;
  $('tc').addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    if (rec && rec.phase === 'wait') { syncTap(); return; }
    tcTimer = setTimeout(() => {
      if (!rec || rec.phase !== 'live') return;
      if (rec.cur && rec.cur.end === null) closeMic(true);
      const s = rec.session;
      const last = s.syncs[s.syncs.length - 1];
      $('resyncTC').value = formatTC(last ? last.frames : 0, s.rate);
      const manual = s.syncMode === 'manual';
      $('resyncLabel').textContent = t(manual ? 'resync_manual' : 'resync_auto');
      $('resyncGo').textContent = t(manual ? 'resync_go_manual' : 'resync_go_auto');
      $('resync').classList.add('on');
    }, 1200);
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) $('tc').addEventListener(ev, () => clearTimeout(tcTimer));
  $('resyncCancel').onclick = () => $('resync').classList.remove('on');
  $('resyncGo').onclick = () => {
    if (!rec) return;
    const s = rec.session;
    const f = parseTC($('resyncTC').value, s.rate);
    if (f === null) { $('resyncTC').focus(); return; }
    s.pendingSync = { frames: f };
    rec.phase = 'wait';
    rec.det = new PopDetector(rec.ctx.sampleRate, rateOf(s.rate).fps);
    const now = rec.ctx.currentTime;
    rec.gate.gain.cancelScheduledValues(now);
    rec.gate.gain.setTargetAtTime(1, now, 0.01);
    $('resync').classList.remove('on');
    renderLive();
  };

  document.addEventListener('visibilitychange', async () => {
    if (!rec) return;
    if (document.visibilityState === 'visible') {
      if (rec.ctx.state !== 'running') { try { await rec.ctx.resume(); } catch (_) { /* ignore */ } }
      if (!wakeLock) acquireWake();
      rec.lastTick = performance.now();
    } else {
      rec.session.interruptions.push({ t: rec.ctx.currentTime, hidden: true });
      save();
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (rec) { e.preventDefault(); e.returnValue = ''; }
  });
}

/* ---------------- Session list & view ---------------- */

function fmtBytes(n) {
  if (!n) return '0 ' + t('unit_m');
  if (n >= 1e9) return (n / 1e9).toLocaleString(locale(), { maximumFractionDigits: 1 }) + ' ' + t('unit_g');
  if (n >= 1e6) return Math.round(n / 1e6) + ' ' + t('unit_m');
  return Math.max(1, Math.round(n / 1e3)) + ' ' + t('unit_k');
}

// Size on the phone of one screening (computed once for older recordings, then kept).
async function sessionBytes(s) {
  if (typeof s.bytes === 'number' && s.bytesChecked) return s.bytes;
  const d = await db();
  const total = await new Promise((resolve, reject) => {
    let n = 0;
    const tx = d.transaction(['chunks', 'pcm'], 'readonly');
    const walk = (name, size) => {
      const req = tx.objectStore(name).openCursor(sidRange(s.id));
      req.onsuccess = () => { const c = req.result; if (c) { n += size(c.value); c.continue(); } };
    };
    walk('chunks', (v) => v.buf.byteLength);
    walk('pcm', (v) => (v.pcm ? v.pcm.byteLength : 0) + (v.hi ? v.hi.byteLength : 0));
    tx.oncomplete = () => resolve(n);
    tx.onerror = () => reject(tx.error);
  });
  s.bytes = total;
  if (s.state === 'done') { s.bytesChecked = true; await put('sessions', s); }
  return total;
}

async function deleteSession(s) {
  await del('chunks', sidRange(s.id));
  await del('pcm', sidRange(s.id));
  await del('sessions', s.id);
  await clearExports();
}

async function renderStorage(total) {
  let line = t('storage_line', { used: fmtBytes(total) });
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      if (est.quota) line += t('storage_free', { free: fmtBytes(Math.max(0, est.quota - (est.usage || 0))) });
    }
  } catch (_) { /* ignore */ }
  $('storageInfo').textContent = line;
}

async function renderSessions() {
  const list = $('sessions');
  const sessions = (await all('sessions')).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  list.textContent = '';
  if (sessions.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.style.border = '0';
    li.textContent = t('none_yet');
    list.appendChild(li);
    renderStorage(0);
    return;
  }
  let total = 0;
  for (const s of sessions) {
    if (rec && rec.session.id === s.id) continue;
    const li = document.createElement('li');
    li.className = 'sess-row';
    const b = document.createElement('button');
    b.className = 'sess';
    const name = document.createElement('span');
    name.textContent = s.title || 'Screening';
    const meta = document.createElement('small');
    const d = new Date(s.createdAt);
    const base = `${d.toLocaleDateString(locale(), { day: 'numeric', month: 'short' })} ${d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })} · ${t('comments_short', { n: s.segments.length })}` + (s.state === 'recording' ? ' · ' + t('interrupted') : '');
    meta.textContent = base;
    b.append(name, meta);
    b.onclick = () => openSession(s.id);
    const trash = document.createElement('button');
    trash.className = 'trash';
    trash.type = 'button';
    trash.setAttribute('aria-label', t('delete'));
    trash.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
    trash.onclick = async () => {
      if (!confirm(t('confirm_delete_named', { name: s.title || 'Screening', size: fmtBytes(s.bytes) }))) return;
      await deleteSession(s);
      renderSessions();
    };
    li.append(b, trash);
    list.appendChild(li);
    const n = await sessionBytes(s);
    total += n;
    meta.textContent = base + ' · ' + fmtBytes(n);
  }
  renderStorage(total);
}

let cur = null; // session open in the session view

async function openSession(id) {
  const s = await get('sessions', id);
  if (!s) return;
  if (s.state === 'recording') {
    // The app was closed during the screening: keep what was saved.
    if (!s.syncs.length) s.syncs.push({ t: s.recStart, frames: (s.pendingSync && s.pendingSync.frames) || 0, auto: false, fallback: true });
    delete s.pendingSync;
    s.state = 'done';
    s.recovered = true;
    await put('sessions', s);
  }
  cur = s;
  show('session');
  renderSession();
}

// Voice and text notes, in screening order.
function sortedSegs(s) { return s.segments.slice().sort((a, b) => a.start - b.start); }
const isText = (seg) => seg.kind === 'text';

function segTC(s, seg, key = 'start') {
  return formatTC(tcFramesAt(seg[key], s.syncs, s.rate, s.offsetFrames), s.rate);
}

function renderSession() {
  const s = cur;
  $('sTitle').textContent = s.title || 'Screening';
  const d = new Date(s.createdAt);
  const first = s.syncs[0];
  const manual = s.syncMode === 'manual';
  const syncNote = t(first && first.fallback ? 'meta_sync_fallback' : manual ? 'meta_sync_manual' : first && first.auto ? 'meta_pop_auto' : 'meta_pop_tap');
  $('sMeta').textContent = `${d.toLocaleDateString(locale())} · ${formatClock(s.duration, 0)} · ${t(manual ? 'meta_sync' : 'meta_pop')} ${s.popTC} · ${rateOf(s.rate).label} fps · ${syncNote}` + (s.recovered ? ' · ' + t('meta_recovered') : '') + (s.user && s.user.name ? ` · ${s.user.name} (${s.user.tag})` : '');
  $('offVal').textContent = t((getLang() === 'fr' ? Math.abs(s.offsetFrames) > 1 : Math.abs(s.offsetFrames) !== 1) ? 'frames_n_pl' : 'frames_n', { n: (s.offsetFrames > 0 ? '+' : '') + s.offsetFrames });
  $('cHead').textContent = t('comments_n', { n: s.segments.length });
  const box = $('comments');
  box.textContent = '';
  if (s.segments.length === 0) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = t('no_comments');
    box.appendChild(p);
  }
  for (const seg of sortedSegs(s)) {
    const row = document.createElement('div');
    row.className = 'comment';
    const h = document.createElement('div');
    h.className = 'h';
    const tc = document.createElement('span');
    tc.className = 'tcv';
    tc.textContent = segTC(s, seg);
    const dur = document.createElement('span');
    dur.className = 'dur';
    dur.textContent = isText(seg) ? '' : `${(seg.end - seg.start).toFixed(1)} s`;
    if (isText(seg)) { const ty = document.createElement('span'); ty.className = 'ctype'; ty.textContent = t('type_text'); dur.appendChild(ty); }
    const play = document.createElement('button');
    play.className = 'play';
    play.type = 'button';
    play.textContent = '▶';
    play.setAttribute('aria-label', t('listen'));
    play.onclick = () => playSegment(seg.id, play);
    h.append(tc, dur);
    if (!isText(seg)) h.append(play);
    const ta = document.createElement('textarea');
    ta.rows = 2;
    ta.value = seg.text || '';
    ta.placeholder = seg.status === 'new' ? t('not_transcribed') : seg.status === 'empty' ? t('nothing_audible') : '';
    ta.onchange = async () => { seg.text = ta.value; if (!isText(seg)) seg.status = 'edited'; await put('sessions', s); };
    row.append(h, ta);
    box.appendChild(row);
  }
  const pending = s.segments.filter((x) => x.status === 'new' || x.status === 'error').length;
  $('trBtn').textContent = pending ? t('transcribe_n', { n: pending }) : t('retranscribe');
}

let player = null;
async function playSegment(segId, btn) {
  try {
    if (player) { player.src.stop(); player.ctx.close(); const same = player.id === segId; player = null; if (same) return; }
    const r = await get('pcm', [cur.id, segId]);
    if (!r) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    const buf = ctx.createBuffer(1, r.pcm.length, SR16);
    buf.copyToChannel(normalize(r.pcm), 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.onended = () => { btn.textContent = '▶'; if (player && player.src === src) { ctx.close(); player = null; } };
    btn.textContent = '■';
    src.start();
    player = { ctx, src, id: segId };
  } catch (e) {
    $('sErr').textContent = t('err_play', { msg: e.message || e });
  }
}

function normalize(pcm) {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
  if (peak < 1e-4) return pcm;
  const g = Math.min(20, 0.9 / peak);
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] * g;
  return out;
}

/* ---------------- Exports ---------------- */

function baseName(s) {
  const d = new Date(s.createdAt);
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}h${String(d.getMinutes()).padStart(2, '0')}`;
  const clean = (x) => (x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  const tag = s.user && s.user.tag ? '_' + clean(s.user.tag) : '';
  return `${clean(s.title) || 'screening'}${tag}_${stamp}`;
}

// Text file read by the Mac script that creates the markers in Pro Tools (see /mac).
function buildMarkers(s) {
  const u = s.user || {};
  const one = (x) => String(x ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  const lines = [
    '#ScreeningNotes markers 1',
    '#title\t' + one(s.title),
    '#user\t' + one(u.name),
    '#tag\t' + one(u.tag),
    '#color\t' + (u.color || ''),
    '#fps\t' + s.rate,
    '#lang\t' + getLang(),
    'TC\tTYPE\tTEXT',
  ];
  for (const seg of sortedSegs(s)) lines.push([segTC(s, seg), isText(seg) ? 'text' : 'voice', one(seg.text)].join('\t'));
  return new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
}

function csvCell(v) {
  const x = String(v ?? '');
  return /[";,\n\r]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x;
}

function buildCSV(s) {
  const rows = [t('csv_head')];
  sortedSegs(s).forEach((seg, i) => {
    rows.push([
      i + 1,
      (s.user && (s.user.tag || s.user.name)) || '',
      segTC(s, seg),
      isText(seg) ? '' : segTC(s, seg, 'end'),
      t(isText(seg) ? 'type_text' : 'type_voice'),
      isText(seg) ? '' : (seg.end - seg.start).toLocaleString(locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false }),
      (seg.text || '').trim(),
      formatClock(seg.start - s.recStart, 1),
    ]);
  });
  // BOM + the separator Excel expects in that language (; in French/Spanish, , in English).
  const sep = getLang() === 'en' ? ',' : ';';
  return new Blob(['\ufeff' + rows.map((r) => r.map(csvCell).join(sep)).join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
}

async function buildAudio(s) {
  const chunks = (await all('chunks', sidRange(s.id))).sort((a, b) => a.i - b.i);
  if (chunks.length === 0) throw new Error(t('err_no_audio'));
  return new Blob(chunks.map((c) => c.buf), { type: s.mime.split(';')[0] || 'audio/mp4' });
}

// Where a big export is written: a file in the phone's private storage when possible,
// otherwise an in-memory Blob.
async function makeSink(name) {
  if (navigator.storage && navigator.storage.getDirectory && typeof Worker !== 'undefined') {
    try {
      const w = new Worker('wav-writer.js');
      let onMsg;
      const next = () => new Promise((res, rej) => { onMsg = (m) => (m.type === 'error' ? rej(new Error(m.message)) : res(m)); });
      w.onmessage = (e) => onMsg && onMsg(e.data);
      let p = next();
      w.postMessage({ type: 'open', name });
      await Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000))]);
      let failed = null;
      onMsg = (m) => { if (m.type === 'error') failed = new Error(m.message); };
      return {
        write(view) { const b = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength); w.postMessage({ type: 'write', buf: b }, [b]); },
        zeros(bytes) { if (bytes > 0) w.postMessage({ type: 'zeros', bytes }); },
        async finish(type) {
          if (failed) throw failed;
          p = next();
          w.postMessage({ type: 'close' });
          await p;
          w.terminate();
          const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('exports');
          const file = await (await dir.getFileHandle(name)).getFile();
          return new File([file], name, { type });
        },
      };
    } catch (_) { /* fall back to memory */ }
  }
  const parts = [];
  const zero = new Uint8Array(1 << 20);
  return {
    write(view) { parts.push(view.slice ? view.slice() : view); },
    zeros(bytes) { while (bytes > 0) { const k = Math.min(bytes, zero.length); parts.push(k === zero.length ? zero : zero.subarray(0, k)); bytes -= k; } },
    async finish(type) { return new Blob(parts, { type }); },
  };
}

async function clearExports() {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('exports', { recursive: true });
  } catch (_) { /* nothing to clear */ }
}

// Exact (not frame-rounded) TC, in seconds since 00:00:00:00, of recording-clock time t.
function tcSecondsAt(s, t) {
  let sy = s.syncs[0];
  for (const c of s.syncs) if (c.t <= t) sy = c;
  return (sy.frames + s.offsetFrames) / rateOf(s.rate).fps + (t - sy.t);
}

// WAV header with a 'bext' chunk: TimeReference = samples since midnight = the TC of sample 0.
function bwfHeader(s, rate, timeRef, dataBytes, description) {
  const bext = new Uint8Array(602);
  const bv = new DataView(bext.buffer);
  const enc = new TextEncoder();
  const cut = (x, n) => { let b = enc.encode(x); while (b.length > n) { x = x.slice(0, -1); b = enc.encode(x); } return b; };
  bext.set(cut(description || '', 256), 0);
  bext.set(cut('Screening Notes', 32), 256);
  const d = new Date(s.createdAt);
  const p2 = (x) => String(x).padStart(2, '0');
  bext.set(enc.encode(`${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`), 320);
  bext.set(enc.encode(`${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`), 330);
  bv.setUint32(338, timeRef >>> 0, true);
  bv.setUint32(342, Math.floor(timeRef / 4294967296), true);
  bv.setUint16(346, 1, true);
  const head = new Uint8Array(12 + 8 + 602 + 8 + 16 + 8);
  const v = new DataView(head.buffer);
  let o = 0;
  const str = (x) => { for (let i = 0; i < x.length; i++) v.setUint8(o++, x.charCodeAt(i)); };
  const u32 = (x) => { v.setUint32(o, x, true); o += 4; };
  const u16 = (x) => { v.setUint16(o, x, true); o += 2; };
  str('RIFF'); u32(4 + 8 + 602 + 8 + 16 + 8 + dataBytes); str('WAVE');
  str('bext'); u32(602); head.set(bext, o); o += 602;
  str('fmt '); u32(16); u16(1); u16(1); u32(rate); u32(rate * 2); u16(2); u16(16);
  str('data'); u32(dataBytes);
  return head;
}

// One BWF WAV per comment (plus one for the pop), each stamped with its own start TC,
// bundled in an uncompressed ZIP. In Pro Tools: import all clips, then Spot → Original Time Stamp.
async function buildClipsZip(s) {
  const recs = (await all('pcm', sidRange(s.id))).sort((a, b) => a.seg - b.seg);
  const base = baseName(s);
  const files = [];
  for (const p of recs) {
    const seg = p.seg === 0 ? null : s.segments.find((x) => x.id === p.seg);
    if (p.seg !== 0 && !seg) continue;
    let rate, data, start;
    if (p.hi) { rate = p.hiRate; data = p.hi; start = p.hiStart; }
    else { rate = SR16; data = toInt16(p.pcm); start = seg ? seg.start : s.popClip && s.popClip.start; }
    if (start == null || !data.length) continue;
    const tcSec = tcSecondsAt(s, start);
    const tcLabel = formatTC(Math.floor(tcSec * rateOf(s.rate).fps + 1e-6), s.rate).replace(/:/g, '-');
    const n = seg ? sortedSegs(s).indexOf(seg) + 1 : 0;
    const label = seg ? 'C' + String(n).padStart(3, '0') : 'POP';
    const who = s.user && s.user.tag ? s.user.tag + ' ' : '';
    const desc = seg ? `${who}${label} ${(seg.text || '').trim()}` : 'POP';
    const head = bwfHeader(s, rate, Math.round(Math.max(0, tcSec) * rate), data.byteLength, desc);
    const bytes = new Uint8Array(head.length + data.byteLength);
    bytes.set(head, 0);
    bytes.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), head.length);
    files.push({ name: `${base}_${label}_${tcLabel}.wav`, bytes });
  }
  if (!files.length) throw new Error(t('err_no_audio'));
  files.push({ name: base + '.csv', bytes: new Uint8Array(await buildCSV(s).arrayBuffer()) });
  return makeZip(files);
}

const CRC_TABLE = (() => {
  const tb = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; tb[n] = c >>> 0; }
  return tb;
})();
function crc32(u) {
  let c = 0xffffffff;
  for (let i = 0; i < u.length; i++) c = CRC_TABLE[(c ^ u[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Minimal ZIP writer (stored, no compression: WAVs barely compress anyway).
function makeZip(files) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  const d = new Date();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.bytes);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, f.bytes.length, true); lh.setUint32(22, f.bytes.length, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(lh.buffer, name, f.bytes);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true); ch.setUint32(16, crc, true);
    ch.setUint32(20, f.bytes.length, true); ch.setUint32(24, f.bytes.length, true); ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(ch.buffer, name);
    offset += 30 + name.length + f.bytes.length;
  }
  let csize = 0;
  for (const c of central) csize += c.byteLength;
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, csize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

// Broadcast WAV (BWF) for Pro Tools / Resolve / Avid: one file for the whole screening,
// mono 16-bit at the phone's native rate (usually 48 kHz), with the timecode of its first
// sample stored in the file. In Pro Tools: Import, then Spot to the original time stamp.
// It holds the pop (a few seconds around it) and every comment at its exact position.
async function buildWav(s, name) {
  const recs = await all('pcm', sidRange(s.id));
  const useHi = recs.length > 0 && recs.every((p) => p.hi && p.hiRate === recs[0].hiRate);
  const rate = useHi ? recs[0].hiRate : SR16;
  const total = Math.max(1, Math.round(s.duration * rate));
  const items = [];
  for (const p of recs) {
    let at;
    if (useHi) at = Math.round((p.hiStart - s.recStart) * rate);
    else if (p.seg === 0) { if (!s.popClip) continue; at = Math.round((s.popClip.start - s.recStart) * rate); }
    else { const seg = s.segments.find((x) => x.id === p.seg); if (!seg) continue; at = Math.round((seg.start - s.recStart) * rate); }
    items.push({ at, data: useHi ? p.hi : toInt16(p.pcm) });
  }
  items.sort((a, b) => a.at - b.at);

  const timeRef = Math.round(Math.max(0, tcSecondsAt(s, s.recStart)) * rate);
  const head = bwfHeader(s, rate, timeRef, total * 2, 'Screening Notes ' + (s.title || ''));

  await clearExports(); // keep only one exported WAV on the phone at a time
  const sink = await makeSink(name);
  sink.write(head);
  let pos = 0;
  for (const it of items) {
    const at = Math.max(it.at, pos);
    if (at >= total) break;
    const skip = at - it.at;
    const n = Math.min(it.data.length - skip, total - at);
    if (n <= 0) continue;
    sink.zeros((at - pos) * 2);
    sink.write(it.data.subarray(skip, skip + n));
    pos = at + n;
  }
  sink.zeros((total - pos) * 2);
  return sink.finish('audio/wav');
}

async function deliver(files) {
  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isMobile && navigator.canShare) {
    const list = files.map(({ blob, name }) => new File([blob], name, { type: blob.type }));
    if (navigator.canShare({ files: list })) {
      try { await navigator.share({ files: list }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
  }
  for (const { blob, name } of files) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
  }
}

function deliverStatus(t) { $('trStatus').textContent = t; }
async function exportWith(fn) {
  $('sErr').textContent = '';
  try { await fn(); } catch (e) { $('sErr').textContent = t('err_export', { msg: e.message || e }); }
  if ($('trStatus').textContent === t('preparing_wav')) deliverStatus('');
}

/* ---------------- Transcription ---------------- */

const HALLUCINATIONS = /sous-titr|amara\.org|merci d'avoir regardé|merci de votre attention|abonnez-vous|radio-canada|thank(s| you) for watching|subscribe to|subtítulos|gracias por ver|suscríbete|^\W*$|^(\s*\.\s*)+$|^\s*\[.*\]\s*$|^\s*\(.*\)\s*$|♪/i;

function cleanText(t) {
  const x = (t || '').replace(/\s+/g, ' ').trim();
  return HALLUCINATIONS.test(x) ? '' : x;
}

const WHISPER_LANG = { fr: 'french', en: 'english', es: 'spanish' };
function commentLang() { return ls('commentLang', '') || getLang(); }

let worker = null;
let workerModel = null;
const pendingJobs = new Map();
function getWorker() {
  if (!worker) {
    worker = new Worker('whisper-worker.js', { type: 'module' });
    worker.onmessage = (ev) => {
      const m = ev.data;
      if (m.type === 'download') {
        const pct = m.total ? Math.round((m.loaded / m.total) * 100) : Math.round(m.progress || 0);
        $('trStatus').textContent = t('model_download', { pct });
        bar(m.total ? m.loaded / m.total : (m.progress || 0) / 100);
      } else if (m.type === 'ready') {
        $('trStatus').textContent = t('model_ready');
      } else if (m.type === 'result' || m.type === 'error') {
        const job = pendingJobs.get(m.id);
        if (!job) { if (m.type === 'error') $('sErr').textContent = m.message; return; }
        pendingJobs.delete(m.id);
        m.type === 'result' ? job.resolve(m.text) : job.reject(new Error(m.message));
      }
    };
    worker.onerror = (e) => { $('sErr').textContent = t('err_engine', { msg: e.message || t('unknown') }); };
  }
  return worker;
}
let jobId = 0;
function localTranscribe(model, audio) {
  const w = getWorker();
  const id = ++jobId;
  return new Promise((resolve, reject) => {
    pendingJobs.set(id, { resolve, reject });
    w.postMessage({ type: 'transcribe', id, model, audio, language: WHISPER_LANG[commentLang()] });
  });
}

function wavFromPcm(pcm) {
  const n = pcm.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SR16, true); v.setUint32(28, SR16 * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { const x = Math.max(-1, Math.min(1, pcm[i])); v.setInt16(44 + i * 2, x < 0 ? x * 32768 : x * 32767, true); }
  return new Blob([buf], { type: 'audio/wav' });
}

async function openaiTranscribe(key, pcm) {
  const fd = new FormData();
  fd.append('file', wavFromPcm(pcm), 'comment.wav');
  fd.append('model', 'gpt-4o-transcribe');
  fd.append('language', commentLang());
  fd.append('response_format', 'json');
  const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: fd,
  });
  if (!res.ok) {
    let msg = res.status + '';
    try { const j = await res.json(); msg = (j.error && j.error.message) || msg; } catch (_) { /* ignore */ }
    throw new Error(res.status === 401 ? t('err_key') : msg);
  }
  const j = await res.json();
  return j.text || '';
}

function bar(p) {
  $('trProgress').hidden = false;
  $('trProgress').firstChild.style.width = Math.round(Math.max(0, Math.min(1, p)) * 100) + '%';
}

let transcribing = false;
async function transcribe() {
  if (transcribing || !cur) return;
  const s = cur;
  const engine = ls('engine', 'local-small');
  const key = ls('apiKey', '');
  $('sErr').textContent = '';
  if (engine === 'openai' && !key) {
    $('sErr').textContent = t('need_key');
    return;
  }
  let todo = s.segments.filter((x) => x.status === 'new' || x.status === 'error');
  if (todo.length === 0) {
    if (!confirm(t('confirm_retranscribe'))) return;
    todo = s.segments.filter((x) => !isText(x));
  }
  transcribing = true;
  $('trBtn').disabled = true;
  bar(0);
  const model = engine === 'local-base' ? 'onnx-community/whisper-base' : 'onnx-community/whisper-small';
  if (engine !== 'openai') $('trStatus').textContent = t('loading_model');
  let done = 0, failed = 0;
  try {
    for (const seg of todo) {
      const r = await get('pcm', [s.id, seg.id]);
      if (!r || r.pcm.length < SR16 * 0.25 || (seg.rms ?? 1) < 0.0015) {
        seg.text = ''; seg.status = 'empty';
      } else {
        $('trStatus').textContent = t('transcribing', { i: done + 1, n: todo.length });
        try {
          const audio = normalize(r.pcm);
          const text = engine === 'openai' ? await openaiTranscribe(key, audio) : await localTranscribe(model, audio);
          seg.text = cleanText(text);
          seg.status = seg.text ? 'done' : 'empty';
        } catch (e) {
          seg.status = 'error';
          failed++;
          $('sErr').textContent = t('err_generic', { msg: e.message || e });
          if (engine === 'openai' && e.message === t('err_key')) break;
        }
      }
      done++;
      bar(done / todo.length);
      await put('sessions', s);
      renderSession();
    }
    $('trStatus').textContent = failed ? t('tr_partial', { ok: done - failed, failed }) : t('tr_done');
  } finally {
    transcribing = false;
    $('trBtn').disabled = false;
    renderSession();
  }
}

/* ---------------- Wiring ---------------- */

function initSession() {
  $('back').onclick = async () => { cur = null; show('setup'); await renderSessions(); };
  $('trBtn').onclick = () => transcribe();
  $('dlClips').onclick = () => exportWith(async () => { deliverStatus(t('preparing_wav')); await deliver([{ blob: await buildClipsZip(cur), name: baseName(cur) + '_clips.zip' }]); });
  $('dlMarkers').onclick = () => exportWith(async () => deliver([{ blob: buildMarkers(cur), name: baseName(cur) + '_markers.txt' }]));
  $('dlCsv').onclick = () => exportWith(async () => deliver([{ blob: buildCSV(cur), name: baseName(cur) + '.csv' }]));
  $('dlAudio').onclick = () => exportWith(async () => deliver([{ blob: await buildAudio(cur), name: baseName(cur) + '.' + cur.ext }]));
  $('dlWav').onclick = () => exportWith(async () => { const name = baseName(cur) + '_TC.wav'; deliverStatus(t('preparing_wav')); await deliver([{ blob: await buildWav(cur, name), name }]); });
  $('dlJson').onclick = () => exportWith(async () => {
    const s = cur;
    const out = {
      title: s.title, createdAt: s.createdAt, rate: s.rate, popTC: s.popTC, offsetFrames: s.offsetFrames,
      duration: s.duration, syncs: s.syncs.map((x) => ({ audioSeconds: x.t - s.recStart, tc: formatTC(x.frames, s.rate), auto: x.auto })),
      comments: sortedSegs(s).map((seg, i) => ({ n: i + 1, type: isText(seg) ? 'text' : 'voice', tc: segTC(s, seg), tcOut: segTC(s, seg, 'end'), audioStart: seg.start - s.recStart, audioEnd: seg.end - s.recStart, text: seg.text })),
    };
    await deliver([{ blob: new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }), name: baseName(s) + '.json' }]);
  });
  $('shareAll').onclick = () => exportWith(async () => {
    const name = baseName(cur) + '_TC.wav';
    deliverStatus(t('preparing_wav'));
    await deliver([{ blob: await buildWav(cur, name), name }, { blob: buildCSV(cur), name: baseName(cur) + '.csv' }]);
  });
  const shift = async (d) => { cur.offsetFrames += d; await put('sessions', cur); renderSession(); };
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

initSettings();
initUser();
initLive();
initSession();
$('recBtn').onclick = () => startRecording();
renderSessions();
clearExports();
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});

// Test hook (used by the automated browser test only).
window.__sn = { get rec() { return rec; }, get cur() { return cur; }, buildCSV, buildWav, buildClipsZip, buildAudio, openSession, stopRecording };
