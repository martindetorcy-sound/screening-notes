// Offline cache for the app shell. Bump VERSION on every release.
const VERSION = 'sn-v34';
const SHELL = [
  './', 'index.html', 'app.js', 'tc.js', 'i18n.js', 'clean.js', 'manifest.webmanifest', 'keepawake.mp4',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

// Old app versions, plus the speech-recognition runtime and models of the earlier voice version.
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => (k.startsWith('sn-') && k !== VERSION && k !== 'sn-ocr-1') || k === 'transformers-cache').map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Other apps of the site (tournage/, sync/…) have their own service worker: never answer for them,
  // above all not with this app's page when the network is down.
  const rel = url.pathname.slice(new URL(self.registration.scope).pathname.length);
  if (/^(tournage|sync|markers|manuel|mac)\//.test(rel)) return;
  // Photo-sync text reader: big files that never change, kept apart (survives app updates).
  if (url.pathname.includes('/ocr/')) {
    e.respondWith(caches.open('sn-ocr-1').then((c) => c.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request).then((res) => {
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }))));
    return;
  }
  // App files: network first (so updates arrive), cache as fallback (offline in the cinema).
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))),
  );
});
