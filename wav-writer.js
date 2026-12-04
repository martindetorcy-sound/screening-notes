// Writes a large WAV straight to the phone's storage (Origin Private File System),
// so a 2-hour file never has to fit in memory.
let handle = null;
let pos = 0;
let queue = Promise.resolve();
const ZERO = new Uint8Array(1 << 20);

async function run(m) {
  if (m.type === 'open') {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('exports', { create: true });
    const fh = await dir.getFileHandle(m.name, { create: true });
    handle = await fh.createSyncAccessHandle();
    handle.truncate(0);
    pos = 0;
    self.postMessage({ type: 'opened' });
  } else if (m.type === 'write') {
    const u = new Uint8Array(m.buf);
    handle.write(u, { at: pos });
    pos += u.length;
  } else if (m.type === 'zeros') {
    let n = m.bytes;
    while (n > 0) {
      const k = Math.min(n, ZERO.length);
      handle.write(k === ZERO.length ? ZERO : ZERO.subarray(0, k), { at: pos });
      pos += k;
      n -= k;
    }
  } else if (m.type === 'close') {
    handle.flush();
    handle.close();
    handle = null;
    self.postMessage({ type: 'closed', size: pos });
  }
}

self.onmessage = (e) => {
  const m = e.data;
  queue = queue.then(() => run(m)).catch((err) => {
    try { if (handle) handle.close(); } catch (_) { /* ignore */ }
    handle = null;
    self.postMessage({ type: 'error', message: String((err && err.message) || err) });
  });
};
