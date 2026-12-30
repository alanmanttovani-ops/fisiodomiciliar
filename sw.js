/**
 * ============================================================================
 * SERVICE WORKER (sw.js) - OFFLINE-FIRST, CACHE DE FONTES/MÍDIA E WEB PUSH
 * ============================================================================
 * Responsabilidades:
 * 1. Armazenar o App Shell (HTML, CSS, JS, Manifesto) para abertura instantânea sem sinal.
 * 2. Cachear as fontes modernas (Plus Jakarta Sans & Inter) para uso 100% offline.
 * 3. Cachear imagens/logos do Google Drive (lh3.googleusercontent.com).
 * 4. Aplicar Network-First nas leituras GET do Apps Script com fallback offline.
 * 5. Gerenciar eventos de Background Sync (`sync`) e Notificações (`push` / `notificationclick`).
 * ============================================================================
 */

const SW_VERSION = "fisio-domiciliar-v1.2.0";
const STATIC_CACHE = `${SW_VERSION}-static`;
const DYNAMIC_CACHE = `${SW_VERSION}-dynamic`;
const MEDIA_CACHE = `${SW_VERSION}-media`;
const FONTS_CACHE = `${SW_VERSION}-fonts`;

const APP_SHELL_ASSETS = [
  "./",
  "./index.html",
  "./config.js",
  "./styles.css",
  "./db.js",
  "./app.js",
  "./manifest.json"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
      await Promise.allSettled(
        APP_SHELL_ASSETS.map(async (assetUrl) => {
          try {
            const response = await fetch(assetUrl, { cache: "reload" });
            if (response && response.ok) {
              await cache.put(assetUrl, response);
            }
          } catch (_) {}
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const validCaches = [STATIC_CACHE, DYNAMIC_CACHE, MEDIA_CACHE, FONTS_CACHE];
      const existingNames = await caches.keys();

      await Promise.all(
        existingNames.map((cacheName) => {
          if (!validCaches.includes(cacheName)) {
            return caches.delete(cacheName);
          }
          return Promise.resolve();
        })
      );

      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (!url.protocol.startsWith("http")) return;

  // A) Requisições POST (sync_batch, upload_file, ia_extrair): fila fica no IndexedDB
  if (request.method !== "GET") {
    event.respondWith(
      fetch(request).catch(() => {
        return new Response(
          JSON.stringify({
            ok: false,
            offline: true,
            error: "Dispositivo sem conexão. A operação permanece segura na fila offline."
          }),
          {
            status: 503,
            headers: { "Content-Type": "application/json; charset=utf-8" }
          }
        );
      })
    );
    return;
  }

  // B) Fontes Modernas (Google Fonts: Plus Jakarta Sans e Inter) -> Cache-First / SWR
  const isGoogleFont =
    url.hostname.includes("fonts.googleapis.com") ||
    url.hostname.includes("fonts.gstatic.com") ||
    request.destination === "font";

  if (isGoogleFont) {
    event.respondWith(staleWhileRevalidateMedia(request, FONTS_CACHE));
    return;
  }

  // C) Leituras GET na API do Google Apps Script -> Network-First
  const isAppsScriptGet =
    url.hostname.includes("script.google.com") ||
    url.hostname.includes("script.googleusercontent.com");

  if (isAppsScriptGet) {
    event.respondWith(networkFirstStrategy(request, DYNAMIC_CACHE));
    return;
  }

  // D) Imagens, Logo PNG e Anexos do Google Drive -> Stale-While-Revalidate
  const isDriveMedia =
    url.hostname.includes("lh3.googleusercontent.com") ||
    url.hostname.includes("drive.google.com") ||
    request.destination === "image";

  if (isDriveMedia) {
    event.respondWith(staleWhileRevalidateMedia(request, MEDIA_CACHE));
    return;
  }

  // E) Navegação de páginas HTML -> App Shell Offline-First
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const networkResponse = await fetch(request);
          const cache = await caches.open(STATIC_CACHE);
          cache.put("./index.html", networkResponse.clone());
          return networkResponse;
        } catch (_) {
          const cachedShell =
            (await caches.match(request)) ||
            (await caches.match("./index.html")) ||
            (await caches.match("./"));
          if (cachedShell) return cachedShell;

          return new Response(
            "<h1>Modo Offline</h1><p>Conecte-se à internet uma primeira vez para carregar o aplicativo.</p>",
            { headers: { "Content-Type": "text/html; charset=utf-8" } }
          );
        }
      })()
    );
    return;
  }

  // F) Arquivos estáticos do App Shell (JS, CSS, Manifesto)
  event.respondWith(staleWhileRevalidateStatic(request, STATIC_CACHE));
});

async function networkFirstStrategy(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const freshResponse = await fetch(request);
    if (freshResponse && freshResponse.ok) {
      cache.put(request, freshResponse.clone());
    }
    return freshResponse;
  } catch (_) {
    const cachedResponse = await cache.match(request);
    if (cachedResponse) return cachedResponse;

    return new Response(
      JSON.stringify({ ok: false, offline: true, data: [] }),
      { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }
}

async function staleWhileRevalidateMedia(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);

  const fetchPromise = fetch(request)
    .then((networkResponse) => {
      if (networkResponse && (networkResponse.ok || networkResponse.type === "opaque")) {
        cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    })
    .catch(() => cached);

  return cached || fetchPromise;
}

async function staleWhileRevalidateStatic(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);

  const networkPromise = fetch(request)
    .then((networkResponse) => {
      if (networkResponse && networkResponse.ok) {
        cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    })
    .catch(() => cached);

  return cached || networkPromise;
}

self.addEventListener("sync", (event) => {
  if (event.tag === "pwa-sync-queue") {
    event.waitUntil(notifyClientsToSync());
  }
});

async function notifyClientsToSync() {
  const allClients = await self.clients.matchAll({ includeUncontrolled: true, type: "window" });
  allClients.forEach((client) => {
    client.postMessage({ type: "TRIGGER_OFFLINE_SYNC", timestamp: Date.now() });
  });
}

self.addEventListener("message", (event) => {
  const data = event.data || {};

  if (data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }

  if (data.type === "CACHE_ASSET_URL" && data.url) {
    event.waitUntil(
      (async () => {
        try {
          const cache = await caches.open(MEDIA_CACHE);
          const req = new Request(data.url, { mode: "no-cors" });
          const res = await fetch(req);
          await cache.put(data.url, res);
        } catch (_) {}
      })()
    );
  }
});

self.addEventListener("push", (event) => {
  let payload = {
    title: "Fisio Domiciliar",
    body: "Você tem uma atualização na sua rotina de atendimentos.",
    url: "./index.html?tab=inicio",
    tag: "fisiodomiciliar-notificacao"
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = {
        title: parsed.title || (parsed.headings && parsed.headings.pt) || payload.title,
        body: parsed.body || parsed.message || (parsed.contents && parsed.contents.pt) || payload.body,
        url: parsed.url || (parsed.data && parsed.data.url) || payload.url,
        icon: parsed.icon || undefined,
        tag: parsed.tag || payload.tag
      };
    } catch (_) {
      payload.body = event.data.text() || payload.body;
    }
  }

  const options = {
    body: payload.body,
    tag: payload.tag,
    renotify: true,
    vibrate: [180, 80, 180],
    data: {
      targetUrl: payload.url
    }
  };

  if (payload.icon) {
    options.icon = payload.icon;
  }

  event.waitUntil(self.registration.showNotification(payload.title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.targetUrl)
    ? event.notification.data.targetUrl
    : "./index.html";

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true
      });

      for (const client of windowClients) {
        if ("focus" in client) {
          await client.focus();
          client.postMessage({ type: "NAVIGATE_TO", url: targetUrl });
          return;
        }
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })()
  );
});
