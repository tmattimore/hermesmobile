// Minimal service worker: required for PWA installability without intercepting
// API, OAuth, or WebSocket traffic.
self.addEventListener('install', () => {
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil(self.clients.claim());
});
