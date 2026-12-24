import { pinAudioBlob } from './audioBlobs';
import { castPause, castResume, castSeek, castSetVolume, disconnectCast, isCasting } from './chromecast';
import { hubEvents } from './events';
import { cancelCrossfade } from './listenCrossfade';
import { cancelManualOpening, releaseManualPlayback } from './listenManualQueue';
import { applyVolume, clearMediaSession, hardPause, pauseAudio, playAudio, updateMediaPosition } from './listenMedia';
import { persistListening } from './listenPersistence';
import { clearPrefetching } from './listenPrefetch';
import { cancelPendingPlayback } from './listenStandby';
import { clearRecoveryTimers, finalizeTrackCache } from './listenRecovery';
import { VOLUME_KEY, because, clearAudio, getListenState, markTrackAvailability, rt, setState } from './listenState';
import { checkpoint, lockTab, releaseTabLockNow, reportEnd, reportStart, scanAbandoned, setPlayed } from './listenTelemetry';
import { listeningAccount, newEventId } from './plays';

export function toggle() {
  const phase = getListenState().phase;
  if (phase === 'playing' || phase === 'loading' || phase === 'resolving') pause();
  else resume();
}

export function resume() {
  cancelPendingPlayback();
  if (isCasting()) {
    castResume();
    return;
  }
  const a = rt.audio;
  const s = getListenState();
  if (!a || !s.track) return;
  if (s.phase === 'error' || s.phase === 'ended') {
    because('resume');
    return rt.start(s.queue, s.index);
  }
  const ready = a.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
  setState({ phase: ready ? 'playing' : s.info || s.position ? 'loading' : 'resolving' });
  playAudio(a, true);
}

/** The sound fades out, then the element pauses; the player shows the pause at once. */
export function pause() {
  clearRecoveryTimers();
  cancelCrossfade();
  cancelManualOpening();
  cancelPendingPlayback();
  if (rt.resolving) rt.resolving.autoplay = false;
  if (isCasting()) {
    castPause();
    return;
  }
  const a = rt.audio;
  const s = getListenState();
  if (!a || !s.track || s.phase === 'error' || s.phase === 'ended') return;
  pauseAudio(a);
}

export function setVolume(volume: number) {
  if (!Number.isFinite(volume)) return;
  const value = Math.max(0, Math.min(1, volume));
  setState({ volume: value });
  if (isCasting()) castSetVolume(value);
  else applyVolume();
  try { localStorage.setItem(VOLUME_KEY, String(value)); } catch { /* storage is optional */ }
}

export function seek(seconds: number) {
  if (!Number.isFinite(seconds)) return;
  const clamped = Math.max(0, seconds);
  if (isCasting()) {
    castSeek(clamped);
    persistListening(true);
    return;
  }
  if (!rt.audio) return;
  cancelCrossfade();
  rt.seekRevision++;
  rt.pendingPosition = null;
  if (rt.audio.readyState === HTMLMediaElement.HAVE_NOTHING) rt.pendingSeek = clamped;
  else { rt.pendingSeek = 0; rt.audio.currentTime = clamped; }
  setState({ position: clamped });
  const s = getListenState();
  const dur = s.duration || rt.audio.duration || s.track?.duration_s || 0;
  if (dur > 0) updateMediaPosition(dur, clamped, rt.audio.playbackRate || 1);
  persistListening(true);
}

/** Stops and hides the player. */
export function stopListening() {
  clearRecoveryTimers();
  cancelCrossfade();
  rt.listRevision++;
  cancelManualOpening();
  cancelPendingPlayback();
  releaseManualPlayback();
  finalizeTrackCache();
  reportEnd();
  rt.resolving?.controller.abort();
  rt.resolving = null;
  rt.activeLocal = null;
  pinAudioBlob(null);
  clearPrefetching();
  rt.pendingSeek = 0;
  rt.pendingPosition = null;
  if (isCasting()) disconnectCast(true);
  if (rt.audio) {
    hardPause(rt.audio);
    clearAudio(rt.audio);
  }
  rt.unshuffled = null;
  rt.listId = null;
  rt.smartHooks?.end();
  setState({ track: null, queue: [], index: 0, listId: null, info: null, error: null, phase: 'paused', position: 0, duration: 0, shuffle: false, smart: false });
  clearMediaSession();
}

export function initListenLifecycle() {
  lockTab();
  hubEvents.on('recording', ({ ref, unavailable }) => markTrackAvailability(ref, unavailable));
  setInterval(() => { checkpoint(); scanAbandoned(); }, 15_000);
  window.addEventListener('pagehide', () => {
    cancelPendingPlayback();
    persistListening(true);
    checkpoint();
    reportEnd(false, false, true);
    releaseTabLockNow();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistListening(true);
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    lockTab();
    const s = getListenState();
    if (s.track) {
      setPlayed({
        ref: s.track.ref, context: s.context, page: s.page, launch: rt.listLaunch, started: false,
        playbackId: newEventId(), listenedMs: 0, anchor: null, account: listeningAccount(),
      });
      reportStart();
    }
  });
}
