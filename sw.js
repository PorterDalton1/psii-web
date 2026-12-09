/* PSII Web service worker: keeps the app on the device so it starts offline, like an
 * installed app. Each build has its own cache and its own ?rev= on every file the page
 * loads (the version is filled in by web/Makefile, here and in index.html, app.js and the
 * manifest), so no browser or server cache can hand a new build an old file. The page
 * itself comes from the network when it answers in time, so a new build starts at once;
 * offline, or on a slow connection, from the cache. */
const REV = '549c9a8-202612091654';
const CACHE = `psii-web-${REV}`;
const FILES = ['./', 'index.html', ...['app.css', 'app.js', 'audio-worklet.js', 'psii.js', 'psii.wasm',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png'].map(f => `${f}?rev=${REV}`)];
const PAGE_WAIT_MS = 3000;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE)
    .then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('psii-web-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function cachedPage(request) {
  return caches.match(request, { ignoreSearch: true }).then(hit => hit || fetch(request));
}

function networkPage(request) {
  // checked with the server (not the browser's own cache); a redirect is left to the browser
  const fresh = fetch(request.url, { cache: 'no-cache', credentials: 'same-origin', redirect: 'manual' });
  const late = new Promise((_, reject) => setTimeout(() => reject(new Error('slow')), PAGE_WAIT_MS));
  return Promise.race([fresh, late]).then(r => (r.ok || r.type === 'opaqueredirect' ? r : Promise.reject(r)));
}

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  if (e.request.mode === 'navigate')
    e.respondWith(networkPage(e.request).catch(() => cachedPage(e.request)));
  else
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request)));
});
