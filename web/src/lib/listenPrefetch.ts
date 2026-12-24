import { api } from '../api/client';
import { prefetchHeardAhead } from './heard';
import { updateMediaTitle } from './listenMedia';
import {
  AHEAD,
  getListenState,
  onWave,
  openLocalAudio,
  playbackRef,
  rememberSaid,
  rt,
  setState,
  sourceOf,
} from './listenState';
import { keptPlays } from './offline';
import { OFFLINE_WAVE, waveAudio } from './offlineWave';
import { hubReachable } from './reach';

/** What the Hub was asked to load ahead: ref -> how much of it, and the request. */
const prefetching = new Map<string, { how: 'whole' | 'head'; ctl: AbortController }>();

export function clearPrefetching() {
  for (const p of prefetching.values()) p.ctl.abort();
  prefetching.clear();
}

/** The Hub opens the picked file only when the stream asks for it, and moves on to the next file if it doesn't
 * open: once sound plays, the source shown is asked for again (the Hub has it in memory). */
let refreshed: string | null = null;

export function resetRefreshed() {
  refreshed = null;
}

export function refreshInfo() {
  const s = getListenState();
  const track = s.track;
  if (!track || !hubReachable() || s.info?.kind !== 'full') return;
  if (s.context.startsWith('wave:') && waveAudio(track.ref)) return;
  const ref = playbackRef(track);
  if (refreshed === ref) return;
  refreshed = ref;
  api.listen(ref).then(
    (info) => {
      if (getListenState().track !== track) return;
      setState({ info });
      updateMediaTitle();
    },
    (e) => console.debug('listen info refresh failed', e),
  );
}

/** Asks the Hub to pick the next track's file now (it remembers the pick), so it starts at once. */
export function prefetchNext() {
  const s = getListenState();
  if (!s.track || s.context === OFFLINE_WAVE) return;
  const ahead = s.manualQueue.filter((entry) => !rt.failedManualEntries.has(entry.key)).slice(0, AHEAD).map((entry) => entry.track);
  for (let k = s.index + 1; ahead.length < AHEAD && k < s.queue.length; k++) {
    if (!s.queue[k].unavailable) ahead.push(s.queue[k]);
  }
  if (!ahead.length && s.repeat === 'all' && !onWave()) {
    const first = s.queue.find((track) => !track.queued && !track.unavailable);
    if (first) ahead.push(first);
  }
  for (const t of ahead) {
    const src = sourceOf(t, s.context);
    if (src.localFile && !src.localFile.url) {
      void openLocalAudio(src.localFile).catch((e) => console.debug('local audio prefetch failed', e));
    }
  }
  if (!hubReachable()) return;
  const want = new Map(ahead.flatMap((t, k) =>
    (s.context.startsWith('wave:') && waveAudio(t.ref)) || keptPlays(t) ? [] : [[playbackRef(t), k === 0 ? 'whole' : 'head'] as const]));
  for (const [ref, p] of prefetching) {
    if (want.get(ref) === p.how) want.delete(ref);
    else if (!want.has(ref)) {
      p.ctl.abort();
      prefetching.delete(ref);
    }
  }
  const lookahead = ahead
    .slice(0, 2)
    .filter((t) => !(s.context.startsWith('wave:') && waveAudio(t.ref)) && !keptPlays(t))
    .map((t) => ({ track: t, ref: playbackRef(t) }));
  prefetchHeardAhead(lookahead);
  for (const [ref, how] of want) {
    prefetching.get(ref)?.ctl.abort();
    const ctl = new AbortController();
    prefetching.set(ref, { how, ctl });
    api.listen(ref, ctl.signal, how).then(
      (info) => rememberSaid(ref, info),
      (e) => {
        if (prefetching.get(ref)?.ctl === ctl && !ctl.signal.aborted) prefetching.delete(ref);
        console.debug('prefetch listen failed', e);
      },
    );
  }
}
