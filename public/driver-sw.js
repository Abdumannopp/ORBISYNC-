// Keeps the driver page (/d/...) opening without signal. Only the page itself, driver.js and driver.css are kept;
// API calls are never cached (the page keeps its own queue of taps and the last load it saw).
// The page puts its own copy under /driver-page (driver.js), with the headers that allow location and camera.
const CACHE = 'orbisync-driver-v1';
const PAGE = '/driver-page';
const FILES = ['/driver.js', '/driver.css'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key.startsWith('orbisync-driver-') && key !== CACHE).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // The page: always the newest from the network, the kept copy only when there is no signal.
  if (event.request.mode === 'navigate' && url.pathname.startsWith('/d/')) {
    event.respondWith(fetch(event.request).catch(() => caches.match(PAGE)));
    return;
  }
  if (FILES.includes(url.pathname)) {
    event.respondWith(fetch(event.request)
      .then((response) => {
        if (response.ok) caches.open(CACHE).then((cache) => cache.put(url.pathname, response.clone()));
        return response;
      })
      .catch(() => caches.match(url.pathname)));
  }
});
