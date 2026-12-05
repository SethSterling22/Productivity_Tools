// Rebeca — service worker.
//
// Scope is deliberately narrow: this caches the app shell so the PWA opens
// instantly and shows a real offline screen when you're off the tailnet. It
// never caches API responses — chat, tools, metrics and files always hit the
// network, so you can't be shown stale homelab state as if it were live.
//
// Two things here exist to avoid breaking Google OAuth:
//   1. /auth/* is never intercepted.
//   2. A navigation response that followed a redirect is re-issued as a fresh
//      redirect, because returning a redirected response to a navigation from
//      a service worker is a hard error in Chrome — which would lock you out
//      of the login flow the first time your session expired.

const VERSION = "rebeca-v2";
const SHELL = `${VERSION}-shell`;

// Same-origin shell. "/" is the start_url; index.html is what it resolves to.
const SHELL_URLS = [
  "/",
  "/offline.html",
  "/favicon.svg",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
];

// Third-party libraries the dashboard loads from CDNs. Cached opportunistically:
// if a CDN is unreachable at install time we still want the install to succeed.
const VENDOR_URLS = [
  "https://cdn.jsdelivr.net/npm/force-graph@1.43.5/dist/force-graph.min.js",
  "https://cdnjs.cloudflare.com/ajax/libs/marked/12.0.2/marked.min.js",
  "https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.0.11/purify.min.js",
  "https://cdn.jsdelivr.net/npm/xterm@5.3.0/css/xterm.min.css",
  "https://cdn.jsdelivr.net/npm/xterm@5.3.0/lib/xterm.min.js",
  "https://cdn.jsdelivr.net/npm/xterm-addon-fit@0.8.0/lib/xterm-addon-fit.min.js",
];

// Paths that must always go straight to the network, untouched.
const NEVER_HANDLE = [
  "/auth/", "/chat", "/voice/", "/ssh", "/health",
  "/tools", "/models", "/sessions", "/metrics", "/brain", "/files", "/nodes",
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    await cache.addAll(SHELL_URLS);
    // Non-blocking: a CDN hiccup must not fail the whole install.
    await Promise.allSettled(VENDOR_URLS.map((u) => cache.add(u)));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});

const isShellAsset = (url) =>
  url.pathname.startsWith("/icons/") ||
  url.pathname === "/favicon.svg" ||
  url.pathname === "/manifest.webmanifest";

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;

  // Server-sent events and websockets must never be proxied through here.
  if (req.headers.get("accept") === "text/event-stream") return;
  if (sameOrigin && NEVER_HANDLE.some((p) => url.pathname === p || url.pathname.startsWith(p + "/"))) return;

  // Navigations: network first, offline screen as the fallback.
  if (req.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        // Re-issue redirects (the OAuth bounce) so the navigation stays valid.
        if (res.redirected) return Response.redirect(res.url, 302);
        return res;
      } catch {
        const cache = await caches.open(SHELL);
        return (await cache.match("/offline.html")) || Response.error();
      }
    })());
    return;
  }

  // Shell assets: cache first, they change only on a new VERSION.
  if (sameOrigin && isShellAsset(url)) {
    event.respondWith((async () => {
      const cached = await caches.match(req);
      if (cached) return cached;
      try {
        const res = await fetch(req);
        if (res.ok) (await caches.open(SHELL)).put(req, res.clone());
        return res;
      } catch {
        return Response.error();
      }
    })());
    return;
  }

  // Vendor libraries: stale-while-revalidate, so the UI still boots offline.
  if (!sameOrigin && VENDOR_URLS.includes(url.href)) {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL);
      const cached = await cache.match(req);
      const network = fetch(req)
        .then((res) => { if (res.ok) cache.put(req, res.clone()); return res; })
        .catch(() => null);
      return cached || (await network) || Response.error();
    })());
  }

  // Everything else (the API) falls through to the network untouched.
});
