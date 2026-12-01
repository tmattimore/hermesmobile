const CACHE = 'hermes-mobile-v1';
self.addEventListener('install', (e) => {
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', (e) => {
  // Always network-first so updates ship immediately and API/WS never stall
  e.respondWith(fetch(e.request));
});
