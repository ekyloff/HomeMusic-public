import { useSyncExternalStore } from 'react';
import { isDesktop } from './desktop';
import { listenStreamUrl } from '../api/client';
import type { LaunchOrigin, ListenOut, ShuffleMode } from '../api/types';
import { audioBlobId } from './audioBlobs';
import { ANY_FORMAT } from './formats';
import { dropHeard, heardAudioUrl, heardInfo, heardPlays, heardRef, noteHeard, openHeard } from './heard';
import { isUpload, type ListenTrack } from './listenTrack';
import type { ManualQueueEntry } from './manualQueue';
import { dropKept, keptAudioUrl, keptInfo, keptPlays, keptRef, openKept } from './offline';
import { OFFLINE_WAVE, dropWaveAudio, openWaveAudio, waveAudio } from './offlineWave';
import { newLaunch, type Launch } from './plays';
import { hubReachable } from './reach';

/** off; all: the queue starts over after its end; one: the track plays again. */
export type RepeatMode = 'off' | 'all' | 'one';

/** resolving: the Hub is picking/opening the file; loading: buffering after a seek or a stall. */
export type ListenPhase = 'resolving' | 'loading' | 'playing' | 'paused' | 'ended' | 'error';

export interface ListenState {
  track: ListenTrack | null;
  pending: { track: ListenTrack; context: string; dir?: 'next' | 'prev' } | null;
  /** the list the track was started from (album, search results); `index` is the track's place in it */
  queue: readonly ListenTrack[];
  manualQueue: readonly ManualQueueEntry[];
  index: number;
  /** where the list was started from (`routeContext()`, `wave:<id>`) */
  context: string;
  /** canonical id of the playing list (`playlist:12`, `liked`, `album:42`, `artist:7`…), or null for ephemeral lists */
  listId: string | null;
  /** the page the list was started on (`/playlist/<id>`): the player says what it plays and links there */
  page: string;
  phase: ListenPhase;
  info: ListenOut | null;
  /** the sound comes from this device (a track kept for offline, one heard lately, a wave's reserve): opening it is
   * reading it, not loading it */
  local: boolean;
  error: string | null;
  position: number;
  duration: number;
  volume: number;
  /** Catalog tracks downloaded from the player or a track row this session: rows show «качается», then «есть». */
  downloads: ReadonlyMap<string, 'queued' | 'done'>;
  /** The queue after the current track is in random order (not for «Моя волна»: the Hub picks its order). */
  shuffle: boolean;
  /** ... and the Hub puts recommendations between the playlist's songs (the smart shuffle, `lib/smartShuffle.ts`):
   * for the list that plays now; `shuffle` is on too */
  smart: boolean;
  repeat: RepeatMode;
  /** Play similar tracks automatically when any finite list ends (`lib/autoplay.ts`). */
  autoplay: boolean;
}

export type ManualClaim = { key: string; server?: { id: number; token: string }; started: boolean };

export type ListStart = {
  context: string;
  listId: string | null;
  page: string;
  launch: Launch;
  order: readonly ListenTrack[] | null;
  shuffleMode: ShuffleMode;
  startSmart?: () => void;
};

export type StartOptions = {
  auto?: boolean; position?: number | (() => number); autoplay?: boolean; immediate?: boolean;
  dir?: 'next' | 'prev'; claim?: ManualClaim; list?: ListStart;
};

/** The smart shuffle's own calls (`lib/smartShuffle.ts` registers them). */
export interface SmartHooks {
  /** Capture the list identity, switching smart sessions only when the new list plays. */
  prepareList(context: string, listId: string | null): () => void;
  /** the playing list can have a smart shuffle */
  canStart(): boolean;
  /** asks the Hub for the order and the recommendations of `list` (its own order) with `current` playing */
  begin(list: readonly ListenTrack[], current: ListenTrack): void;
  /** the smart shuffle is over: the session is dropped (the caller deals with the queue) */
  end(): void;
  /** the page restored its queue: a session of its recommendations goes on */
  restored(): void;
}

/** What playing is handed to another device with (`lib/playbackDevices.ts`). */
export interface PlaybackSnapshot {
  queue: ListenTrack[];
  index: number;
  context: string;
  listId?: string | null;
  page: string;
  position: number;
  autoplay: boolean;
  shuffle: boolean;
  smart: boolean;
  repeat: RepeatMode;
  /** the order before shuffle, as places in `queue` */
  originalOrder: number[] | null;
}

/** The id the Hub knows a track of a playlist by: its Navidrome song, else the catalog ref. */
export const idOf = (t: Pick<ListenTrack, 'ref' | 'nd_song_id'>) => t.nd_song_id || t.ref;

export function playbackRef(t: ListenTrack) {
  if (keptPlays(t)) return keptRef(t); // the key the device keeps it by
  return t.library_track_id && !t.ref.startsWith('file:') && !isUpload(t) ? `lib:${t.library_track_id}` : t.ref;
}

export const VOLUME_KEY = 'hm-listen-volume';
const savedVolume = (() => {
  // A phone has only the system volume keys. Ignore a previously muted in-app slider.
  if (!isDesktop()) return 1;
  try {
    const value = localStorage.getItem(VOLUME_KEY);
    const volume = value === null ? 1 : Number(value);
    return Number.isFinite(volume) && volume >= 0 && volume <= 1 ? volume : 1;
  } catch { return 1; }
})();

export const MODES_KEY = 'hm-listen-modes';
const savedModes = ((): { repeat: RepeatMode; autoplay: boolean } => {
  try {
    const m = JSON.parse(localStorage.getItem(MODES_KEY) ?? 'null') as { repeat?: unknown; autoplay?: unknown } | null;
    return {
      repeat: m?.repeat === 'all' || m?.repeat === 'one' ? m.repeat : 'off',
      autoplay: typeof m?.autoplay === 'boolean' ? m.autoplay : true,
    };
  } catch {
    return { repeat: 'off', autoplay: true };
  }
})();

export const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
/** How many tracks of the queue are loaded ahead (`prefetchNext`): the next one whole, the rest only their start. */
export const AHEAD = 3;
/** Seconds into a track after which ⏮ restarts it instead of going to the previous one. */
export const RESTART_AFTER_S = 3;
/** Left after this share of a track: it counts as played to the end (`finish`), earlier — `skip`. */
export const FINISH_SHARE = 0.9;

let state: ListenState = {
  track: null,
  pending: null,
  queue: [],
  manualQueue: [],
  index: 0,
  context: 'other',
  listId: null,
  page: '',
  phase: 'paused',
  local: false,
  info: null,
  error: null,
  position: 0,
  duration: 0,
  volume: savedVolume,
  downloads: new Map(),
  shuffle: false,
  smart: false,
  repeat: savedModes.repeat,
  autoplay: savedModes.autoplay,
};

export type LocalAudioSource = {
  kind: 'kept' | 'heard' | 'wave';
  key: string;
  blobId: string;
  url?: string;
};

/** Shared playback runtime references and coordinator hooks wired by `listen.ts`. */
export const rt = {
  audio: null as HTMLAudioElement | null,
  standby: null as HTMLAudioElement | null,
  activeLocal: null as LocalAudioSource | null,
  pendingSeek: 0,
  pendingPosition: null as (() => number) | null,
  seekRevision: 0,
  resolving: null as { controller: AbortController; pending: boolean; retryMedia: boolean; autoplay: boolean } | null,
  pendingPlayback: null as { deck: HTMLAudioElement; controller: AbortController; claim?: ManualClaim; queue: readonly ListenTrack[]; index: number } | null,
  smartHooks: null as SmartHooks | null,
  artistShuffleExpand: null as ((artistRef: string, listId: string) => void) | null,
  unshuffled: null as readonly ListenTrack[] | null,
  listPage: '',
  listContext: 'other',
  listId: null as string | null,
  listLaunch: newLaunch('other') as Launch,
  listRevision: 0,
  sessionAccount: null as number | null,
  activeManual: undefined as ManualClaim | undefined,
  failedManualEntries: new Set<string>(),
  skippedManualKeys: new Set<string>(),
  manualOpening: false,
  manualOpeningKey: null as string | null,
  manualTransition: 0,
  queueConfirmations: new Map<number, string>(),
  cause: null as string | null,
  startedAt: 0,
  srcSetAt: 0,
  transition: null as {
    id: number;
    ref: string;
    cause: string;
    requestedAt: number;
    uiRespondedAt: number | null;
    audioStartedAt: number | null;
    mode: 'direct' | 'standby' | 'local' | 'manual';
  } | null,
  transitionSeq: 0,
  lastTransitionMetrics: null as {
    ref: string;
    cause: string;
    mode: 'direct' | 'standby' | 'local' | 'manual';
    uiMs: number;
    audioMs: number | null;
  } | null,
  savedQueueOf: null as { queue: readonly ListenTrack[]; unshuffled: readonly ListenTrack[] | null; skip: number | null } | null,
  savedQueueId: '',
  lastSaved: 0,
  // Coordinator hooks populated by listen.ts and listenPersistence.ts
  persistListening: (_force = false) => {},
  prefetchNext: () => {},
  cancelPendingPlayback: () => {},
  start: (_queue: readonly ListenTrack[], _index: number, _options?: StartOptions) => {},
  advance: (_auto: boolean, _wrap?: boolean): boolean => false,
  stopListening: () => {},
  reportEnd: (_ended?: boolean, _failed?: boolean, _interrupted?: boolean) => {},
  notOnDevice: () => {},
};

/** Says why the next `start` is asked for (a tap on a list, ⏭, the end of the track…). */
export const because = (why: string) => { rt.cause = why; };

export const listStamp = () => rt.listRevision;

const subscribers = new Set<() => void>();

export function markTrackAvailability(ref: string, unavailable: boolean) {
  const matches = (t: ListenTrack) =>
    !t.file && (t.ref === ref || (t.library_track_id != null && ref === `lib:${t.library_track_id}`));
  const update = (list: readonly ListenTrack[]): readonly ListenTrack[] => {
    let changed = false;
    const next = list.map((t) => {
      if (!matches(t) || !!t.unavailable === unavailable) return t;
      changed = true;
      return unavailable ? { ...t, unavailable: true } : { ...t, unavailable: undefined };
    });
    return changed ? next : list;
  };
  if (rt.unshuffled) rt.unshuffled = update(rt.unshuffled);
  const queue = update(state.queue);
  if (queue !== state.queue) {
    setState({ queue, track: queue[state.index] ?? state.track });
  }
}

export function setState(patch: Partial<ListenState>) {
  state = { ...state, ...patch };
  // Time updates are frequent; queue edits and controls must survive an immediate reload.
  const playerKeys = Object.keys(patch).filter((key) => key !== 'manualQueue' && key !== 'pending');
  if (playerKeys.length) rt.persistListening(playerKeys.some((key) => key !== 'position' && key !== 'duration'));
  for (const fn of subscribers) fn();
}

export function subscribeListening(fn: () => void) {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
}

/** The page's own player is playing or about to (a reload would cut the sound). */
export const listenBusy = () => !!state.pending || (!!state.track && (state.phase === 'playing' || state.phase === 'resolving' || state.phase === 'loading'));

export const getListenState = (): ListenState => state;

export const getLastTransitionMetrics = () => rt.lastTransitionMetrics;

/** A slice of the listening state; `select` must return a primitive or a stored object (not a new one). */
export function useListen<T>(select: (s: ListenState) => T): T {
  return useSyncExternalStore(subscribeListening, () => select(state));
}

export function useTrackListenPhase(ref: string): ListenPhase | null {
  return useListen((s) => (s.track?.ref === ref ? s.phase : s.pending?.track.ref === ref ? 'resolving' : null));
}

/** The page player's `<audio>` (null until the first track): `lib/waveAudio.ts` reads its loudness. */
export const listenAudio = (): HTMLAudioElement | null => rt.audio;

/** Without the network only what is on the device plays: a track kept for offline, one heard lately (`lib/heard.ts`),
 * or one of «Моя волна»'s reserve when played as the wave. Anything else would only go looking for its file and fail. */
export const onDeviceRef = (track: ListenTrack) => (keptPlays(track) ? keptRef(track) : heardRef(track.ref, track.library_track_id));
export const onDevice = (track: ListenTrack, context: string) => !!onDeviceRef(track) || (context.startsWith('wave:') && !!waveAudio(track.ref));
export const playableNow = (track: ListenTrack, context: string) => hubReachable() || onDevice(track, context);
export const manualPlayable = (entry: ManualQueueEntry, context: string) =>
  context === OFFLINE_WAVE ? onDevice(entry.track, context) : playableNow(entry.track, context);

export const onWave = () => state.context.startsWith('wave:');

export function openLocalAudio(local: LocalAudioSource): Promise<string | null> {
  if (local.kind === 'kept') return openKept(local.key);
  if (local.kind === 'heard') return openHeard(local.key);
  return openWaveAudio(local.key);
}

export function dropLocalAudio(local: LocalAudioSource): Promise<void> {
  if (local.kind === 'kept') return dropKept(local.key);
  if (local.kind === 'heard') return dropHeard(local.key);
  return dropWaveAudio(local.key);
}

/** Use compact `q=mobile` (~160 kbps Opus / AAC) for live network streaming on phones and constrained cellular links. */
export function shouldUseMobileStream(): boolean {
  if (!isDesktop()) return true;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return Boolean(conn?.saveData || (conn?.effectiveType && /(?:slow-2g|2g|3g)/i.test(conn.effectiveType)));
}

export function sourceOf(track: ListenTrack, context: string) {
  const online = hubReachable();
  const expectedAudio = online && !track.file?.uid ? track.verified_audio_ref : null;
  const savedWave = context.startsWith('wave:') ? waveAudio(track.ref) : null;
  const reserve = expectedAudio && savedWave?.info.audio_ref !== expectedAudio ? null : savedWave;
  const deviceRef = online ? undefined : onDeviceRef(track);
  const ref = reserve ? track.ref : deviceRef ?? playbackRef(track);
  const recording = expectedAudio ? `&audio_ref=${encodeURIComponent(expectedAudio)}` : '';
  const mobileQuality = shouldUseMobileStream() ? '&q=mobile' : '';
  // All local audio (wave reserve, pinned offline lists, recently heard) lives in OPFS and plays via blob: URLs.
  let localFile: LocalAudioSource | null = null;
  if (reserve) {
    localFile = { kind: 'wave', key: reserve.key, blobId: audioBlobId('wave', reserve.key), url: reserve.url };
  } else if (keptPlays(track)) {
    const key = keptRef(track);
    localFile = { kind: 'kept', key, blobId: audioBlobId('audio', key), url: keptAudioUrl(key) };
  } else {
    const hKey = heardRef(ref, track.library_track_id) ?? heardRef(track.ref, track.library_track_id);
    if (hKey && heardPlays(hKey, track.file, track.verified_audio_ref)) {
      localFile = { kind: 'heard', key: hKey, blobId: audioBlobId('heard', hKey), url: heardAudioUrl(hKey) };
    }
  }
  const network = listenStreamUrl(ref, undefined, streamRevisionOf(ref, track)) + recording + mobileQuality;
  const url = localFile?.url ?? network;
  const localInfo = localFile
    ? localFile.kind === 'kept'
      ? keptInfo(localFile.key)
      : localFile.kind === 'heard'
        ? heardInfo(localFile.key)
        : reserve?.info ?? null
    : null;
  const info = reserve?.info ?? (deviceRef ? localInfo : null);
  const kept = online ? localInfo : null;
  return { ref, url, info, reserve, kept, localFile, network };
}

export type MediaSource = ReturnType<typeof sourceOf>;

export function aacFallback(a: HTMLAudioElement): string | null {
  const src = new URL(a.src, window.location.href);
  const code = a.error?.code;
  if ((code !== MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED && code !== MediaError.MEDIA_ERR_DECODE) ||
      src.pathname !== '/api/listen/stream' || src.searchParams.has('fresh')) return null;
  src.searchParams.set('cant', ANY_FORMAT.cant);
  src.searchParams.delete('can');
  src.searchParams.set('fresh', '1'); // the service worker must not hand back the rejected copy
  return src.href;
}

/** One-shot cache-busted stream retry when `<audio>` hits a mid-stream `MEDIA_ERR_NETWORK` (e.g. an underlying
 * library file was replaced across ranges or a transient Range connection dropped). */
export function freshNetworkRetry(a: HTMLAudioElement, track: ListenTrack | null): string | null {
  if (!hubReachable()) return null;
  const raw = a.getAttribute('src') || a.src;
  if (!raw) return null;
  const src = new URL(raw, window.location.href);
  if (a.error?.code !== MediaError.MEDIA_ERR_NETWORK || src.pathname !== '/api/listen/stream' || src.searchParams.has('fresh')) {
    return null;
  }
  const ref = src.searchParams.get('ref') ?? (track ? playbackRef(track) : '');
  const rev = bumpStreamRevision(track?.library_track_id ?? null, ref || track?.ref);
  src.searchParams.set('fresh', '1');
  src.searchParams.set('v', rev);
  return src.href;
}

const streamRevisions = new Map<string, string>();
let streamRevSeq = 0;

/** Mint a unique stream revision token so Chromium's in-memory `MultiBuffer` (`blink::UrlIndex`) never mixes
 * byte ranges from a previously opened codec/container with a newly replaced file on the same `lib:<id>` ref. */
export function bumpStreamRevision(libraryTrackId: number | null, trackRef?: string | null): string {
  const token = `${Date.now().toString(36)}-${(++streamRevSeq).toString(36)}`;
  if (libraryTrackId != null) {
    const libRef = `lib:${libraryTrackId}`;
    streamRevisions.set(libRef, token);
    said.delete(libRef);
  }
  if (trackRef) {
    streamRevisions.set(trackRef, token);
    said.delete(trackRef);
  }
  return token;
}

export function streamRevisionOf(ref: string, track?: Pick<ListenTrack, 'ref' | 'library_track_id' | 'file'>): string | null {
  return (
    streamRevisions.get(ref)
    ?? (track?.library_track_id != null ? streamRevisions.get(`lib:${track.library_track_id}`) : undefined)
    ?? (track?.ref ? streamRevisions.get(track.ref) : undefined)
    ?? track?.file?.uid
    ?? said.get(ref)?.file_uid
    ?? null
  );
}

/** Strip stale `file` metadata on every queue entry matching a replaced library track and bump its stream revision. */
export function clearReplacedTrackFile(libraryTrackId: number, explicitRef?: string | null): string | null {
  let matchedRef: string | null = explicitRef ?? null;
  const matches = (t: ListenTrack) =>
    t.library_track_id === libraryTrackId || t.ref === `lib:${libraryTrackId}` || (explicitRef != null && t.ref === explicitRef);
  const strip = (list: readonly ListenTrack[]): readonly ListenTrack[] => {
    let changed = false;
    const next = list.map((t) => {
      if (!matches(t)) return t;
      matchedRef ??= t.ref;
      if (t.file == null && !t.unavailable) return t;
      changed = true;
      return { ...t, file: null, unavailable: undefined };
    });
    return changed ? next : list;
  };
  if (rt.unshuffled) rt.unshuffled = strip(rt.unshuffled);
  const queue = strip(state.queue);
  const activeMatches = Boolean(
    state.track && (matches(state.track) || state.info?.track_id === libraryTrackId),
  );
  if (activeMatches && state.track) matchedRef ??= state.track.ref;
  bumpStreamRevision(libraryTrackId, matchedRef);
  if (queue !== state.queue || activeMatches) {
    const nextTrack = activeMatches
      ? (queue[state.index] ?? (state.track ? { ...state.track, file: null, unavailable: undefined } : null))
      : state.track;
    setState({
      ...(queue !== state.queue ? { queue } : {}),
      ...(activeMatches ? { track: nextTrack, info: null, error: null } : {}),
    });
  }
  return matchedRef;
}

export function clearAudio(a: HTMLAudioElement) {
  a.pause();
  a.removeAttribute('src');
  a.load();
}

/** What the Hub said of the files of tracks lately (the ones played, the ones asked for ahead), by the ref they are
 * played by: a switch to one shows its file at once, with its name — the Hub is asked again all the same. */
export const said = new Map<string, ListenOut>();
const SAID_MAX = 200;
export function rememberSaid(ref: string, info: ListenOut) {
  said.delete(ref);
  said.set(ref, info);
  if (said.size > SAID_MAX) said.delete(said.keys().next().value!);
}

/** A track played or coming up goes into the device's cache of what was heard (`lib/heard.ts`). */
export function heard(t: ListenTrack, ref: string, file: { uid?: string | null } | null | undefined, now = false) {
  const id = t.library_track_id ?? (ref.startsWith('lib:') ? Number(ref.slice(4)) : null);
  noteHeard(ref, t.ref, { targetType: 'track', trackId: id, songId: t.nd_song_id, ref: t.ref }, id != null ? String(id) : null, file, t.verified_audio_ref, now);
}

/** The order before shuffle (`before`) as places in `queue` — a track's first place: the same object may stand in
 * the queue twice. */
export function placesOf(queue: readonly ListenTrack[], before: readonly ListenTrack[] | null): number[] | null {
  if (!before) return null;
  const place = new Map<ListenTrack, number>();
  queue.forEach((t, i) => { if (!place.has(t)) place.set(t, i); });
  return before.flatMap((t) => (place.has(t) ? [place.get(t)!] : []));
}

export function shuffled<T>(list: readonly T[]): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function persistModes(repeat: RepeatMode, autoplay: boolean) {
  try {
    localStorage.setItem(MODES_KEY, JSON.stringify({ repeat, autoplay }));
  } catch {
    /* playback modes are just not remembered */
  }
}

export function setRepeatMode(repeat: RepeatMode) {
  setState({ repeat });
  persistModes(repeat, state.autoplay);
}

export function setAutoplayMode(autoplay: boolean) {
  setState({ autoplay });
  persistModes(state.repeat, autoplay);
}

export type { LaunchOrigin };
