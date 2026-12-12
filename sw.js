// Cache only the public app shell. Pairing and queued entries remain in IndexedDB/localStorage.
const CACHE = "dariyav-9";
const FILES = ["./", "index.html", "app.js?v=9", "main.js?v=9", "guide.html", "manifest.webmanifest", "icon-180.png", "icon-192.png", "icon-512.png"];
const assets = new Set(FILES.map(file => new URL(file, self.registration.scope).href));
self.addEventListener("install", e => e.waitUntil(
  caches.open(CACHE).then(cache => cache.addAll(FILES.map(file =>
    new Request(new URL(file, self.registration.scope), {cache: "reload"}))))
    .then(() => self.skipWaiting())
));
self.addEventListener("activate", e => e.waitUntil(
  caches.keys().then(keys => Promise.all(keys
    .filter(key => /^dariyav-\d+$/.test(key) && key !== CACHE)
    .map(key => caches.delete(key)))).then(() => self.clients.claim())
));
self.addEventListener("fetch", e => {
  const request = e.request;
  if (request.method !== "GET" || !request.url.startsWith(self.registration.scope)) return;
  if (request.mode === "navigate") {
    e.respondWith(fetch(request, {cache: "reload"}).then(response => {
      if (!response.ok) throw new Error("Page unavailable");
      return response;
    }).catch(() => caches.open(CACHE).then(cache =>
      cache.match(new URL(request.url).pathname.endsWith("guide.html") ? "guide.html" : "index.html"))));
  } else if (assets.has(request.url)) {
    e.respondWith(caches.open(CACHE).then(async cache =>
      (await cache.match(request)) || fetch(request, {cache: "reload"})));
  }
});
