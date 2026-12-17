// Service worker for notifications on a paired phone. It does nothing else: no caching, no fetch handling.
// A push from the app has no content, so the line below is all this can show. The page loads the real state
// over the paired connection once it is opened.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    // Every push shows something: Safari ends the subscription of a site whose pushes show nothing. When a page of the app is in front,
    // the notification is silent and has the same tag, so it replaces the one before it instead of adding another.
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const looking = open.some(client => client.visibilityState === 'visible' && client.focused);
    await self.registration.showNotification('AgentSutra', { body: 'A session needs you', tag: 'agentsutra-needs-you', icon: '/icons/icon-192.png', ...(looking ? { silent: true } : { renotify: true }) });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const page = open.find(client => new URL(client.url).origin === self.location.origin);
    if (page) { await page.focus(); if ('navigate' in page) await page.navigate('/#/home').catch(() => {}); return; }
    await self.clients.openWindow('/#/home');
  })());
});
