// שומר עותק של קבצי האפליקציה כדי שתיפתח גם בלי קליטה.
// תמיד מנסה קודם את הגרסה העדכנית מהרשת, כך שעדכונים מגיעים לבד.
const CACHE = 'shopping-v5';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'manifest.json', 'icon-192.png', 'icon-512.png', 'fonts/rubik-hebrew.woff2', 'fonts/rubik-latin.woff2'];
const PATIENCE = 3000;  // בקליטה חלשה לא מחכים יותר מזה לפני שפותחים את העותק השמור
let weakUntil = 0;      // אחרי המתנה אחת כזאת, שאר הקבצים לא מחכים שוב

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys()
    .then((names) => Promise.all(names.filter((n) => n.startsWith('shopping-') && n !== CACHE).map((n) => caches.delete(n))))
    .then(() => self.clients.claim())
));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // הנתונים תמיד מהשרת
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const kept = await cache.match(e.request, { ignoreSearch: true });
    const fresh = fetch(e.request).then((res) => {
      if (!res.ok || res.redirected) return kept || res; // דף שגיאה לא מחליף את העותק הטוב
      const copy = res.clone();
      e.waitUntil(cache.put(e.request, copy));
      return res;
    });
    if (!kept) return fresh;
    const safe = fresh.catch(() => kept);
    if (Date.now() < weakUntil) { e.waitUntil(safe); return kept; }
    const first = await Promise.race([safe, new Promise((r) => setTimeout(r, PATIENCE))]);
    if (first) return first;
    weakUntil = Date.now() + 20000;
    e.waitUntil(safe);
    return kept;
  })());
});
