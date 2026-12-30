"use strict";

/* ==========================================================================
   ReceivO v2.9 — Network-First App Shell & Instant-Takeover Service Worker
   - Network-first ({ cache: "no-cache" }) for navigations and core app assets
     so returning testers always receive fresh GitHub Pages deploys.
   - Cache-first only for immutable static PNG/ICO icons.
   - Strict bypass for non-GET and cross-origin requests (Supabase, CDNs, fonts).
   ========================================================================== */

const CACHE_NAME = "receivo-shell-v2-20";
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

const IMMUTABLE_ASSET_RE = /\.(?:png|ico)$/i;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll(
        APP_SHELL.map((path) =>
          typeof Request === "function" ? new Request(path, { cache: "no-cache" }) : path
        )
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Never intercept Supabase API/Storage/Auth, external CDNs, or any cross-origin request
  if (
    url.hostname.endsWith(".supabase.co") ||
    url.hostname.includes("jsdelivr.net") ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  // HTML navigations (/, /?app=1, /?room=XXXXXX, OAuth callbacks):
  // Network-first with no-cache so returning testers always get fresh index.html;
  // fall back to cached ./index.html only when offline or network fails.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request.url, { cache: "no-cache", credentials: "same-origin" })
        .then((res) => {
          if (res && res.ok && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put("./index.html", copy));
          }
          return res;
        })
        .catch(() =>
          caches
            .match("./index.html", { ignoreSearch: true })
            .then((cached) => cached || caches.match("./"))
        )
    );
    return;
  }

  // Immutable static icons: cache-first with network fallback
  if (IMMUTABLE_ASSET_RE.test(url.pathname)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request)
          .then((res) => {
            if (res && res.ok && res.type === "basic") {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return res;
          })
          .catch(() => new Response("", { status: 504 }));
      })
    );
    return;
  }

  // Core same-origin app assets (.html, .js, .css, manifest.json):
  // Network-first with no-cache so new deploys never mix stale JS/CSS, with offline fallback.
  event.respondWith(
    fetch(request.url, { cache: "no-cache", credentials: "same-origin" })
      .then((res) => {
        if (res && res.ok && res.type === "basic") {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return res;
      })
      .catch(() =>
        caches
          .match(request, { ignoreSearch: true })
          .then((cached) => cached || new Response("", { status: 504 }))
      )
  );
});
