/* 오프라인 동작: 앱 화면 파일을 캐시해 두고, 온라인이면 항상 최신으로 갱신(network-first). */
const CACHE = "tts-reader-v2";   // 이름이 바뀌면 올려서 설치된 앱도 새 화면을 받게
const SHELL = ["./", "index.html", "reader.css", "reader.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== "tts-reader-share").map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  // 안드로이드 '공유하기'로 받은 파일 → 임시 캐시에 넣고 앱으로 이동
  if (e.request.method === "POST" && url.pathname.endsWith("/share-target")) {
    e.respondWith((async () => {
      const form = await e.request.formData();
      const c = await caches.open("tts-reader-share");
      let i = 0;
      for (const f of form.getAll("files")) {
        if (typeof f === "string") continue;
        await c.put(`./shared/${Date.now()}-${i++}`, new Response(f, { headers: { "x-name": encodeURIComponent(f.name || "shared.zip") } }));
      }
      return Response.redirect("./?share=1", 303);
    })());
    return;
  }
  if (e.request.method !== "GET") return;
  e.respondWith((async () => {
    try {
      const r = await fetch(e.request);
      if (r.ok) { const c = await caches.open(CACHE); c.put(e.request, r.clone()); }
      return r;
    } catch {
      return (await caches.match(e.request, { ignoreSearch: true })) || caches.match("index.html");
    }
  })());
});
