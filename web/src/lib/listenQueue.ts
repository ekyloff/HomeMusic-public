import type { ShuffleMode } from '../api/types';
import { ofHiddenArtist } from './dislikes';
import { pauseHeard } from './heard';
import type { ManualQueueEntry } from './manualQueue';
import {
  RESTART_AFTER_S,
  because,
  getListenState,
  idOf,
  manualPlayable,
  onWave,
  playableNow,
  rt,
  setAutoplayMode,
  setRepeatMode,
  setState,
  shuffled,
  type ListenState,
  type SmartHooks,
} from './listenState';
import type { ListenTrack } from './listenTrack';
import {
  artistRefFromListId,
  getListShuffle,
  isFilteredListId,
  listPolicy,
  nextShuffleMode,
  saveListShuffle,
  setTransientShuffle,
} from './playbackModes';

/** Apply a shuffle mode (`off` / `on` / `smart`) to the currently playing queue. */
function applyActiveShuffle(mode: ShuffleMode) {
  const s = getListenState();
  const policy = listPolicy(s.listId, s.context);
  if (!policy.allowShuffle) return;
  pauseHeard(10_000);
  const wasSmart = s.smart;
  const wasShuffle = s.shuffle;

  if (mode === 'smart' && policy.allowSmart && s.track && rt.smartHooks?.canStart()) {
    if (!wasShuffle) {
      rt.unshuffled = s.queue.filter((t) => !t.queued);
      const current = s.queue[s.index];
      setState({ shuffle: true, smart: true, queue: [current, ...shuffled(s.queue.filter((_, i) => i !== s.index))], index: 0 });
    } else {
      setState({ shuffle: true, smart: true });
    }
    const cur = getListenState();
    rt.smartHooks.begin((rt.unshuffled ?? cur.queue).filter((t) => !t.rec && !t.queued), cur.queue[cur.index]);
    return;
  }

  const on = mode !== 'off';
  if (wasSmart && !on) rt.smartHooks?.end();
  setState({ shuffle: on, smart: false });

  const cur = getListenState();
  if (!cur.track) return;
  const current = cur.queue[cur.index];
  if (on) {
    if (!wasShuffle) {
      rt.unshuffled = cur.queue.filter((t) => !t.queued);
      setState({ queue: [current, ...shuffled(cur.queue.filter((_, i) => i !== cur.index))], index: 0 });
    }
    const artistRef = artistRefFromListId(cur.listId);
    if (artistRef) rt.artistShuffleExpand?.(artistRef, cur.listId!);
  } else {
    const base = rt.unshuffled ?? cur.queue;
    const own = cur.queue.filter((t) => !t.rec);
    let queue: readonly ListenTrack[];
    if (current.rec || current.queued || !base.some((t) => t.ref === current.ref)) {
      // Current track is outside the unshuffled base list (rec, manual queue, or deep artist discography cut).
      const remaining = base.filter((t) => t.ref !== current.ref);
      queue = [current, ...remaining];
    } else {
      queue = [...base.filter((t) => own.includes(t)), ...own.filter((t) => !base.includes(t))];
    }
    rt.unshuffled = null;
    setState({ queue, index: Math.max(0, queue.findIndex((t) => t.ref === current.ref)) });
  }
  rt.prefetchNext();
}

/** The player's shuffle button: cycles the active list's mode (`off → on [→ smart] → off`) and persists it. */
export function cycleShuffle() {
  const s = getListenState();
  const policy = listPolicy(s.listId, s.context);
  if (!policy.allowShuffle) return;
  const current: ShuffleMode = s.smart ? 'smart' : s.shuffle ? 'on' : 'off';
  const next = nextShuffleMode(current, policy.allowSmart && !!rt.smartHooks?.canStart());
  if (s.listId && policy.persistShuffle) saveListShuffle(s.listId, next);
  else if (s.listId && isFilteredListId(s.listId)) setTransientShuffle(s.listId, next);
  applyActiveShuffle(next);
}

/** A list page's shuffle button (beside ▶): cycles that specific list's saved shuffle mode. If that list is the one
 * playing right now, applies immediately; otherwise leaves the active player untouched. */
export function cycleListShuffle(listId: string | null | undefined, context?: string) {
  const policy = listPolicy(listId, context);
  if (!policy.allowShuffle) return;
  const s = getListenState();
  const playingThis = !!listId && s.listId === listId && !!s.track;
  const current: ShuffleMode = playingThis
    ? (s.smart ? 'smart' : s.shuffle ? 'on' : 'off')
    : getListShuffle(listId, context);
  const next = nextShuffleMode(current, policy.allowSmart);
  if (listId && policy.persistShuffle) saveListShuffle(listId, next);
  else if (listId && isFilteredListId(listId)) setTransientShuffle(listId, next);
  if (playingThis) applyActiveShuffle(next);
}

export function registerSmart(hooks: SmartHooks) {
  rt.smartHooks = hooks;
}

export function registerArtistShuffleExpand(fn: (artistRef: string, listId: string) => void) {
  rt.artistShuffleExpand = fn;
}

/** Merge newly discovered tracks (e.g. full artist discography) into the shuffled upcoming queue without interrupting
 * the current track or duplicating anything already played/queued. */
export function mergeUpcomingShuffled(tracks: readonly ListenTrack[], expectedListId: string) {
  const s = getListenState();
  if (!s.track || !s.shuffle || s.listId !== expectedListId) return;
  const seen = new Set(s.queue.map((t) => t.ref));
  const fresh = tracks.filter((t) => !t.unavailable && !seen.has(t.ref) && playableNow(t, s.context));
  if (!fresh.length) return;
  const done = s.queue.slice(0, s.index + 1);
  const upcoming = shuffled([...s.queue.slice(s.index + 1), ...fresh]);
  setState({ queue: [...done, ...upcoming] });
  if (s.phase === 'ended' && hasNext(getListenState())) {
    because('artist-discography-merge');
    rt.advance(true);
  } else if (s.phase !== 'error') {
    rt.prefetchNext();
  }
}

/** The Hub did not answer or the session is over: the plain shuffle goes on. */
export function endSmart() {
  if (getListenState().smart) setState({ smart: false });
}

// These selectors run on playback ticks. Avoid copying both halves of a long queue.
export function hasNext(s: ListenState) {
  for (let i = Math.max(0, s.index + 1); i < s.queue.length; i++) {
    if (!s.queue[i].unavailable) return true;
  }
  return s.manualQueue.some((entry) => !rt.failedManualEntries.has(entry.key) && manualPlayable(entry, s.context));
}

export function hasPrev(s: ListenState) {
  for (let i = Math.min(s.index, s.queue.length) - 1; i >= 0; i--) {
    if (!s.queue[i].unavailable) return true;
  }
  return false;
}

/** Recommendations into the queue, each right after the own song it names (not behind the player). */
export function insertAfterOwn(items: ReadonlyArray<{ after: string; track: ListenTrack }>) {
  const s = getListenState();
  if (!s.track || !items.length) return;
  const queue = [...s.queue];
  let added = 0;
  for (const { after, track } of items) {
    if (queue.some((t) => t.ref === track.ref)) continue;
    const i = queue.findIndex((t) => !t.rec && idOf(t) === after);
    if (i < 0 || i < s.index) continue;
    queue.splice(i + 1, 0, track);
    added++;
  }
  if (!added) return;
  setState({ queue });
  const nextState = getListenState();
  if (nextState.phase === 'ended' && hasNext(nextState)) {
    because('smart-insert');
    rt.advance(true);
  } else if (nextState.phase !== 'error') {
    rt.prefetchNext();
  }
}

/** «+»: the recommendation became the list's own song (no ✨ any more). */
export function markOwn(ref: string) {
  const s = getListenState();
  if (!s.queue.some((t) => t.ref === ref && t.rec)) return;
  const queue = s.queue.map((t) => (t.ref === ref && t.rec ? { ...t, rec: null } : t));
  setState({ queue, track: queue[s.index] ?? s.track });
}

export function cycleRepeat() {
  const r = getListenState().repeat;
  const next = r === 'off' ? 'all' : r === 'all' ? 'one' : 'off';
  setRepeatMode(next);
  if (next !== 'off') clearUpcomingAutoplay();
  rt.prefetchNext();
}

export function toggleAutoplay(next?: boolean) {
  const target = next ?? !getListenState().autoplay;
  setAutoplayMode(target);
  if (!target) clearUpcomingAutoplay();
}

/** Drop unplayed autoplay tracks from the tail of the queue (leaving the current track untouched). */
export function clearUpcomingAutoplay() {
  const s = getListenState();
  if (!s.track) return;
  const head = s.queue.slice(0, s.index + 1);
  const tail = s.queue.slice(s.index + 1).filter((t) => !t.autoplay);
  if (head.length + tail.length === s.queue.length) return;
  setState({ queue: [...head, ...tail] });
  if (s.phase !== 'error' && s.phase !== 'ended') rt.prefetchNext();
}

/** Append continuous autoplay tracks to the tail of a finite queue and advance if playback already reached the end. */
export function appendAutoplay(list: readonly ListenTrack[]) {
  const s = getListenState();
  if (!s.track || !list.length) return;
  const seen = new Set(s.queue.map((t) => t.ref));
  const fresh = list.filter((t) => !seen.has(t.ref));
  if (!fresh.length) return;
  const ended = s.phase === 'ended';
  setState({ queue: [...s.queue, ...fresh] });
  const cur = getListenState();
  if (ended && !rt.pendingPlayback && hasNext(cur)) {
    because('autoplay-refill');
    rt.advance(true);
  } else if (cur.phase !== 'error') {
    rt.prefetchNext();
  }
}

/** Replace only the unplayed autoplay tail while keeping any remaining original list tracks intact. */
export function replaceAutoplay(list: readonly ListenTrack[]) {
  const s = getListenState();
  if (!s.track) return;
  const ended = s.phase === 'ended';
  const before = s.queue.slice(0, s.index + 1);
  const keepOwn = s.queue.slice(s.index + 1).filter((t) => !t.autoplay);
  const seen = new Set([...before, ...keepOwn].map((t) => t.ref));
  const fresh = list.filter((t) => !seen.has(t.ref));
  setState({ queue: [...before, ...keepOwn, ...fresh] });
  const cur = getListenState();
  if (ended && !rt.pendingPlayback && hasNext(cur)) {
    because('autoplay-refill');
    rt.advance(true);
  } else if (cur.phase !== 'error') {
    rt.prefetchNext();
  }
}

/** Takes a track that is not the current one out of the queue. */
export function removeFromQueue(index: number) {
  const s = getListenState();
  if (index === s.index || index < 0 || index >= s.queue.length) return;
  setState({ queue: s.queue.filter((_, i) => i !== index), index: index < s.index ? s.index - 1 : s.index });
  rt.prefetchNext();
}

/** Moves a track of the queue to another place (the current one too). */
export function moveInQueue(from: number, to: number) {
  const s = getListenState();
  const q = [...s.queue];
  if (from === to || from < 0 || to < 0 || from >= q.length || to >= q.length) return;
  const [t] = q.splice(from, 1);
  q.splice(to, 0, t);
  // where the playing track is now — counted, not looked up: the same track may stand in the queue twice
  const i = s.index;
  const index = from === i ? to : from < i && to >= i ? i - 1 : from > i && to <= i ? i + 1 : i;
  setState({ queue: q, index });
  rt.prefetchNext();
}

/** More tracks of a list were loaded (search results): if it is the list playing, it plays on through them too. */
export function extendQueue(list: readonly ListenTrack[]) {
  const s = getListenState();
  const q = s.queue.filter((track) => !track.queued);
  // the playing queue is the list as it was: the same refs in the same order
  if (!s.track || list.length <= q.length || q.some((t, i) => t.ref !== list[i].ref)) return;
  setState({ queue: [...s.queue, ...list.slice(q.length)] });
  if (s.phase !== 'error' && s.phase !== 'ended') rt.prefetchNext();
}

/** Update the playing queue's context in-place without interrupting `<audio>` (e.g. `wave:offline` -> `wave:<id>`). */
export function setPlayingContext(context: string) {
  const s = getListenState();
  if (!s.track || s.context === context) return;
  rt.listContext = context;
  setState({ context });
}

/** The tracks after the current one are replaced (the Hub picked «Моя волна» anew, `lib/wave.ts`). A queue that ran
 * out, hit a network error, or stalled resolving an uncached track plays on immediately. */
export function replaceUpcoming(list: readonly ListenTrack[]) {
  const s = getListenState();
  if (!s.track) return;
  const stalledNetwork = !s.local
    && (s.phase === 'resolving' || s.phase === 'loading')
    && (!rt.audio || rt.audio.readyState < HTMLMediaElement.HAVE_CURRENT_DATA);
  const needsKick = s.phase === 'ended' || s.phase === 'error' || stalledNetwork;
  setState({ queue: [...s.queue.slice(0, s.index + 1), ...list] });
  const cur = getListenState();
  if (needsKick && !rt.pendingPlayback && hasNext(cur)) {
    because('wave-refill');
    rt.advance(true);
  } else if (cur.phase !== 'error') {
    rt.prefetchNext();
  }
}

export function manualCandidate(entry: ManualQueueEntry): boolean {
  return !rt.failedManualEntries.has(entry.key)
    && !rt.skippedManualKeys.has(entry.key)
    && manualPlayable(entry, getListenState().context);
}

/** Where ⏭ and ⏮ go from: the track asked for and still being opened (pressed twice, each goes one further), else
 * the one that plays. */
export function stepFrom(): number {
  const s = getListenState();
  return rt.pendingPlayback && rt.pendingPlayback.queue === s.queue && !rt.pendingPlayback.claim
    ? rt.pendingPlayback.index
    : s.index;
}

const passed = (track: ListenTrack) =>
  !!track.unavailable || ofHiddenArtist(track) || !playableNow(track, getListenState().context);

export function aheadIndex(from: number, step: 1 | -1 = 1): number {
  const q = getListenState().queue;
  let i = from + step;
  while (i >= 0 && i < q.length && passed(q[i])) i += step;
  return i;
}

export function automaticIndex(wrap: boolean): number {
  const s = getListenState();
  const after = aheadIndex(stepFrom());
  if (after < s.queue.length) return after;
  return wrap && s.repeat === 'all' && s.track && !onWave()
    ? s.queue.findIndex((track) => !track.queued && !passed(track))
    : -1;
}

export function previewStep(direction: 'prev' | 'next'): ListenTrack | undefined {
  const s = getListenState();
  if (direction === 'prev') return s.queue[aheadIndex(stepFrom(), -1)];
  const manual = rt.sessionAccount !== null ? s.manualQueue.find(manualCandidate) : undefined;
  return manual?.track ?? s.queue[automaticIndex(true)];
}

export function restartsFirst(): boolean {
  const s = getListenState();
  return stepFrom() === s.index && s.position >= RESTART_AFTER_S && s.phase !== 'error';
}
