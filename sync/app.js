const $ = (id) => document.getElementById(id);
const CAL_URL = new URL('calibration.mp4', location.href).href;
const SOUND_MS_PER_M = 1000 / 343;

function lsGet(k, d) { try { const v = localStorage.getItem('sc-' + k); return v == null ? d : JSON.parse(v); } catch { return d; } }
function lsSet(k, v) { try { localStorage.setItem('sc-' + k, JSON.stringify(v)); } catch {} }
const fmt = (x, n = 0) => (Math.round(x * 10 ** n) / 10 ** n).toLocaleString(getLang(), { minimumFractionDigits: n, maximumFractionDigits: n });
const signed = (x, n = 0) => (x > 0 ? '+' : '') + fmt(x, n);
const fpsKey = (f) => String(Math.round(f));

// Calibrations are kept per camera frame rate: {"30": {ms, spread, n, date}}.
function calibs() { return lsGet('calib', {}); }
function pickCalib(cameraFps) {
  const all = calibs(), keys = Object.keys(all);
  if (!keys.length) return null;
  const k = fpsKey(cameraFps);
  if (all[k]) return { ...all[k], fps: k, exact: true };
  const near = keys.sort((a, b) => Math.abs(a - cameraFps) - Math.abs(b - cameraFps))[0];
  return { ...all[near], fps: near, exact: false };
}

function renderCalib() {
  const all = calibs(), keys = Object.keys(all);
  const box = $('calibBox');
  if (!keys.length) { $('calibText').textContent = t('calib_none'); box.classList.remove('ok'); $('resetCal').classList.add('hidden'); return; }
  $('calibText').innerHTML = keys.map((k) => t('calib_ok', { ms: signed(all[k].ms, 1), fps: k, date: new Date(all[k].date).toLocaleDateString(getLang()) })).join('<br>');
  box.classList.add('ok'); $('resetCal').classList.remove('hidden');
}

function applyLang() {
  for (const el of document.querySelectorAll('[data-t]')) el.textContent = t(el.dataset.t);
  for (const b of $('langSeg').querySelectorAll('button')) b.classList.toggle('sel', b.dataset.lang === getLang());
  renderCalib();
  if (lastMeasure) showMeasure(lastMeasure);
}

function progress(p) {
  $('prog').style.display = p == null ? 'none' : 'block';
  $('prog').firstElementChild.style.width = Math.round((p || 0) * 100) + '%';
  $('progText').textContent = p == null ? '' : t('analysing', { p: Math.round(p * 100) });
}

async function run(file) {
  progress(0);
  try { return await SyncAnalyze.analyzeVideo(file, (p) => progress(p)); }
  finally { progress(null); }
}
function errText(e) { const k = 'err_' + (e && e.message); return t(k) === k ? String(e && e.message || e) : t(k); }

let lastMeasure = null;
function showMeasure(r) {
  const fps = parseFloat($('fps').value);
  const frame = 1000 / fps;
  const cal = pickCalib(r.cameraFps);
  const dist = Math.max(0, parseFloat(String($('dist').value).replace(',', '.')) || 0) * SOUND_MS_PER_M;
  const c = r.ms - (cal ? cal.ms : 0) - dist;
  const a = Math.abs(c);
  const cls = a < frame / 2 ? 'ok' : a < frame ? 'warn' : 'bad';
  const word = { ok: 'in_sync', warn: 'borderline', bad: 'out_sync' }[cls];
  const line = Math.round(a) === 0 ? t('exact') : t(c > 0 ? 'late' : 'early', { ms: fmt(a), fr: fmt(a / frame, 2) });
  const el = $('result');
  el.classList.remove('hidden');
  el.innerHTML = `<div class="verdict ${cls}">${t(word)}</div><div class="line">${line}</div>`
    + `<p class="hint">${t('details', { raw: signed(r.ms, 1), cal: cal ? signed(-cal.ms, 1) : '0', dist: dist ? signed(-dist, 1) : '0', fps: fmt(r.cameraFps, 1) })}</p>`
    + (r.offsets.length > 1 ? `<p class="hint">${t('pops', { n: r.offsets.length, sp: fmt(r.spread, 1) })}</p>` : '')
    + (!cal ? `<p class="warn">${t('no_calib_warn')}</p>` : !cal.exact ? `<p class="warn">${t('fps_warn', { cf: cal.fps, vf: fpsKey(r.cameraFps) })}</p>` : '')
    + `<canvas class="chart" id="chart"></canvas><p class="hint">${t('chart_hint')}</p>`;
  drawChart($('chart'), r);
}

// Light and sound around the first pop, so the result can be checked by eye.
function drawChart(cv, r) {
  const p = r.pairs[0];
  const t0 = Math.min(p.v, p.a) - 0.12, t1 = Math.max(p.v, p.a) + 0.2;
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth * dpr, H = cv.clientHeight * dpr;
  cv.width = W; cv.height = H;
  const g = cv.getContext('2d');
  const X = (tt) => ((tt - t0) / (t1 - t0)) * W, Y = (v) => H - 8 * dpr - Math.max(0, Math.min(1, v)) * (H - 16 * dpr);
  const A = r.audio, top = A.top || 1;
  g.strokeStyle = '#d23b2f'; g.lineWidth = 1.5 * dpr; g.beginPath();
  for (let b = Math.max(0, Math.floor(t0 * 1000)); b < Math.min(A.env.length, t1 * 1000); b++) {
    const x = X((b * A.B) / A.rate), y = Y(A.env[b] / top);
    b === Math.max(0, Math.floor(t0 * 1000)) ? g.moveTo(x, y) : g.lineTo(x, y);
  }
  g.stroke();
  g.strokeStyle = '#e8e8e8'; g.lineWidth = 2 * dpr; g.beginPath();
  let started = false;
  for (const [tt, v] of r.videoCurve) {
    if (tt < t0 - 0.05 || tt > t1 + 0.05) continue;
    const x = X(tt), y = Y(v);
    if (!started) { g.moveTo(x, y); started = true; } else g.lineTo(x, y);
  }
  g.stroke();
  g.setLineDash([4 * dpr, 4 * dpr]); g.lineWidth = 1.5 * dpr;
  for (const [tt, col] of [[p.v, '#e8e8e8'], [p.a, '#d23b2f']]) { g.strokeStyle = col; g.beginPath(); g.moveTo(X(tt), 0); g.lineTo(X(tt), H); g.stroke(); }
}

async function onMeasure(input) {
  const file = input.files[0]; input.value = '';
  if (!file) return;
  $('result').classList.add('hidden');
  try { lastMeasure = await run(file); showMeasure(lastMeasure); }
  catch (e) { lastMeasure = null; $('result').classList.remove('hidden'); $('result').innerHTML = `<p class="err">${errText(e)}</p>`; }
}

async function onCalib(input) {
  const file = input.files[0]; input.value = '';
  if (!file) return;
  const box = $('calResult');
  box.classList.add('hidden');
  try {
    const r = await run(file);
    const camFps = fpsKey(r.cameraFps);
    const maxSpread = Math.max(40, 2500 / r.cameraFps);
    let html = `<p>${t('calib_result', { ms: signed(r.ms, 1), n: r.offsets.length, sp: fmt(r.spread, 1), fps: fmt(r.cameraFps, 1) })}</p>`;
    if (r.offsets.length < 4) html += `<p class="err">${t('calib_few', { n: r.offsets.length })}</p>`;
    else if (r.spread > maxSpread) html += `<p class="err">${t('calib_bad', { sp: fmt(r.spread) })}</p>`;
    else {
      const all = calibs(); all[camFps] = { ms: r.ms, spread: r.spread, n: r.offsets.length, date: Date.now() }; lsSet('calib', all);
      html += `<p style="color:var(--ok)">${t('calib_saved', { fps: camFps })}</p>`;
      renderCalib();
      if (lastMeasure) showMeasure(lastMeasure);
    }
    box.innerHTML = html;
  } catch (e) { box.innerHTML = `<p class="err">${errText(e)}</p>`; }
  box.classList.remove('hidden');
}

function init() {
  // Same language and project fps as Screening Notes (same app, same storage).
  const notes = (k) => { try { return localStorage.getItem('sn.' + k); } catch { return null; } };
  setLang(notes('lang') || lsGet('lang', guessLang()));
  for (const b of $('langSeg').querySelectorAll('button')) b.onclick = () => {
    setLang(b.dataset.lang); lsSet('lang', b.dataset.lang);
    try { localStorage.setItem('sn.lang', b.dataset.lang); } catch {}
    applyLang();
  };
  const fpsOk = (v) => [...$('fps').options].some((o) => o.value === v);
  const notesRate = notes('rate');
  $('fps').value = lsGet('fps', fpsOk(notesRate) ? notesRate : '24');
  $('dist').value = lsGet('dist', 0);
  $('fps').onchange = () => { lsSet('fps', $('fps').value); if (lastMeasure) showMeasure(lastMeasure); };
  $('dist').oninput = () => { lsSet('dist', $('dist').value); if (lastMeasure) showMeasure(lastMeasure); };
  $('calibUrl').textContent = CAL_URL;
  $('copyBtn').onclick = async () => {
    try { await navigator.clipboard.writeText(CAL_URL); } catch {}
    $('copyBtn').textContent = t('copied'); setTimeout(() => { $('copyBtn').textContent = t('copy_link'); }, 1500);
  };
  $('filmPop').onchange = $('choosePop').onchange = (e) => onMeasure(e.target);
  $('filmCal').onchange = $('chooseCal').onchange = (e) => onCalib(e.target);
  $('resetCal').onclick = () => { if (confirm(t('calib_reset_q'))) { lsSet('calib', {}); renderCalib(); if (lastMeasure) showMeasure(lastMeasure); } };
  applyLang();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
init();
