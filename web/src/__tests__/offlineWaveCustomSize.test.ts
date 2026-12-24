import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListenOut, WaveTrackOut } from '../api/types';

const env = vi.hoisted(() => ({
  opfs: new Map<string, Blob>(),
  storage: new Map<string, string>(),
  pinned: new Set<string>(),
  keptRefs: new Set<string>(),
  heardRefs: new Set<string>(),
  candidates: [] as WaveTrackOut[],
  reservePayloads: [] as Array<{ limit: number; exclude?: string[] }>,
  streamUrls: [] as string[],
  reachable: true,
}));

function makeWaveTrack(n: number, ref = `ym:${n}`): WaveTrackOut {
  return {
    ref,
    source: 'ym',
    id: String(n),
    title: `Открытие ${n}`,
    alternate_titles: [],
    artist: `Артист ${n}`,
    artists: [`Артист ${n}`],
    artist_refs: [`ym:a${n}`],
    credits_complete: true,
    artist_ref: `ym:a${n}`,
    album_ref: null,
    album_title: null,
    album_artist: null,
    duration_s: 195,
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
    verified_audio_ref: `ym:${n}`,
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
    generator: 'similar',
    generator_title: 'Похожее',
    familiar: false,
    sim: 0.85,
  };
}

function makeListenOut(ref: string): ListenOut {
  return {
    ref,
    kind: 'full',
    artist: 'Артист',
    title: ref,
    duration_s: 195,
    provider: 'ym',
    bitrate_kbps: 160,
    source: 'ym',
    codec: 'opus',
    sounds_like_kbps: null,
    file_uid: null,
    audio_ref: ref,
    page_url: null,
    nd_song_id: null,
    track_id: null,
    loudness_lufs: -14,
    sample_peak: 0.9,
    music_start_ms: null,
    music_end_ms: null,
    bpm: null,
    musical_key: null,
    stream_url: `/api/listen/stream?ref=${encodeURIComponent(ref)}`,
  };
}

vi.mock('../lib/deviceFiles', () => ({
  noteCoverKept: () => {},
  registerCoverAlias: () => {},
  readFile: async (folder: string, key: string) => env.opfs.get(`${folder}/${key}`) ?? null,
  writeFile: async (folder: string, key: string, blob: Blob) => {
    env.opfs.set(`${folder}/${key}`, blob);
  },
  removeFile: async (folder: string, key: string) => {
    env.opfs.delete(`${folder}/${key}`);
  },
}));

vi.mock('../lib/audioBlobs', () => ({
  cachedAudioBlob: () => undefined,
  clearAudioBlobs: () => {},
  isAudioBlobPinned: (kind: string, key: string) => env.pinned.has(`${kind}:${key}`),
  openAudioBlob: async (_kind: string, key: string) => ({ status: 'ok' as const, url: `blob:wave:${key}` }),
  releaseAudioBlob: () => {},
}));

vi.mock('../lib/heard', () => ({
  SKIP_GRACE_MS: 300_000,
  heardExcludedRefs: () => Array.from(env.heardRefs),
  isCommittedHeard: (ref: string) => env.heardRefs.has(ref),
}));

vi.mock('../lib/offline', () => ({
  isKeptRef: (ref: string) => env.keptRefs.has(ref),
  keptExcludedRefs: () => Array.from(env.keptRefs),
  offlineSupported: () => true,
}));

vi.mock('../lib/reach', () => ({
  hubReachable: () => env.reachable,
  onHubBack: () => () => {},
  hubFetch: async (url: string) => {
    env.streamUrls.push(url);
    const body = new TextEncoder().encode('compact-opus-track');
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'audio/ogg',
        'content-length': String(body.byteLength),
        'x-homemusic-audio-ref': url,
      },
    });
  },
}));

vi.mock('../api/client', () => ({
  api: {
    me: async () => ({ id: 1, username: 'user' }),
    listen: async (ref: string) => makeListenOut(ref),
    waveReserve: async (payload: { limit: number; exclude?: string[] }) => {
      env.reservePayloads.push(payload);
      return env.candidates;
    },
  },
  apiSessionSignal: () => new AbortController().signal,
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  listenStreamUrl: (ref: string) => `/api/listen/stream?ref=${encodeURIComponent(ref)}`,
}));

describe('offlineWave: custom 1..500 size, revolving N/N slots, pinned deferred delete, and 5-min skip grace', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    env.opfs.clear();
    env.storage.clear();
    env.pinned.clear();
    env.keptRefs.clear();
    env.heardRefs.clear();
    env.candidates = [];
    env.reservePayloads = [];
    env.streamUrls = [];
    env.reachable = true;

    vi.stubGlobal('localStorage', {
      getItem: (k: string) => env.storage.get(k) ?? null,
      setItem: (k: string, v: string) => { env.storage.set(k, v); },
      removeItem: (k: string) => { env.storage.delete(k); },
    });
    vi.stubGlobal('window', {
      addEventListener: () => {},
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: () => 1,
    });
    vi.stubGlobal('document', {
      hidden: false,
      addEventListener: () => {},
      createElement: () => ({ canPlayType: () => 'probably' }),
    });
    vi.stubGlobal('navigator', { storage: { persist: async () => true } });
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('clamps custom reserve sizes cleanly across 0..500', async () => {
    const mod = await import('../lib/offlineWave');
    expect(mod.clampWaveReserveSize(0)).toBe(0);
    expect(mod.clampWaveReserveSize(-15)).toBe(0);
    expect(mod.clampWaveReserveSize(Number.NaN)).toBe(0);
    expect(mod.clampWaveReserveSize(1)).toBe(1);
    expect(mod.clampWaveReserveSize(30)).toBe(30);
    expect(mod.clampWaveReserveSize(75)).toBe(75);
    expect(mod.clampWaveReserveSize(500)).toBe(500);
    expect(mod.clampWaveReserveSize(999)).toBe(500);
  });

  it('excludes already-cached heard/kept tracks, frees N/N slot on 70% graduation, and defers OPFS delete while pinned', async () => {
    env.keptRefs.add('ym:1');
    env.heardRefs.add('ym:2');
    env.candidates = [makeWaveTrack(1), makeWaveTrack(2), makeWaveTrack(3), makeWaveTrack(4), makeWaveTrack(5)];

    const mod = await import('../lib/offlineWave');
    mod.setOfflineWaveAccount(1);
    await vi.advanceTimersByTimeAsync(50);

    const resizePromise = mod.setWaveReserveSize(3);
    await vi.advanceTimersByTimeAsync(1000);
    await resizePromise;

    // Only uncached discoveries ym:3, ym:4, ym:5 fill the 3/3 slots; all downloaded in compact q=mobile
    expect(mod.offlineWaveTracks().map((t) => t.ref)).toEqual(['ym:3', 'ym:4', 'ym:5']);
    expect(env.streamUrls.every((u) => u.includes('&q=mobile'))).toBe(true);
    expect(env.reservePayloads[0]?.exclude).toEqual(expect.arrayContaining(['ym:1', 'ym:2']));

    // Simulate active playback pinning ym:3 when 70% threshold fires: slot frees 3/3 -> 2/3 immediately,
    // while raw OPFS file stays alive until unpinned so the remaining 30% of the song never cuts off!
    env.pinned.add('wave:1:ym:3');
    const copy = await mod.readWaveEntryCopy('ym:3');
    expect(copy?.blob.size).toBeGreaterThan(0);

    env.candidates = [makeWaveTrack(6)];
    mod.graduateWaveTrack('ym:3');
    expect(mod.offlineWaveTracks().map((t) => t.ref)).toEqual(['ym:4', 'ym:5']);
    expect(env.opfs.has('wave/1:ym:3')).toBe(true);

    // Unpin after track finishes and let background top-up refill 2/3 -> 3/3 with ym:6
    env.pinned.delete('wave:1:ym:3');
    await vi.advanceTimersByTimeAsync(9000);
    expect(mod.offlineWaveTracks().map((t) => t.ref)).toEqual(['ym:4', 'ym:5', 'ym:6']);
    expect(env.opfs.has('wave/1:ym:3')).toBe(false);
  });

  it('supports 5-minute undoable skip deletion and refills freed slot once timer expires', async () => {
    env.candidates = [makeWaveTrack(10), makeWaveTrack(11)];
    const mod = await import('../lib/offlineWave');
    mod.setOfflineWaveAccount(1);
    await vi.advanceTimersByTimeAsync(50);

    const p = mod.setWaveReserveSize(2);
    await vi.advanceTimersByTimeAsync(600);
    await p;
    expect(mod.offlineWaveTracks().map((t) => t.ref)).toEqual(['ym:10', 'ym:11']);

    // Early skip ym:10 -> hidden from fresh wave picks, but still playable via waveAudio for ⏮ Back within 5 min
    mod.scheduleSkipWaveTrack('ym:10');
    expect(mod.offlineWaveTracks().map((t) => t.ref)).toEqual(['ym:11']);
    expect(mod.waveAudio('ym:10')).not.toBeNull();

    // Undo via ⏮ Back restores slot 2/2
    mod.cancelSkipWaveTrack('ym:10');
    expect(mod.offlineWaveTracks().map((t) => t.ref)).toEqual(['ym:10', 'ym:11']);

    // Skip again and let 5 minutes expire -> OPFS file removed and slot topped up with ym:12
    env.candidates = [makeWaveTrack(12)];
    mod.scheduleSkipWaveTrack('ym:10');
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 3000);
    expect(env.opfs.has('wave/1:ym:10')).toBe(false);
    expect(mod.offlineWaveTracks().map((t) => t.ref)).toEqual(['ym:11', 'ym:12']);
  });
});
