const CACHE = "hear-score-pwa-v14";

const ASSETS = [
  "./",
  "./index.html",
  "./app.css",
  "./app.js",
  "./audio.js",
  "./score-utils.js",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./samples/twinkle.musicxml",
  "./samples/the-truth-that-you-leave.musicxml",
  "./voices/natural/do.wav",
  "./voices/natural/fa.wav",
  "./voices/natural/la.wav",
  "./voices/natural/mi.wav",
  "./voices/natural/re.wav",
  "./voices/natural/si.wav",
  "./voices/natural/sol.wav"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  if (req.mode === "navigate") {
    event.respondWith(
      caches.match("./index.html").then((cached) => cached || fetch(req))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
        return res;
      });
    })
  );
});