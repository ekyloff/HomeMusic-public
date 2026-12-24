/* HomeMusic service worker: app shell cache, API offline fallback, and Web Share Target.
   All offline audio (downloaded lists, recently heard, wave reserve) lives in OPFS (`src/lib/deviceFiles.ts`)
   so `/api/listen/stream` passes straight through to the network without Cache Storage or manual Range slicing.
   BUILD_ID is stamped by vite.config.ts at build time. */
const BUILD_ID = '__BUILD_ID__';
// when this worker woke, and how long its last opening of the app took, step by step (epoch ms): the page asks for
// it and tells the Hub's log (`src/lib/startup.ts`)
const WOKE = Date.now();
/* The app's page, this build's, written into the worker as it is built (`vite.config.ts`): given at once, without
   opening the worker's store. Not built (the dev server): the page kept in the store. */
const SHELL_HTML = '__SHELL_HTML__';
const BUILT = !SHELL_HTML.startsWith('__');
const OFFLINE_ASSETS_RAW = '__OFFLINE_ASSETS__';
const OFFLINE_ASSETS = Array.isArray(OFFLINE_ASSETS_RAW) ? OFFLINE_ASSETS_RAW : [];
const BUILD_ASSETS_RAW = '__BUILD_ASSETS__';
const BUILD_ASSETS = Array.isArray(BUILD_ASSETS_RAW) ? new Set(BUILD_ASSETS_RAW) : null;
let opened = null;
const SHELL = `hm-shell-${BUILD_ID}`;
const ASSETS = 'hm-assets-v1'; // hashed file names: safe to keep across builds
const API = 'hm-api-v1'; // the last answer of the Hub to what a page reads: shown when the Hub cannot be reached
const COVERS = 'hm-covers-v1'; // bounded hot cache for playlist/home/track covers (iOS PWA drops private HTTP image cache)
/* A network that is there but does not carry (a VPN that does not connect, a train): what a page lists is shown as it
   was last answered after this long, the network's answer still taken when it comes. */
const SLOW_NETWORK_MS = 3000;
const SHELL_NETWORK_MS = 1500; // fresh index.html on launch when online; embedded SHELL_HTML offline / on slow links
/* Caps keep iOS WebKit Cache Storage fast and well below the thousands-of-entries threshold that triggers Internal error. */
const API_MAX = 400;
const COVERS_MAX = 1000;
const isCoverPath = (p) =>
  p === '/api/covers'
  || /\/cover(\/|$)/.test(p)
  || /^\/api\/library\/covers\/\d+\/image$/.test(p)
  || /^\/api\/artists\/\d+\/(photo|banner)$/.test(p)
  || /^\/api\/catalog\/artist\/[^/]+\/(photo|banner)$/.test(p)
  || /^\/api\/telegram\/chats\/[^/]+\/photo$/.test(p);
/* What a page reads to draw the library: kept as last answered, for when there is no network. */
const KEPT = ['/api/auth/me', '/api/playlists', '/api/nd/', '/api/for-you', '/api/tags', '/api/starred', '/api/stats/counts',
  '/api/lyrics', '/api/mixes/today', '/api/plays/history', '/api/library/version-labels'];
const NOT_KEPT = ['/api/lyrics/candidates', '/api/lyrics/search', '/api/lyrics/probe', '/api/lyrics/sources', '/api/lyrics/settings', '/api/lyrics/translators'];
/* Core library endpoints that must never be evicted from hm-api-v1 by hundreds of per-track /api/lyrics entries. */
const PINNED_API = new Set([
  '/api/auth/me', '/api/starred', '/api/playlists', '/api/playlists/members',
  '/api/nd/liked', '/api/tags', '/api/for-you', '/api/stats/counts',
  '/api/mixes/today', '/api/library/version-labels',
]);
/* Caddy on the VPS answers for a Hub it cannot reach (the computer or the tunnel is down) with 502/503/504 and
   without the Hub's mark: that is no answer. The Hub's own 502 (a catalog behind it did not answer) is one. */
const UNREACHABLE = new Set([502, 503, 504]);
const fromGateway = (res) => UNREACHABLE.has(res.status) && !res.headers.has('x-homemusic-hub');
const SHELL_URLS = ['/', '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png'];

/* Cache Storage on iOS WebKit can enter a broken state (`TypeError: Internal error`) after heavy storage pressure.
   Every cache access goes through these guards so API and asset requests still fall back to live network. */
async function safeOpen(name) {
  try {
    return await caches.open(name);
  } catch (e) {
    return null;
  }
}

async function safeMatch(cacheName, key) {
  try {
    const cache = await caches.open(cacheName);
    return (await cache.match(key)) || null;
  } catch (e) {
    return null;
  }
}

// Same layout as src/lib/shareStore.ts
const SHARE_DB = 'homemusic-share';
const SHARE_STORE = 'shares';
const SHARE_KEY = 'pending';

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const shell = await caches.open(SHELL);
      await shell.addAll(SHELL_URLS);
      // Precache the hashed bundles referenced by index.html + core offline screens so the app works offline right after SW update.
      try {
        const html = BUILT ? SHELL_HTML : await (await shell.match('/')).text();
        const htmlUrls = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
        const urls = [...new Set([...htmlUrls, ...OFFLINE_ASSETS])];
        const assets = await caches.open(ASSETS);
        await Promise.allSettled(
          urls.map(async (url) => {
            if (await assets.match(url)) return;
            await assets.add(url);
          }),
        );
      } catch (e) {
        /* best effort */
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key.startsWith('hm-shell-') && key !== SHELL) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

function apiCacheKey(req, url) {
  const acct = req.headers.get('x-homemusic-account');
  if (!acct) return req.url;
  const scoped = new URL(url.href);
  scoped.searchParams.set('__hm_acct', acct);
  return scoped.href;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(handleShare(req));
    return;
  }
  if (req.method !== 'GET') return;
  if (url.pathname === '/api/listen/stream') return; // audio streams go straight to network; local copies use OPFS
  if (url.pathname.startsWith('/api/')) {
    housekeeping(event);
    if (isCoverPath(url.pathname)) {
      event.respondWith(cover(event, req, url));
      return;
    }
    if (KEPT.some((x) => url.pathname.startsWith(x)) && !NOT_KEPT.some((x) => url.pathname.startsWith(x)))
      networkFirst(event, API, apiCacheKey(req, url), (res) => (res.headers.get('content-type') || '').includes('json'), SLOW_NETWORK_MS);
    return;
  }
  if (url.pathname === '/healthz') return;

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(asset(req));
    return;
  }
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    event.respondWith(shell(req));
    return;
  }
  if (SHELL_URLS.includes(url.pathname) || url.pathname.startsWith('/icons/')) {
    event.respondWith(staleWhileRevalidate(req, SHELL));
  }
});

async function trimCache(cacheName, max, pinned) {
  const cache = await safeOpen(cacheName);
  if (!cache) return;
  try {
    const keys = await cache.keys();
    const evictable = pinned ? keys.filter((req) => !pinned.has(new URL(req.url).pathname)) : keys;
    for (const req of evictable.slice(0, Math.max(0, evictable.length - max))) await cache.delete(req);
  } catch (e) {
    /* ignore broken storage */
  }
}

/* Clean up retired Cache Storage buckets (hm-img-v1, hm-audio-v1, hm-heard-v1, hm-wave-audio-v1, old shells)
   and trim hm-api-v1 and hm-covers-v1 once per worker waking, after startup settles.
   Hashed /assets/* from a previous build stay in hm-assets-v1 while any open tab is still running that older build
   (e.g. music is playing with UpdateBanner visible) so tab switches in that session keep working from cache. */
let housekept = false;
let assetsPruned = false;
let assetsPruneInFlight = false;

async function hasOlderOpenClient() {
  if (!self.clients || typeof self.clients.matchAll !== 'function' || typeof MessageChannel !== 'function') return false;
  try {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of list) {
      const b = await new Promise((resolve) => {
        const ch = new MessageChannel();
        const t = setTimeout(() => resolve(null), 1200);
        ch.port1.onmessage = (e) => {
          clearTimeout(t);
          resolve(e.data);
        };
        try {
          client.postMessage({ type: 'hm-client-build' }, [ch.port2]);
        } catch (err) {
          clearTimeout(t);
          resolve(null);
        }
      });
      if (typeof b === 'string' && b !== BUILD_ID) return true;
    }
  } catch (e) {
    return false;
  }
  return false;
}

async function pruneObsoleteAssets() {
  if (assetsPruned || !BUILD_ASSETS || BUILD_ASSETS.size === 0) return;
  if (await hasOlderOpenClient()) return;
  const assets = await safeOpen(ASSETS);
  if (assets) {
    try {
      for (const req of await assets.keys()) {
        const p = new URL(req.url).pathname;
        if (p.startsWith('/assets/') && !BUILD_ASSETS.has(p)) await assets.delete(req);
      }
      assetsPruned = true;
    } catch (e) {
      /* ignore broken storage */
    }
  }
}

function housekeeping(event) {
  if (!housekept) {
    housekept = true;
    assetsPruneInFlight = true;
    event.waitUntil(new Promise((resolve) => setTimeout(resolve, 15000)).then(async () => {
      const used = new Set([SHELL, ASSETS, API, COVERS]);
      for (const key of await caches.keys()) if (!used.has(key)) await caches.delete(key);
      await pruneObsoleteAssets();
      await trimCache(API, API_MAX, PINNED_API);
      await trimCache(COVERS, COVERS_MAX);
    }).catch((err) => { console.debug('sw housekeeping failed', err); }).finally(() => { assetsPruneInFlight = false; }));
    return;
  }
  if (!assetsPruned && !assetsPruneInFlight && BUILD_ASSETS && BUILD_ASSETS.size > 0) {
    assetsPruneInFlight = true;
    event.waitUntil(new Promise((resolve) => setTimeout(resolve, 15000)).then(pruneObsoleteAssets).catch((err) => {
      console.debug('sw asset prune failed', err);
    }).finally(() => {
      assetsPruneInFlight = false;
    }));
  }
}

let coverWrites = 0;
function storeCover(event, key, res) {
  if (!res.ok || !(res.headers.get('content-type') || '').startsWith('image/')) return;
  const copy = res.clone();
  const work = safeOpen(COVERS).then(async (cache) => {
    if (!cache) return;
    await cache.put(key, copy);
    if (++coverWrites % 100 === 0) await trimCache(COVERS, COVERS_MAX);
  }).catch(() => {});
  event.waitUntil(work);
}

/* Hot cover cache: versioned (?v=...) and /api/covers URLs are immutable -> cache-first (0 network trips on tab switch);
   unversioned URLs (e.g. artist photos) serve cache immediately and refresh in the background. */
async function cover(event, req, url) {
  const key = req.url;
  const hit = await safeMatch(COVERS, key);
  const immutable = url.pathname === '/api/covers' || url.searchParams.has('v');
  if (hit && immutable) return hit;
  const net = fetch(req).then((res) => {
    storeCover(event, key, res);
    return res;
  });
  if (hit) {
    event.waitUntil(net.catch(() => {}));
    return hit;
  }
  return net;
}

async function shell(req) {
  const asked = Date.now();
  if (BUILT) {
    // Prefer a fresh index.html when online (1.5 s cap) so a rebuilt Hub reaches APK/PWA on first launch;
    // fall back straight to the embedded SHELL_HTML offline or on a slow/failing network.
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), SHELL_NETWORK_MS) : null;
    try {
      const net = await fetch(req.url, {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: ac ? ac.signal : undefined,
      });
      if (net.ok && !fromGateway(net) && (net.headers.get('content-type') || '').includes('text/html')) {
        opened = { woke: WOKE, asked, open: asked, found: Date.now(), hit: false };
        return net;
      }
    } catch (e) {
      /* offline or slow: fall back to embedded shell */
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    opened = { woke: WOKE, asked, open: asked, found: Date.now(), hit: true };
    return new Response(SHELL_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
  let hit = null;
  let open = Date.now();
  try {
    const cache = await caches.open(SHELL);
    open = Date.now();
    hit = await cache.match('/');
  } catch (e) {
    hit = null;
  }
  opened = { woke: WOKE, asked, open, found: Date.now(), hit: !!hit };
  return hit || fetch(req);
}

/* Hashed /assets/* bundles are content-addressed and immutable -> Cache-First for instant repeat launches. */
async function asset(req) {
  const hit = await safeMatch(ASSETS, req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res && res.ok) {
    const copy = res.clone();
    safeOpen(ASSETS).then((c) => c && c.put(req, copy)).catch(() => {});
  }
  return res;
}

async function staleWhileRevalidate(req, cacheName) {
  const cache = await safeOpen(cacheName);
  let hit = null;
  if (cache) {
    try {
      hit = await cache.match(req);
    } catch (e) {
      hit = null;
    }
  }
  const net = fetch(req)
    .then((res) => {
      if (res.ok && cache) cache.put(req, res.clone()).catch(() => {});
      return res;
    })
    .catch(() => hit);
  return hit || net;
}

function marked(hit) {
  const headers = new Headers(hit.headers);
  headers.set('x-homemusic-kept', '1');
  return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
}

function networkFirst(event, cacheName, key, keep, waitMs = Infinity) {
  const cache = safeOpen(cacheName);
  const kept = async () => {
    try {
      const c = await cache;
      const hit = c ? await c.match(key) : null;
      return hit ? marked(hit) : null;
    } catch (e) {
      return null;
    }
  };
  const net = fetch(event.request);
  const stored = net.then(async (res) => {
    if (!res.ok || !keep(res)) return;
    const c = await cache;
    if (!c) return;
    // Delete first so refreshed entries move to the end (LRU rather than FIFO).
    await c.delete(key);
    await c.put(key, res.clone());
  });
  event.waitUntil(stored.catch(() => {}));
  event.respondWith(
    (async () => {
      let timer;
      const late = waitMs === Infinity ? new Promise(() => {}) : new Promise((resolve) => (timer = setTimeout(resolve, waitMs, null)));
      let res;
      try {
        res = await Promise.race([net, late]);
      } catch (e) {
        const hit = await kept();
        if (hit) return hit;
        throw e;
      } finally {
        clearTimeout(timer);
      }
      if (res === null) return (await kept()) || net;
      if (fromGateway(res)) return (await kept()) || res;
      return res;
    })(),
  );
}

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'hm-build' && event.ports[0]) event.ports[0].postMessage(BUILD_ID);
  if (event.data && event.data.type === 'hm-opened' && event.ports[0]) event.ports[0].postMessage(opened);
  if (event.data && event.data.type === 'hm-forget') event.waitUntil(Promise.all([caches.delete(API), caches.delete(COVERS)]).catch(() => {}));
});

// --- Web Share Target ------------------------------------------------------------------------------

function openShareDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(SHARE_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(SHARE_STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function handleShare(req) {
  try {
    const form = await req.formData();
    const files = form.getAll('files').filter((f) => f && typeof f === 'object' && 'size' in f && f.size > 0);
    const payload = {
      files,
      title: String(form.get('title') || ''),
      text: String(form.get('text') || ''),
      url: String(form.get('url') || ''),
      ts: Date.now(),
    };
    const db = await openShareDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(SHARE_STORE, 'readwrite');
      tx.objectStore(SHARE_STORE).put(payload, SHARE_KEY);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return Response.redirect('/#/share', 303);
  } catch (e) {
    return Response.redirect('/#/share', 303);
  }
}
