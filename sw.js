/* Офлайн: файлы приложения и улицы Армении хранятся в кэше телефона. */
const CACHE = 'traffic-test-v0.10-web-1';
const FILES = ['./', 'index.html', 'app.css', 'core.js', 'router.js', 'learn.js', 'map.js', 'app.js', 'armenia.bin', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Поиск адреса и маршрут в интернете не кэшируем.
  if (/nominatim|project-osrm|open-meteo|routing\.yandex/.test(url.host)) return;
  // Сервер Swerv (поездки, общая модель, табло) — только сеть.
  if (/\/v1\//.test(url.pathname)) return;
  const fonts = /fonts\.(googleapis|gstatic)\.com$/.test(url.host);
  if (url.origin !== location.origin && !fonts) return;
  // Свои файлы: сначала сеть (чтобы обновления доходили), без сети — кэш. Шрифты: сначала кэш.
  // Улицы (3,4 МБ) и шрифты: сначала кэш, чтобы не качать заново при каждом запуске. Новая версия кэша — новые улицы.
  if (fonts || url.pathname.endsWith('.bin')) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => { const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)); return res; })));
    return;
  }
  e.respondWith(fetch(req).then(res => {
    if (res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)); }
    return res;
  }).catch(() => caches.match(req, { ignoreSearch: true }).then(hit => hit || caches.match('index.html'))));
});
