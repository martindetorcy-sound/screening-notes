// Offline cache for the app shell. Bump VERSION on every release.
const VERSION = 'sn-v16';
const SHELL = [
  './', 'index.html', 'app.js', 'tc.js', 'worklet.js', 'whisper-worker.js',
  'wav-writer.js', 'i18n.js', 'manifest.webmanifest', 'keepawake.mp4',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('sn-') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  // App files: network first (so updates arrive), cache as fallback (offline in the cinema).
  if (url.origin === self.location.origin) {
    e.respondWith(
      fetch(e.request, { cache: 'no-cache' })
        .then((res) => {
          if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
          return res;
        })
        .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))),
    );
    return;
  }
  // Speech-model runtime from the CDN: cache first (models themselves are cached by transformers.js).
  if (url.hostname === 'cdn.jsdelivr.net') {
    e.respondWith(
      caches.open('sn-runtime').then((c) => c.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
        if (res.ok) c.put(e.request, res.clone());
        return res;
      }))),
    );
  }
});
