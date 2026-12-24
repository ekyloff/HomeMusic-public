import { ApiError, api, errorMessage, isAbort } from '../api/client';
import type { LaunchOrigin, ShuffleMode } from '../api/types';
import { applyDeckLoudness, refreshAudioGraph } from './audioGraph';
import { pinAudioBlob } from './audioBlobs';
import { castLoadTrack, isCasting } from './chromecast';
import {
  initListenLifecycle,
  pause,
  resume,
  seek,
  setVolume,
  stopListening,
  toggle,
} from './listenControls';
import { isDesktop } from './desktop';
import { heardInfo, pauseHeard } from './heard';
import {
  applyLeadingSilenceSkip,
  cancelCrossfade,
  resetTransitionTrackState,
  tickSmartTransition,
} from './listenCrossfade';
import {
  cancelManualOpening,
  confirmManualPlayback,
  openManualQueue,
  releaseManualPlayback,
} from './listenManualQueue';
import { cancelPendingPlayback, startStandby } from './listenStandby';
import {
  FADE_IN_MS,
  applyVolume,
  consumeFadeInOnPlaying,
  fade,
  fadingToPause,
  hardPause,
  playAudio,
  setMediaPlaybackState,
  updateMediaPosition,
  updateMediaSession,
  updateMediaTitle,
} from './listenMedia';
import { persistListening } from './listenPersistence';
import { clearPrefetching, prefetchNext, refreshInfo, resetRefreshed } from './listenPrefetch';
import {
  aheadIndex,
  automaticIndex,
  hasNext,
  manualCandidate,
  previewStep,
  restartsFirst,
  stepFrom,
} from './listenQueue';
import {
  checkPlaybackCommitProgress,
  clearRecoveryTimers,
  endedEarly,
  finalizeTrackCache,
  handleMediaFailed,
  onTrackActivated,
  onTrackBuffering,
  onTrackNowPlaying,
} from './listenRecovery';
import {
  IOS,
  because,
  clearAudio,
  getListenState,
  markTrackAvailability,
  openLocalAudio,
  playableNow,
  rememberSaid,
  rt,
  said,
  setState,
  shuffled,
  sourceOf,
  type MediaSource,
  type StartOptions,
} from './listenState';
import {
  getPlayed,
  notePlayer,
  noteReplaced,
  reportEnd,
  reportStart,
  setPlayed,
  suspendClock,
} from './listenTelemetry';
import type { ListenTrack } from './listenTrack';
import { keptInfo } from './offline';
import { OFFLINE_WAVE } from './offlineWave';
import { listeningAccount, newEventId, newLaunch, routeContext, routeListId } from './plays';
import { initEqualizerSync } from './equalizer';
import { subscribePlaybackSettings } from './playbackSettings';
import { artistRefFromListId, clampShuffleMode, getListShuffle, isFilteredListId, listPolicy } from './playbackModes';
import { hubReachable, recheckHub } from './reach';
import { toast } from './ui';

export { downloadRef, markQueued } from './listenDownloads';
export { pause, seek, setVolume, stopListening, toggle };

export {
  getLastTransitionMetrics,
  getListenState,
  idOf,
  listStamp,
  listenAudio,
  listenBusy,
  subscribeListening,
  useListen,
  useTrackListenPhase,
  type PlaybackSnapshot,
  type RepeatMode,
} from './listenState';
export { touchTrack, watchOnScreen } from './listenScreen';
export {
  manualQueueKey,
  moveManualQueue,
  playManualQueueAt,
  queuedRefs,
  unqueue,
  watchManualQueue,
} from './listenManualQueue';
export {
  finishOutgoingPlayback,
  onListeningRestored,
  restoreListening,
  snapshotForTransfer,
  startTransferredPlayback,
} from './listenPersistence';
export {
  cycleListShuffle,
  cycleRepeat,
  cycleShuffle,
  endSmart,
  extendQueue,
  hasNext,
  hasPrev,
  insertAfterOwn,
  markOwn,
  mergeUpcomingShuffled,
  moveInQueue,
  registerArtistShuffleExpand,
  registerSmart,
  removeFromQueue,
  replaceUpcoming,
  setPlayingContext,
} from './listenQueue';
export { registerWaveRecoveryHooks } from './listenRecovery';

/** Listening to catalog tracks before downloading them, in the page itself: the Hub picks the
 * file a download would take and streams it (GET /api/listen).
 *
 * A tap in a list (album, search results) plays that list from the tapped track on: when a track ends the next
 * one starts, and while one plays the Hub already picks the file for the next (the pick is what takes seconds).
 * The tracks on screen are named to the Hub as they appear (`watchOnScreen`): it picks their files in the
 * background and remembers them, so most taps start at once. */

let autoAdvanceOnFailure = false;
let lastPlayedTrack: ListenTrack | null = null;

function makeAudio(): HTMLAudioElement {
  const a = new Audio();
  a.crossOrigin = 'anonymous';
  a.preload = 'auto';
  a.volume = getListenState().volume;
  const sync = () => {
    const s = getListenState();
    if (a === rt.audio) setState({ position: rt.pendingSeek || a.currentTime, duration: Number.isFinite(a.duration) && a.duration > 0 ? a.duration : s.duration });
  };
  const syncMediaPos = () => {
    if (a !== rt.audio) return;
    const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : getListenState().duration;
    updateMediaPosition(dur, rt.pendingSeek || a.currentTime, a.playbackRate || 1);
  };
  a.addEventListener('loadedmetadata', () => {
    if (a !== rt.audio) return;
    if (rt.pendingPosition) {
      rt.pendingSeek = rt.pendingPosition();
      rt.pendingPosition = null;
    }
    if (rt.pendingSeek > 0) {
      a.currentTime = Number.isFinite(a.duration) ? Math.min(rt.pendingSeek, Math.max(0, a.duration - 0.1)) : rt.pendingSeek;
      rt.pendingSeek = 0;
    } else {
      applyLeadingSilenceSkip(a, getListenState().track, lastPlayedTrack, false);
    }
    sync();
    syncMediaPos();
  });
  a.addEventListener('timeupdate', () => {
    sync();
    checkPlaybackCommitProgress();
    tickSmartTransition(a, {
      makeAudio,
      nextAutomaticIndex: () => automaticIndex(true),
      startNow,
      advanceNatural: () => {
        if (a !== rt.audio) return;
        finalizeTrackCache(true);
        reportEnd(true);
        because('ended');
        if (!advance(true)) {
          rt.cause = null;
          setState({ phase: 'ended' });
          setMediaPlaybackState('paused');
        }
      },
    });
  });
  a.addEventListener('durationchange', () => { sync(); syncMediaPos(); });
  a.addEventListener('playing', () => { if (a === rt.audio && !a.paused && !fadingToPause()) nowPlaying(); });
  a.addEventListener('seeking', () => { if (a === rt.audio) suspendClock(); });
  a.addEventListener('seeked', () => {
    if (a !== rt.audio) return;
    syncMediaPos();
    const played = getPlayed();
    if (played?.started && !a.paused && a.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) played.anchor = performance.now();
  });
  a.addEventListener('waiting', () => {
    if (a !== rt.audio) return;
    suspendClock();
    if (getListenState().phase === 'playing') setState({ phase: 'loading' });
    onTrackBuffering(a);
  });
  a.addEventListener('stalled', () => {
    if (a !== rt.audio || a.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
    suspendClock();
    if (getListenState().phase === 'playing') setState({ phase: 'loading' });
    onTrackBuffering(a);
  });
  // Pauses from outside (audio focus, lock screen); switching tracks also fires one, during 'resolving'.
  a.addEventListener('pause', () => {
    if (a !== rt.audio || !a.paused) return;
    clearRecoveryTimers();
    suspendClock();
    const s = getListenState();
    if (!a.ended && (s.phase === 'playing' || s.phase === 'loading')) {
      cancelManualOpening();
      cancelPendingPlayback();
      if (rt.resolving) rt.resolving.autoplay = false;
      setState({ phase: 'paused' });
      setMediaPlaybackState('paused');
      syncMediaPos();
    }
  });
  a.addEventListener('ended', () => {
    if (a !== rt.audio) return;
    if (endedEarly(a)) return;
    finalizeTrackCache(true);
    reportEnd(true);
    const s = getListenState();
    if (rt.pendingPlayback || rt.manualOpening) { setState({ phase: 'ended' }); setMediaPlaybackState('paused'); }
    else if (s.repeat === 'one') { because('repeat-one'); start(s.queue, s.index, { auto: true }); }
    else if (!(because('ended'), advance(true))) { rt.cause = null; setState({ phase: 'ended' }); setMediaPlaybackState('paused'); }
  });
  a.addEventListener('error', () => { if (a === rt.audio) handleMediaFailed(a, playbackFailed); });
  return a;
}

const SLOW_OPEN_MS = 700;
function nowPlaying() {
  const s = getListenState();
  const played = getPlayed();
  // a track that took long to be heard is told to the Hub, with where its sound came from
  if (s.phase === 'resolving' && played && !played.started && performance.now() - rt.srcSetAt >= SLOW_OPEN_MS) {
    const src = rt.audio ? new URL(rt.audio.src, window.location.href) : null;
    notePlayer({
      why: 'slow-open', ms: Math.round(performance.now() - rt.srcSetAt), local: s.local, ref: played.ref,
      src: src ? src.pathname + src.search : null,
    });
  }
  if (consumeFadeInOnPlaying()) fade(1, FADE_IN_MS);
  if (rt.resolving) rt.resolving.retryMedia = false;
  if (rt.transition && s.track && rt.transition.ref === s.track.ref && rt.transition.audioStartedAt === null) {
    const now = performance.now();
    rt.transition.audioStartedAt = now;
    rt.lastTransitionMetrics = {
      ref: rt.transition.ref,
      cause: rt.transition.cause,
      mode: rt.transition.mode,
      uiMs: rt.transition.uiRespondedAt !== null ? +(rt.transition.uiRespondedAt - rt.transition.requestedAt).toFixed(2) : 0,
      audioMs: +(now - rt.transition.requestedAt).toFixed(2),
    };
  }
  onTrackNowPlaying();
  setState({ phase: 'playing', error: null });
  setMediaPlaybackState('playing');
  if (rt.audio) {
    const dur = Number.isFinite(rt.audio.duration) && rt.audio.duration > 0 ? rt.audio.duration : getListenState().duration;
    updateMediaPosition(dur, rt.pendingSeek || rt.audio.currentTime, rt.audio.playbackRate || 1);
  }
  confirmManualPlayback();
  refreshInfo();
  reportStart();
  const curPlayed = getPlayed();
  if (curPlayed?.started && curPlayed.anchor === null) curPlayed.anchor = performance.now();
}

function playbackFailed(message: string) {
  setState({ phase: 'error', error: message });
  if (rt.audio) hardPause(rt.audio);
  if (autoAdvanceOnFailure && !rt.pendingPlayback) {
    if (rt.activeManual && !rt.activeManual.started) {
      rt.failedManualEntries.add(rt.activeManual.key);
      releaseManualPlayback();
    }
    because('failed');
    if (!advance(true, false)) rt.cause = null;
  }
}

/** A request can change while the old track plays. Only the current request may switch the audio or the queue. */
function start(queue: readonly ListenTrack[], index: number, options: StartOptions = {}) {
  const track = queue[index];
  const cause = rt.cause ?? 'unknown';
  noteReplaced(track, cause);
  rt.cause = null;
  cancelCrossfade();
  resetTransitionTrackState();
  cancelManualOpening();
  cancelPendingPlayback();
  if (!options.auto) pauseHeard(12_000);
  const context = options.list?.context ?? rt.listContext;
  const source = sourceOf(track, context);
  const s = getListenState();
  // Dual-deck standby preloading is desktop-only: mobile browsers/WebViews (iOS & Android) switch immediately on tap
  // instead of buffering a hidden muted deck while the UI appears stuck on the previous track, and never hold a track
  // that is already stalled in `loading`.
  const canKeepPlaying = !IOS && isDesktop() && !source.localFile && rt.audio && !rt.audio.paused && !rt.audio.ended &&
    s.phase === 'playing';
  const useStandby = !(options.immediate || options.autoplay === false || !canKeepPlaying);
  const keepManualTiming = Boolean(options.claim && rt.transition?.mode === 'manual' && rt.transition.ref === track.ref);
  if (!keepManualTiming) {
    rt.transition = {
      id: ++rt.transitionSeq,
      ref: track.ref,
      cause,
      requestedAt: performance.now(),
      uiRespondedAt: null,
      audioStartedAt: null,
      mode: useStandby ? 'standby' : source.localFile ? 'local' : 'direct',
    };
  }
  if (!useStandby) {
    startNow(queue, index, options, source);
    return;
  }
  startStandby(queue, index, options, source, context, { makeAudio, startNow, advance, stepPrev: prev });
}

/** Commit playback and its metadata together, leaving the previous track's accounting intact until this point. */
function startNow(queue: readonly ListenTrack[], index: number, { auto = false, position = 0, autoplay = true, claim, list }: StartOptions,
                  source: MediaSource, prepared?: HTMLAudioElement, keepPreviousTail = false) {
  const prevTrack = getListenState().track;
  const track = queue[index];
  lastPlayedTrack = prevTrack;
  resetTransitionTrackState();
  if (claim || track !== prevTrack) {
    releaseManualPlayback();
    rt.activeManual = claim;
  }
  // A finished manual track has left the account's queue. Keep the automatic list in its own order.
  if (queue.some((entry, i) => entry.queued && i !== index)) {
    const from = index;
    index = queue.slice(0, from).filter((entry) => !entry.queued).length;
    queue = queue.filter((entry, i) => i === from || !entry.queued);
  }
  finalizeTrackCache();
  reportEnd();
  if (list) {
    ({ context: rt.listContext, listId: rt.listId, page: rt.listPage, launch: rt.listLaunch, order: rt.unshuffled } = list);
    rt.failedManualEntries.clear();
    list.startSmart?.();
  }
  rt.skippedManualKeys.clear();
  if (prepared && rt.audio) {
    const previous = rt.audio;
    if (!keepPreviousTail) hardPause(previous);
    rt.audio = prepared;
    rt.standby = previous;
    if (!keepPreviousTail) {
      clearAudio(previous);
      applyVolume();
    }
  }
  const a = rt.audio ??= makeAudio();
  // a recommendation of the smart shuffle reports under its session, the playlist's own songs under their list
  setPlayed({
    ref: track.ref, context: track.queued ? 'queue' : track.rec ? `smart:${track.rec.session}` : track.autoplay ? `continuous:${track.autoplay.session}` : rt.listContext,
    page: rt.listPage, launch: rt.listLaunch, started: false, playbackId: newEventId(), listenedMs: 0, anchor: null,
    account: listeningAccount(), manual: rt.activeManual,
  });
  rt.resolving?.controller.abort();
  const ctl = new AbortController();
  const resolution = { controller: ctl, pending: true, retryMedia: false, autoplay };
  rt.resolving = resolution;
  resetRefreshed();
  autoAdvanceOnFailure = auto;
  rt.pendingPosition = !prepared && typeof position === 'function' ? position : null;
  rt.pendingSeek = prepared ? 0 : typeof position === 'function' ? position() : position;
  const curManual = getListenState().manualQueue;
  setState({
    track, pending: null, queue, index, context: rt.listContext, listId: rt.listId, page: rt.listPage,
    phase: autoplay ? 'resolving' : 'paused', info: source.info ?? said.get(source.ref) ?? source.kept ?? null,
    ...(list ? { shuffle: list.shuffleMode !== 'off', smart: false } : {}),
    local: !!(source.reserve || source.kept || source.info),
    error: null, position: prepared?.currentTime ?? rt.pendingSeek,
    duration: prepared && Number.isFinite(prepared.duration) ? prepared.duration : track.duration_s || 0,
    ...(claim ? { manualQueue: curManual.filter((entry) => entry.key !== claim.key) } : {}),
  });
  if (rt.transition && rt.transition.ref === track.ref && rt.transition.uiRespondedAt === null) {
    rt.transition.uiRespondedAt = performance.now();
    rt.lastTransitionMetrics = {
      ref: track.ref,
      cause: rt.transition.cause,
      mode: rt.transition.mode,
      uiMs: +(rt.transition.uiRespondedAt - rt.transition.requestedAt).toFixed(2),
      audioMs: null,
    };
  }
  const { ref, url, info: deviceInfo, localFile } = source;
  const isLocalNow = !!(source.reserve || source.kept || source.info);
  onTrackActivated(track, ref, isLocalNow, autoplay);
  rt.activeLocal = localFile;
  pinAudioBlob(localFile?.blobId ?? null);
  a.muted = false;
  const applySrc = (src: string, shouldPlay: boolean) => {
    a.src = src;
    rt.srcSetAt = performance.now();
    if (shouldPlay) playAudio(a); else a.load();
  };
  if (isCasting()) {
    hardPause(a);
    void castLoadTrack(track, rt.pendingSeek, autoplay);
  } else if (!prepared && localFile && !localFile.url) {
    const opening = resolution;
    // Bless the <audio> element synchronously inside the tap gesture on iOS before awaiting OPFS.
    if (autoplay && !a.getAttribute('src')) a.load();
    else if (!a.paused) hardPause(a);
    void openLocalAudio(localFile)
      .catch((e: unknown) => { console.warn('offline: failed to open local audio', e); return null; })
      .then((local) => {
        if (rt.resolving !== opening) return;
        const shouldPlay = opening.autoplay && getListenState().phase !== 'paused';
        if (!local) {
          rt.activeLocal = null;
          pinAudioBlob(null);
          setState({ local: false });
          if (!hubReachable()) return playbackFailed('Файл недоступен на устройстве');
        }
        applySrc(local ?? source.network, shouldPlay);
      });
  } else if (!prepared) applySrc(url, autoplay);
  const st = getListenState();
  updateMediaSession(track, {
    resume,
    pause,
    seek,
    next: hasNext(st) || st.repeat === 'all' ? () => void next('media-next') : null,
    prev: () => { because('media-prev'); prev(); },
  });
  clearPrefetching();
  if (list?.order && list.shuffleMode === 'smart' && rt.smartHooks?.canStart()) {
    setState({ smart: true });
    rt.smartHooks.begin(list.order, track);
  }
  const initialInfo = source.info ?? said.get(source.ref) ?? source.kept ?? null;
  applyDeckLoudness(a, initialInfo?.loudness_lufs ?? null, initialInfo?.sample_peak ?? null);
  if (!keepPreviousTail) applyVolume();
  if (prepared) nowPlaying();
  (deviceInfo ? Promise.resolve(deviceInfo) : api.listen(ref, ctl.signal)).catch((e: unknown) => {
    const kept = isAbort(e) ? null : keptInfo(track.ref) ?? heardInfo(ref);
    if (kept) return kept;
    if (e instanceof ApiError && e.status === 500 && !ctl.signal.aborted) {
      resolution.retryMedia = a.readyState < HTMLMediaElement.HAVE_CURRENT_DATA && !getPlayed()?.started;
      return api.listen(ref, ctl.signal);
    }
    throw e;
  }).then(
    (info) => {
      if (rt.resolving !== resolution) return;
      resolution.pending = false;
      rememberSaid(ref, info);
      setState({ info });
      applyDeckLoudness(a, info.loudness_lufs ?? null, info.sample_peak ?? null);
      if (a === rt.audio) {
        if (rt.pendingSeek <= 0) applyLeadingSilenceSkip(a, track, lastPlayedTrack, false);
        applyVolume();
      }
      if (a.error) {
        handleMediaFailed(a, playbackFailed);
        if (getListenState().phase === 'error' || rt.resolving !== resolution) return;
      }
      updateMediaTitle();
      if (getListenState().phase === 'playing') refreshInfo();
      reportStart();
      prefetchNext();
    },
    (e: unknown) => {
      if (isAbort(e) || rt.resolving !== resolution) return;
      resolution.pending = false;
      resolution.retryMedia = false;
      if (e instanceof ApiError && e.status === 404) {
        markTrackAvailability(track.ref, true);
        if (ref !== track.ref) markTrackAvailability(ref, true);
      }
      if (a.error) {
        finalizeTrackCache(false, true);
        reportEnd(false, true);
      }
      playbackFailed(errorMessage(e));
    },
  );
}

/** A tap on what cannot play without the network: said, and what plays now goes on. */
function notOnDevice() {
  toast('Нет связи с сервером — трека нет на устройстве');
}

function playableQueue(track: ListenTrack, queue: readonly ListenTrack[] | undefined, context: string) {
  return queue?.filter((t) => t.ref === track.ref || (!t.unavailable && (hubReachable() || playableNow(t, context))));
}

/** Tap on a catalog track: starts it (with `queue`, the list it belongs to, playing on after it), or
 * pauses/resumes it if it is the current one. When tapping the currently playing track inside a filtered search
 * view whose matched list differs from the active queue, replaces the queue with the filtered tracks instead of
 * keeping the unfiltered playlist behind it. */
export function listen(track: ListenTrack, queue?: readonly ListenTrack[], context?: string, origin?: LaunchOrigin, listId?: string | null) {
  const s = getListenState();
  if (s.pending?.track.ref === track.ref) return cancelPendingPlayback();
  const resolvedContext = context ?? routeContext();
  const resolvedListId = listId !== undefined ? listId : routeListId(location.hash.replace(/^#/, '').split('?')[0]);
  const sameQueue = (() => {
    if (!isFilteredListId(resolvedListId)) return true;
    if (s.listId !== resolvedListId) return false;
    if (!queue) return true;
    const next = playableQueue(track, queue, resolvedContext) ?? [];
    const own = s.queue.filter((t) => !t.queued);
    if (next.length !== own.length) return false;
    const currentRefs = new Set(own.map((t) => t.ref));
    return next.every((t) => currentRefs.has(t.ref));
  })();
  if (s.track?.ref === track.ref && s.phase !== 'error' && sameQueue) return toggle();
  if (!playableNow(track, resolvedContext)) {
    cancelManualOpening();
    cancelPendingPlayback();
    rt.listRevision++;
    const intent = rt.manualTransition;
    return void recheckHub().then((back) => {
      if (intent !== rt.manualTransition) return;
      if (back) startList(track, queue, { context, origin, listId });
      else notOnDevice();
    });
  }
  startList(track, queue, { context, origin, listId });
}

function startList(
  track: ListenTrack,
  queue?: readonly ListenTrack[],
  opts: {
    context?: string;
    origin?: LaunchOrigin;
    page?: string;
    listId?: string | null;
    position?: number;
    shuffleMode?: ShuffleMode;
    unshuffledOrder?: readonly ListenTrack[] | null;
    skipArtistExpand?: boolean;
  } = {},
) {
  const context = opts.context ?? routeContext();
  const page = opts.page ?? location.hash.replace(/^#/, '').split('?')[0];
  const listId = opts.listId !== undefined ? opts.listId : routeListId(page);
  const policy = listPolicy(listId, context);
  const resolvedMode = clampShuffleMode(
    opts.shuffleMode !== undefined ? opts.shuffleMode : getListShuffle(listId, context),
    policy,
  );
  because(rt.cause ?? 'list-tap');
  if (queue) {
    queue = playableQueue(track, queue, context);
  }
  rt.listRevision++;
  const list = queue?.some((t) => t.ref === track.ref) ? queue : [track];
  const at = list.findIndex((t) => t.ref === track.ref);
  const shouldShuffle = resolvedMode !== 'off' && list.length > 1;
  const baseOrder = shouldShuffle ? (opts.unshuffledOrder ?? list) : null;
  start(shouldShuffle ? [list[at], ...shuffled(list.filter((_, i) => i !== at))] : list, shouldShuffle ? 0 : at, {
    position: opts.position ?? 0,
    list: {
      context, listId, page,
      launch: newLaunch(context === OFFLINE_WAVE ? 'other' : context, opts.origin),
      order: baseOrder,
      shuffleMode: resolvedMode,
      startSmart: rt.smartHooks?.prepareList(context, listId),
    },
  });
  if (resolvedMode !== 'off' && !opts.skipArtistExpand) {
    const artistRef = artistRefFromListId(listId);
    if (artistRef) rt.artistShuffleExpand?.(artistRef, listId!);
  }
}

/** «Слушать» of a whole list: respects that list's saved shuffle mode (or an explicit override). */
export function listenAll(
  list: readonly ListenTrack[],
  opts: {
    shuffle?: boolean;
    shuffleMode?: ShuffleMode;
    context?: string;
    listId?: string | null;
    origin?: LaunchOrigin;
    page?: string;
    unshuffledOrder?: readonly ListenTrack[] | null;
    skipArtistExpand?: boolean;
  } = {},
) {
  if (!list.length) return;
  list = list.filter((t) => !t.unavailable);
  if (!list.length) return toast('Нет доступных треков');
  const context = opts.context ?? routeContext();
  const run = (playable: readonly ListenTrack[]) => {
    const page = opts.page ?? location.hash.replace(/^#/, '').split('?')[0];
    const listId = opts.listId !== undefined ? opts.listId : routeListId(page);
    const policy = listPolicy(listId, context);
    const explicit: ShuffleMode | undefined = opts.shuffleMode ?? (opts.shuffle === undefined ? undefined : opts.shuffle ? 'on' : 'off');
    const mode = clampShuffleMode(explicit ?? getListShuffle(listId, context), policy);
    const first = mode !== 'off' ? playable[Math.floor(Math.random() * playable.length)] : playable[0];
    startList(first, playable, {
      context, listId, origin: opts.origin, page, shuffleMode: mode,
      unshuffledOrder: opts.unshuffledOrder, skipArtistExpand: opts.skipArtistExpand,
    });
  };
  if (!hubReachable()) {
    const local = list.filter((t) => playableNow(t, context));
    if (local.length) return run(local);
    cancelManualOpening();
    cancelPendingPlayback();
    const rev = ++rt.listRevision;
    const intent = rt.manualTransition;
    return void recheckHub().then((back) => {
      if (intent !== rt.manualTransition || rev !== rt.listRevision) return;
      if (back) run(list);
      else notOnDevice();
    });
  }
  run(list);
}

/** A tap on a track of the queue: it plays now, the queue stays as it is. */
export function playQueueAt(index: number) {
  const s = getListenState();
  if (index === s.index) return toggle();
  if (index < 0 || index >= s.queue.length) return;
  if (!playableNow(s.queue[index], s.context)) return notOnDevice();
  because('queue-tap');
  start(s.queue, index);
}

/** Plays the next track of the queue; false at its end. */
export function next(why = 'next'): boolean {
  because(why);
  return advance(false);
}

export { previewStep, restartsFirst };

function advance(auto: boolean, wrap = true): boolean {
  if (auto && (rt.manualOpening || rt.pendingPlayback)) return true;
  if (!auto) {
    const inFlightManualKey = rt.manualOpeningKey ?? rt.pendingPlayback?.claim?.key ?? null;
    if (inFlightManualKey) {
      rt.skippedManualKeys.add(inFlightManualKey);
      cancelManualOpening();
      cancelPendingPlayback();
    }
  }
  const entries = getListenState().manualQueue.filter(manualCandidate);
  if (entries.length && rt.sessionAccount !== null) {
    void openManualQueue(entries, auto, () => {
      if (!nextAutomatic(auto, wrap) && auto && getListenState().phase !== 'error') setState({ phase: 'ended' });
    });
    return true;
  }
  return nextAutomatic(auto, wrap);
}

function nextAutomatic(auto: boolean, wrap: boolean): boolean {
  const index = automaticIndex(wrap);
  if (index < 0) return false;
  start(getListenState().queue, index, { auto, dir: 'next' });
  return true;
}

/** ⏮: back to the start of the track, or (near its start) the previous track. */
export function prev() {
  because(rt.cause ?? 'prev');
  rt.skippedManualKeys.clear();
  const s = getListenState();
  const from = stepFrom();
  const target = aheadIndex(from, -1);
  if (from > 0 && target >= 0 && !restartsFirst()) start(s.queue, target, { dir: 'prev' });
  else if (s.track) {
    cancelManualOpening();
    cancelPendingPlayback();
    seek(0);
    if (s.phase === 'ended' || s.phase === 'paused') resume();
  }
}

/** The file of a library track was put in another's place («Найти другой файл», `api.fileTake`). */
export function fileTaken(libraryTrackId: number) {
  const s = getListenState();
  const playing = s.track;
  if (!playing || (playing.library_track_id !== libraryTrackId && s.info?.track_id !== libraryTrackId)) return;
  said.clear();
  because('file-taken');
  start(s.queue, s.index, { immediate: true, position: 0, autoplay: true });
}

/** `track` from `seconds` in: the one playing is taken there (and plays on), another starts there. */
export function listenFrom(track: ListenTrack, seconds: number) {
  const s = getListenState();
  if (s.track?.ref === track.ref && s.phase !== 'error') {
    cancelPendingPlayback();
    seek(seconds);
    if (s.phase === 'paused' || s.phase === 'ended') resume();
    return;
  }
  startList(track, [track], { position: seconds, listId: null });
}

// Wire runtime hooks shared across listen* modules
rt.persistListening = persistListening;
rt.prefetchNext = prefetchNext;
rt.cancelPendingPlayback = cancelPendingPlayback;
rt.start = start;
rt.advance = advance;
rt.stopListening = stopListening;
rt.reportEnd = reportEnd;
rt.notOnDevice = notOnDevice;

subscribePlaybackSettings(() => {
  refreshAudioGraph([rt.audio, rt.standby]);
  applyVolume();
});

initEqualizerSync();
initListenLifecycle();
