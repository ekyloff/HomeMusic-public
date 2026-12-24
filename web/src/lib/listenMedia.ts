import { loudnessFallbackMultiplier, resumeAudioGraph, suspendAudioGraphSoon } from './audioGraph';
import { imageUrl } from './img';
import { getListenState, rt, setState } from './listenState';
import type { ListenTrack } from './listenTrack';
import {
  clearNativeSession,
  isNativeAndroid,
  pushNativeMetadata,
  pushNativePlaybackState,
  pushNativePosition,
  setNativeMediaHandlers,
} from './nativeAndroid';
import { subscribeVersionLabels, titleWithVersion } from './versionLabels';

// --- a soft start and stop -------------------------------------------------------------------------------------------
// A pause and a resume are not a cut: the sound fades out before the pause and in after the resume, as the players of
// the music services do — too short to notice as a fade, long enough not to hit the ears. Only a pause and a resume
// by the listener: a new track, a seek and a failure are as they are. The element's volume is the listener's volume
// times `fadeGain`. In a hidden tab the timers are slowed down to a second, so there it is a plain pause; where the
// volume cannot be changed (iOS) it is a plain pause and start too.

export const FADE_OUT_MS = 180;
export const FADE_IN_MS = 300;
let fadeGain = 1;
let fadeTimer: number | undefined;

// Ignore late 'playing' events during a requested fade-out, but accept a later external resume.
export function fadingToPause() {
  return fadeTimer !== undefined && getListenState().phase === 'paused';
}
// a resume waits to fade in until the sound really starts (`playing`): a fade during loading would be lost
let fadeInOnPlaying = false;

export function applyVolume() {
  if (rt.audio) {
    const v = getListenState().volume * fadeGain * loudnessFallbackMultiplier(rt.audio);
    rt.audio.volume = Math.max(0, Math.min(1, v));
  }
}

export function cancelFade() {
  window.clearInterval(fadeTimer);
  fadeTimer = undefined;
}

export function consumeFadeInOnPlaying(): boolean {
  if (!fadeInOnPlaying) return false;
  fadeInOnPlaying = false;
  return true;
}

/** The gain to `to` over `ms`, then `done`. An equal-power curve: the loudness changes evenly to the ear. */
export function fade(to: number, ms: number, done?: () => void) {
  cancelFade();
  if (document.hidden || ms <= 0) {
    fadeGain = to;
    applyVolume();
    done?.();
    return;
  }
  const from = fadeGain;
  const t0 = performance.now();
  const step = () => {
    const k = Math.min(1, (performance.now() - t0) / ms);
    const eased = to > from ? Math.sin((k * Math.PI) / 2) : Math.cos(((1 - k) * Math.PI) / 2);
    fadeGain = from + (to - from) * eased;
    applyVolume();
    if (k >= 1) {
      cancelFade();
      done?.();
    }
  };
  fadeTimer = window.setInterval(step, 16);
  step();
}

/** Stop the sound at once (a new track, a failure, the player closed): no fade is left to finish later. */
export function hardPause(a: HTMLAudioElement) {
  cancelFade();
  fadeInOnPlaying = false;
  a.pause();
  fadeGain = 1;
  applyVolume();
  suspendAudioGraphSoon(() => {
    const cur = rt.audio;
    return Boolean(cur && !cur.paused) || getListenState().phase === 'playing';
  });
}

// The native pause event arrives after the fade, when the UI is already paused.
// Publish now so the OS sends 'play' on the next press of the very same key.
export function pauseAudio(a: HTMLAudioElement) {
  setState({ phase: 'paused' });
  setMediaPlaybackState('paused');
  updateMediaPosition(a.duration || getListenState().duration, a.currentTime, a.playbackRate);
  // If audio has not actually buffered playable frames yet (resolving/loading), pause immediately
  // without a silent 180ms fade window where `a.paused` stays false.
  if (a.paused || (typeof a.readyState === 'number' && a.readyState < HTMLMediaElement.HAVE_FUTURE_DATA)) {
    return hardPause(a);
  }
  fadeInOnPlaying = false;
  fade(0, FADE_OUT_MS, () => hardPause(a));
}

/** `soft`: a resume by the listener — the sound comes in from silence (see `fade`). Otherwise at full volume at once,
 * and a fade-out under way (a pause tapped just before) is dropped: it would pause what plays now. */
export function playAudio(a: HTMLAudioElement, soft = false) {
  cancelFade();
  resumeAudioGraph(a);
  // Resuming during fade-out does not fire a new 'playing' event.
  if (soft && !a.paused) setMediaPlaybackState('playing');
  fadeInOnPlaying = soft && !document.hidden;
  if (fadeInOnPlaying && !a.paused) {
    // still sounding, fading out from a pause a moment ago: back up from where it is
    fadeInOnPlaying = false;
    fade(1, FADE_IN_MS);
  } else {
    fadeGain = fadeInOnPlaying ? 0 : 1;
    applyVolume();
  }
  // NotAllowedError (no user gesture): wait for the play button; AbortError: a newer track or a pause won.
  const attempt = rt.resolving;
  a.play().catch((e: unknown) => {
    if (a !== rt.audio || rt.resolving !== attempt) return;
    if ((e as Error)?.name === 'NotAllowedError' && a.paused) {
      setState({ phase: 'paused' });
      setMediaPlaybackState('paused');
    }
    if (a.paused) {
      fadeInOnPlaying = false;
      fadeGain = 1;
      applyVolume();
    }
  });
}

/** Lock screen / headset controls in a phone browser. */
function mediaTitle(track: ListenTrack) {
  const info = getListenState().info;
  return titleWithVersion(track.title, {
    ...track,
    library_track_id: info?.track_id ?? track.library_track_id,
    nd_song_id: info?.nd_song_id ?? track.nd_song_id,
    page_url: info?.page_url ?? track.page_url,
  });
}

let lastNativeDurationMs = 0;
let lastNativeHasNext = false;

function pushCurrentNativeMetadata(track: ListenTrack, durationMs: number, hasNext: boolean) {
  if (!isNativeAndroid()) return;
  lastNativeDurationMs = durationMs;
  lastNativeHasNext = hasNext;
  const cover = track.cover_url ? absUrl(imageUrl(track.cover_url)) : '';
  pushNativeMetadata({
    title: mediaTitle(track),
    artist: track.artist,
    album: track.album ?? '',
    coverUrl: cover,
    durationMs,
    hasNext,
  });
}

export function updateMediaTitle() {
  const track = getListenState().track;
  if (!track) return;
  if (navigator.mediaSession?.metadata) navigator.mediaSession.metadata.title = mediaTitle(track);
  pushCurrentNativeMetadata(track, lastNativeDurationMs, lastNativeHasNext);
}

subscribeVersionLabels(updateMediaTitle);

function absUrl(src: string): string {
  try {
    return typeof window !== 'undefined' ? new URL(src, window.location.origin).href : src;
  } catch {
    return src;
  }
}

function artworkOf(track: ListenTrack): MediaImage[] {
  const out: MediaImage[] = [];
  const main = track.cover_url ? absUrl(imageUrl(track.cover_url)) : '';
  const small = track.cover_small_url ? absUrl(imageUrl(track.cover_small_url)) : '';
  if (small && small !== main) out.push({ src: small, sizes: '192x192' });
  if (main) out.push({ src: main, sizes: '512x512' });
  return out;
}

export function setMediaPlaybackState(state: MediaSessionPlaybackState) {
  if (isNativeAndroid()) {
    pushNativePlaybackState(state === 'none' ? 'stopped' : state);
    return;
  }
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.playbackState = state;
  } catch {
    /* unsupported state */
  }
}

export function updateMediaPosition(duration: number, position: number, playbackRate = 1) {
  const validDur = Number.isFinite(duration) && duration > 0;
  const pos = validDur && Number.isFinite(position) ? Math.min(duration, Math.max(0, position)) : 0;
  const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
  if (isNativeAndroid()) {
    if (validDur) {
      const durMs = Math.round(duration * 1000);
      if (Math.abs(durMs - lastNativeDurationMs) > 1000) {
        const track = getListenState().track;
        if (track) pushCurrentNativeMetadata(track, durMs, lastNativeHasNext);
      }
    }
    pushNativePosition(pos * 1000, rate);
    return;
  }
  if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
  if (!validDur) return;
  try {
    navigator.mediaSession.setPositionState({ duration, playbackRate: rate, position: pos });
  } catch {
    /* browser rejected position state */
  }
}

export function clearMediaSession() {
  lastNativeDurationMs = 0;
  if (isNativeAndroid()) {
    clearNativeSession();
    return;
  }
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  ms.metadata = null;
  setMediaPlaybackState('none');
  try {
    ms.setPositionState?.();
  } catch {
    /* ignore */
  }
}

export function updateMediaSession(
  track: ListenTrack,
  handlers: {
    resume: () => void;
    pause: () => void;
    seek: (seconds: number) => void;
    next: (() => void) | null;
    prev: () => void;
  },
) {
  const durMs = track.duration_s && track.duration_s > 0 ? Math.round(track.duration_s * 1000) : 0;
  setNativeMediaHandlers(handlers);
  pushCurrentNativeMetadata(track, durMs, handlers.next !== null);
  if (isNativeAndroid()) {
    if (getListenState().phase !== 'paused') pushNativePlaybackState('buffering', 0, 1);
    return;
  }

  if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
  const ms = navigator.mediaSession;
  const st = getListenState();
  ms.metadata = new MediaMetadata({
    title: mediaTitle(track),
    artist: track.artist,
    album: track.album ?? '',
    artwork: artworkOf(track),
  });
  const dur = st.duration > 0 ? st.duration : (track.duration_s ?? 0);
  if (dur > 0) updateMediaPosition(dur, st.position, 1);
  setMediaPlaybackState(st.phase === 'playing' ? 'playing' : 'paused');
  try {
    ms.setActionHandler('play', handlers.resume);
    ms.setActionHandler('pause', handlers.pause);
    ms.setActionHandler('seekto', (d) => d.seekTime !== undefined && handlers.seek(d.seekTime));
    ms.setActionHandler('nexttrack', handlers.next);
    ms.setActionHandler('previoustrack', handlers.prev);
  } catch {
    /* an action the browser doesn't know */
  }
  // Never register seekbackward/seekforward: iOS lock screen replaces prev/next track buttons with ±10s skip.
  try {
    ms.setActionHandler('seekbackward', null);
    ms.setActionHandler('seekforward', null);
  } catch {
    /* unsupported action */
  }
}
