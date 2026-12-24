import { useSyncExternalStore } from 'react';
import { ApiError, api } from '../api/client';
import type { MixMode, PlayEventIn, TrackOut, WaveOrigin, WaveOut, WaveSeedIn, WaveTagFilter, WaveTrackOut } from '../api/types';
import { isDislikedTrack, ofHiddenArtist } from './dislikes';
import { hubEvents } from './events';
import { heardPlayableTracks } from './heard';
import {
  getListenState,
  listStamp,
  listenAll,
  next,
  onListeningRestored,
  registerWaveRecoveryHooks,
  replaceUpcoming,
  setPlayingContext,
  subscribeListening,
} from './listen';
import { onDevice } from './listenState';
import type { ListenTrack } from './listenTrack';
import { keptPlayableTracks } from './offline';
import {
  OFFLINE_WAVE,
  cancelSkipWaveTrack,
  graduateWaveTrack,
  heardWaveTrack,
  notePersonalWave,
  offlineWaveTracks,
  readWaveEntryCopy,
  scheduleSkipWaveTrack,
  setWaveBufferingProbe,
} from './offlineWave';
import { onPlayEvent } from './plays';
import { hubReachable, onHubBack, onHubReach } from './reach';
import { navigate } from './router';
import { tastePath } from './taste';
import { toast, toastError } from './ui';

/** «Моя волна»: one continuous stream across online and offline.
 *
 * - Online (`wave:<session_id>`): the Hub picks 5 tracks at a time (`POST /api/wave/start`, `POST /api/wave/{id}/next`),
 *   adapting immediately after every start, skip, finish, ♥, mode switch, or tag filter.
 * - Offline (`wave:offline` or seamless reserve takeover): mixes the entire device cache — fresh uncached discoveries
 *   from `offlineWave` (`wave/`) interleaved with cached familiar songs from `heard/` and `audio/` («Любимое» &
 *   playlists) according to the active Wave character mode, with artist spacing and zero repeats.
 * - Bidirectional handoff:
 *   * `Online -> Offline`: instant switch to local device mix without dead air (preserving any already-buffered
 *     upcoming local tracks in queue).
 *   * `Offline -> Online`: seamlessly starts or resumes the server Wave session on reconnect (including after `wave:offline`
 *     cold launch or 24h `404` session expiry), flushing accumulated offline events and splicing live picks into the
 *     upcoming queue WITHOUT interrupting the currently playing `<audio>`! */

const RETRY_MS = 4000;
const OFFLINE_QUEUE_BATCH = 40;
const MAX_QUEUED_NEXT = 50;
const MAX_PLAYED_BATCH = 200;
const OFFLINE_ARTIST_GAP = 4;

interface Session {
  /** Empty string `''` when started offline (`wave:offline`) until upgraded on reconnect. */
  id: string;
  title: string;
  context: string;
  personal: boolean;
  mode?: MixMode;
  pendingMode?: MixMode;
  tagFilter?: WaveTagFilter;
  pendingTagFilter?: WaveTagFilter;
  usingReserve?: boolean;
  refs: Set<string>;
  songs: Set<string>;
  /** events of the wave's tracks not yet handed to the Hub */
  pending: PlayEventIn[];
  inFlight: PlayEventIn[];
  busy: boolean;
  again: boolean;
  refillAt?: ListenTrack;
}

let session: Session | null = null;
let pendingSession: Session | null = null;
let sessionAccount: number | null = null;
let draftMode: MixMode = 'normal';
let draftTagFilter: WaveTagFilter = {};
const SESSION_KEY = 'hm-wave-session:';
let starting: string | null = null;
const subscribers = new Set<() => void>();
let snapshot: {
  title: string | null;
  personal: boolean;
  starting: string | null;
  usingReserve: boolean;
  mode: MixMode | null;
  tagFilter: WaveTagFilter;
} = {
  title: null,
  personal: false,
  starting: null,
  usingReserve: false,
  mode: null,
  tagFilter: {},
};

setWaveBufferingProbe(() => {
  const s = getListenState();
  return !s.local && (s.phase === 'resolving' || s.phase === 'loading');
});

function emit() {
  persistWave();
  snapshot = {
    title: session?.title ?? null,
    personal: !!session?.personal,
    starting,
    usingReserve: !!session?.usingReserve,
    mode: session?.mode ?? null,
    tagFilter: session?.tagFilter ?? draftTagFilter,
  };
  for (const fn of subscribers) fn();
}

function persistWave() {
  if (sessionAccount === null) return;
  try {
    const key = SESSION_KEY + sessionAccount;
    if (!session) localStorage.removeItem(key);
    else {
      localStorage.setItem(
        key,
        JSON.stringify({
          id: session.id,
          context: session.context,
          title: session.title,
          personal: session.personal,
          mode: session.mode,
          tagFilter: session.tagFilter,
          usingReserve: session.usingReserve,
          refs: Array.from(session.refs).slice(-600),
          songs: Array.from(session.songs).slice(-600),
          pending: [...session.inFlight, ...session.pending],
        }),
      );
    }
  } catch { /* The current wave can still play without storage. */ }
}

/** Continue the same wave session (online `wave:<id>` OR offline `wave:offline`), including unacknowledged events. */
export function restoreWave(account: number | null) {
  if (sessionAccount === account) return;
  sessionAccount = account;
  draftTagFilter = {};
  restorePlayerWave();
}

export function restorePlayerWave() {
  session = null;
  pendingSession = null;
  const account = sessionAccount;
  const st = getListenState();
  if (account !== null && st.track && st.context.startsWith('wave:')) {
    const isOfflineCtx = st.context === OFFLINE_WAVE;
    const id = isOfflineCtx ? '' : st.context.slice('wave:'.length);
    let saved: {
      id?: string;
      context?: string;
      title?: string;
      personal?: boolean;
      mode?: MixMode;
      tagFilter?: WaveTagFilter;
      usingReserve?: boolean;
      refs?: string[];
      songs?: string[];
      pending?: PlayEventIn[];
    } | null = null;
    try {
      saved = JSON.parse(localStorage.getItem(SESSION_KEY + account) ?? 'null');
    } catch { /* rebuild from the queue */ }
    if (saved && saved.id !== id && saved.context !== st.context) saved = null;
    session = {
      id,
      title: typeof saved?.title === 'string' ? saved.title : 'Моя волна',
      context: st.context,
      personal: isOfflineCtx ? true : saved?.personal === true,
      mode: saved?.mode ?? draftMode,
      tagFilter: saved?.tagFilter && typeof saved.tagFilter === 'object' ? saved.tagFilter : {},
      usingReserve: isOfflineCtx || saved?.usingReserve === true,
      refs: new Set([
        ...(Array.isArray(saved?.refs) ? saved.refs.filter((r): r is string => typeof r === 'string') : []),
        ...st.queue.map((t) => t.ref),
      ]),
      songs: new Set(Array.isArray(saved?.songs) ? saved.songs.filter((r): r is string => typeof r === 'string') : []),
      pending: Array.isArray(saved?.pending) ? saved.pending.filter((e) => e && typeof e.event_id === 'string') : [],
      inFlight: [],
      busy: false,
      again: false,
    };
    if (session.personal) {
      if (id) notePersonalWave(id);
      if (!hubReachable()) playFromReserve(session);
      else if (isOfflineCtx || session.usingReserve) reconnectWave();
    }
  }
  emit();
}

onListeningRestored(restorePlayerWave);
if (typeof window !== 'undefined') window.addEventListener('pagehide', persistWave);

function subscribe(fn: () => void) {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
}

export function useWave() {
  return useSyncExternalStore(subscribe, () => snapshot);
}

export const seedKey = (seed?: WaveSeedIn | null) =>
  (seed?.by_artist ? 'artist:' : '') + (seed?.ref ?? seed?.nd_song_id ?? seed?.artist_ref ?? seed?.nd_artist_id ?? '');

type SeedTrack = { ref?: string | null; nd_song_id?: string | null; artist_ref?: string | null };
export function trackSeed(t: SeedTrack): WaveSeedIn | null {
  const ref = t.ref?.trim();
  if (ref && /^(dz|sp|ym|lib|nd):.+/.test(ref)) return { ref };
  const id = t.nd_song_id?.trim();
  if (id) return { nd_song_id: id };
  return ref && /^file:[^:]+:.+/.test(ref) ? { ref } : null;
}
export function artistSeed(t: SeedTrack): WaveSeedIn | null {
  const ref = t.artist_ref?.trim();
  if (ref && /^(dz|sp|ym|artist):.+/.test(ref)) return { artist_ref: ref };
  const track = trackSeed(t);
  return track && !track.ref?.startsWith('file:') ? { ...track, by_artist: true } : null;
}

const listenTrack = (t: WaveTrackOut): ListenTrack => ({
  ref: t.ref,
  nd_song_id: t.nd_song_id,
  library_track_id: t.library_track_id,
  title: t.title,
  artist: t.artists?.length ? t.artists.join(', ') : t.artist,
  cover_url: t.cover_url,
  cover_small_url: t.cover_small_url,
  album_ref: t.album_ref,
  artist_ref: t.artist_ref,
  artists: (t.artists?.length ? t.artists : [t.artist]).map((name) => ({
    name,
    ...(t.artists?.length && name === t.artist && t.artist_ref ? { ref: t.artist_ref } : {}),
  })),
  album: t.album_title ?? undefined,
  isrc: t.isrc ?? undefined,
  year: t.release_date ? Number(t.release_date.slice(0, 4)) || undefined : undefined,
  duration_s: t.duration_s,
});

const fromKeptTrackOut = (t: TrackOut): ListenTrack => ({
  ref: t.ref,
  nd_song_id: t.nd_song_id,
  library_track_id: t.library_track_id,
  file: t.file,
  verified_audio_ref: t.verified_audio_ref,
  title: t.title,
  artist: t.artists?.length ? t.artists.join(', ') : t.artist,
  cover_url: t.cover_url,
  cover_small_url: t.cover_small_url,
  album_ref: t.album_ref,
  artist_ref: t.artist_ref,
  artists: (t.artists?.length ? t.artists : [t.artist]).map((name) => ({
    name,
    ...(t.artists?.length && name === t.artist && t.artist_ref ? { ref: t.artist_ref } : {}),
  })),
  album: t.album_title ?? undefined,
  isrc: t.isrc ?? undefined,
  year: t.release_date ? Number(t.release_date.slice(0, 4)) || undefined : undefined,
  duration_s: t.duration_s,
});

function rememberTracks(s: Session, tracks: readonly { ref: string; nd_song_id?: string | null }[]) {
  for (const t of tracks) {
    s.refs.add(t.ref);
    if (t.nd_song_id) s.songs.add(t.nd_song_id);
  }
}

function remember(s: Session, w: WaveOut) {
  rememberTracks(s, w.tracks);
}

// --- Full-device-cache Offline Wave Mixer (`wave/` fresh pool + `heard/` + `audio/` kept lists) --------------

function canonicalDeviceId(t: ListenTrack): string {
  if (t.library_track_id != null) return `lib:${t.library_track_id}`;
  if (t.nd_song_id) return `nd:${t.nd_song_id}`;
  return t.ref;
}

function artistKeysOf(t: ListenTrack): string[] {
  const raw = t.artists?.length ? t.artists.map((a) => a.name) : t.artist.split(',');
  return raw.map((s) => s.trim().toLocaleLowerCase('ru')).filter(Boolean);
}

function blockedOfflineTrack(t: ListenTrack): boolean {
  return (
    !!t.unavailable
    || ofHiddenArtist(t)
    || isDislikedTrack({ track_id: t.library_track_id, ref: t.ref, nd_song_id: t.nd_song_id })
  );
}

/** True whenever ANY local audio exists on this device (`wave/` pool, `heard/` cache, or `audio/` downloaded lists). */
export function hasOfflineWavePool(): boolean {
  if (offlineWaveTracks().some((t) => !blockedOfflineTrack(listenTrack(t)))) return true;
  if (heardPlayableTracks().some((t) => !blockedOfflineTrack(t))) return true;
  return keptPlayableTracks().some((t) => !blockedOfflineTrack(fromKeptTrackOut(t)));
}

function shuffleCopy<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Build a balanced Offline Wave queue blending fresh `wave/` discoveries with the entire local device cache
 * (`heard/` + `audio/` «Любимое»/playlists), honoring Wave character mode and artist spacing. */
export function buildOfflineWaveQueue(
  mode: MixMode = 'normal',
  excludeIds: ReadonlySet<string> = new Set(),
  recentArtistsSeed: readonly string[][] = [],
  limit = OFFLINE_QUEUE_BATCH,
): ListenTrack[] {
  const freshRaw = offlineWaveTracks().map(listenTrack).filter((t) => !blockedOfflineTrack(t));
  const freshIds = new Set(freshRaw.map(canonicalDeviceId));

  const seenCached = new Set<string>(freshIds);
  const cachedAll: ListenTrack[] = [];
  // Put downloaded «Любимое»/playlists and committed `heard` into one deduplicated familiar pool.
  for (const t of [...keptPlayableTracks().map(fromKeptTrackOut), ...heardPlayableTracks()]) {
    if (blockedOfflineTrack(t)) continue;
    const id = canonicalDeviceId(t);
    if (seenCached.has(id) || seenCached.has(t.ref)) continue;
    seenCached.add(id);
    seenCached.add(t.ref);
    cachedAll.push(t);
  }

  let fresh = freshRaw.filter((t) => !excludeIds.has(t.ref) && !excludeIds.has(canonicalDeviceId(t)));
  let cached = shuffleCopy(cachedAll.filter((t) => !excludeIds.has(t.ref) && !excludeIds.has(canonicalDeviceId(t))));

  // If every cached song was already heard in a marathon offline session, recycle cached tracks rather than stopping!
  if (!fresh.length && !cached.length && cachedAll.length > 0) {
    cached = shuffleCopy(cachedAll);
  }

  const familiarShare =
    mode === 'favorites' ? 0.72 : mode === 'discover' ? 0.0 : mode === 'popular' ? 0.3 : 0.28;

  const out: ListenTrack[] = [];
  const historyArtists: string[][] = [...recentArtistsSeed];
  let famPicked = 0;

  const pickWithGap = (pool: ListenTrack[]): ListenTrack | null => {
    if (!pool.length) return null;
    for (const gap of [OFFLINE_ARTIST_GAP, 2, 1, 0]) {
      const windowArtists = gap > 0 ? new Set(historyArtists.slice(-gap).flat()) : null;
      const idx = windowArtists
        ? pool.findIndex((cand) => artistKeysOf(cand).every((a) => !windowArtists.has(a)))
        : 0;
      if (idx >= 0) {
        const [chosen] = pool.splice(idx, 1);
        return chosen ?? null;
      }
    }
    return pool.shift() ?? null;
  };

  while (out.length < limit && (fresh.length > 0 || cached.length > 0)) {
    const wantFamiliar =
      fresh.length === 0
      || (cached.length > 0 && familiarShare > 0 && famPicked + 1 <= familiarShare * (out.length + 1) + 0.35);
    let nextTrack = wantFamiliar ? pickWithGap(cached) : pickWithGap(fresh);
    let fromCached = wantFamiliar && nextTrack !== null;
    if (!nextTrack) {
      nextTrack = wantFamiliar ? pickWithGap(fresh) : pickWithGap(cached);
      fromCached = !wantFamiliar && nextTrack !== null;
    }
    if (!nextTrack) break;
    if (fromCached) famPicked++;
    out.push(nextTrack);
    historyArtists.push(artistKeysOf(nextTrack));
  }
  return out;
}

/** Start «Моя волна» offline across the entire device cache while keeping a live `Session` ready to upgrade online. */
export function startOfflineWave(modeOverride?: MixMode): boolean {
  const mode = modeOverride ?? session?.mode ?? draftMode;
  const tracks = buildOfflineWaveQueue(mode);
  if (!tracks.length) return false;
  const s: Session = {
    id: '',
    title: 'Моя волна',
    context: OFFLINE_WAVE,
    personal: true,
    mode,
    tagFilter: { ...draftTagFilter },
    usingReserve: true,
    refs: new Set(),
    songs: new Set(),
    pending: [],
    inFlight: [],
    busy: false,
    again: false,
  };
  rememberTracks(s, tracks);
  listenAll(tracks, { shuffle: false, context: OFFLINE_WAVE, origin: 'offline_wave', page: '/' });
  if (getListenState().context === OFFLINE_WAVE) activate(s);
  else if (getListenState().pending?.context === OFFLINE_WAVE) pendingSession = s;
  return true;
}

function playFromReserve(s: Session, preserveBuffered = true): boolean {
  const state = getListenState();
  if (!s.personal || state.context !== s.context || !state.track) return false;
  const playedSlice = state.queue.slice(0, state.index + 1);
  const excludeIds = new Set<string>([
    ...s.refs,
    ...playedSlice.flatMap((t) => [t.ref, canonicalDeviceId(t)]),
  ]);
  // Keep any immediate upcoming tracks that are ALREADY buffered locally on device (unless switching mode explicitly).
  const preservedLocal = preserveBuffered
    ? state.queue.slice(state.index + 1).filter((t) => onDevice(t, state.context) && !blockedOfflineTrack(t))
    : [];
  for (const t of preservedLocal) {
    excludeIds.add(t.ref);
    excludeIds.add(canonicalDeviceId(t));
  }
  const recentArtists = [...playedSlice.slice(-OFFLINE_ARTIST_GAP), ...preservedLocal].map(artistKeysOf);
  const blended = buildOfflineWaveQueue(s.mode ?? draftMode, excludeIds, recentArtists);
  const combined = [...preservedLocal, ...blended];
  if (!combined.length) return false;

  s.usingReserve = true;
  rememberTracks(s, combined);
  replaceUpcoming(combined);
  emit();
  return true;
}

export async function startWave(seed: WaveSeedIn | null | undefined, origin: WaveOrigin): Promise<boolean> {
  if (starting !== null) return false;
  if (!seed && !hubReachable()) {
    if (startOfflineWave()) return true;
    toast('На устройстве пока нет сохранённых треков для офлайн-волны', 'info');
    return false;
  }
  starting = seedKey(seed);
  emit();
  const stamp = listStamp();
  try {
    const tagFilter = !seed && Object.keys(draftTagFilter).length ? draftTagFilter : undefined;
    const w = await api.waveStart({
      seed: seed ?? null,
      origin,
      client: 'pwa',
      ...(tagFilter ? { tag_filter: tagFilter } : {}),
    });
    if (listStamp() !== stamp) return false;
    if (!w.tracks.length) {
      toast('Волна пока пустая: попробуйте чуть позже', 'error');
      return false;
    }
    const s: Session = {
      id: w.session_id,
      title: w.title,
      context: `wave:${w.session_id}`,
      personal: !w.seed,
      mode: w.mode,
      tagFilter: w.tag_filter ?? tagFilter ?? {},
      refs: new Set(),
      songs: new Set(),
      pending: [],
      inFlight: [],
      busy: false,
      again: false,
    };
    draftMode = w.mode;
    remember(s, w);
    const tracks = w.tracks.map(listenTrack);
    listenAll(tracks, { shuffle: false, context: s.context });
    if (getListenState().context === s.context) activate(s);
    else if (getListenState().pending?.context === s.context) pendingSession = s;
    return true;
  } catch (e) {
    if (listStamp() !== stamp) return false;
    if (!seed && e instanceof ApiError && e.status === 0 && startOfflineWave()) return true;
    if (!seed && e instanceof ApiError && e.status === 409) navigate(tastePath('wave'));
    else toastError(e);
    return false;
  } finally {
    starting = null;
    emit();
  }
}

/** Switches the active personal wave's character mode immediately (works both online AND in offline full-cache mix!). */
export function setWaveMode(mode: MixMode): boolean {
  draftMode = mode;
  const s = session;
  if (!s || !s.personal || getListenState().context !== s.context) return false;
  s.mode = mode;
  if (!hubReachable() || s.usingReserve || !s.id) {
    s.pendingMode = mode;
    playFromReserve(s, false);
    return true;
  }
  s.pendingMode = mode;
  emit();
  void ask();
  return true;
}

export function setWaveTagFilter(nextFilter: WaveTagFilter): boolean {
  draftTagFilter = { ...nextFilter };
  const s = session;
  if (!s || !s.personal || getListenState().context !== s.context) {
    emit();
    return false;
  }
  s.tagFilter = { ...nextFilter };
  s.pendingTagFilter = { ...nextFilter };
  emit();
  if (hubReachable() && !s.usingReserve && s.id) {
    void ask();
    return true;
  }
  return false;
}

/** Upgrade an offline-launched `wave:offline` session (or a 24h-expired `404` session) to a live server Wave session
 * in the background WITHOUT interrupting the currently playing `<audio>`. */
async function bootstrapOnlineSession(s: Session, expiredId?: string): Promise<void> {
  if (!hubReachable() || session !== s || getListenState().context !== s.context) return;
  if (s.busy) {
    s.again = true;
    return;
  }
  s.busy = true;
  const oldContext = s.context;
  const tagFilter = s.tagFilter && Object.keys(s.tagFilter).length ? s.tagFilter : undefined;
  try {
    const w = await api.waveStart({
      seed: null,
      mode: s.pendingMode ?? s.mode,
      origin: expiredId ? 'restart' : 'offline_wave',
      restart_of: expiredId || undefined,
      client: 'pwa',
      ...(tagFilter ? { tag_filter: tagFilter } : {}),
    });
    if (session !== s || getListenState().context !== oldContext || !hubReachable()) return;
    const nextContext = `wave:${w.session_id}`;
    s.id = w.session_id;
    s.context = nextContext;
    s.title = w.title || s.title;
    s.mode = w.mode;
    s.pendingMode = undefined;
    s.pendingTagFilter = undefined;
    if (w.tag_filter) s.tagFilter = w.tag_filter;
    const after = getListenState();
    const playedBefore = new Set([
      ...s.refs,
      ...after.queue.slice(0, after.index + 1).map((t) => t.ref),
    ]);
    const freshTracks = w.tracks.filter((t) => !playedBefore.has(t.ref) && !ofHiddenArtist(listenTrack(t)));
    if (freshTracks.length) s.usingReserve = false;
    setPlayingContext(nextContext);
    notePersonalWave(w.session_id);
    remember(s, w);

    if (freshTracks.length) {
      replaceUpcoming(freshTracks.map(listenTrack));
    }
    emit();
    if (s.pending.length > 0 || freshTracks.length < 2) {
      s.again = true;
    }
  } catch (e) {
    if (e instanceof ApiError && e.status === 0 && !s.usingReserve) {
      playFromReserve(s);
    } else {
      console.debug('wave: online bootstrap deferred', e);
    }
  } finally {
    s.busy = false;
    persistWave();
    if (s.again && session === s && hubReachable() && s.id) {
      s.again = false;
      void ask();
    }
  }
}

async function ask() {
  const s = session;
  if (!s || !hubReachable()) return;
  if (!s.id) {
    await bootstrapOnlineSession(s);
    return;
  }
  if (s.busy) {
    s.again = true;
    return;
  }
  const wasReserve = s.usingReserve;
  let handedOff = false;
  s.busy = true;
  const played = s.pending.splice(0, MAX_PLAYED_BATCH);
  if (s.pending.length > 0) s.again = true;
  const mode = s.pendingMode;
  s.pendingMode = undefined;
  const tagFilter = s.pendingTagFilter;
  s.pendingTagFilter = undefined;
  s.inFlight = played;
  persistWave();
  const st = getListenState();
  const queued = st.queue.slice(st.index + 1, st.index + 1 + MAX_QUEUED_NEXT).map((t) => t.ref);
  try {
    const w = await api.waveNext(s.id, {
      played,
      queued,
      ...(mode ? { mode } : {}),
      ...(tagFilter !== undefined ? { tag_filter: tagFilter } : {}),
    });
    if (session !== s || getListenState().context !== s.context) return;
    s.personal = !w.seed;
    s.mode = w.mode;
    draftMode = w.mode;
    if (w.tag_filter) s.tagFilter = w.tag_filter;
    remember(s, w);
    emit();
    if (s.personal) notePersonalWave(s.id);
    if (s.usingReserve && (!wasReserve || !hubReachable())) return;
    const after = getListenState();
    const stillQueued = new Set(after.queue.slice(after.index + 1).map((t) => t.ref));
    const removed = new Set(queued.filter((ref) => !stillQueued.has(ref)));
    const heard = new Set(after.queue.slice(0, after.index + 1).filter((t) => !t.queued).map((t) => t.ref));
    const tracks = w.tracks.filter((t) => !removed.has(t.ref) && !heard.has(t.ref));
    if (tracks.length) {
      if (s.usingReserve) {
        s.usingReserve = false;
        emit();
      }
      replaceUpcoming(tracks.map(listenTrack));
    } else if (w.pending || w.tracks.length) {
      setTimeout(() => {
        if (session === s) void ask();
      }, RETRY_MS);
    }
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      // Server session expired after > 24h offline: seamlessly re-bootstrap a fresh personal session instead of dying!
      s.pending.unshift(...played);
      if (mode && !s.pendingMode) s.pendingMode = mode;
      if (tagFilter !== undefined && s.pendingTagFilter === undefined) s.pendingTagFilter = tagFilter;
      if (s.personal && session === s) {
        const expiredId = s.id;
        s.id = '';
        s.inFlight = [];
        s.busy = false;
        handedOff = true;
        await bootstrapOnlineSession(s, expiredId);
        return;
      }
      end();
    } else {
      const permanentClientReject =
        e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
      if (permanentClientReject) {
        console.warn('wave: rejected batch dropped', e);
      } else {
        s.pending.unshift(...played);
      }
      if (mode && !s.pendingMode) s.pendingMode = mode;
      if (tagFilter !== undefined && s.pendingTagFilter === undefined) s.pendingTagFilter = tagFilter;
      if (session === s && e instanceof ApiError && e.status === 0 && !s.usingReserve) playFromReserve(s);
    }
  } finally {
    if (!handedOff) {
      s.inFlight = [];
      persistWave();
      s.busy = false;
      if (s.again && session === s) {
        s.again = false;
        void ask();
      }
    }
  }
}

function activate(s: Session) {
  session = s;
  if (s.personal && s.id) notePersonalWave(s.id);
  emit();
}

function end() {
  session = null;
  emit();
}

subscribeListening(() => {
  const st = getListenState();
  if (pendingSession && st.pending?.context !== pendingSession.context) {
    const nextSession = pendingSession;
    pendingSession = null;
    if (st.context === nextSession.context) activate(nextSession);
  }
  const s = session;
  if (s && (!st.track || st.context !== s.context)) return end();
  if (
    st.track
    && st.phase === 'error'
    && (st.context === OFFLINE_WAVE || s?.usingReserve)
    && st.index + 1 < st.queue.length
  ) {
    queueMicrotask(() => {
      const current = getListenState();
      if (current.track === st.track && current.phase === 'error' && !current.pending) next();
    });
  }
  if (!s || st.context !== s.context || !st.track || st.track.queued || st.track === s.refillAt) return;
  const remainingAhead = st.queue.length - (st.index + 1);
  const offlineOrReserve = !hubReachable() || s.usingReserve || !s.id;
  if (offlineOrReserve ? remainingAhead > 2 : remainingAhead > 0) return;
  s.refillAt = st.track;
  queueMicrotask(() => {
    const cur = getListenState();
    if (session !== s || cur.context !== s.context || !cur.track) return;
    const ahead = cur.queue.length - (cur.index + 1);
    if (!hubReachable() || s.usingReserve || !s.id) {
      if (ahead <= 2) {
        if (hubReachable()) reconnectWave();
        else playFromReserve(s);
      }
    } else if (ahead === 0) {
      void ask();
    }
  });
});

onPlayEvent((e) => {
  if (e.kind === 'start' && e.ref && (e.context === OFFLINE_WAVE || (session?.personal && e.context === session.context))) {
    heardWaveTrack(e.ref);
  }
  if (e.context === 'queue') return;
  if (e.kind === 'progress' || e.kind === 'interrupted' || e.kind === 'error') return;
  if ((e.target_type && e.target_type !== 'track') || e.reverts_event_id) return;
  const s = session;
  if (!s) return;
  if (getListenState().context !== s.context) return end();
  if (!(e.ref && s.refs.has(e.ref)) && !(e.nd_song_id && s.songs.has(e.nd_song_id))) return;
  s.pending.push(e);
  persistWave();
  if (hubReachable() && (e.kind === 'start' || e.kind === 'like' || e.kind === 'dislike')) void ask();
});

registerWaveRecoveryHooks({
  readWaveCopy: readWaveEntryCopy,
  graduateWaveTrack,
  scheduleSkipWaveTrack,
  cancelSkipWaveTrack,
  onStreamUnreachable: () => (session ? playFromReserve(session) : false),
});

onHubReach((reachable) => {
  if (!reachable && session) playFromReserve(session);
});
const reconnectWave = () => {
  const s = session;
  if (!s || getListenState().context !== s.context || !hubReachable()) return;
  void ask();
};
onHubBack(reconnectWave);
hubEvents.on('reconnect', () => {
  if (session && (session.usingReserve || !session.id)) reconnectWave();
});
