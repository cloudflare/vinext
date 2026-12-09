/// <reference lib="webworker" />
// Ported from Next.js: test/e2e/service-worker-pages/lib/pwa.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/service-worker-pages/lib/pwa.ts
declare const self: ServiceWorkerGlobalScope;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.pathname === "/sw-intercepted") {
    event.respondWith(
      new Response("intercepted-by-pages-sw", {
        headers: { "content-type": "text/plain" },
      }),
    );
  }
});

export {};
