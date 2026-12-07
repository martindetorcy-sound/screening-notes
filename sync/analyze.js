// Measures the audio/video offset of a filmed sync pop (flash + beep).
// Picture: the brightness of every frame, read while the video plays (each frame's own time stamp).
// Sound: the file's audio track, decoded whole, onset found to the sample.
// Result: one offset per pop, in ms; positive = sound late.

const GRID_W = 32, GRID_H = 18;

function once(el, ev) { return new Promise((res, rej) => { el.addEventListener(ev, res, { once: true }); el.addEventListener('error', () => rej(new Error('video')), { once: true }); }); }

// Brightness of each frame, on a 32×18 grid.
async function readFrames(file, onProgress) {
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
  v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
  v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none';
  document.body.appendChild(v);
  const cv = document.createElement('canvas'); cv.width = GRID_W; cv.height = GRID_H;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const frames = [];
  const grab = (t) => {
    ctx.drawImage(v, 0, 0, GRID_W, GRID_H);
    const d = ctx.getImageData(0, 0, GRID_W, GRID_H).data;
    const cells = new Float32Array(GRID_W * GRID_H);
    for (let i = 0; i < cells.length; i++) cells[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2];
    frames.push({ t, cells });
  };
  try {
    await once(v, 'loadedmetadata');
    const dur = v.duration;
    if ('requestVideoFrameCallback' in v) {
      await new Promise((resolve, reject) => {
        let last = -1;
        const cb = (now, meta) => {
          if (meta.mediaTime !== last) { last = meta.mediaTime; grab(meta.mediaTime); }
          if (onProgress && dur) onProgress(Math.min(1, meta.mediaTime / dur));
          if (!v.ended) v.requestVideoFrameCallback(cb);
        };
        v.requestVideoFrameCallback(cb);
        v.addEventListener('ended', () => setTimeout(resolve, 150), { once: true });
        v.playbackRate = 0.5; // slow enough that no frame is skipped
        v.play().catch(reject);
      });
    } else {
      // Old browsers: step through the video by seeking.
      for (let t = 0; t < dur; t += 1 / 60) {
        v.currentTime = t; await once(v, 'seeked'); grab(t);
        if (onProgress) onProgress(t / dur);
      }
    }
  } finally {
    v.pause(); v.remove(); URL.revokeObjectURL(url);
  }
  return frames;
}

async function readAudio(file) {
  const buf = await file.arrayBuffer();
  const ctx = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 1, 48000);
  const ab = await new Promise((res, rej) => {
    const p = ctx.decodeAudioData(buf, res, rej);
    if (p && p.then) p.then(res, rej);
  });
  const n = ab.length, out = new Float32Array(n);
  for (let c = 0; c < ab.numberOfChannels; c++) {
    const ch = ab.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += ch[i] / ab.numberOfChannels;
  }
  return { data: out, rate: ab.sampleRate };
}

function median(a) { const s = Array.from(a).sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; }

// Flash start times. Only the grid cells that light up are used, so framing doesn't matter.
function videoEvents(frames) {
  const n = frames.length;
  if (n < 4) return { events: [], fps: 0, curve: [] };
  // Mean frame length (time stamps can be rounded to the ms, the mean is exact enough).
  const d = (frames[n - 1].t - frames[0].t) / (n - 1);
  const nc = GRID_W * GRID_H, base = new Float32Array(nc), rise = new Float32Array(nc);
  for (let c = 0; c < nc; c++) {
    const col = frames.map((f) => f.cells[c]);
    base[c] = median(col); rise[c] = Math.max(...col) - base[c];
  }
  const maxRise = Math.max(...rise);
  if (maxRise < 20) return { events: [], fps: 1 / d, curve: [] };
  const sel = []; for (let c = 0; c < nc; c++) if (rise[c] >= 0.5 * maxRise) sel.push(c);
  const s = frames.map((f) => { let a = 0; for (const c of sel) a += f.cells[c] - base[c]; return a / sel.length; });
  const top = Math.max(...s), thr = 0.5 * top, low = 0.04 * top;
  // A flash = frames above half the top brightness, widened to the faint frames on each side.
  // Each frame's brightness = how much of its exposure saw the flash, so the light-weighted mean
  // time is the middle of the flash, even when the flash is shorter than two frames.
  const events = [];
  let i = 0;
  while (i < n) {
    if (s[i] <= thr) { i++; continue; }
    let a = i, b = i;
    while (a > 0 && s[a - 1] > low) a--;
    while (b < n - 1 && s[b + 1] > low) b++;
    let w = 0, wt = 0;
    for (let k = a; k <= b; k++) { const x = Math.max(0, s[k]); w += x; wt += x * (frames[k].t + d / 2); }
    const center = wt / w;
    if (!events.length || center - events[events.length - 1].center > 0.25) events.push({ center, level: top });
    i = b + 1;
  }
  const curve = frames.map((fr, x) => [fr.t, s[x] / top]);
  return { events, fps: 1 / d, curve };
}

// Beep start times, to the sample.
function audioEvents({ data, rate }) {
  const B = Math.max(1, Math.round(rate / 1000)); // 1 ms blocks
  const nb = Math.floor(data.length / B), env = new Float32Array(nb);
  for (let b = 0; b < nb; b++) { let m = 0; for (let i = b * B; i < (b + 1) * B; i++) { const a = Math.abs(data[i]); if (a > m) m = a; } env[b] = m; }
  const sorted = Array.from(env).sort((x, y) => x - y);
  const floor = sorted[Math.floor(nb * 0.3)] || 0, top = sorted[nb - 1] || 0;
  if (top <= floor * 4 || top < 0.01) return { events: [], env, B, floor, top };
  const thr = floor + 0.35 * (top - floor);
  const events = [];
  let b = 0;
  while (b < nb) {
    if (env[b] <= thr) { b++; continue; }
    // Peak of this burst (bursts closer than 150 ms are one burst).
    let e = b, peak = 0, quiet = 0;
    while (e < nb && quiet < 150) { if (env[e] > thr) quiet = 0; else quiet++; peak = Math.max(peak, env[e]); e++; }
    const lo = floor + 0.12 * (peak - floor);
    let s0 = b; while (s0 > 0 && env[s0 - 1] > lo) s0--;
    let idx = s0 * B; const end = (s0 + 2) * B;
    while (idx < end && idx < data.length && Math.abs(data[idx]) <= lo) idx++;
    const t = idx / rate;
    // Beep length: up to the last moment it is still above half its peak.
    let last = s0; for (let k = s0; k < e; k++) if (env[k] > floor + 0.5 * (peak - floor)) last = k;
    const len = Math.max(0.001, (last + 1) * B / rate - t);
    if (!events.length || t - events[events.length - 1].t > 0.25) events.push({ t, len, level: peak });
    b = e;
  }
  return { events, env, B, floor, top, rate };
}

// Pairs each flash with the nearest beep (within 1 s); a single pop pairs its two whatever the distance.
function pairEvents(ve, ae) {
  if (!ve.length || !ae.length) return [];
  // Flash and beep of a sync pop last the same time, so their middles are compared.
  const pair = (v, a) => ({ v: v.center - a.len / 2, a: a.t });
  if (ve.length === 1 && ae.length === 1) return [pair(ve[0], ae[0])];
  const pairs = [];
  for (const v of ve) {
    let best = null;
    const mid = (a) => Math.abs(a.t + a.len / 2 - v.center);
    for (const a of ae) if (mid(a) < 1 && (!best || mid(a) < mid(best))) best = a;
    if (best) pairs.push(pair(v, best));
  }
  return pairs;
}

async function analyzeVideo(file, onProgress) {
  let audio;
  try { audio = await readAudio(file); } catch (e) { throw new Error('noaudio'); }
  let frames;
  try { frames = await readFrames(file, onProgress); } catch (e) { throw new Error('novideo'); }
  const V = videoEvents(frames), A = audioEvents(audio);
  if (!V.events.length) throw new Error('noflash');
  if (!A.events.length) throw new Error('nobeep');
  const pairs = pairEvents(V.events, A.events);
  if (!pairs.length) throw new Error('nopair');
  const offs = pairs.map((p) => (p.a - p.v) * 1000);
  const med = median(offs);
  const spread = offs.length > 1 ? Math.max(...offs) - Math.min(...offs) : 0;
  return { offsets: offs, ms: med, spread, pairs, cameraFps: V.fps, videoCurve: V.curve, audio: A, frames: frames.length };
}

if (typeof window !== 'undefined') window.SyncAnalyze = { analyzeVideo, videoEvents, audioEvents, pairEvents, readFrames, readAudio };
