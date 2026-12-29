// Service worker: an offline copy of the site (pages, styles, your schedule) and push notifications.
// Everything goes to the network first; the copy is only used when there is no connection.
// Signing out clears the copy (see clearOfflineCopy in js/app.js). When the server ends the session
// itself (sign-in paused or locked, the session expired, the account archived or removed), the copy of
// the API answers goes too, as soon as one of them answers 401 or /api/me says nobody is signed in:
// a shared device must not keep showing the last person's schedule, friends and to-dos offline.
'use strict';
const CACHE = 'mhs-today-v2';
const SHELL = [
  '/index.html', '/schedule.html', '/classwork.html', '/lunch.html', '/events.html', '/offline.html',
  '/css/style.css', '/js/theme.js', '/js/app.js', '/js/calendar.js', '/js/bellSchedule.js', '/js/avatars.js',
  '/js/pages/index.js', '/js/pages/schedule.js', '/js/pages/classwork.js', '/js/pages/lunch.js', '/js/pages/events.js',
  '/icon-32.png', '/icon-167.png', '/app-icon-192.png'
];
// API answers worth keeping for offline use (all about the signed-in person or the school day).
const KEEP_API = ['/api/me', '/api/calendar', '/api/classes', '/api/tasks', '/api/todos', '/api/classwork', '/api/notices', '/api/events', '/api/friends', '/api/lunch', '/api/study'];

// Removes every kept API answer (the pages, styles and icons stay).
async function forgetPersonalCopy() {
  for (const name of await caches.keys()) {
    const cache = await caches.open(name);
    for (const req of await cache.keys()) if (new URL(req.url).pathname.startsWith('/api/')) await cache.delete(req);
  }
}
// true when this answer says the session is gone
async function signedOut(path, res) {
  if (res.status === 401) return true;
  if (path !== '/api/me' || !res.ok) return false;
  try { return !(await res.clone().json()).user; } catch { return false; }
}

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/auth/') || url.pathname.startsWith('/cal/') || url.pathname.startsWith('/photos/')) return; // photos: private, not kept offline
  const isApi = url.pathname.startsWith('/api/');
  if (isApi && !KEEP_API.includes(url.pathname)) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (isApi && res.type === 'basic' && await signedOut(url.pathname, res)) {
        await forgetPersonalCopy().catch(() => {});
        return res;
      }
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      const hit = await caches.match(req, { ignoreSearch: !isApi });
      if (hit) return hit;
      if (req.mode === 'navigate' && url.pathname === '/') { const home = await caches.match('/index.html'); if (home) return home; } // "/" is Today
      if (req.mode === 'navigate') return (await caches.match('/offline.html')) || Response.error();
      throw err;
    }
  })());
});

self.addEventListener('push', (e) => {
  let msg = {};
  try { msg = e.data ? e.data.json() : {}; } catch { msg = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(msg.title || 'MHS Today', {
    body: msg.body || '', icon: '/app-icon-192.png', badge: '/icon-32.png', data: { url: msg.url || '/' }
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = new URL((e.notification.data && e.notification.data.url) || '/', location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) if (w.url === target && 'focus' in w) return w.focus();
    return self.clients.openWindow(target);
  })());
});
