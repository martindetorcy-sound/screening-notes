// Joins a screening session held by a host (the Mac app "Screening Host") on the local wifi.
//
// The phone opens the page the host serves (http://<mac>:8765/, from the QR code on the Mac).
// The host does not stream the TC frame by frame: it sends the player's state (TC label, rate,
// playing or stopped) with the time of its own clock at that moment. The phone measures the gap
// between its clock and the host's (a few ping/pong round trips, keeping the fastest ones), then
// runs the TC itself. Wifi hiccups only delay a message; they do not shift the TC.
//
// Messages (JSON over WebSocket; full list in macapp/PROTOCOL.md):
//   phone → host  {t:'hello', name, code, app}   {t:'ping', id, c}   {t:'status', rtt, off}
//   host → phone  {t:'welcome', name}   {t:'pong', id, c, h}   {t:'state', tc, rate, play, h, src}

const PING_FAST = 120; // ms between the first pings
const PING_SLOW = 2000;
const KEEP = 20; // samples kept; the offset comes from the one with the shortest round trip

export async function findHost() {
  // Only a page served by the host itself (plain http on the wifi) can reach it: an https page
  // may not open an unencrypted connection to a local address.
  if (location.protocol !== 'http:') return null;
  try {
    const r = await fetch('host.json', { cache: 'no-store' });
    if (!r.ok) return null;
    const info = await r.json();
    return info && info.ws ? info : null;
  } catch (_) {
    return null;
  }
}

export class Seance {
  constructor(info, who) {
    this.info = info;
    this.who = who; // { name, tag }
    this.ws = null;
    this.samples = [];
    this.offset = null; // host clock minus phone clock, ms
    this.rtt = null;
    this.state = null; // last state message
    this.connected = false;
    this.onstate = () => {};
    this.onchange = () => {};
    this.pingId = 0;
    this.pings = 0;
    this.timer = 0;
    this.retry = 0;
  }

  url() {
    const port = this.info.ws;
    return `ws://${location.hostname}:${port}/`;
  }

  connect() {
    clearTimeout(this.retry);
    let ws;
    try { ws = new WebSocket(this.url()); } catch (_) { this.retry = setTimeout(() => this.connect(), 2000); return; }
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      this.pings = 0;
      this.send({ t: 'hello', name: this.who.name, code: this.who.tag, app: 'screening-notes' });
      this.ping();
      this.onchange();
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch (_) { return; }
      this.receive(m, Date.now());
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.connected = false;
      clearTimeout(this.timer);
      this.onchange();
      this.retry = setTimeout(() => this.connect(), 2000);
    };
    ws.onerror = () => { try { ws.close(); } catch (_) { /* ignore */ } };
  }

  send(m) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(m));
  }

  ping() {
    clearTimeout(this.timer);
    if (!this.connected) return;
    this.send({ t: 'ping', id: ++this.pingId, c: Date.now() });
    this.pings++;
    this.timer = setTimeout(() => this.ping(), this.pings < 10 ? PING_FAST : PING_SLOW);
  }

  receive(m, now) {
    if (m.t === 'pong' && typeof m.c === 'number' && typeof m.h === 'number') {
      const rtt = now - m.c;
      if (rtt < 0 || rtt > 5000) return;
      // The host read its clock about halfway through the round trip.
      this.samples.push({ rtt, off: m.h - (m.c + now) / 2, at: now });
      if (this.samples.length > KEEP) this.samples.shift();
      const best = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
      const first = this.offset === null;
      this.offset = best.off;
      this.rtt = best.rtt;
      if (this.pings % 5 === 0) this.send({ t: 'status', rtt: Math.round(this.rtt), off: Math.round(this.offset) });
      if (first && this.state) this.onstate(this.state);
      this.onchange();
    } else if (m.t === 'state') {
      this.state = m;
      if (this.offset !== null) this.onstate(m);
      this.onchange();
    } else if (m.t === 'welcome') {
      if (m.name) this.info.name = m.name;
      this.onchange();
    }
  }

  // Host clock (ms) → phone clock (seconds, same clock as the app's nowS()).
  toLocal(h) { return (h - this.offset) / 1000; }

  get ready() { return this.offset !== null && !!this.state; }
}
