// Timecode helpers.
// A "rate" key describes how frames are labelled (nominal), how fast they run (real fps), and
// whether labels skip numbers (drop-frame: 29.97 DF and 59.94 DF, as Pro Tools sends them by MTC).

export const RATES = {
  '23.976': { nominal: 24, fps: 24000 / 1001, label: '23,976' },
  '24': { nominal: 24, fps: 24, label: '24' },
  '25': { nominal: 25, fps: 25, label: '25' },
  '29.97': { nominal: 30, fps: 30000 / 1001, label: '29,97 NDF' },
  '29.97df': { nominal: 30, fps: 30000 / 1001, label: '29,97 DF', drop: 2 },
  '30': { nominal: 30, fps: 30, label: '30' },
  '48': { nominal: 48, fps: 48, label: '48' },
  '50': { nominal: 50, fps: 50, label: '50' },
  '59.94': { nominal: 60, fps: 60000 / 1001, label: '59,94 NDF' },
  '59.94df': { nominal: 60, fps: 60000 / 1001, label: '59,94 DF', drop: 4 },
  '60': { nominal: 60, fps: 60, label: '60' },
};

const DAY_SECONDS = 24 * 3600;

export function rateOf(key) {
  return RATES[key] || RATES['24'];
}

// "00:59:58:00", "00 59 58 00", "005958 00", "00595800" -> frame count, or null when invalid.
export function parseTC(text, rateKey) {
  const { nominal, drop } = rateOf(rateKey);
  const digits = String(text || '').replace(/[^0-9]/g, '');
  if (digits.length === 0 || digits.length > 8) return null;
  const d = digits.padStart(8, '0');
  const h = +d.slice(0, 2), m = +d.slice(2, 4), s = +d.slice(4, 6), f = +d.slice(6, 8);
  if (h > 23 || m > 59 || s > 59 || f >= nominal) return null;
  const n = ((h * 60 + m) * 60 + s) * nominal + f;
  if (!drop) return n;
  // Drop-frame: labels 00 and 01 (00-03 at 59.94) are skipped each minute, except every tenth.
  const minutes = h * 60 + m;
  return n - drop * (minutes - Math.floor(minutes / 10));
}

export function formatTC(frames, rateKey) {
  const { nominal, drop } = rateOf(rateKey);
  const perDay = drop ? 144 * (nominal * 600 - drop * 9) : DAY_SECONDS * nominal; // 144 blocks of 10 min
  let n = Math.floor(frames) % perDay;
  if (n < 0) n += perDay;
  if (drop) {
    const per10 = nominal * 600 - drop * 9, per1 = nominal * 60 - drop;
    const d = Math.floor(n / per10), r = n % per10;
    n += drop * 9 * d + (r > drop ? drop * Math.floor((r - drop) / per1) : 0);
  }
  const f = n % nominal;
  const totalSec = (n - f) / nominal;
  const s = totalSec % 60;
  const m = Math.floor(totalSec / 60) % 60;
  const h = Math.floor(totalSec / 3600);
  return [h, m, s, f].map((v) => String(v).padStart(2, '0')).join(':');
}

// Frames elapsed after `seconds` of real time (floor, with a tiny epsilon against float noise).
export function secondsToFrames(seconds, rateKey) {
  const { fps } = rateOf(rateKey);
  return Math.floor(seconds * fps + 1e-6);
}

export function framesToSeconds(frames, rateKey) {
  return frames / rateOf(rateKey).fps;
}

// syncs: [{ t, frames, stop? }] sorted by t (t in recording clock seconds).
// The TC at time t follows the latest sync point at or before t (or the first one).
// A point with stop: true holds its TC (the host's player was stopped) until the next point.
export function tcFramesAt(t, syncs, rateKey, offsetFrames = 0) {
  if (!syncs || syncs.length === 0) return null;
  let s = syncs[0];
  for (const c of syncs) if (c.t <= t) s = c;
  if (s.stop) return s.frames + offsetFrames;
  return s.frames + secondsToFrames(t - s.t, rateKey) + offsetFrames;
}

export function formatClock(seconds, decimals = 1) {
  const neg = seconds < 0;
  let x = Math.abs(seconds);
  const h = Math.floor(x / 3600);
  x -= h * 3600;
  const m = Math.floor(x / 60);
  x -= m * 60;
  const s = x.toFixed(decimals).padStart(decimals ? 3 + decimals : 2, '0');
  return (neg ? '-' : '') + `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${s}`;
}
