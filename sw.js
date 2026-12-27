"use strict";

/* ==========================================================================
   ReceivO v2.2 — Offline Pass-Around Service Worker
   Network-first app shell with cache fallback; strict bypass for Supabase & CDN.
   ========================================================================== */

const CACHE_NAME = "receivo-shell-v2-8";
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./config.js",
  "./qr-svg.js",
  "./supabase-client.js",
  "./app.js",
  "./manifest.json",
  "./privacy.html",
  "./terms.html",
  "./icon-192.png",
  "./icon-512.png",
  "./apple-touch-icon.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Never intercept Supabase API/Storage/Auth or external CDN requests
  if (
    url.hostname.endsWith(".supabase.co") ||
    url.hostname.includes("jsdelivr.net")
  ) {
    return;
  }

  // Navigation requests: network-first so live ?room=, ?app=1 & OAuth callbacks stay fresh,
  // falling back to cached index.html when completely offline.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(() =>
        caches.match("./index.html", { ignoreSearch: true }).then((cached) => cached || caches.match("./"))
      )
    );
    return;
  }

  // Same-origin app shell assets: network-first with cache fallback so deploys never
  // mix new index.html with stale cached JS/CSS, while remaining 100% offline-capable.
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res && res.ok && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return res;
        })
        .catch(() => caches.match(request).then((cached) => cached || new Response("", { status: 504 })))
    );
    return;
  }

  // Google Fonts: cache-first with network fallback
  if (
    url.hostname === "fonts.googleapis.com" ||
    url.hostname === "fonts.gstatic.com"
  ) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return res;
          })
          .catch(() => new Response("", { status: 504 }));
      })
    );
  }
});
