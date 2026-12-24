import { api } from '../api/client';
import { getListenState, subscribeListening } from './listenState';
import { isUpload } from './listenTrack';
import { isDocumentHidden } from './visibility';

const HEARTBEAT_MS = 30_000;
const HIDDEN_HEARTBEAT_MS = 120_000;
const SEEK_JUMP_S = 2.5;

let activeSource: 'web' | 'cast' = 'web';

export function setNowPlayingSource(source: 'web' | 'cast') {
  activeSource = source;
}

/**
 * Watches local/Cast playback state and pushes compact updates to `/api/now-playing/report`
 * on track change, play/pause, seeks, stop, and a 30s heartbeat while playing.
 */
export function startNowPlayingReporter(): () => void {
  let lastKey = '';
  let lastPlaying = false;
  let lastPos = 0;
  let lastSentAt = 0;
  let lastTrackPresent = false;
  let timer: number | undefined;

  const send = (force = false) => {
    const st = getListenState();
    const t = st.track;
    if (!t || isUpload(t)) {
      if (lastTrackPresent || force) {
        lastTrackPresent = false;
        lastKey = '';
        lastPlaying = false;
        api.nowPlayingReport({ playing: false, cleared: true, source: activeSource }).catch((e) =>
          console.debug('now-playing clear failed', e),
        );
      }
      return;
    }

    const playing = st.phase === 'playing';
    const key = `${t.ref}|${t.title}|${t.artist}|${t.album ?? ''}|${activeSource}`;
    const now = Date.now();
    const expectedPos = lastPlaying ? lastPos + (now - lastSentAt) / 1000 : lastPos;
    const seeked = Math.abs(st.position - expectedPos) >= SEEK_JUMP_S;
    const interval = isDocumentHidden() ? HIDDEN_HEARTBEAT_MS : HEARTBEAT_MS;
    const heartbeatDue = playing && now - lastSentAt >= interval;

    if (!force && key === lastKey && playing === lastPlaying && !seeked && !heartbeatDue) {
      return;
    }

    lastTrackPresent = true;
    lastKey = key;
    lastPlaying = playing;
    lastPos = st.position;
    lastSentAt = now;

    api
      .nowPlayingReport({
        playing,
        artist: t.artist,
        title: t.title,
        album: t.album ?? null,
        cover_url: t.cover_url ?? null,
        track_id: st.info?.track_id ?? t.library_track_id ?? null,
        ref: t.ref,
        position_s: Number.isFinite(st.position) ? st.position : 0,
        duration_s: Number.isFinite(st.duration) && st.duration > 0 ? st.duration : (t.duration_s ?? null),
        source: activeSource,
      })
      .catch((e) => console.debug('now-playing report failed', e));
  };

  const off = subscribeListening(() => send(false));
  const onVisible = () => {
    if (!isDocumentHidden() && getListenState().phase === 'playing') send(false);
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  timer = window.setInterval(() => send(false), HEARTBEAT_MS);
  // Push initial state if already playing
  if (getListenState().track) send(true);

  return () => {
    off();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
    if (timer !== undefined) window.clearInterval(timer);
  };
}
