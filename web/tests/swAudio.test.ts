import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const worker = readFileSync(join(here, '../public/sw.js'), 'utf8');
const origin = 'https://hub.test';

describe('service worker', () => {
  it('passes /api/listen/stream straight through to the browser (all local audio lives in OPFS)', () => {
    let onFetch: ((event: { request: Request; respondWith: (p: Promise<Response>) => void; waitUntil: (p: Promise<unknown>) => void }) => void) | undefined;
    runInNewContext(worker, {
      Request,
      Response,
      Headers,
      URL,
      setTimeout,
      clearTimeout,
      self: {
        location: { origin },
        addEventListener(name: string, callback: typeof onFetch) {
          if (name === 'fetch') onFetch = callback;
        },
      },
      caches: {
        open: vi.fn(),
        match: vi.fn(),
        keys: vi.fn(async () => []),
        delete: vi.fn(async () => true),
      },
      fetch: vi.fn(),
    });

    const respondWith = vi.fn();
    onFetch?.({
      request: new Request(`${origin}/api/listen/stream?ref=lib%3A1`, { headers: { range: 'bytes=0-1023' } }),
      respondWith,
      waitUntil: vi.fn(),
    });
    expect(respondWith).not.toHaveBeenCalled();
  });

  it('falls back to live network for API calls when Cache Storage throws TypeError Internal error', async () => {
    let onFetch: ((event: { request: Request; respondWith: (p: Promise<Response>) => void; waitUntil: (p: Promise<unknown>) => void }) => void) | undefined;
    const requests: string[] = [];
    const broken = async () => { throw new TypeError('Internal error'); };
    runInNewContext(worker, {
      Request,
      Response,
      Headers,
      URL,
      setTimeout,
      clearTimeout,
      self: {
        location: { origin },
        addEventListener(name: string, callback: typeof onFetch) {
          if (name === 'fetch') onFetch = callback;
        },
      },
      caches: {
        open: broken,
        match: broken,
        keys: broken,
        delete: broken,
      },
      fetch: async (request: Request) => {
        requests.push(new URL(request.url).pathname);
        return new Response(JSON.stringify({ songs: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    let response: Promise<Response> | undefined;
    onFetch?.({
      request: new Request(`${origin}/api/nd/liked`),
      respondWith: (p) => { response = p; },
      waitUntil: () => {},
    });
    const apiRes = await response;
    expect(apiRes?.status).toBe(200);
    expect(await apiRes?.json()).toEqual({ songs: [] });
    expect(requests).toEqual(['/api/nd/liked']);
  });

  it('serves cached API snapshot with x-homemusic-kept when network fails offline', async () => {
    let onFetch: ((event: { request: Request; respondWith: (p: Promise<Response>) => void; waitUntil: (p: Promise<unknown>) => void }) => void) | undefined;
    const stored = new Map<string, Response>([
      [`${origin}/api/nd/liked`, new Response(JSON.stringify({ songs: [{ ref: 'lib:1' }] }), { status: 200, headers: { 'content-type': 'application/json' } })],
    ]);
    runInNewContext(worker, {
      Request,
      Response,
      Headers,
      URL,
      setTimeout,
      clearTimeout,
      self: {
        location: { origin },
        addEventListener(name: string, callback: typeof onFetch) {
          if (name === 'fetch') onFetch = callback;
        },
      },
      caches: {
        open: async () => ({
          match: async (k: string) => stored.get(k)?.clone(),
          put: async (k: string, v: Response) => { stored.set(k, v); },
          keys: async () => [],
          delete: async () => true,
        }),
        keys: async () => ['hm-api-v1'],
        delete: async () => true,
      },
      fetch: async () => { throw new TypeError('Failed to fetch'); },
    });

    let response: Promise<Response> | undefined;
    onFetch?.({
      request: new Request(`${origin}/api/nd/liked`),
      respondWith: (p) => { response = p; },
      waitUntil: () => {},
    });
    const res = await response;
    expect(res?.status).toBe(200);
    expect(res?.headers.get('x-homemusic-kept')).toBe('1');
    expect(await res?.json()).toEqual({ songs: [{ ref: 'lib:1' }] });
  });

  it('purges legacy audio and image Cache Storage buckets during housekeeping', async () => {
    let onFetch: ((event: { request: Request; respondWith: (p: Promise<Response>) => void; waitUntil: (p: Promise<unknown>) => void }) => void) | undefined;
    const deleted: string[] = [];
    const scheduled: (() => void)[] = [];
    runInNewContext(worker, {
      Request,
      Response,
      Headers,
      URL,
      setTimeout: (fn: () => void, ms: number) => {
        if (ms === 15000) scheduled.push(fn);
        return 1;
      },
      clearTimeout: () => {},
      self: {
        location: { origin },
        addEventListener(name: string, callback: typeof onFetch) {
          if (name === 'fetch') onFetch = callback;
        },
      },
      caches: {
        open: async () => ({ match: async () => undefined, put: async () => {}, keys: async () => [], delete: async () => true }),
        keys: async () => ['hm-shell-__BUILD_ID__', 'hm-assets-v1', 'hm-api-v1', 'hm-covers-v1', 'hm-audio-v1', 'hm-heard-v1', 'hm-wave-audio-v1', 'hm-img-v1'],
        delete: async (name: string) => { deleted.push(name); return true; },
      },
      fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    });

    const waits: Promise<unknown>[] = [];
    onFetch?.({
      request: new Request(`${origin}/api/ping`),
      respondWith: () => {},
      waitUntil: (p) => { waits.push(p); },
    });
    expect(scheduled).toHaveLength(1);
    scheduled[0]();
    await Promise.all(waits);
    expect(deleted).toEqual(['hm-audio-v1', 'hm-heard-v1', 'hm-wave-audio-v1', 'hm-img-v1']);
  });

  it('caches versioned playlist and navidrome covers in hm-covers-v1 and serves them cache-first', async () => {
    let onFetch: ((event: { request: Request; respondWith: (p: Promise<Response>) => void; waitUntil: (p: Promise<unknown>) => void }) => void) | undefined;
    const stored = new Map<string, Response>();
    let networkCalls = 0;
    runInNewContext(worker, {
      Request,
      Response,
      Headers,
      URL,
      setTimeout: (fn: () => void) => { fn(); return 1; },
      clearTimeout: () => {},
      self: {
        location: { origin },
        addEventListener(name: string, callback: typeof onFetch) {
          if (name === 'fetch') onFetch = callback;
        },
      },
      caches: {
        open: async () => ({
          match: async (k: string) => stored.get(k)?.clone(),
          put: async (k: string, v: Response) => { stored.set(k, v); },
          keys: async () => [...stored.keys()],
          delete: async (k: string) => stored.delete(k),
        }),
        keys: async () => ['hm-covers-v1'],
        delete: async () => true,
      },
      fetch: async () => {
        networkCalls += 1;
        return new Response('jpeg-bytes', { status: 200, headers: { 'content-type': 'image/jpeg' } });
      },
    });

    const ask = async (path: string) => {
      let response: Promise<Response> | undefined;
      const waits: Promise<unknown>[] = [];
      onFetch?.({
        request: new Request(`${origin}${path}`),
        respondWith: (p) => { response = p; },
        waitUntil: (p) => { waits.push(p); },
      });
      const res = await response;
      await Promise.all(waits);
      return res;
    };

    const url = '/api/playlists/11/cover?v=95089bcbe30b&size=160';
    const first = await ask(url);
    expect(first?.status).toBe(200);
    expect(await first?.text()).toBe('jpeg-bytes');
    expect(networkCalls).toBe(1);

    const second = await ask(url);
    expect(second?.status).toBe(200);
    expect(await second?.text()).toBe('jpeg-bytes');
    expect(networkCalls).toBe(1); // served from hm-covers-v1 without hitting the Hub
  });

  it('serves hashed /assets/* cache-first on repeat launches with zero network calls', async () => {
    let onFetch: ((event: { request: Request; respondWith: (p: Promise<Response>) => void; waitUntil: (p: Promise<unknown>) => void }) => void) | undefined;
    const stored = new Map<string, Response>();
    let networkCalls = 0;
    runInNewContext(worker, {
      Request,
      Response,
      Headers,
      URL,
      setTimeout,
      clearTimeout,
      self: {
        location: { origin },
        addEventListener(name: string, callback: typeof onFetch) {
          if (name === 'fetch') onFetch = callback;
        },
      },
      caches: {
        open: async () => ({
          match: async (req: Request | string) => stored.get(typeof req === 'string' ? req : req.url)?.clone(),
          put: async (req: Request | string, v: Response) => { stored.set(typeof req === 'string' ? req : req.url, v); },
          keys: async () => [...stored.keys()].map((u) => new Request(u)),
          delete: async (req: Request | string) => stored.delete(typeof req === 'string' ? req : req.url),
        }),
        keys: async () => ['hm-assets-v1'],
        delete: async () => true,
      },
      fetch: async () => {
        networkCalls += 1;
        return new Response('console.log(1)', { status: 200, headers: { 'content-type': 'application/javascript' } });
      },
    });

    const askAsset = async (path: string) => {
      let response: Promise<Response> | undefined;
      onFetch?.({
        request: new Request(`${origin}${path}`),
        respondWith: (p) => { response = p; },
        waitUntil: () => {},
      });
      return await response;
    };

    const assetPath = '/assets/index-abc123.js';
    const first = await askAsset(assetPath);
    expect(first?.status).toBe(200);
    expect(networkCalls).toBe(1);

    // Wait a tick for async cache write
    await new Promise((r) => setTimeout(r, 10));

    const second = await askAsset(assetPath);
    expect(second?.status).toBe(200);
    expect(await second?.text()).toBe('console.log(1)');
    expect(networkCalls).toBe(1); // Cache-first: zero network wait on repeat launch
  });

  it('precaches shell + core offline chunks on SW install and prunes obsolete assets on housekeeping', async () => {
    const builtWorker = worker
      .replace('__BUILD_ID__', '202612140000')
      .replace("'__SHELL_HTML__'", JSON.stringify('<!doctype html><script src="/assets/index-new.js"></script>'))
      .replace("'__OFFLINE_ASSETS__'", JSON.stringify(['/assets/index-new.js', '/assets/Player-new.js']))
      .replace("'__BUILD_ASSETS__'", JSON.stringify(['/assets/index-new.js', '/assets/Player-new.js', '/assets/Search-new.js']));

    let onInstall: ((event: { waitUntil: (p: Promise<unknown>) => void }) => void) | undefined;
    let onFetch: ((event: { request: Request; respondWith: (p: Promise<Response>) => void; waitUntil: (p: Promise<unknown>) => void }) => void) | undefined;
    const buckets = new Map<string, Map<string, Response>>();
    const bucket = (name: string) => {
      let map = buckets.get(name);
      if (!map) buckets.set(name, (map = new Map()));
      return {
        match: async (req: Request | string) => {
          const key = typeof req === 'string' ? new URL(req, origin).href : req.url;
          return map!.get(key)?.clone();
        },
        put: async (req: Request | string, v: Response) => {
          const key = typeof req === 'string' ? new URL(req, origin).href : req.url;
          map!.set(key, v);
        },
        add: async (url: string) => {
          const key = new URL(url, origin).href;
          map!.set(key, new Response(`body:${url}`, { status: 200 }));
        },
        addAll: async (urls: string[]) => {
          for (const url of urls) map!.set(new URL(url, origin).href, new Response(`body:${url}`, { status: 200 }));
        },
        keys: async () => [...map!.keys()].map((u) => new Request(u)),
        delete: async (req: Request | string) => {
          const key = typeof req === 'string' ? new URL(req, origin).href : req.url;
          return map!.delete(key);
        },
      };
    };

    // Seed an obsolete asset from a previous deploy
    bucket('hm-assets-v1').put(`${origin}/assets/index-old.js`, new Response('old', { status: 200 }));

    const scheduled: (() => void)[] = [];
    runInNewContext(builtWorker, {
      Request,
      Response,
      Headers,
      URL,
      setTimeout: (fn: () => void, ms: number) => {
        if (ms === 15000) scheduled.push(fn);
        return 1;
      },
      clearTimeout: () => {},
      self: {
        location: { origin },
        skipWaiting: async () => {},
        clients: { claim: async () => {} },
        addEventListener(name: string, callback: unknown) {
          if (name === 'install') onInstall = callback as typeof onInstall;
          if (name === 'fetch') onFetch = callback as typeof onFetch;
        },
      },
      caches: {
        open: async (name: string) => bucket(name),
        keys: async () => [...buckets.keys()],
        delete: async (name: string) => buckets.delete(name),
      },
      fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    });

    const installWaits: Promise<unknown>[] = [];
    onInstall?.({ waitUntil: (p) => installWaits.push(p) });
    await Promise.all(installWaits);

    const assetsMap = buckets.get('hm-assets-v1')!;
    expect(assetsMap.has(`${origin}/assets/index-new.js`)).toBe(true);
    expect(assetsMap.has(`${origin}/assets/Player-new.js`)).toBe(true);

    // Trigger housekeeping and verify obsolete asset from previous build is pruned
    const hkWaits: Promise<unknown>[] = [];
    onFetch?.({
      request: new Request(`${origin}/api/ping`),
      respondWith: () => {},
      waitUntil: (p) => hkWaits.push(p),
    });
    expect(scheduled).toHaveLength(1);
    scheduled[0]();
    await Promise.all(hkWaits);

    expect(assetsMap.has(`${origin}/assets/index-old.js`)).toBe(false);
    expect(assetsMap.has(`${origin}/assets/index-new.js`)).toBe(true);
    expect(assetsMap.has(`${origin}/assets/Player-new.js`)).toBe(true);
  });

  it('prefers fresh index.html from network for built shell navigation and falls back to embedded SHELL_HTML offline', async () => {
    const builtWorker = worker.replace("'__SHELL_HTML__'", JSON.stringify('<html><meta name="hm-build" content="old"></html>'));
    let onFetch: ((event: { request: Request; respondWith: (p: Promise<Response>) => void; waitUntil: (p: Promise<unknown>) => void }) => void) | undefined;
    let online = true;
    runInNewContext(builtWorker, {
      Request,
      Response,
      Headers,
      URL,
      AbortController,
      setTimeout,
      clearTimeout,
      self: {
        location: { origin },
        addEventListener(name: string, callback: unknown) {
          if (name === 'fetch') onFetch = callback as typeof onFetch;
        },
      },
      caches: {
        open: async () => ({ match: async () => undefined, put: async () => {}, keys: async () => [], delete: async () => true }),
        keys: async () => [],
        delete: async () => true,
      },
      fetch: async () => {
        if (!online) throw new TypeError('Failed to fetch');
        return new Response('<html><meta name="hm-build" content="new"></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
    });

    const nav = () => {
      let resP: Promise<Response> | undefined;
      onFetch?.({
        request: new Request(`${origin}/`, { headers: { accept: 'text/html' } }),
        respondWith: (p) => { resP = p; },
        waitUntil: () => {},
      });
      return resP!;
    };

    expect(await (await nav()).text()).toContain('content="new"');
    online = false;
    expect(await (await nav()).text()).toContain('content="old"');
  });

  it('keeps previous build assets in hm-assets-v1 while an open window tab still runs an older build', async () => {
    const builtWorker = worker
      .replace('__BUILD_ID__', 'build-new')
      .replace("'__SHELL_HTML__'", JSON.stringify('<!doctype html><script src="/assets/index-new.js"></script>'))
      .replace("'__OFFLINE_ASSETS__'", JSON.stringify(['/assets/index-new.js']))
      .replace("'__BUILD_ASSETS__'", JSON.stringify(['/assets/index-new.js']));

    let onFetch: ((event: { request: Request; respondWith: (p: Promise<Response>) => void; waitUntil: (p: Promise<unknown>) => void }) => void) | undefined;
    const assets = new Map<string, Response>([
      [`${origin}/assets/Search-old.js`, new Response('old', { status: 200 })],
      [`${origin}/assets/index-new.js`, new Response('new', { status: 200 })],
    ]);
    let clientBuild = 'build-old';
    const scheduled: (() => void)[] = [];

    runInNewContext(builtWorker, {
      Request,
      Response,
      Headers,
      URL,
      MessageChannel,
      setTimeout: (fn: () => void, ms: number) => {
        if (ms === 15000) {
          scheduled.push(fn);
          return 1;
        }
        return setTimeout(fn, ms);
      },
      clearTimeout,
      self: {
        location: { origin },
        clients: {
          matchAll: async () => [{
            postMessage: (_msg: unknown, transfer: Array<{ postMessage: (msg: unknown) => void }>) => {
              transfer[0].postMessage(clientBuild);
            },
          }],
        },
        addEventListener(name: string, callback: unknown) {
          if (name === 'fetch') onFetch = callback as typeof onFetch;
        },
      },
      caches: {
        open: async (name: string) => ({
          match: async () => undefined,
          put: async () => {},
          keys: async () => (name === 'hm-assets-v1' ? [...assets.keys()].map((u) => new Request(u)) : []),
          delete: async (req: Request | string) => assets.delete(typeof req === 'string' ? req : req.url),
        }),
        keys: async () => ['hm-shell-build-new', 'hm-assets-v1', 'hm-api-v1', 'hm-covers-v1'],
        delete: async () => true,
      },
      fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    });

    const trigger = async () => {
      const waits: Promise<unknown>[] = [];
      onFetch?.({
        request: new Request(`${origin}/api/ping`),
        respondWith: () => {},
        waitUntil: (p) => waits.push(p),
      });
      scheduled.pop()?.();
      await Promise.all(waits);
    };

    await trigger();
    expect(assets.has(`${origin}/assets/Search-old.js`)).toBe(true);

    clientBuild = 'build-new';
    await trigger();
    expect(assets.has(`${origin}/assets/Search-old.js`)).toBe(false);
    expect(assets.has(`${origin}/assets/index-new.js`)).toBe(true);
  });

  it('isolates cached API snapshots per X-HomeMusic-Account header', async () => {
    let onFetch: ((event: { request: Request; respondWith: (p: Promise<Response>) => void; waitUntil: (p: Promise<unknown>) => void }) => void) | undefined;
    const stored = new Map<string, Response>();
    let online = true;
    runInNewContext(worker, {
      Request,
      Response,
      Headers,
      URL,
      setTimeout,
      clearTimeout,
      self: {
        location: { origin },
        addEventListener(name: string, callback: typeof onFetch) {
          if (name === 'fetch') onFetch = callback;
        },
      },
      caches: {
        open: async () => ({
          match: async (k: string) => stored.get(k)?.clone(),
          put: async (k: string, v: Response) => { stored.set(k, v); },
          keys: async () => Array.from(stored.keys()).map((u) => new Request(u)),
          delete: async (k: string) => stored.delete(k),
        }),
        keys: async () => ['hm-api-v1'],
        delete: async () => true,
      },
      fetch: async (req: Request) => {
        if (!online) throw new TypeError('Failed to fetch');
        const acct = req.headers.get('x-homemusic-account') ?? 'anon';
        return new Response(JSON.stringify({ account: acct }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const ask = async (acct: string) => {
      let response: Promise<Response> | undefined;
      onFetch?.({
        request: new Request(`${origin}/api/nd/liked`, { headers: { 'X-HomeMusic-Account': acct } }),
        respondWith: (p) => { response = p; },
        waitUntil: () => {},
      });
      const res = await response;
      await new Promise((r) => setTimeout(r, 10));
      return res;
    };

    expect(await (await ask('1'))?.json()).toEqual({ account: '1' });
    expect(await (await ask('2'))?.json()).toEqual({ account: '2' });

    online = false;
    const off1 = await ask('1');
    expect(off1?.headers.get('x-homemusic-kept')).toBe('1');
    expect(await off1?.json()).toEqual({ account: '1' });

    const off2 = await ask('2');
    expect(off2?.headers.get('x-homemusic-kept')).toBe('1');
    expect(await off2?.json()).toEqual({ account: '2' });

    await expect(ask('3')).rejects.toThrow('Failed to fetch');
  });
});
