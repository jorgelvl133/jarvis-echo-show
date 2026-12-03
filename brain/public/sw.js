// Service worker: makes the web app installable and shows Jarvis's notifications. Never caches (the brain must always be live).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => { /* network as usual */ });

// a notice from the brain (reminder, the PC's answer, agenda, an alert): iPhone requires showing every push
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Jarvis', { body: d.body || '', tag: d.tag, icon: '/icon-180.png', badge: '/icon-180.png', data: { url: d.url || '/' } }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => ws.length ? ws[0].focus() : self.clients.openWindow(e.notification.data.url)));
});
