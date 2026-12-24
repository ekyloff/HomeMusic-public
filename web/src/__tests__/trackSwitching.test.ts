import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  claimManual: vi.fn(),
  releaseManual: vi.fn(() => Promise.resolve({ ok: true })),
  confirmManual: vi.fn(() => Promise.resolve({ ok: true })),
  listenApi: vi.fn(),
  warmArtists: vi.fn(() => Promise.resolve()),
  pauseHeard: vi.fn(),
  reachable: true,
  recheckHub: vi.fn(() => Promise.resolve(true)),
  toast: vi.fn(),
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
    claimManual: mocks.claimManual,
    releaseManual: mocks.releaseManual,
    confirmManual: mocks.confirmManual,
    listen: mocks.listenApi,
    warmArtists: mocks.warmArtists,
  },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  isAbort: (e: unknown) => e instanceof DOMException && e.name === 'AbortError',
  listenStreamUrl: (ref: string) => `/api/listen/stream?ref=${encodeURIComponent(ref)}`,
}));

vi.mock('../lib/events', () => ({
  hubEvents: { on: () => () => {} },
}));

vi.mock('../lib/reach', () => ({
  hubFetch: vi.fn(() => Promise.resolve(new Response('{}', { status: 200 }))),
  hubReachable: () => mocks.reachable,
  onHubBack: () => () => {},
  onHubReach: () => () => {},
  recheckHub: mocks.recheckHub,
}));

vi.mock('../lib/manualQueue', () => ({
  onManualQueueChange: () => () => {},
  pendingManualQueue: () => [],
  refreshManualQueue: () => Promise.resolve(),
  removeManualQueue: () => Promise.resolve(0),
  restoreManualQueue: () => Promise.resolve(),
}));

vi.mock('../lib/listenStore', () => ({
  dropQueue: () => Promise.resolve(),
  loadQueue: () => Promise.resolve(null),
  saveQueue: () => Promise.resolve(),
}));

vi.mock('../lib/offline', () => ({
  dropKept: () => Promise.resolve(),
  initOffline: () => Promise.resolve(),
  keptAudioUrl: () => undefined,
  keptInfo: () => null,
  keptPlays: () => false,
  keptRef: (t: { ref: string }) => t.ref,
  openKept: () => Promise.resolve(null),
}));

vi.mock('../lib/heard', () => ({
  cancelEarlySkipHeard: () => {},
  commitHeardTrack: () => Promise.resolve(false),
  dropHeard: () => Promise.resolve(),
  heardAudioUrl: () => undefined,
  heardCacheEnabled: () => true,
  heardInfo: () => null,
  heardPlays: () => false,
  heardRef: () => undefined,
  initHeard: () => Promise.resolve(),
  meetsHeardCommitThreshold: () => false,
  noteHeard: () => {},
  openHeard: () => Promise.resolve(null),
  pauseHeard: mocks.pauseHeard,
  prefetchHeardAhead: () => {},
  scheduleEarlySkipHeard: () => {},
  setHeardBufferingProbe: () => {},
}));

vi.mock('../lib/offlineWave', () => ({
  OFFLINE_WAVE: 'wave:offline',
  dropWaveAudio: () => Promise.resolve(),
  openWaveAudio: () => Promise.resolve(null),
  waveAudio: () => null,
}));

vi.mock('../lib/audioBlobs', () => ({
  audioBlobId: (kind: string, key: string) => `${kind}:${key}`,
  pinAudioBlob: () => {},
  pinOutgoingAudioBlob: () => {},
}));

vi.mock('../lib/dislikes', () => ({
  ofHiddenArtist: () => false,
}));

vi.mock('../lib/ui', () => ({
  toast: mocks.toast,
}));

class FakeAudio extends EventTarget {
  static instances: FakeAudio[] = [];
  src = '';
  preload = 'auto';
  volume = 1;
  muted = false;
  paused = true;
  ended = false;
  seeking = false;
  currentTime = 0;
  duration = 180;
  playbackRate = 1;
  readyState = 0;
  networkState = 1;
  error: MediaError | null = null;
  buffered = { length: 0, end: () => 0 };
  playCalls = 0;

  constructor() {
    super();
    FakeAudio.instances.push(this);
  }

  getAttribute(name: string) {
    return name === 'src' && this.src ? this.src : null;
  }

  removeAttribute(name: string) {
    if (name === 'src') this.src = '';
  }

  load() {
    this.readyState = 0;
  }

  pause() {
    const wasPlaying = !this.paused;
    this.paused = true;
    if (wasPlaying) this.dispatchEvent(new Event('pause'));
  }

  play() {
    this.playCalls++;
    this.paused = false;
    return Promise.resolve();
  }

  emitReadyAndPlay() {
    this.readyState = 4; // HAVE_ENOUGH_DATA
    this.paused = false;
    this.dispatchEvent(new Event('playing'));
    this.dispatchEvent(new Event('canplay'));
  }
}

function makeTrack(n: number) {
  return {
    ref: `dz:${n}`,
    title: `Track ${n}`,
    artist: `Artist ${n}`,
    duration_s: 180,
  };
}

describe('track switching races, manual queue and pause during transition', () => {
  let listenMod: typeof import('../lib/listen');
  let stateMod: typeof import('../lib/listenState');

  beforeEach(async () => {
    FakeAudio.instances = [];
    mocks.claimManual.mockReset();
    mocks.releaseManual.mockReset();
    mocks.releaseManual.mockResolvedValue({ ok: true });
    mocks.listenApi.mockReset();
    mocks.pauseHeard.mockReset();
    mocks.reachable = true;
    mocks.recheckHub.mockReset();
    mocks.recheckHub.mockResolvedValue(true);
    mocks.toast.mockReset();
    mocks.listenApi.mockImplementation((ref: string) =>
      Promise.resolve({ kind: 'full', stream_url: `/api/listen/stream?ref=${ref}`, file_uid: `uid-${ref}` }),
    );

    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('HTMLMediaElement', { HAVE_NOTHING: 0, HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3, HAVE_ENOUGH_DATA: 4 });
    vi.stubGlobal('MediaError', { MEDIA_ERR_DECODE: 3, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 });
    vi.stubGlobal('window', {
      location: { href: 'http://localhost/#/', origin: 'http://localhost', hash: '#/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
      matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
    });
    vi.stubGlobal('location', { hash: '#/' });
    vi.stubGlobal('document', {
      hidden: false,
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      maxTouchPoints: 0,
      mediaSession: {
        playbackState: 'none',
        metadata: null,
        setActionHandler: vi.fn(),
        setPositionState: vi.fn(),
      },
    });
    vi.stubGlobal('MediaMetadata', class { title = ''; constructor(init: { title: string }) { this.title = init.title; } });

    vi.resetModules();
    stateMod = await import('../lib/listenState');
    listenMod = await import('../lib/listen');
    stateMod.rt.sessionAccount = 1;
  });

  afterEach(() => {
    listenMod?.stopListening();
    vi.unstubAllGlobals();
  });

function asFakeAudio(el: HTMLAudioElement | null): FakeAudio {
  if (!(el instanceof FakeAudio)) throw new Error('expected FakeAudio');
  return el;
}

  it('handles rapid Next -> Next -> Prev without starting stale tracks and measures UI vs audio latency', async () => {
    const queue = [makeTrack(1), makeTrack(2), makeTrack(3), makeTrack(4)];
    listenMod.listen(queue[0], queue, 'playlist', 'playlist');
    const deckA = asFakeAudio(stateMod.rt.audio);
    deckA.emitReadyAndPlay();
    expect(stateMod.getListenState().phase).toBe('playing');
    expect(stateMod.getListenState().track?.ref).toBe('dz:1');

    // Rapid burst: Next -> Track 2, Next -> Track 3, Prev -> Track 2
    listenMod.next();
    expect(stateMod.getListenState().pending?.track.ref).toBe('dz:2');
    const standby = asFakeAudio(stateMod.rt.standby);
    expect(standby.src).toContain('dz%3A2');

    listenMod.next();
    expect(stateMod.getListenState().pending?.track.ref).toBe('dz:3');
    expect(standby.src).toContain('dz%3A3');

    listenMod.prev();
    expect(stateMod.getListenState().pending?.track.ref).toBe('dz:2');
    expect(standby.src).toContain('dz%3A2');

    const beforeAudio = listenMod.getLastTransitionMetrics();
    expect(beforeAudio?.ref).toBe('dz:2');
    expect(beforeAudio?.uiMs).toBeLessThan(50);
    expect(beforeAudio?.audioMs).toBeNull();

    // Standby finishes buffering for Track 2 -> promotes cleanly
    standby.emitReadyAndPlay();
    expect(stateMod.getListenState().track?.ref).toBe('dz:2');
    expect(stateMod.getListenState().pending).toBeNull();
    expect(stateMod.getListenState().phase).toBe('playing');

    const afterAudio = listenMod.getLastTransitionMetrics();
    expect(afterAudio?.ref).toBe('dz:2');
    expect(afterAudio?.audioMs).not.toBeNull();
    expect(afterAudio!.audioMs!).toBeGreaterThanOrEqual(afterAudio!.uiMs);
  });

  it('advances smoothly across manual queue on rapid Next while claim is in flight', async () => {
    const queue = [makeTrack(1), makeTrack(2)];
    const m1 = makeTrack(101);
    const m2 = makeTrack(102);

    let resolveM1!: (v: { ok: boolean }) => void;
    let resolveM2!: (v: { ok: boolean }) => void;
    mocks.claimManual
      .mockImplementationOnce(() => new Promise((r) => { resolveM1 = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveM2 = r; }));

    listenMod.listen(queue[0], queue, 'playlist', 'playlist');
    asFakeAudio(stateMod.rt.audio).emitReadyAndPlay();

    stateMod.setState({
      manualQueue: [
        { key: 'm1', id: 101, track: m1 },
        { key: 'm2', id: 102, track: m2 },
      ],
    });

    // First Next: immediately shows M1 pending while claiming over slow network
    listenMod.next();
    expect(stateMod.getListenState().pending?.track.ref).toBe('dz:101');
    expect(mocks.claimManual).toHaveBeenCalledTimes(1);

    // Second Next BEFORE M1 claim resolves: skips M1 and starts claiming M2 immediately
    listenMod.next();
    expect(stateMod.getListenState().pending?.track.ref).toBe('dz:102');
    expect(mocks.claimManual).toHaveBeenCalledTimes(2);

    // Late M1 claim resolution must NOT hijack playback and must release the stale server claim
    resolveM1({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.releaseManual).toHaveBeenCalledWith(101, expect.any(String));
    expect(stateMod.getListenState().pending?.track.ref).toBe('dz:102');

    // Third Next while M2 is claiming: skips M2 and moves to automatic Track 2
    listenMod.next();
    expect(stateMod.getListenState().pending?.track.ref).toBe('dz:2');

    // Late M2 claim resolution also releases cleanly and never overwrites Track 2
    resolveM2({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.releaseManual).toHaveBeenCalledWith(102, expect.any(String));
    expect(stateMod.getListenState().pending?.track.ref).toBe('dz:2');
  });

  it('cancels pending standby track on both explicit pause and external OS audio focus pause', () => {
    const queue = [makeTrack(1), makeTrack(2), makeTrack(3)];
    listenMod.listen(queue[0], queue, 'playlist', 'playlist');
    const deckA = asFakeAudio(stateMod.rt.audio);
    deckA.emitReadyAndPlay();

    // Start standby switch to Track 2, then pause explicitly
    listenMod.next();
    expect(stateMod.getListenState().pending?.track.ref).toBe('dz:2');
    const standby = asFakeAudio(stateMod.rt.standby);

    listenMod.pause();
    expect(stateMod.getListenState().phase).toBe('paused');
    expect(stateMod.getListenState().pending).toBeNull();
    // Even if standby somehow fires playing/canplay later, stale Track 2 must NEVER start
    standby.emitReadyAndPlay();
    expect(stateMod.getListenState().track?.ref).toBe('dz:1');
    expect(stateMod.getListenState().phase).toBe('paused');

    // Resume Track 1, trigger standby switch to Track 2, then simulate external OS pause (e.g. phone call / headset)
    listenMod.toggle();
    deckA.emitReadyAndPlay();
    listenMod.next();
    expect(stateMod.getListenState().pending?.track.ref).toBe('dz:2');

    deckA.pause();
    expect(stateMod.getListenState().phase).toBe('paused');
    expect(stateMod.getListenState().pending).toBeNull();
    standby.emitReadyAndPlay();
    expect(stateMod.getListenState().track?.ref).toBe('dz:1');
  });

  it('pauses immediately without a fade timer when pausing during resolving before audio buffers', () => {
    const queue = [makeTrack(1)];
    listenMod.listen(queue[0], queue, 'playlist', 'playlist');
    const deckA = asFakeAudio(stateMod.rt.audio);
    expect(stateMod.getListenState().phase).toBe('resolving');
    expect(deckA.readyState).toBe(0);

    listenMod.pause();
    expect(stateMod.getListenState().phase).toBe('paused');
    expect(deckA.paused).toBe(true);
  });

  it('switches immediately without standby on mobile (Android WebView) and pauses background heard downloads', async () => {
    vi.stubGlobal('window', {
      location: { href: 'http://localhost/#/', origin: 'http://localhost', hash: '#/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    });
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; 2109119DG) AppleWebKit/537.36 HomeMusicAndroid/2026.12.41-r2',
      maxTouchPoints: 5,
      mediaSession: {
        playbackState: 'none',
        metadata: null,
        setActionHandler: vi.fn(),
        setPositionState: vi.fn(),
      },
    });
    vi.resetModules();
    stateMod = await import('../lib/listenState');
    listenMod = await import('../lib/listen');
    stateMod.rt.sessionAccount = 1;

    const queue = [makeTrack(1), makeTrack(2)];
    listenMod.listen(queue[0], queue, 'liked', 'liked');
    asFakeAudio(stateMod.rt.audio).emitReadyAndPlay();
    expect(stateMod.getListenState().track?.ref).toBe('dz:1');

    mocks.pauseHeard.mockClear();
    listenMod.listenAll([makeTrack(10), makeTrack(11)], { context: 'artist', listId: 'artist:177', shuffleMode: 'off' });
    expect(stateMod.getListenState().pending).toBeNull();
    expect(stateMod.getListenState().track?.ref).toBe('dz:10');
    expect(mocks.pauseHeard).toHaveBeenCalled();
  });

  it('rechecks Hub in listenAll when offline flag is stale before refusing playback', async () => {
    mocks.reachable = false;
    mocks.recheckHub.mockImplementation(async () => {
      mocks.reachable = true;
      return true;
    });
    listenMod.listenAll([makeTrack(20), makeTrack(21)], { context: 'artist', listId: 'artist:177', shuffleMode: 'off' });
    expect(mocks.recheckHub).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(stateMod.getListenState().track?.ref).toBe('dz:20'));
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});
