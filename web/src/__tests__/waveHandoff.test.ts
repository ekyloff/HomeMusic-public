import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlayEventIn, TrackOut, WaveOut, WaveTrackOut } from '../api/types';
import type { ListenTrack } from '../lib/listenTrack';

function makeWaveTrack(ref: string, artist: string, familiar = false): WaveTrackOut {
  return {
    ref,
    source: 'ym',
    id: ref,
    title: `Трек ${ref}`,
    alternate_titles: [],
    artist,
    artists: [artist],
    artist_refs: [`ym:${artist}`],
    credits_complete: true,
    artist_ref: `ym:${artist}`,
    album_ref: null,
    album_title: null,
    album_artist: null,
    duration_s: 200,
    track_no: null,
    disc_no: null,
    isrc: null,
    explicit: false,
    release_date: '2025-01-01',
    cover_url: null,
    cover_small_url: null,
    preview_url: null,
    rank: null,
    spotify_id: null,
    spotify_plays: null,
    corrections: [],
    verified_audio_ref: ref,
    album_bonus: false,
    owned: false,
    versions: 0,
    file: null,
    library_track_id: null,
    release_id: null,
    hub_artist_id: null,
    hub_artist_ids: [],
    nd_song_id: null,
    downloading: false,
    unknown: false,
    unavailable: false,
    added_at: null,
    generator: 'wave',
    generator_title: 'Моя волна',
    familiar,
    sim: 0.9,
  };
}

function makeKeptTrack(ref: string, artist: string): TrackOut {
  const { generator: _g, generator_title: _gt, familiar: _f, sim: _s, ...base } = makeWaveTrack(ref, artist, true);
  return base;
}

const sim = vi.hoisted(() => ({
  reachable: false,
  reachSubs: new Set<(r: boolean) => void>(),
  playSubs: new Set<(e: PlayEventIn) => void>(),
  listenSubs: new Set<() => void>(),
  reserveTracks: [] as WaveTrackOut[],
  heardTracks: [] as ListenTrack[],
  keptTracks: [] as TrackOut[],
  localRefs: new Set<string>(),
  player: {
    track: null as ListenTrack | null,
    queue: [] as ListenTrack[],
    index: 0,
    context: 'other',
    phase: 'paused' as 'paused' | 'playing' | 'resolving' | 'loading' | 'error' | 'ended',
    local: false,
    pending: null as { context: string } | null,
  },
  listenAllCalls: 0,
  replaceUpcomingCalls: [] as ListenTrack[][],
  waveStartMock: vi.fn(),
  waveNextMock: vi.fn(),
}));

vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
  api: {
    waveStart: sim.waveStartMock,
    waveNext: sim.waveNextMock,
  },
}));

vi.mock('../lib/dislikes', () => ({
  isDislikedTrack: () => false,
  ofHiddenArtist: () => false,
}));

vi.mock('../lib/events', () => ({
  hubEvents: { on: () => () => {} },
}));

vi.mock('../lib/heard', () => ({
  heardPlayableTracks: () => sim.heardTracks,
}));

vi.mock('../lib/offline', () => ({
  keptPlayableTracks: () => sim.keptTracks,
}));

vi.mock('../lib/offlineWave', () => ({
  OFFLINE_WAVE: 'wave:offline',
  cancelSkipWaveTrack: () => {},
  graduateWaveTrack: () => {},
  heardWaveTrack: () => {},
  notePersonalWave: () => {},
  offlineWaveTracks: () => sim.reserveTracks,
  readWaveEntryCopy: async () => null,
  scheduleSkipWaveTrack: () => {},
  setWaveBufferingProbe: () => {},
}));

vi.mock('../lib/listenState', () => ({
  onDevice: (t: ListenTrack) => sim.localRefs.has(t.ref),
}));

vi.mock('../lib/listen', () => ({
  getListenState: () => sim.player,
  listStamp: () => 1,
  listenAll: (tracks: ListenTrack[], opts: { context: string }) => {
    sim.listenAllCalls += 1;
    sim.player.queue = [...tracks];
    sim.player.index = 0;
    sim.player.track = tracks[0] ?? null;
    sim.player.context = opts.context;
    sim.player.phase = 'playing';
    sim.player.local = true;
    for (const fn of sim.listenSubs) fn();
  },
  next: () => {},
  onListeningRestored: () => {},
  registerWaveRecoveryHooks: () => {},
  replaceUpcoming: (tracks: ListenTrack[]) => {
    sim.replaceUpcomingCalls.push([...tracks]);
    sim.player.queue = [...sim.player.queue.slice(0, sim.player.index + 1), ...tracks];
    for (const fn of sim.listenSubs) fn();
  },
  setPlayingContext: (ctx: string) => {
    sim.player.context = ctx;
    for (const fn of sim.listenSubs) fn();
  },
  subscribeListening: (fn: () => void) => {
    sim.listenSubs.add(fn);
    return () => sim.listenSubs.delete(fn);
  },
}));

vi.mock('../lib/plays', () => ({
  onPlayEvent: (fn: (e: PlayEventIn) => void) => {
    sim.playSubs.add(fn);
    return () => sim.playSubs.delete(fn);
  },
}));

vi.mock('../lib/reach', () => ({
  hubReachable: () => sim.reachable,
  onHubReach: (fn: (r: boolean) => void) => {
    sim.reachSubs.add(fn);
    return () => sim.reachSubs.delete(fn);
  },
  onHubBack: (fn: () => void) => {
    const wrapped = (r: boolean) => { if (r) fn(); };
    sim.reachSubs.add(wrapped);
    return () => sim.reachSubs.delete(wrapped);
  },
}));

vi.mock('../lib/router', () => ({ navigate: () => {} }));
vi.mock('../lib/taste', () => ({ tastePath: () => '/taste' }));
vi.mock('../lib/ui', () => ({ toast: () => {}, toastError: () => {} }));

describe('wave bidirectional Online <-> Offline handoff & full-device-cache mixer', () => {
  beforeEach(() => {
    sim.reachable = false;
    sim.reachSubs.clear();
    sim.playSubs.clear();
    sim.listenSubs.clear();
    sim.reserveTracks = [];
    sim.heardTracks = [];
    sim.keptTracks = [];
    sim.localRefs.clear();
    sim.listenAllCalls = 0;
    sim.replaceUpcomingCalls = [];
    sim.player = { track: null, queue: [], index: 0, context: 'other', phase: 'paused', local: false, pending: null };
    sim.waveStartMock.mockReset();
    sim.waveNextMock.mockReset();

    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
    vi.stubGlobal('window', { addEventListener: () => {} });
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('blends fresh wave discoveries with heard cache and downloaded lists across modes', async () => {
    sim.reserveTracks = [
      makeWaveTrack('ym:new1', 'Артист А'),
      makeWaveTrack('ym:new2', 'Артист Б'),
      makeWaveTrack('ym:new3', 'Артист В'),
    ];
    sim.heardTracks = [
      { ref: 'ym:heard1', title: 'Кеш 1', artist: 'Артист Г', duration_s: 180 },
    ];
    sim.keptTracks = [
      makeKeptTrack('ym:kept1', 'Артист Д'),
    ];

    const wave = await import('../lib/wave');
    expect(wave.hasOfflineWavePool()).toBe(true);

    const mixed = wave.buildOfflineWaveQueue('normal');
    expect(mixed.map((t) => t.ref)).toHaveLength(5);
    expect(new Set(mixed.map((t) => t.ref))).toEqual(
      new Set(['ym:new1', 'ym:new2', 'ym:new3', 'ym:heard1', 'ym:kept1']),
    );

    // Even when wave reserve is disabled (0 fresh tracks), offline wave still plays across heard + kept cache!
    sim.reserveTracks = [];
    expect(wave.hasOfflineWavePool()).toBe(true);
    const cacheOnly = wave.buildOfflineWaveQueue('normal');
    expect(new Set(cacheOnly.map((t) => t.ref))).toEqual(new Set(['ym:heard1', 'ym:kept1']));
  });

  it('upgrades offline-launched wave:offline to live server session on reconnect without interrupting playback', async () => {
    sim.reserveTracks = [makeWaveTrack('ym:off1', 'Артист 1'), makeWaveTrack('ym:off2', 'Артист 2')];
    sim.heardTracks = [{ ref: 'ym:off3', title: 'Кеш 3', artist: 'Артист 3', duration_s: 210 }];

    const wave = await import('../lib/wave');
    wave.restoreWave(1);
    expect(wave.startOfflineWave()).toBe(true);
    expect(sim.listenAllCalls).toBe(1);
    expect(sim.player.context).toBe('wave:offline');
    const playingDuringOffline = sim.player.track;

    // Record an offline finish event while disconnected
    const offlineEvent: PlayEventIn = {
      event_id: 'ev-off-1',
      ts: '2026-12-24T00:00:00Z',
      kind: 'finish',
      ref: playingDuringOffline?.ref ?? 'ym:off1',
      context: 'wave:offline',
      client: 'pwa',
    };
    for (const fn of sim.playSubs) fn(offlineEvent);

    // Network comes back: waveStart bootstraps wave:srv-1, then waveNext flushes ev-off-1, WITHOUT calling listenAll!
    const serverStart: WaveOut = {
      session_id: 'srv-1',
      title: 'Моя волна',
      mode: 'normal',
      seed: null,
      tracks: [makeWaveTrack('ym:srvA', 'Сервер А'), makeWaveTrack('ym:srvB', 'Сервер Б')],
      pending: false,
      recorded: null,
      tag_filter: {},
    };
    const serverNext: WaveOut = {
      ...serverStart,
      tracks: [makeWaveTrack('ym:srvC', 'Сервер В'), makeWaveTrack('ym:srvD', 'Сервер Г')],
    };
    sim.waveStartMock.mockResolvedValueOnce(serverStart);
    sim.waveNextMock.mockResolvedValueOnce(serverNext);

    sim.reachable = true;
    for (const fn of sim.reachSubs) fn(true);

    await vi.waitFor(() => expect(sim.waveNextMock).toHaveBeenCalledTimes(1));

    // Currently playing track was never restarted (listenAll still called only once!)
    expect(sim.listenAllCalls).toBe(1);
    expect(sim.player.track).toBe(playingDuringOffline);
    expect(sim.player.context).toBe('wave:srv-1');
    expect(sim.waveNextMock.mock.calls[0]?.[0]).toBe('srv-1');
    expect(sim.waveNextMock.mock.calls[0]?.[1]?.played).toEqual([expect.objectContaining({ event_id: 'ev-off-1' })]);
    expect(sim.player.queue.slice(1).map((t) => t.ref)).toEqual(['ym:srvC', 'ym:srvD']);
  });

  it('re-bootstraps seamlessly on 404 expired session and preserves local lookahead on Online -> Offline drop', async () => {
    sim.reachable = true;
    sim.reserveTracks = [makeWaveTrack('ym:res1', 'Резерв 1')];
    sim.heardTracks = [{ ref: 'ym:locAhead', title: 'Предзапас', artist: 'Локальный', duration_s: 190 }];
    sim.localRefs.add('ym:locAhead');

    const initialOut: WaveOut = {
      session_id: 'old-sess',
      title: 'Моя волна',
      mode: 'normal',
      seed: null,
      tracks: [
        makeWaveTrack('ym:cur', 'Текущий'),
        makeWaveTrack('ym:locAhead', 'Локальный'),
        makeWaveTrack('ym:netOnly', 'Сетевой'),
      ],
      pending: false,
      recorded: null,
      tag_filter: {},
    };
    sim.waveStartMock.mockResolvedValueOnce(initialOut);

    const wave = await import('../lib/wave');
    wave.restoreWave(1);
    await wave.startWave(null, 'home_card');
    expect(sim.player.context).toBe('wave:old-sess');

    // 1. Online -> Offline drop: keeps already-buffered ym:locAhead first, replaces uncached ym:netOnly with local mix!
    sim.reachable = false;
    for (const fn of sim.reachSubs) fn(false);
    expect(sim.player.queue[1]?.ref).toBe('ym:locAhead');
    expect(sim.player.queue.map((t) => t.ref)).not.toContain('ym:netOnly');
    expect(sim.player.queue.map((t) => t.ref)).toContain('ym:res1');

    // 2. Accumulate 65 upcoming local tracks + an offline play event, then reconnect after >24h (404):
    // queued must be capped <= 50 (no HTTP 422!), and pending offline events must flush after 404 re-bootstrap!
    sim.player.queue = [
      sim.player.queue[0]!,
      ...Array.from({ length: 65 }, (_, idx) => ({
        ref: `ym:q${idx}`,
        title: `Очередь ${idx}`,
        artist: `Артист ${idx}`,
        duration_s: 180,
      })),
    ];
    for (const fn of sim.playSubs) {
      fn({
        event_id: 'ev-after-24h',
        ts: '2026-12-25T00:00:00Z',
        kind: 'like',
        ref: 'ym:cur',
        context: 'wave:old-sess',
        client: 'pwa',
      });
    }
    const { ApiError } = await import('../api/client');
    sim.waveNextMock
      .mockRejectedValueOnce(new ApiError(404, 'Сессия волны истекла'))
      .mockResolvedValueOnce({
        ...initialOut,
        session_id: 'new-sess',
        tracks: [makeWaveTrack('ym:fresh3', 'Свежий 3')],
      });
    sim.waveStartMock.mockResolvedValueOnce({
      ...initialOut,
      session_id: 'new-sess',
      tracks: [makeWaveTrack('ym:fresh1', 'Свежий 1'), makeWaveTrack('ym:fresh2', 'Свежий 2')],
    });

    sim.reachable = true;
    for (const fn of sim.reachSubs) fn(true);

    await vi.waitFor(() => expect(sim.waveNextMock).toHaveBeenCalledTimes(2));
    // First waveNext call (against old-sess) capped queued to 50 refs instead of sending 65!
    expect(sim.waveNextMock.mock.calls[0]?.[1]?.queued).toHaveLength(50);
    expect(sim.player.context).toBe('wave:new-sess');
    expect(sim.waveStartMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ origin: 'restart', restart_of: 'old-sess' }),
    );
    // Second waveNext call (against new-sess) delivered the preserved ev-after-24h event!
    expect(sim.waveNextMock.mock.calls[1]?.[0]).toBe('new-sess');
    expect(sim.waveNextMock.mock.calls[1]?.[1]?.played).toEqual([
      expect.objectContaining({ event_id: 'ev-after-24h' }),
    ]);
    expect(sim.listenAllCalls).toBe(1);
    expect(sim.player.queue.slice(1).map((t) => t.ref)).toEqual(['ym:fresh3']);
  });
});
