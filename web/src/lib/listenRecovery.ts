import type { ListenOut } from '../api/types';
import { pinAudioBlob } from './audioBlobs';
import {
  cancelEarlySkipHeard,
  commitHeardTrack,
  heardCacheEnabled,
  heardInfo,
  meetsHeardCommitThreshold,
  scheduleEarlySkipHeard,
  setHeardBufferingProbe,
} from './heard';
import { retryStreamSource } from './karaokeClock';
import { playAudio } from './listenMedia';
import {
  aacFallback,
  because,
  clearAudio,
  dropLocalAudio,
  freshNetworkRetry,
  getListenState,
  onDevice,
  openLocalAudio,
  playbackRef,
  rt,
  setState,
  sourceOf,
  type LocalAudioSource,
} from './listenState';
import { accrue, getPlayed, notePlayer, suspendClock } from './listenTelemetry';
import type { ListenTrack } from './listenTrack';
import { keptInfo } from './offline';
import { waveAudio } from './offlineWave';
import { onPlayEvent } from './plays';
import { hubReachable, recheckHub } from './reach';

/** Mobile-resilient stream recovery, mid-song TCP handover rescue, and 70%-commit / 5-min early-skip cache coordination. */

export const RESOLVE_STALL_MS = 4500;
export const MID_STREAM_STALL_MS = 7000;

export interface WaveRecoveryHooks {
  /** Read an OPFS wave reserve file before graduating it permanently into `heard/`. */
  readWaveCopy(ref: string): Promise<{ blob: Blob; type?: string; info: ListenOut } | null>;
  /** Free the `wave/` slot (`30/30 -> 29/30`) once its audio graduated into `heard/`. */
  graduateWaveTrack(ref: string): void;
  /** Arm the 5-minute delayed deletion timer on an early-skipped `< 70%` `wave/` pool track. */
  scheduleSkipWaveTrack(ref: string): void;
  /** Cancel pending 5-minute skip deletion when the listener returns to a `wave/` track (`⏮`). */
  cancelSkipWaveTrack(ref: string): void;
  /** Immediately switch upcoming Wave tracks to the local device mix on stream drop/stall. Returns true if handled. */
  onStreamUnreachable(): boolean;
}

let waveHooks: WaveRecoveryHooks | null = null;
export function registerWaveRecoveryHooks(hooks: WaveRecoveryHooks | null) {
  waveHooks = hooks;
}

const retriedEarly = new Set<string>();
const retriedMidStream = new Set<string>();
const committedPlays = new Set<string>();

let resolveStallTimer: ReturnType<typeof setTimeout> | undefined;
let midStallTimer: ReturnType<typeof setTimeout> | undefined;

function trimSet(set: Set<string>, max = 200) {
  if (set.size <= max) return;
  const first = set.values().next().value;
  if (first !== undefined) set.delete(first);
}

export function clearRecoveryTimers() {
  if (resolveStallTimer !== undefined) {
    clearTimeout(resolveStallTimer);
    resolveStallTimer = undefined;
  }
  if (midStallTimer !== undefined) {
    clearTimeout(midStallTimer);
    midStallTimer = undefined;
  }
}

setHeardBufferingProbe(() => {
  const s = getListenState();
  return !s.local && (s.phase === 'resolving' || s.phase === 'loading');
});

async function promoteTrackToHeard(track: ListenTrack, ref: string, info: ListenOut | null) {
  const waveCopy = waveHooks ? await waveHooks.readWaveCopy(track.ref) : null;
  const ok = await commitHeardTrack(track, ref, { info, waveCopy });
  if (waveCopy && waveHooks && (ok || !heardCacheEnabled())) {
    waveHooks.graduateWaveTrack(track.ref);
  }
}

function activateRescuedLocal(
  a: HTMLAudioElement,
  track: ListenTrack,
  localFile: LocalAudioSource,
  url: string,
  seekSec?: number,
) {
  if (rt.resolving) {
    rt.resolving.pending = false;
    rt.resolving.controller.abort();
    rt.resolving = null;
  }
  const info = getListenState().info
    ?? (localFile.kind === 'kept'
      ? keptInfo(localFile.key)
      : localFile.kind === 'heard'
        ? heardInfo(localFile.key)
        : waveAudio(track.ref)?.info ?? null);
  rt.activeLocal = localFile;
  pinAudioBlob(localFile.blobId);
  if (seekSec != null && seekSec > 0) rt.pendingSeek = seekSec;
  setState({ local: true, error: null, ...(info ? { info } : {}) });
  a.src = url;
  rt.srcSetAt = performance.now();
  if (getListenState().phase !== 'paused') playAudio(a);
}

/** Called when a track is activated in `startNow`: clears stale timers, cancels 5-min skip deletion on ⏮ undo,
 * and watches for dead-socket stalls when resolving over unstable mobile networks. */
export function onTrackActivated(track: ListenTrack, ref: string, local: boolean, autoplay: boolean) {
  clearRecoveryTimers();
  cancelEarlySkipHeard(ref, track.library_track_id);
  cancelEarlySkipHeard(track.ref, track.library_track_id);
  waveHooks?.cancelSkipWaveTrack(track.ref);
  if (local || !autoplay) return;

  const expectedTrack = track;
  resolveStallTimer = setTimeout(() => {
    resolveStallTimer = undefined;
    const s = getListenState();
    const a = rt.audio;
    if (s.track !== expectedTrack || s.local || s.phase !== 'resolving') return;
    if (a && a.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return;
    void rescueStalledResolve(expectedTrack);
  }, RESOLVE_STALL_MS);
}

export function onTrackNowPlaying() {
  clearRecoveryTimers();
}

async function rescueStalledResolve(expectedTrack: ListenTrack) {
  const s = getListenState();
  if (s.track !== expectedTrack || s.local || s.phase !== 'resolving') return;
  // 1. If a local copy finished arriving meanwhile, switch straight to it.
  if (onDevice(expectedTrack, s.context)) {
    const src = sourceOf(expectedTrack, s.context);
    if (src.localFile) {
      const localFile = src.localFile;
      const url = localFile.url ?? (await openLocalAudio(localFile));
      const cur = getListenState();
      if (url && cur.track === expectedTrack && cur.phase === 'resolving' && rt.audio) {
        activateRescuedLocal(rt.audio, expectedTrack, localFile, url);
        return;
      }
    }
  }
  // 2. Probe Hub reachability: if unreachable, hand off immediately to local Wave mix or next on-device track.
  const alive = await recheckHub();
  const after = getListenState();
  if (after.track !== expectedTrack || after.phase !== 'resolving') return;
  if (!alive) {
    if (waveHooks?.onStreamUnreachable() && getListenState().track !== expectedTrack) return;
    because('network-stall');
    rt.advance(true, false);
  }
}

/** Watch a network stream that stalled mid-song (`waiting` / `stalled`): seamlessly swap to local OPFS, reopen the
 * dead TCP socket at `currentTime` after Wi-Fi -> LTE handover, or fail over to offline Wave reserve. */
export function onTrackBuffering(a: HTMLAudioElement) {
  const s = getListenState();
  if (a !== rt.audio || s.local || !s.track || midStallTimer !== undefined) return;
  const expectedTrack = s.track;
  const stalledAt = a.currentTime;
  const playbackId = getPlayed()?.playbackId ?? '';

  midStallTimer = setTimeout(() => {
    midStallTimer = undefined;
    const cur = getListenState();
    if (a !== rt.audio || cur.track !== expectedTrack || cur.phase !== 'loading') return;
    if (a.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA || Math.abs(a.currentTime - stalledAt) > 0.25) return;
    void rescueMidStreamStall(a, expectedTrack, a.currentTime || cur.position, playbackId);
  }, MID_STREAM_STALL_MS);
}

async function rescueMidStreamStall(
  a: HTMLAudioElement,
  expectedTrack: ListenTrack,
  resumeSec: number,
  playbackId: string,
) {
  // 1. Prefer seamless local OPFS swap at exact `resumeSec` if available on device.
  const cur0 = getListenState();
  if (onDevice(expectedTrack, cur0.context)) {
    const src = sourceOf(expectedTrack, cur0.context);
    if (src.localFile) {
      const localFile = src.localFile;
      const url = localFile.url ?? (await openLocalAudio(localFile));
      const cur = getListenState();
      if (url && a === rt.audio && cur.track === expectedTrack && cur.phase === 'loading') {
        activateRescuedLocal(a, expectedTrack, localFile, url, resumeSec);
        return;
      }
    }
  }

  const alive = await recheckHub();
  const cur = getListenState();
  if (a !== rt.audio || cur.track !== expectedTrack || cur.phase !== 'loading') return;

  // 2. Hub is reachable (e.g. cell tower / Wi-Fi -> LTE socket handover): reopen stream once from exact `resumeSec`.
  if (alive && playbackId && !retriedMidStream.has(playbackId)) {
    retriedMidStream.add(playbackId);
    trimSet(retriedMidStream);
    rt.pendingSeek = resumeSec;
    setState({ phase: 'resolving' });
    clearAudio(a);
    setState({ phase: 'loading' });
    a.src = sourceOf(expectedTrack, cur.context).network;
    rt.srcSetAt = performance.now();
    playAudio(a);
    return;
  }

  // 3. Hub is offline: switch to local Wave mix or next local queue track instead of hanging silently in pocket.
  if (!alive) {
    waveHooks?.onStreamUnreachable();
    if (getListenState().track !== expectedTrack) return;
    because('mid-stream-offline');
    rt.advance(true, false);
  }
}

/** Check real listened progress on `timeupdate`: once `>= 70%` is reached, commit track to `heard/` and free `wave/` slot. */
export function checkPlaybackCommitProgress() {
  const p = getPlayed();
  const s = getListenState();
  if (!p?.started || !s.track || s.track.ref !== p.ref || committedPlays.has(p.playbackId)) return;
  const extraMs = p.anchor !== null ? Math.max(0, performance.now() - p.anchor) : 0;
  const liveMs = p.listenedMs + extraMs;
  const durationSec = s.duration || s.track.duration_s || 0;
  if (!meetsHeardCommitThreshold(liveMs, durationSec)) return;
  committedPlays.add(p.playbackId);
  trimSet(committedPlays);
  const ref = playbackRef(s.track);
  void promoteTrackToHeard(s.track, ref, s.info);
}

/** Finalize cache decision right before `reportEnd` clears `played`: commit on finish/`>= 70%`, or arm 5-min skip grace. */
export function finalizeTrackCache(ended = false, failed = false) {
  clearRecoveryTimers();
  if (rt.transition?.cause === 'file-taken') return;
  const p = getPlayed();
  const s = getListenState();
  if (!p?.started || failed || !s.track || s.track.ref !== p.ref) return;
  if (committedPlays.has(p.playbackId)) return;

  accrue(p);
  const durationSec = s.duration || s.track.duration_s || 0;
  const ref = playbackRef(s.track);
  const naturalShortFinish = ended && (durationSec <= 0 || p.listenedMs >= Math.min(15_000, durationSec * 500));
  if (naturalShortFinish || meetsHeardCommitThreshold(p.listenedMs, durationSec)) {
    committedPlays.add(p.playbackId);
    trimSet(committedPlays);
    void promoteTrackToHeard(s.track, ref, s.info);
    return;
  }

  // Early skip (< 70%): arm 5-minute undoable deletion for uncommitted `heard/` lookahead and `wave/` pool entries.
  scheduleEarlySkipHeard(ref, s.track.library_track_id);
  if (s.track.ref !== ref) scheduleEarlySkipHeard(s.track.ref, s.track.library_track_id);
  waveHooks?.scheduleSkipWaveTrack(s.track.ref);
}

// A ♥ like immediately commits the currently playing track to `heard/` and frees its `wave/` slot (`30/30 -> 29/30`).
onPlayEvent((e) => {
  if (e.kind !== 'like' || e.reverts_event_id || (e.target_type && e.target_type !== 'track')) return;
  const s = getListenState();
  const p = getPlayed();
  if (!s.track) return;
  const matchesCurrent = (!!e.ref && s.track.ref === e.ref)
    || (!!e.nd_song_id && s.track.nd_song_id === e.nd_song_id)
    || (e.track_id != null && s.track.library_track_id === e.track_id);
  if (!matchesCurrent) return;
  if (p) {
    committedPlays.add(p.playbackId);
    trimSet(committedPlays);
  }
  void promoteTrackToHeard(s.track, playbackRef(s.track), s.info);
});

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    const s = getListenState();
    const a = rt.audio;
    if (!a || !s.track || s.local || s.phase !== 'loading' || rt.resolving?.pending) return;
    if (a.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return;
    rt.pendingSeek = a.currentTime || s.position;
    setState({ phase: 'resolving' });
    clearAudio(a);
    setState({ phase: 'loading' });
    a.src = sourceOf(s.track, s.context).network;
    rt.srcSetAt = performance.now();
    playAudio(a);
  });
}

// --- iOS false-early-end & `<audio>` error recovery (extracted from `listen.ts`) -----------------------------

export function endedEarly(a: HTMLAudioElement): boolean {
  const s = getListenState();
  const played = getPlayed();
  const length = Math.max(Number.isFinite(a.duration) ? a.duration : 0, s.track?.duration_s || 0);
  if (a.currentTime >= 5 || (length > 0 && a.currentTime >= length - 1)) return false;
  const src = new URL(a.src, window.location.href);
  notePlayer({
    why: 'ended-early', ref: played?.ref ?? s.track?.ref, at_s: +a.currentTime.toFixed(2),
    duration_s: Number.isFinite(a.duration) ? +a.duration.toFixed(1) : String(a.duration), length_s: length,
    ready: a.readyState, network: a.networkState, buffered: a.buffered.length ? +a.buffered.end(a.buffered.length - 1).toFixed(2) : 0,
    since_src_ms: Math.round(performance.now() - rt.srcSetAt), src: src.pathname + src.search, retried: !!played && retriedEarly.has(played.playbackId),
  });
  if (!played || retriedEarly.has(played.playbackId)) return false;
  if (a.src.startsWith('blob:') && rt.activeLocal && hubReachable() && s.track) {
    retriedEarly.add(played.playbackId);
    trimSet(retriedEarly);
    const bad = rt.activeLocal;
    rt.activeLocal = null;
    pinAudioBlob(null);
    void dropLocalAudio(bad);
    setState({ local: false });
    a.src = sourceOf(s.track, s.context).network;
    rt.srcSetAt = performance.now();
    playAudio(a);
    return true;
  }
  if (src.pathname !== '/api/listen/stream') return false;
  retriedEarly.add(played.playbackId);
  trimSet(retriedEarly);
  src.searchParams.set('fresh', '1');
  a.src = src.href;
  rt.srcSetAt = performance.now();
  playAudio(a);
  return true;
}

function finishMediaFailure(
  a: HTMLAudioElement,
  track: ListenTrack | null,
  onPlaybackFailed: (message: string) => void,
) {
  const s = getListenState();
  const fallback = aacFallback(a);
  if (fallback) {
    const paused = s.phase === 'paused';
    if (getPlayed()?.started) {
      suspendClock();
      rt.pendingSeek = a.currentTime || rt.pendingSeek || s.position;
    }
    if (!paused) setState({ phase: 'loading' });
    a.src = fallback;
    if (paused) a.load();
    else playAudio(a);
    return;
  }
  const freshRetry = freshNetworkRetry(a, track);
  if (freshRetry) {
    const paused = s.phase === 'paused';
    if (getPlayed()?.started) {
      suspendClock();
      rt.pendingSeek = a.currentTime || rt.pendingSeek || s.position;
    }
    if (!paused) setState({ phase: 'resolving' });
    clearAudio(a);
    if (!paused) setState({ phase: 'loading' });
    a.src = freshRetry;
    rt.srcSetAt = performance.now();
    if (paused) a.load();
    else playAudio(a);
    return;
  }
  if (rt.resolving?.retryMedia) {
    rt.resolving.retryMedia = false;
    const paused = s.phase === 'paused';
    if (!paused) setState({ phase: 'loading' });
    retryStreamSource(a);
    if (!paused) playAudio(a);
    return;
  }
  finalizeTrackCache(false, true);
  rt.reportEnd(false, true);
  if (!a.src.startsWith('blob:') && !hubReachable() && waveHooks?.onStreamUnreachable()) {
    if (getListenState().track !== track) return;
    because('stream-offline');
    if (rt.advance(true, false)) return;
  }
  onPlaybackFailed(s.error ?? 'Не удалось воспроизвести');
}

export function handleMediaFailed(
  a: HTMLAudioElement,
  onPlaybackFailed: (message: string) => void,
) {
  if (!a.getAttribute('src') || rt.resolving?.pending) return;
  const s = getListenState();
  const track = s.track;
  const code = a.error?.code;
  if (a.src.startsWith('blob:') && rt.activeLocal
    && (code === MediaError.MEDIA_ERR_DECODE || code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED)) {
    const bad = rt.activeLocal;
    rt.activeLocal = null;
    pinAudioBlob(null);
    void dropLocalAudio(bad);
    if (hubReachable() && track) {
      setState({ local: false });
      a.src = sourceOf(track, s.context).network;
      rt.srcSetAt = performance.now();
      if (s.phase !== 'paused') playAudio(a);
      return;
    }
  }
  // Network stream failed mid-flight while a local copy exists -> rescue from OPFS immediately!
  if (!a.src.startsWith('blob:') && track && onDevice(track, s.context)) {
    const localSrc = sourceOf(track, s.context);
    if (localSrc.localFile) {
      const localFile = localSrc.localFile;
      const resumeAt = a.currentTime || s.position;
      void openLocalAudio(localFile)
        .catch(() => null)
        .then((localUrl) => {
          if (a !== rt.audio || getListenState().track !== track) return;
          if (localUrl) activateRescuedLocal(a, track, localFile, localUrl, resumeAt);
          else finishMediaFailure(a, track, onPlaybackFailed);
        });
      return;
    }
  }
  finishMediaFailure(a, track, onPlaybackFailed);
}
