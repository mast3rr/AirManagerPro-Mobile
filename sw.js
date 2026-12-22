/* Service Worker: hält nur die Programmdateien bereit (damit die App vom Home-Bildschirm sofort startet).
   Immer zuerst aus dem Netz -> neue Versionen kommen ohne Zutun an. Kommt die Seite nach 3 Sekunden nicht (Funkloch), startet die App ganz aus dem Speicher:
   die Seite und alle Dateien dazu, nie alte und neue zusammen. Daten aus der Cloud werden NIE zwischengespeichert (den letzten Stand verwaltet mobile/last.js). */
const CACHE = 'am-mobile-v16', WAIT = 3000, HOLD = 15000;
const SHELL = ['./', 'index.html', 'app.css', 'config.js', 'i18n.js', 'last.js', 'api.js', 'receipt.js', 'statement.js', 'app.js', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png'];

self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, {cache: 'reload'})))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
const PROGRAM = /(\/|\.(html|css|js|png|webmanifest|wasm|gz))$/;               // nur eigene Programmdateien kommen in den Speicher
let stored = 0;                                                              // bis dahin kommen alle Programmdateien aus dem Speicher
const keep = (req, r) => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(req, copy)); } return r; };
const saved = async req => (await caches.match(req)) || caches.match(req, {ignoreSearch: true});
async function page(e, url) {
  const net = fetch(url.href, {cache: 'no-cache'}); net.catch(() => {});    // immer beim Server nachfragen (nur die Adresse, ohne die Kopfzeilen des Seitenaufrufs)
  try {
    const r = await Promise.race([net, new Promise((_, no) => setTimeout(no, WAIT))]);
    stored = 0; return keep(e.request, r);
  } catch (x) {                                                             // Eine spätere Antwort wird nicht mehr abgelegt: Sie gehört vielleicht schon zur nächsten Fassung
    const old = (await saved(e.request)) || (await caches.match('index.html'));
    if (!old) return net;
    stored = Date.now() + HOLD; return old;
  }
}
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;       // Cloud-Anfragen gehen unverändert durch
  if (!PROGRAM.test(url.pathname)) return;                                            // alles andere auch, z. B. version.json: „Gibt es eine neue Version?“ beantwortet nur der Server
  if (url.pathname.includes('/ocr/')) {                                               // Texterkennung: große, unveränderliche Dateien -> einmal laden, dann aus dem Speicher
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(r => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); } return r; })));
    return;
  }
  if (e.request.mode === 'navigate') { e.respondWith(page(e, url)); return; }
  const net = () => fetch(new Request(e.request, {cache: 'no-cache'})).then(r => keep(e.request, r));
  e.respondWith(Date.now() < stored ? saved(e.request).then(r => r || net()) : net().catch(() => saved(e.request).then(r => r || caches.match('index.html'))));
});

/* Mitteilungen: anzeigen (das iPhone verlangt, dass JEDE ankommende Mitteilung gezeigt wird) und beim Antippen die App am passenden Reiter öffnen. */
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = {}; }
  e.waitUntil(self.registration.showNotification(d.t || 'AirManager Pro', {body: d.b || '', tag: d.tag || undefined, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png',
                                                                           data: {tab: d.tab || 'today', ym: d.ym || ''}}));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const dd = e.notification.data || {}, tab = String(dd.tab || 'today').replace(/[^a-z]/g, ''), ym = /^\d{4}-\d{2}$/.test(dd.ym || '') ? dd.ym : '';
  e.waitUntil(self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(list => {
    for (const c of list) { c.postMessage({go: tab, ym}); if ('focus' in c) return c.focus(); }
    return self.clients.openWindow('./?tab=' + tab + (ym ? '&ym=' + ym : ''));
  }));
});
