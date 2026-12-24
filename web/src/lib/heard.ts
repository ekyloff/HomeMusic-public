import { useSyncExternalStore } from 'react';
import { api, listenStreamUrl } from '../api/client';
import type { ListenOut } from '../api/types';
import { cachedAudioBlob, clearAudioBlobs, openAudioBlob, releaseAudioBlob } from './audioBlobs';
import { readFile, registerCoverAlias, removeFile, removeFolder, roomRanOut, writeFile } from './deviceFiles';
import { cantPlayType } from './formats';
import {
  heardDb,
  heardToListenTrack,
  saveHeardCover,
  saveHeardLyrics,
  toHeardMeta,
  wireHeardDeviceLyrics,
  type HeardTrack,
  type HeardTrackMeta,
} from './heardStore';
import type { ListenTrack } from './listenTrack';
import { fileReplaced as keptFileReplaced, isKeptRef, offlineSupported } from './offline';
import { hubFetch, hubReachable } from './reach';
import type { LikeTarget } from './stars';

export type { HeardTrackMeta };

/** «Кеш прослушанного»: two-stage local OPFS audio cache (`heard/`).
 *
 * 1. Hot lookahead (`committed: false`): pre-buffers the next 1–2 upcoming queue tracks in compact `q=mobile` Opus/AAC
 *    so entering an elevator/subway or hitting a cell drop never interrupts transitions. Early-skipped uncommitted
 *    tracks enter a 5-minute grace window (`pendingDeleteAt`) so accidental skips can be undone via ⏮, and are deleted
 *    from OPFS once the 5 minutes expire.
 * 2. Permanent commit (`committed: true`): once a track is listened to >= 70% of real time (or finished / ♥ liked), it
 *    is promoted in-place (or graduated directly from `wave/` reserve with zero network bytes) along with its cover
 *    and lazy-loaded IndexedDB lyrics. Casual skips never delete already-committed tracks. */

const LEGACY_CACHE = 'hm-heard-v1';
const LIMIT_KEY = 'hm-heard-limit-gb';
export const HEARD_LIMITS_GB = [0, 1, 2, 5, 10, 20, 50] as const;
const DEFAULT_GB = 5;
const WAIT_MS = 4000;
export const HEARD_COMMIT_SHARE = 0.7;
export const HEARD_COMMIT_MAX_MS = 180_000;
export const SKIP_GRACE_MS = 5 * 60_000;
const MAX_UNCOMMITTED = 8;

interface QueueItem {
  ref: string;
  alias: string;
  like: LikeTarget;
  songId: string | null;
  uid: string | null;
  committed: boolean;
  track?: HeardTrackMeta;
  cancelled?: boolean;
}

const isCommitted = (h: HeardTrack): boolean => h.committed !== false;

const index = new Map<string, HeardTrack>();
const byAlias = new Map<string, string>();
const queue: QueueItem[] = [];
const protectedLookahead = new Set<string>();
let running = false;
let activeFetch: AbortController | null = null;
let activeItem: QueueItem | null = null;
let pausedUntil = 0;
let resumeTimer: number | undefined;
let skipSweepTimer: number | undefined;
let liveBufferingCheck: (() => boolean) | null = null;
let version = 0;
let ready: Promise<void> | null = null;
const subs = new Set<() => void>();
const emit = () => {
  version++;
  subs.forEach((f) => f());
};
const subscribe = (cb: () => void) => {
  subs.add(cb);
  return () => void subs.delete(cb);
};

export function setHeardBufferingProbe(probe: (() => boolean) | null) {
  liveBufferingCheck = probe;
}

function put(h: HeardTrack) {
  index.set(h.ref, h);
  byAlias.set(h.alias, h.ref);
  if (h.track) registerCoverAlias(h.track.cover_url, h.track.cover_small_url);
}

wireHeardDeviceLyrics(
  () => initHeard(),
  (ref) => (index.has(ref) ? ref : byAlias.get(ref)),
);

const cacheCover = (h: HeardTrack) => saveHeardCover(h, (r) => index.get(r), put);
const cacheLyrics = (h: HeardTrack) => saveHeardLyrics(h, (r) => index.has(r));

// --- 5-minute grace timer for early-skipped uncommitted tracks -----------------------------------------------

function scheduleSkipSweep() {
  if (skipSweepTimer !== undefined || typeof window === 'undefined') return;
  let earliest = Infinity;
  for (const h of index.values()) {
    if (!isCommitted(h) && h.pendingDeleteAt != null && h.pendingDeleteAt < earliest) {
      earliest = h.pendingDeleteAt;
    }
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.max(50, earliest - Date.now());
  skipSweepTimer = window.setTimeout(() => {
    skipSweepTimer = undefined;
    void sweepExpiredHeardSkips();
  }, delay);
}

export async function sweepExpiredHeardSkips(now = Date.now()): Promise<number> {
  if (skipSweepTimer !== undefined && typeof window !== 'undefined') {
    window.clearTimeout(skipSweepTimer);
    skipSweepTimer = undefined;
  }
  const expired = Array.from(index.values()).filter(
    (h) => !isCommitted(h) && h.pendingDeleteAt != null && h.pendingDeleteAt <= now,
  );
  for (const h of expired) await drop(h.ref);
  if (expired.length) emit();
  scheduleSkipSweep();
  return expired.length;
}

async function reconcileHeard() {
  if (typeof caches !== 'undefined') {
    await caches.delete(LEGACY_CACHE).catch((e) => console.debug('heard: legacy cache delete failed', e));
  }
  await sweepExpiredHeardSkips();
  const all = Array.from(index.values());
  const gone: string[] = [];
  for (const h of all) {
    if (isKeptRef(h.ref) || isKeptRef(h.alias)) {
      gone.push(h.ref);
      continue;
    }
    try {
      const file = await readFile('heard', h.ref);
      if (!file || file.size !== h.size || cantPlayType(h.type)) gone.push(h.ref);
    } catch (e) {
      console.debug('heard: reconcile read skipped', h.ref, e);
    }
  }
  if (!gone.length) return;
  for (const ref of gone) await drop(ref);
  emit();
}

export function initHeard(): Promise<void> {
  if (!offlineSupported()) return Promise.resolve();
  ready ??= (async () => {
    try {
      for (const h of await heardDb.run((db) => db.getAll('tracks'))) put(h);
    } catch (e) {
      console.warn('heard: what was kept could not be read', e);
    }
    emit();
    scheduleSkipSweep();
    void reconcileHeard().catch((e) => console.debug('heard reconcile failed', e));
  })();
  return ready;
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && ready) void sweepExpiredHeardSkips();
  });
}

function heardLimit(): number {
  try {
    const raw = localStorage.getItem(LIMIT_KEY);
    const v = Number(raw);
    if (raw !== null && Number.isFinite(v) && v >= 0) return v * 2 ** 30;
  } catch { /* storage unavailable */ }
  return DEFAULT_GB * 2 ** 30;
}

export const heardCacheEnabled = (): boolean => offlineSupported() && heardLimit() > 0;

export function setHeardLimit(gb: number) {
  try { localStorage.setItem(LIMIT_KEY, String(gb)); } catch { /* storage unavailable */ }
  emit();
  void evict();
}

const uidOf = (file: { uid?: string | null } | null | undefined) => file?.uid ?? null;

function resolveCanonical(ref: string, libraryId?: number | null): HeardTrack | undefined {
  const direct = index.get(ref);
  if (direct) return direct;
  const aliased = byAlias.get(ref);
  if (aliased && index.has(aliased)) return index.get(aliased);
  if (libraryId != null) return index.get(`lib:${libraryId}`);
  return undefined;
}

export function heardPlays(ref: string, file?: { uid?: string | null } | null, audioRef?: string | null): boolean {
  const h = index.get(ref);
  if (!h || cantPlayType(h.type)) return false;
  if (!isCommitted(h) && h.pendingDeleteAt != null && h.pendingDeleteAt <= Date.now()) return false;
  const uid = uidOf(file);
  return !hubReachable() || (uid ? (!h.info.file_uid || h.info.file_uid === uid) : !audioRef || h.info.audio_ref === audioRef);
}

export const heardInfo = (ref: string): ListenOut | null => index.get(ref)?.info ?? null;
export const heardAudioUrl = (ref: string): string | undefined => cachedAudioBlob('heard', ref);

export async function openHeard(ref: string): Promise<string | null> {
  const h = index.get(ref);
  if (!h) return null;
  const result = await openAudioBlob('heard', ref, h.type, h.size);
  if (result.status === 'ok') return result.url;
  if (result.status === 'missing') {
    await drop(ref);
    emit();
  } else {
    console.warn('heard: OPFS file could not be read', ref, result.error);
  }
  return null;
}

export async function dropHeard(ref: string): Promise<void> {
  await drop(ref);
  emit();
}

function likeTargetOf(t: ListenTrack, ref: string): { like: LikeTarget; songId: string | null } {
  const id = t.library_track_id ?? (ref.startsWith('lib:') ? Number(ref.slice(4)) || null : null);
  return {
    like: { targetType: 'track', trackId: id, songId: t.nd_song_id, ref: t.ref },
    songId: id != null ? String(id) : null,
  };
}

export function meetsHeardCommitThreshold(listenedMs: number, durationSec: number): boolean {
  if (!Number.isFinite(listenedMs) || listenedMs <= 0) return false;
  if (!Number.isFinite(durationSec) || durationSec <= 0) return listenedMs >= 30_000;
  const targetMs = Math.min(HEARD_COMMIT_MAX_MS, durationSec * 1000 * HEARD_COMMIT_SHARE);
  return listenedMs >= targetMs;
}

export function cancelEarlySkipHeard(ref: string, libraryId?: number | null) {
  const h = resolveCanonical(ref, libraryId);
  if (!h || h.pendingDeleteAt == null) return;
  const next = { ...h, pendingDeleteAt: null, at: Date.now() };
  put(next);
  void heardDb.run((db) => db.put('tracks', next)).catch((e) => console.debug('heard: cancel skip write failed', e));
  emit();
}

export function scheduleEarlySkipHeard(ref: string, libraryId?: number | null, delayMs = SKIP_GRACE_MS) {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (!queue[i].committed && (queue[i].ref === ref || queue[i].alias === ref)) {
      queue[i].cancelled = true;
      queue.splice(i, 1);
    }
  }
  if (activeItem && (activeItem.ref === ref || activeItem.alias === ref) && activeFetch && !activeItem.committed) {
    const inFlightCommitted = queue.some((q) => q.ref === activeItem!.ref && q.committed);
    if (!inFlightCommitted) {
      activeItem.cancelled = true;
      activeFetch.abort();
    }
  }
  const h = resolveCanonical(ref, libraryId);
  if (!h || isCommitted(h)) return;
  const next: HeardTrack = { ...h, pendingDeleteAt: Date.now() + Math.max(0, delayMs) };
  put(next);
  void heardDb.run((db) => db.put('tracks', next)).catch((e) => console.debug('heard: skip mark write failed', e));
  emit();
  scheduleSkipSweep();
}

export async function dropDislikedHeard(target: { ref?: string | null; track_id?: number | null; nd_song_id?: string | null }) {
  await initHeard();
  const hits = Array.from(index.values()).filter((h) =>
    (!!target.ref && (h.ref === target.ref || h.alias === target.ref))
    || (target.track_id != null && (h.ref === `lib:${target.track_id}` || h.info.track_id === target.track_id))
    || (!!target.nd_song_id && (h.info.nd_song_id === target.nd_song_id || h.track?.nd_song_id === target.nd_song_id)),
  );
  for (const h of hits) await drop(h.ref);
  if (hits.length) emit();
}

export function prefetchHeardAhead(upcoming: readonly { track: ListenTrack; ref: string }[]) {
  if (!offlineSupported() || heardLimit() === 0) return;
  void initHeard().then(() => {
    protectedLookahead.clear();
    for (const { ref } of upcoming) protectedLookahead.add(ref);
    for (let i = queue.length - 1; i >= 0; i--) {
      if (!queue[i].committed && !protectedLookahead.has(queue[i].ref)) {
        queue.splice(i, 1);
      }
    }
    for (const { track, ref } of upcoming) {
      if (ref.startsWith('upload:') || ref.startsWith('up:')) continue;
      if (isKeptRef(ref) || isKeptRef(track.ref)) continue;
      const existing = index.get(ref);
      if (existing && heardPlays(ref, track.file, track.verified_audio_ref)) {
        if (existing.pendingDeleteAt != null) cancelEarlySkipHeard(ref, track.library_track_id);
        continue;
      }
      if (queue.some((q) => q.ref === ref) || activeItem?.ref === ref) continue;
      const { like, songId } = likeTargetOf(track, ref);
      queue.push({ ref, alias: track.ref, like, songId, uid: uidOf(track.file), committed: false, track: toHeardMeta(track) });
    }
    if (queue.length) scheduleResume(WAIT_MS);
  });
}

export async function commitHeardTrack(
  track: ListenTrack,
  ref: string,
  opts: {
    info?: ListenOut | null;
    waveCopy?: { blob: Blob; type?: string; info: ListenOut } | null;
  } = {},
): Promise<boolean> {
  if (!offlineSupported() || ref.startsWith('upload:') || ref.startsWith('up:') || heardLimit() === 0) return false;
  await initHeard();
  if (isKeptRef(ref) || isKeptRef(track.ref)) return true;
  const { like, songId } = likeTargetOf(track, ref);
  const meta = toHeardMeta(track);

  if (opts.waveCopy && opts.waveCopy.blob.size > 0) {
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].ref === ref || queue[i].alias === track.ref) {
        queue[i].cancelled = true;
        queue.splice(i, 1);
      }
    }
    if (activeItem && (activeItem.ref === ref || activeItem.alias === track.ref)) {
      activeItem.cancelled = true;
      activeFetch?.abort();
    }
    const { blob, type = 'audio/ogg', info } = opts.waveCopy;
    await writeFile('heard', ref, blob);
    releaseAudioBlob('heard', ref);
    const h: HeardTrack = {
      ref, alias: track.ref, info, like, songId, size: blob.size, type,
      at: Date.now(), committed: true, pendingDeleteAt: null, track: meta,
    };
    await heardDb.run((db) => db.put('tracks', h));
    const before = byAlias.get(track.ref);
    put(h);
    if (before && before !== ref) await drop(before);
    emit();
    void cacheCover(h);
    void cacheLyrics(h);
    await evict(ref);
    return index.has(ref);
  }

  const existing = index.get(ref);
  if (existing && heardPlays(ref, track.file, track.verified_audio_ref)) {
    const next: HeardTrack = {
      ...existing,
      alias: track.ref,
      info: opts.info ? { ...existing.info, ...opts.info } : existing.info,
      like,
      songId: songId ?? existing.songId,
      at: Date.now(),
      committed: true,
      pendingDeleteAt: null,
      track: meta,
    };
    put(next);
    await heardDb.run((db) => db.put('tracks', next));
    emit();
    void cacheCover(next);
    void cacheLyrics(next);
    return true;
  }

  if (activeItem?.ref === ref) {
    activeItem.committed = true;
    activeItem.track = meta;
    activeItem.cancelled = false;
    return true;
  }
  const queued = queue.find((q) => q.ref === ref);
  if (queued) {
    queued.committed = true;
    queued.track = meta;
  } else {
    queue.unshift({ ref, alias: track.ref, like, songId, uid: uidOf(track.file), committed: true, track: meta });
  }
  void pump();
  return true;
}

export function noteHeard(
  ref: string,
  alias: string,
  like: LikeTarget,
  songId: string | null,
  file?: { uid?: string | null } | null,
  audioRef?: string | null,
  now = false,
) {
  if (!offlineSupported() || ref.startsWith('upload:') || heardLimit() === 0) return;
  void initHeard().then(() => {
    const h = index.get(ref);
    if (h && heardPlays(ref, file, audioRef)) {
      const next: HeardTrack = { ...h, at: Date.now(), pendingDeleteAt: null, like, songId: songId ?? h.songId };
      put(next);
      void heardDb.run((db) => db.put('tracks', next)).catch((e) => console.debug('heard store write failed', e));
      return;
    }
    if (!now || isKeptRef(ref) || isKeptRef(alias) || queue.some((q) => q.ref === ref) || activeItem?.ref === ref) return;
    queue.push({ ref, alias, like, songId, uid: uidOf(file), committed: false });
    scheduleResume(WAIT_MS);
  });
}

function scheduleResume(minDelayMs = 0) {
  if (resumeTimer !== undefined || !queue.length || typeof window === 'undefined') return;
  const delay = Math.max(minDelayMs, pausedUntil - Date.now());
  resumeTimer = window.setTimeout(() => {
    resumeTimer = undefined;
    void pump();
  }, delay);
}

export function pauseHeard(ms = 12_000) {
  pausedUntil = Math.max(pausedUntil, Date.now() + ms);
  activeFetch?.abort();
  if (resumeTimer !== undefined) {
    window.clearTimeout(resumeTimer);
    resumeTimer = undefined;
  }
  if (queue.length) scheduleResume();
}

async function pump() {
  if (running) return;
  if (Date.now() < pausedUntil || liveBufferingCheck?.()) {
    scheduleResume(liveBufferingCheck?.() ? 2500 : 0);
    return;
  }
  running = true;
  try {
    while (queue.length && hubReachable()) {
      if (Date.now() < pausedUntil || liveBufferingCheck?.()) {
        scheduleResume(liveBufferingCheck?.() ? 2500 : 0);
        break;
      }
      const commitIdx = queue.findIndex((item) => item.committed);
      const [q] = queue.splice(commitIdx >= 0 ? commitIdx : 0, 1);
      if (!q) break;
      if (q.cancelled || isKeptRef(q.ref) || isKeptRef(q.alias)) continue;
      const ctl = new AbortController();
      activeFetch = ctl;
      activeItem = q;
      try {
        await fetchOne(q, ctl.signal);
      } catch (e) {
        if (ctl.signal.aborted && !q.cancelled && Date.now() < pausedUntil) {
          if ((q.committed || protectedLookahead.has(q.ref)) && !queue.some((item) => item.ref === q.ref)) {
            if (q.committed) queue.unshift(q);
            else queue.push(q);
          }
          scheduleResume();
          break;
        }
        if (roomRanOut(e)) {
          queue.length = 0;
          break;
        }
        if (!q.cancelled) console.info('heard: not kept', q.ref, e);
      } finally {
        if (activeFetch === ctl) {
          activeFetch = null;
          activeItem = null;
        }
      }
    }
  } finally {
    running = false;
  }
}

async function fetchOne(q: QueueItem, signal: AbortSignal) {
  const info = await api.listen(q.ref, signal, undefined, true);
  // `X-HomeMusic-Prefetch`: no listen of its own (the Hub counts a stream as one)
  const res = await hubFetch(`${listenStreamUrl(q.ref, undefined, info.file_uid)}&q=mobile`, {
    signal,
    background: true,
    credentials: 'include',
    headers: { 'X-HomeMusic-Prefetch': '1' },
  });
  if (!res.ok) throw new Error(`сервер ответил ${res.status}`);
  const blob = await res.blob();
  signal.throwIfAborted();
  if (!blob.size) throw new Error('пустой файл');
  const type = res.headers.get('content-type') || 'audio/mpeg';
  const audioRef = res.headers.get('x-homemusic-audio-ref');
  await writeFile('heard', q.ref, blob);
  if (signal.aborted || q.cancelled) {
    await removeFile('heard', q.ref).catch((e) => console.debug('heard: abort cleanup failed', e));
    signal.throwIfAborted();
    return;
  }
  releaseAudioBlob('heard', q.ref);
  const existing = index.get(q.ref);
  const promotedWhileInFlight = q.committed || (existing ? isCommitted(existing) : false);
  const h: HeardTrack = {
    ref: q.ref,
    alias: q.alias,
    info: { ...info, audio_ref: audioRef ?? info.audio_ref },
    like: q.like,
    songId: q.songId,
    size: blob.size,
    type,
    at: Date.now(),
    committed: promotedWhileInFlight,
    pendingDeleteAt: null,
    track: q.track ?? existing?.track,
  };
  await heardDb.run((db) => db.put('tracks', h));
  const before = byAlias.get(q.alias);
  put(h);
  if (before && before !== q.ref) await drop(before);
  void navigator.storage?.persist?.().catch((e) => console.debug('storage persist failed', e));
  emit();
  void cacheCover(h);
  if (h.committed) void cacheLyrics(h);
  await evict(promotedWhileInFlight ? q.ref : undefined);
}

async function evict(protectRef?: string) {
  for (const h of Array.from(index.values())) {
    if (isKeptRef(h.ref) || isKeptRef(h.alias)) await drop(h.ref);
  }
  const uncommitted = Array.from(index.values())
    .filter((h) => !isCommitted(h) && !protectedLookahead.has(h.ref) && h.ref !== protectRef)
    .sort((a, b) => a.at - b.at);
  while (uncommitted.length > MAX_UNCOMMITTED) {
    const victim = uncommitted.shift();
    if (victim) await drop(victim.ref);
  }
  const limit = heardLimit();
  let total = Array.from(index.values()).reduce((n, h) => n + h.size, 0);
  if (total <= limit) return;
  const [{ isLiked }, { inPlaylists }] = await Promise.all([import('./stars'), import('./inPlaylists')]);
  const tier = (h: HeardTrack): number => {
    if (!isCommitted(h)) return protectedLookahead.has(h.ref) ? 1 : 0;
    return isLiked(h.like) || inPlaylists(h.songId) || isKeptRef(h.alias) ? 3 : 2;
  };
  const order = Array.from(index.values())
    .filter((h) => h.ref !== protectRef)
    .sort((a, b) => tier(a) - tier(b) || a.at - b.at);
  for (const h of order) {
    if (total <= limit) break;
    await drop(h.ref);
    total -= h.size;
  }
  emit();
}

async function drop(ref: string) {
  const h = index.get(ref);
  if (!h) return;
  index.delete(ref);
  if (byAlias.get(h.alias) === ref) byAlias.delete(h.alias);
  releaseAudioBlob('heard', ref);
  try {
    await removeFile('heard', ref);
    await heardDb.run(async (db) => {
      await db.delete('tracks', ref);
      await db.delete('lyrics', ref);
    });
  } catch (e) {
    console.debug('heard: drop failed', ref, e);
  }
}

function matchesReplacedTrack(ref: string, alias: string, track: { ref?: string | null; library_track_id?: number | null }): boolean {
  const libRef = track.library_track_id != null ? `lib:${track.library_track_id}` : null;
  return Boolean(
    (track.ref && (ref === track.ref || alias === track.ref))
    || (libRef && (ref === libRef || alias === libRef)),
  );
}

/** The file of a track was put another in its place: its copy here goes (the next listen fetches the new one). */
function heardFileReplaced(track: { ref?: string | null; library_track_id?: number | null }) {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (matchesReplacedTrack(queue[i].ref, queue[i].alias, track)) {
      queue[i].cancelled = true;
      queue.splice(i, 1);
    }
  }
  if (activeItem && matchesReplacedTrack(activeItem.ref, activeItem.alias, track)) {
    activeItem.cancelled = true;
    activeFetch?.abort();
  }
  const refs = Array.from(index.values())
    .filter((h) => matchesReplacedTrack(h.ref, h.alias, track))
    .map((h) => h.ref);
  if (!refs.length) return;
  void Promise.all(refs.map(drop)).then(emit);
}

export function fileReplaced(track: { ref?: string | null; library_track_id?: number | null }) {
  keptFileReplaced(track);
  heardFileReplaced(track);
}

export async function clearHeard() {
  pausedUntil = 0;
  if (resumeTimer !== undefined) {
    window.clearTimeout(resumeTimer);
    resumeTimer = undefined;
  }
  if (skipSweepTimer !== undefined) {
    window.clearTimeout(skipSweepTimer);
    skipSweepTimer = undefined;
  }
  if (activeItem) activeItem.cancelled = true;
  activeFetch?.abort();
  activeFetch = null;
  activeItem = null;
  index.clear();
  byAlias.clear();
  queue.length = 0;
  protectedLookahead.clear();
  clearAudioBlobs('heard');
  try {
    await heardDb.run(async (db) => {
      await db.clear('tracks');
      await db.clear('lyrics');
    });
    await removeFolder('heard');
    if (typeof caches !== 'undefined') await caches.delete(LEGACY_CACHE);
  } catch (e) {
    console.warn('heard: could not clear', e);
  }
  emit();
}

export function heardRef(ref: string, libraryId?: number | null): string | undefined {
  const h = resolveCanonical(ref, libraryId);
  if (!h || cantPlayType(h.type)) return undefined;
  if (!isCommitted(h) && h.pendingDeleteAt != null && h.pendingDeleteAt <= Date.now()) return undefined;
  return h.ref;
}

export function isCommittedHeard(ref: string, libraryId?: number | null): boolean {
  const h = resolveCanonical(ref, libraryId);
  return !!h && isCommitted(h) && !cantPlayType(h.type);
}

export function heardPlayableTracks(): ListenTrack[] {
  const now = Date.now();
  return Array.from(index.values())
    .filter((h) => !cantPlayType(h.type) && h.pendingDeleteAt == null && (isCommitted(h) || h.at <= now))
    .sort((a, b) => Number(isCommitted(b)) - Number(isCommitted(a)) || b.at - a.at)
    .map(heardToListenTrack);
}

export function heardExcludedRefs(): string[] {
  const out = new Set<string>();
  for (const h of index.values()) {
    if (!isCommitted(h)) continue;
    out.add(h.ref);
    if (h.alias) out.add(h.alias);
    if (h.info.nd_song_id) out.add(`nd:${h.info.nd_song_id}`);
  }
  return Array.from(out);
}

const isHeard = (ref: string, libraryId?: number | null): boolean => heardRef(ref, libraryId) !== undefined;

export function useHeard(ref: string, libraryId?: number | null): boolean {
  useSyncExternalStore(subscribe, () => version, () => 0);
  return isHeard(ref, libraryId);
}

export function useHeardUsage(): { count: number; committedCount: number; bytes: number; limit: number } {
  useSyncExternalStore(subscribe, () => version, () => 0);
  const all = Array.from(index.values()).filter((h) => h.pendingDeleteAt == null);
  return {
    count: all.length,
    committedCount: all.filter(isCommitted).length,
    bytes: Array.from(index.values()).reduce((n, h) => n + h.size, 0),
    limit: heardLimit(),
  };
}
