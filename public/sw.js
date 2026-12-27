// Keeps the app itself available without a connection. Business data is never cached here.
const V = 'tp-5', FILES = ['/', '/style.css', '/archivo.woff2', '/logo.png', '/icon-192.png', '/manifest.webmanifest', '/js/app.js', '/js/core.js', '/js/pos.js', '/js/till.js', '/js/jobs.js', '/js/admin.js', '/js/jsqr.js', '/guide.html', '/doc.css'];
self.addEventListener('install', e => e.waitUntil(caches.open(V).then(c => Promise.all(FILES.map(f => c.add(f).catch(() => {})))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== V).map(x => caches.delete(x)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url); if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/') || !FILES.includes(u.pathname)) return;
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); caches.open(V).then(x => x.put(u.pathname, c)); } return r.status >= 502 ? caches.match(u.pathname).then(m => m || r) : r; }).catch(() => caches.match(u.pathname)));
});
