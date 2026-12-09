/* PSII Web service worker: keeps the app on the device so it starts offline, like an
 * installed app. Each build has its own cache (the version is filled in by web/Makefile);
 * a new build is fetched in the background and used from the next start. */
const CACHE = 'psii-web-5d6bafe-202612091637';
const FILES = ['./', 'index.html', 'app.css', 'app.js', 'audio-worklet.js', 'psii.js', 'psii.wasm',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('psii-web-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(hit => hit || fetch(e.request)));
});
