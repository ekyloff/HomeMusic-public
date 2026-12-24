import { isCasting } from './chromecast';
import { pinOutgoingAudioBlob } from './audioBlobs';
import { applyDeckLoudness } from './audioGraph';
import { applyVolume, hardPause } from './listenMedia';
import { finalizeTrackCache } from './listenRecovery';
import {
  IOS,
  clearAudio,
  getListenState,
  rt,
  said,
  sourceOf,
  type MediaSource,
  type StartOptions,
} from './listenState';
import type { ListenTrack } from './listenTrack';
import { effectiveMusicBounds, getPlaybackSettings, sameAlbumTransition } from './playbackSettings';
import { mixEnvelopeGains, resolveActiveMixTransition, type MixPreset } from './playlistMix';

interface ActiveCrossfade {
  id: number;
  outgoing: HTMLAudioElement;
  incoming: HTMLAudioElement;
  nextTrack: ListenTrack;
  nextIndex: number;
  queue: readonly ListenTrack[];
  source: MediaSource;
  startedAt: number;
  durationMs: number;
  preset: MixPreset;
  trimSilence: boolean;
  committed: boolean;
  timer: number | undefined;
  controller: AbortController;
}

let active: ActiveCrossfade | null = null;
let seq = 0;
let triggeredForTrackRef: string | null = null;
let skippedStartForTrackRef: string | null = null;
let crossfadeOutgoingGain: number | null = null;
let crossfadeIncomingGain: number | null = null;

export function isCrossfading(): boolean {
  return active !== null;
}

/** Optional override multiplier for the currently active `rt.audio` deck during crossfade. */
export function crossfadeVolumeMultiplier(audio: HTMLAudioElement): number {
  if (!active) return 1;
  if (audio === active.outgoing && crossfadeOutgoingGain !== null) return crossfadeOutgoingGain;
  if (audio === active.incoming && crossfadeIncomingGain !== null) return crossfadeIncomingGain;
  return 1;
}

export function resetTransitionTrackState() {
  triggeredForTrackRef = null;
  skippedStartForTrackRef = null;
}

/** Cancel any in-flight crossfade or fading tail immediately (called on manual Next/Prev/Pause/Seek/Stop). */
export function cancelCrossfade() {
  if (!active) return;
  const cur = active;
  active = null;
  crossfadeOutgoingGain = null;
  crossfadeIncomingGain = null;
  window.clearInterval(cur.timer);
  cur.controller.abort();
  if (!cur.committed) {
    // Incoming deck was still ramping up before commit -> stop and recycle it as standby
    cur.incoming.pause();
    clearAudio(cur.incoming);
  } else {
    // Outgoing deck was fading out in its tail after commit -> stop and clear it
    cur.outgoing.pause();
    clearAudio(cur.outgoing);
  }
  pinOutgoingAudioBlob(null);
  applyVolume();
}

/** Skip leading silence (> 250ms at -60 dB) when Smart Transitions is enabled and not a same-album sequential pair. */
export function applyLeadingSilenceSkip(
  audio: HTMLAudioElement,
  track: ListenTrack | null,
  prevTrack: ListenTrack | null,
  isManualSeek: boolean,
) {
  if (!track || isManualSeek || skippedStartForTrackRef === track.ref) return;
  const settings = getPlaybackSettings();
  if (!settings.smartTransitions) return;
  const s = getListenState();
  if (sameAlbumTransition(prevTrack, track, s.shuffle)) return;
  const info = s.info;
  const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : track.duration_s || 0;
  const { startSec } = effectiveMusicBounds(dur, info, true);
  if (startSec >= 0.25 && audio.currentTime < startSec - 0.1) {
    skippedStartForTrackRef = track.ref;
    audio.currentTime = startSec;
  }
}

export interface CrossfadeHooks {
  makeAudio: () => HTMLAudioElement;
  nextAutomaticIndex: () => number;
  startNow: (
    queue: readonly ListenTrack[],
    index: number,
    opts: StartOptions,
    src: MediaSource,
    prepared?: HTMLAudioElement,
    keepPreviousTail?: boolean,
  ) => void;
  advanceNatural: () => void;
}

/** Called from `timeupdate` on the active deck to trigger trailing silence trim or equal-power / playlist-mix crossfade. */
export function tickSmartTransition(audio: HTMLAudioElement, hooks: CrossfadeHooks) {
  if (active || audio !== rt.audio || audio.paused || audio.ended || isCasting()) return;
  const s = getListenState();
  if (s.phase !== 'playing' || !s.track || s.repeat === 'one' || rt.pendingPlayback || rt.manualOpening) return;
  if (s.manualQueue.length > 0) return;
  if (triggeredForTrackRef === s.track.ref) return;

  const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : s.duration;
  if (!duration || duration < 10) return;

  const nextIdx = hooks.nextAutomaticIndex();
  if (nextIdx < 0 || nextIdx >= s.queue.length) return;
  const nextTrack = s.queue[nextIdx];
  if (!nextTrack || nextTrack.ref === s.track.ref) return;

  const source = sourceOf(nextTrack, s.context);
  const nextInfo = source.info ?? said.get(source.ref) ?? source.kept ?? null;
  const mixPlan = resolveActiveMixTransition(s.listId, s.shuffle, s.track, s.info, nextTrack, nextInfo);
  const settings = getPlaybackSettings();
  if (!mixPlan && !settings.smartTransitions && settings.crossfadeSec <= 0) return;

  // Same album in natural order: keep gapless flow unless Playlist Mix mode was explicitly turned on
  if (!mixPlan && sameAlbumTransition(s.track, nextTrack, s.shuffle)) return;

  const trimSilence = Boolean(mixPlan || settings.smartTransitions);
  const { endSec } = effectiveMusicBounds(duration, s.info, trimSilence);
  const remaining = endSec - audio.currentTime;
  if (remaining <= 0.15) {
    if (trimSilence && endSec < duration - 0.3) {
      triggeredForTrackRef = s.track.ref;
      hooks.advanceNatural();
    }
    return;
  }

  const cfSec = mixPlan ? mixPlan.durationSec : IOS ? 0 : settings.crossfadeSec;
  if (cfSec <= 0) return;
  if (remaining > cfSec || audio.currentTime < Math.min(3, cfSec)) return;

  // Local blob files that aren't open yet need async OPFS read; only crossfade direct URLs or already-open local URLs
  if (source.localFile && !source.localFile.url) return;

  triggeredForTrackRef = s.track.ref;
  const fadeMs = Math.max(800, Math.min(cfSec * 1000, remaining * 1000));
  const incoming = rt.standby ??= hooks.makeAudio();
  const controller = new AbortController();
  const { signal } = controller;
  const id = ++seq;

  const cf: ActiveCrossfade = {
    id,
    outgoing: audio,
    incoming,
    nextTrack,
    nextIndex: nextIdx,
    queue: s.queue,
    source,
    startedAt: 0,
    durationMs: fadeMs,
    preset: mixPlan ? mixPlan.preset : 'auto',
    trimSilence,
    committed: false,
    timer: undefined,
    controller,
  };
  active = cf;

  const beginRamp = () => {
    if (active?.id !== id || signal.aborted) return;
    if (cf.startedAt > 0) return;
    // Apply incoming track's loudness gain and leading silence skip
    applyDeckLoudness(incoming, nextInfo?.loudness_lufs ?? null, nextInfo?.sample_peak ?? null);
    if (cf.trimSilence && nextInfo) {
      const nextDur = Number.isFinite(incoming.duration) && incoming.duration > 0 ? incoming.duration : nextTrack.duration_s || 0;
      const { startSec } = effectiveMusicBounds(nextDur, nextInfo, true);
      if (startSec >= 0.25 && incoming.currentTime < startSec - 0.1) {
        incoming.currentTime = startSec;
      }
    }
    cf.startedAt = performance.now();
    incoming.muted = false;
    crossfadeOutgoingGain = 1;
    crossfadeIncomingGain = 0;

    const step = () => {
      if (active?.id !== id || signal.aborted) return;
      const elapsed = performance.now() - cf.startedAt;
      const t = Math.min(1, elapsed / cf.durationMs);
      const { out: gOut, in: gIn } = mixEnvelopeGains(t, cf.preset);
      crossfadeOutgoingGain = gOut;
      crossfadeIncomingGain = gIn;

      const userVol = getListenState().volume;
      cf.outgoing.volume = Math.max(0, Math.min(1, userVol * gOut));
      cf.incoming.volume = Math.max(0, Math.min(1, userVol * gIn));

      // Spotube UX: hold outgoing track metadata on player card until incoming track is louder (t >= 0.5)
      if (!cf.committed && t >= 0.5) {
        cf.committed = true;
        finalizeTrackCache(true);
        pinOutgoingAudioBlob(rt.activeLocal?.blobId ?? null);
        hooks.startNow(cf.queue, cf.nextIndex, { auto: true, dir: 'next' }, cf.source, cf.incoming, true);
      }

      if (t >= 1) {
        window.clearInterval(cf.timer);
        cf.timer = undefined;
        active = null;
        crossfadeOutgoingGain = null;
        crossfadeIncomingGain = null;
        hardPause(cf.outgoing);
        clearAudio(cf.outgoing);
        pinOutgoingAudioBlob(null);
        applyVolume();
      }
    };

    cf.timer = window.setInterval(step, 30);
    step();
  };

  incoming.addEventListener('playing', beginRamp, { signal, once: true });
  incoming.addEventListener('error', () => {
    if (active?.id === id) cancelCrossfade();
  }, { signal, once: true });

  incoming.muted = true;
  incoming.volume = 0;
  incoming.src = source.url;
  void incoming.play().catch(() => {
    if (active?.id === id) cancelCrossfade();
  });
}
