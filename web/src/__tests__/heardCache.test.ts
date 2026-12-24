import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListenOut } from '../api/types';
import type { HeardLyricsRecord, HeardTrack } from '../lib/heardStore';
import type { ListenTrack } from '../lib/listenTrack';

const mem = vi.hoisted(() => ({
  tracks: new Map<string, HeardTrack>(),
  lyrics: new Map<string, HeardLyricsRecord>(),
  opfs: new Map<string, Blob>(),
  storage: new Map<string, string>(),
  reachable: true,
  listenCalls: 0,
  streamCalls: 0,
  lastStreamUrl: '',
}));

function makeListenOut(ref: string): ListenOut {
  return {
    ref,
    kind: 'full',
    artist: 'Исполнитель',
    title: `Трек ${ref}`,
    duration_s: 200,
    provider: 'ym',
    bitrate_kbps: 160,
    source: 'ym',
    codec: 'opus',
    sounds_like_kbps: null,
    file_uid: `uid-${ref}`,
    audio_ref: `ym:${ref}`,
    page_url: null,
    nd_song_id: `nd-${ref}`,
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

vi.mock('../lib/idb', () => ({
  createCachedDb: () => ({
    run: async <R>(
      fn: (db: {
        getAll: (store: 'tracks') => Promise<HeardTrack[]>;
        get: (store: 'lyrics', key: string) => Promise<HeardLyricsRecord | undefined>;
        put: (store: 'tracks' | 'lyrics', val: HeardTrack | HeardLyricsRecord) => Promise<void>;
        delete: (store: 'tracks' | 'lyrics', key: string) => Promise<void>;
        clear: (store: 'tracks' | 'lyrics') => Promise<void>;
        getFromIndex: (store: 'lyrics', idx: 'by-song', songId: string) => Promise<HeardLyricsRecord | undefined>;
        getAllFromIndex: (store: 'lyrics', idx: 'by-track', trackId: number) => Promise<HeardLyricsRecord[]>;
      }) => R | Promise<R>,
    ): Promise<R> =>
      await fn({
        getAll: async () => Array.from(mem.tracks.values()),
        get: async (_store, key) => mem.lyrics.get(key),
        put: async (_store, val) => {
          if ('info' in val) mem.tracks.set(val.ref, val);
          else mem.lyrics.set(val.ref, val);
        },
        delete: async (store, key) => {
          if (store === 'tracks') mem.tracks.delete(key);
          else mem.lyrics.delete(key);
        },
        clear: async (store) => {
          if (store === 'tracks') mem.tracks.clear();
          else mem.lyrics.clear();
        },
        getFromIndex: async (_store, _idx, songId) =>
          Array.from(mem.lyrics.values()).find((r) => r.songId === songId),
        getAllFromIndex: async (_store, _idx, trackId) =>
          Array.from(mem.lyrics.values()).filter((r) => r.trackId === trackId),
      }),
  }),
}));

vi.mock('../lib/deviceFiles', () => ({
  readFile: async (folder: string, key: string) => mem.opfs.get(`${folder}/${key}`) ?? null,
  writeFile: async (folder: string, key: string, blob: Blob) => {
    mem.opfs.set(`${folder}/${key}`, blob);
  },
  removeFile: async (folder: string, key: string) => {
    mem.opfs.delete(`${folder}/${key}`);
  },
  removeFolder: async (folder: string) => {
    for (const k of Array.from(mem.opfs.keys())) {
      if (k.startsWith(`${folder}/`)) mem.opfs.delete(k);
    }
  },
  registerCoverAlias: () => {},
  noteCoverKept: () => {},
  roomRanOut: () => false,
}));

vi.mock('../lib/audioBlobs', () => ({
  cachedAudioBlob: () => undefined,
  clearAudioBlobs: () => {},
  openAudioBlob: async (_kind: string, key: string) =>
    mem.opfs.has(`heard/${key}`) ? { status: 'ok' as const, url: `blob:heard:${key}` } : { status: 'missing' as const },
  releaseAudioBlob: () => {},
}));

vi.mock('../lib/offline', () => ({
  fileReplaced: () => {},
  isKeptRef: () => false,
  offlineSupported: () => true,
  translationKey: (id: number, lang: string) => `${id}:${lang}`,
}));

vi.mock('../lib/lyrics', () => ({
  translatePrefs: () => ({ on: false, lang: 'ru', skip: false }),
}));

vi.mock('../lib/trackLyrics', () => ({
  setFallbackDeviceLyrics: () => {},
}));

vi.mock('../api/client', () => ({
  api: {
    listen: async (ref: string) => {
      mem.listenCalls += 1;
      return makeListenOut(ref);
    },
    lyrics: async () => ({ kind: 'plain', lines: [{ text: 'Строка 1' }], track_id: 10, source: 'ym' }),
    lyricsTranslation: async () => null,
  },
  listenStreamUrl: (ref: string) => `/api/listen/stream?ref=${encodeURIComponent(ref)}`,
}));

vi.mock('../lib/reach', () => ({
  hubReachable: () => mem.reachable,
  hubFetch: async (url: string) => {
    mem.streamCalls += 1;
    mem.lastStreamUrl = url;
    return new Response(new Blob(['opus-audio-bytes'], { type: 'audio/ogg' }), {
      status: 200,
      headers: { 'content-type': 'audio/ogg', 'x-homemusic-audio-ref': 'ym:ok' },
    });
  },
}));

function sampleTrack(ref: string): ListenTrack {
  return {
    ref,
    nd_song_id: `nd-${ref}`,
    title: `Песня ${ref}`,
    artist: 'Артист',
    duration_s: 200,
  };
}

describe('heard cache: 70% commit threshold, zero-network wave graduation, and 5-min early-skip grace', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mem.tracks.clear();
    mem.lyrics.clear();
    mem.opfs.clear();
    mem.storage.clear();
    mem.reachable = true;
    mem.listenCalls = 0;
    mem.streamCalls = 0;
    mem.lastStreamUrl = '';

    vi.stubGlobal('localStorage', {
      getItem: (k: string) => mem.storage.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.storage.set(k, v); },
      removeItem: (k: string) => { mem.storage.delete(k); },
    });
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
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

  it('checks 70% real listened time capped at 180s for long mixes', async () => {
    const heard = await import('../lib/heard');
    expect(heard.meetsHeardCommitThreshold(0, 200)).toBe(false);
    expect(heard.meetsHeardCommitThreshold(139_000, 200)).toBe(false);
    expect(heard.meetsHeardCommitThreshold(140_000, 200)).toBe(true);
    // 10-minute DJ mix caps threshold at 180s instead of 420s
    expect(heard.meetsHeardCommitThreshold(179_000, 600)).toBe(false);
    expect(heard.meetsHeardCommitThreshold(180_000, 600)).toBe(true);
    // Unknown duration falls back to 30s real listening
    expect(heard.meetsHeardCommitThreshold(29_000, 0)).toBe(false);
    expect(heard.meetsHeardCommitThreshold(30_000, 0)).toBe(true);
  });

  it('prefetches lookahead in compact q=mobile and promotes at 70% without re-downloading audio', async () => {
    const heard = await import('../lib/heard');
    await heard.initHeard();
    const track = sampleTrack('ym:101');

    heard.prefetchHeardAhead([{ track, ref: track.ref }]);
    await vi.advanceTimersByTimeAsync(4500);

    expect(mem.streamCalls).toBe(1);
    expect(mem.lastStreamUrl).toContain('&q=mobile');
    await vi.waitFor(() => expect(heard.heardRef('ym:101')).toBe('ym:101'));
    expect(heard.isCommittedHeard('ym:101')).toBe(false);

    // Reaching 70% promotes the already-buffered OPFS file in-place with 0 additional network stream calls
    const ok = await heard.commitHeardTrack(track, track.ref);
    expect(ok).toBe(true);
    expect(mem.streamCalls).toBe(1);
    expect(heard.isCommittedHeard('ym:101')).toBe(true);
    expect(heard.heardExcludedRefs()).toContain('ym:101');
  });

  it('graduates a wave reserve blob directly into committed heard cache with zero network calls', async () => {
    const heard = await import('../lib/heard');
    await heard.initHeard();
    const track = sampleTrack('dz:777');
    const blob = new Blob(['wave-opus-copy'], { type: 'audio/ogg' });

    const ok = await heard.commitHeardTrack(track, track.ref, {
      waveCopy: { blob, type: 'audio/ogg', info: makeListenOut(track.ref) },
    });
    expect(ok).toBe(true);
    expect(mem.listenCalls).toBe(0);
    expect(mem.streamCalls).toBe(0);
    expect(mem.opfs.get('heard/dz:777')?.size).toBe(blob.size);
    expect(heard.isCommittedHeard('dz:777')).toBe(true);
    expect(heard.heardPlayableTracks().map((t) => t.ref)).toContain('dz:777');
  });

  it('deletes early-skipped uncommitted tracks after 5 min, cancels on Back, and protects committed tracks', async () => {
    const heard = await import('../lib/heard');
    await heard.initHeard();
    const lookahead = sampleTrack('ym:202');
    const saved = sampleTrack('ym:303');

    // Stage uncommitted lookahead + permanently committed track
    heard.prefetchHeardAhead([{ track: lookahead, ref: lookahead.ref }]);
    await vi.advanceTimersByTimeAsync(4500);
    await vi.waitFor(() => expect(heard.heardRef('ym:202')).toBe('ym:202'));
    await heard.commitHeardTrack(saved, saved.ref, {
      waveCopy: { blob: new Blob(['saved-opus']), type: 'audio/ogg', info: makeListenOut(saved.ref) },
    });

    expect(heard.isCommittedHeard('ym:202')).toBe(false);
    expect(heard.isCommittedHeard('ym:303')).toBe(true);

    // 1. Early skip on uncommitted track, then ⏮ Back undo within 5 minutes -> kept!
    heard.scheduleEarlySkipHeard('ym:202');
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    heard.cancelEarlySkipHeard('ym:202');
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(heard.heardRef('ym:202')).toBe('ym:202');
    expect(mem.opfs.has('heard/ym:202')).toBe(true);

    // 2. Second early skip without undo -> removed from OPFS after 5 minutes
    heard.scheduleEarlySkipHeard('ym:202');
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 200);
    expect(heard.heardRef('ym:202')).toBeUndefined();
    expect(mem.opfs.has('heard/ym:202')).toBe(false);

    // 3. Early skip on ALREADY COMMITTED track -> never deleted by casual skip!
    heard.scheduleEarlySkipHeard('ym:303');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(heard.isCommittedHeard('ym:303')).toBe(true);
    expect(mem.opfs.has('heard/ym:303')).toBe(true);

    // Explicit dislike removes it
    await heard.dropDislikedHeard({ ref: 'ym:303' });
    expect(heard.heardRef('ym:303')).toBeUndefined();
    expect(mem.opfs.has('heard/ym:303')).toBe(false);
  });
});
