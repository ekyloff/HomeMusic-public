import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const headerOf = (map: Record<string, string>) => (name: string) => map[name.toLowerCase()] ?? null;

describe('reach.noteAnswer', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.resetModules();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('document', { hidden: false, addEventListener: vi.fn() });
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('verifies via /api/ping instead of dropping offline on a slow SW cached copy', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const reach = await import('../lib/reach');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const changes: boolean[] = [];
    const off = reach.onHubReach((r) => changes.push(r));

    reach.noteAnswer(200, headerOf({ 'x-homemusic-kept': '1' }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    expect(reach.hubReachable()).toBe(true);
    expect(changes).toEqual([]);
    off();
  });

  it('goes offline when SW kept copy is followed by two failed pings', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 204 })) // initial startup ping
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockRejectedValueOnce(new TypeError('network down'));
    const reach = await import('../lib/reach');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    reach.noteAnswer(200, headerOf({ 'x-homemusic-kept': '1' }));
    await vi.waitFor(() => expect(reach.hubReachable()).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('verifies unmarked gateway 502 via /api/ping before dropping offline while trusting Hub-marked 502', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 204 })) // initial startup ping
      .mockResolvedValueOnce(new Response(null, { status: 204 })) // ping after single stalled gateway 502
      .mockResolvedValueOnce(new Response(null, { status: 502 })) // first failed ping when gateway really cannot reach Hub
      .mockResolvedValueOnce(new Response(null, { status: 502 })); // retry failed ping -> offline
    const reach = await import('../lib/reach');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    reach.noteAnswer(502, headerOf({}));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(reach.hubReachable()).toBe(true);

    reach.noteAnswer(502, headerOf({}));
    await vi.waitFor(() => expect(reach.hubReachable()).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(4);

    reach.noteAnswer(502, headerOf({ 'x-homemusic-hub': '1' }));
    expect(reach.hubReachable()).toBe(true);
  });

  it('does not trigger SLOW_MS /api/ping probes for background hubFetch calls', async () => {
    vi.useFakeTimers();
    try {
      let resolveSlow!: (r: Response) => void;
      fetchMock
        .mockResolvedValueOnce(new Response(null, { status: 204 })) // initial startup ping
        .mockImplementationOnce(() => new Promise<Response>((r) => { resolveSlow = r; }));

      const reach = await import('../lib/reach');
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const pending = reach.hubFetch('/api/listen?ref=lib:323&ahead=head', { background: true });
      await vi.advanceTimersByTimeAsync(6000);
      expect(fetchMock).toHaveBeenCalledTimes(2); // only startup ping + the background fetch itself (no /api/ping)

      resolveSlow(new Response('{}', { status: 200, headers: { 'x-homemusic-hub': '1' } }));
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves account-scoped hm-api-v1 cached copy offline without leaking across accounts', async () => {
    const stored = new Map<string, Response>([
      ['https://hub.test/api/playlists?__hm_acct=7', new Response(JSON.stringify({ owner: 7 }), { status: 200 })],
      ['https://hub.test/api/playlists?__hm_acct=8', new Response(JSON.stringify({ owner: 8 }), { status: 200 })],
    ]);
    vi.stubGlobal('location', { href: 'https://hub.test/#/' });
    vi.stubGlobal('caches', {
      open: async () => ({
        match: async (href: string) => stored.get(href)?.clone(),
      }),
    });
    vi.stubGlobal('navigator', { onLine: false });
    const reach = await import('../lib/reach');
    await vi.waitFor(() => expect(reach.hubReachable()).toBe(false));

    const r7 = await reach.hubFetch('/api/playlists', { headers: { 'X-HomeMusic-Account': '7' } });
    expect(await r7.json()).toEqual({ owner: 7 });

    const r8 = await reach.hubFetch('/api/playlists', { headers: { 'X-HomeMusic-Account': '8' } });
    expect(await r8.json()).toEqual({ owner: 8 });
  });
});
