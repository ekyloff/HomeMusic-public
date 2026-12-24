import { useSyncExternalStore } from 'react';
import { api, apiSessionSignal, errorMessage, listenStreamUrl } from '../api/client';
import type { ListenOut, WaveTrackOut } from '../api/types';
import { cachedAudioBlob, clearAudioBlobs, isAudioBlobPinned, openAudioBlob, releaseAudioBlob } from './audioBlobs';
import { noteCoverKept, readFile, registerCoverAlias, removeFile, writeFile } from './deviceFiles';
import { cantPlayType } from './formats';
import { heardExcludedRefs, isCommittedHeard, SKIP_GRACE_MS } from './heard';
import { imageUrl } from './img';
import { isKeptRef, keptExcludedRefs, offlineSupported } from './offline';
import { keptKey } from './offlineDb';
import { hubFetch, hubReachable, onHubBack } from './reach';

/** Revolving `N/N` offline discovery pool for «Моя волна» (`wave/` in OPFS).
 *
 * - Holds `N` (`1..500`, user-configurable) genuinely NEW uncached Wave discoveries in compact `q=mobile` Opus/AAC.
 *   Tracks already present in `heard/` or `audio/` («Любимое» / playlists) are excluded so every slot brings new music.
 * - Listening >= 70% (or finishing / pressing ♥) promotes the audio file straight into permanent `heard/` cache with
 *   zero network transfer and frees the `wave/` slot immediately (`30/30 -> 29/30`), triggering quiet 1-by-1 refill.
 * - Early skipping (< 70%) arms a 5-minute undoable deletion timer (`pendingDeleteAt`): pressing ⏮ within 5 minutes
 *   cancels deletion; otherwise after 5 minutes the file is removed from OPFS, freeing the slot for a fresh track. */

export const OFFLINE_WAVE = 'wave:offline';
export const WAVE_PRESETS = [0, 20, 50, 100, 200] as const;
export const WAVE_SIZES = WAVE_PRESETS;
export const MAX_WAVE_RESERVE = 500;
const EST_TRACK_BYTES = Math.round(3.5 * 1024 * 1024);
const MAX_SINGLE_TRACK_BYTES = 64 * 1024 * 1024;
const RESERVE_BATCH_MIN = 15;
const MAX_EXCLUDE_REFS = 1450;
const TOP_UP_DEBOUNCE_MS = 8_000;
const RETRY_MS = 5 * 60 * 1000;
const RECENT_LIMIT = 250;
const LEGACY_CACHE = 'hm-wave-audio-v1';
const KEY = 'hm-offline-wave:';

export function clampWaveReserveSize(size: number): number {
  if (!Number.isFinite(size) || size <= 0) return 0;
  return Math.min(MAX_WAVE_RESERVE, Math.max(1, Math.round(size)));
}

export const estimateWaveReserveBytes = (size: number) => clampWaveReserveSize(size) * EST_TRACK_BYTES;
export const waveBudget = estimateWaveReserveBytes;

interface Entry {
  track: WaveTrackOut;
  info: ListenOut;
  bytes: number;
  type?: string;
  pendingDeleteAt?: number | null;
}

interface Saved {
  size: number;
  entries: Entry[];
  recent: string[];
  deferredDeletes?: string[];
}

interface Scope {
  account: number;
  session?: string;
  attemptedAt: number;
  job?: AbortController;
  primed?: ServiceWorker;
}

const EMPTY: Saved = { size: 0, entries: [], recent: [], deferredDeletes: [] };
let scope: Scope | null = null;
let saved = EMPTY;
let problem: string | null = null;
let topUpTimer: number | undefined;
let skipSweepTimer: number | undefined;
let liveBufferingProbe: (() => boolean) | null = null;
let version = 0;
const listeners = new Set<() => void>();

const emit = () => {
  version++;
  listeners.forEach((fn) => fn());
};
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const fileKey = (account: number, ref: string) => `${account}:${ref}`;
const isUnplayed = (entry: Entry) => !saved.recent.includes(entry.track.ref);
const isActivePoolEntry = (entry: Entry) => isUnplayed(entry) && entry.pendingDeleteAt == null;
const space = () => saved.entries.reduce((sum, entry) => sum + entry.bytes, 0);

export function setWaveBufferingProbe(probe: (() => boolean) | null) {
  liveBufferingProbe = probe;
}

function read(account: number): Saved {
  try {
    const data = JSON.parse(localStorage.getItem(KEY + account) ?? 'null') as Partial<Saved> | null;
    if (data && typeof data.size === 'number' && Array.isArray(data.entries) && Array.isArray(data.recent)) {
      const entries = data.entries
        .filter(
          (entry): entry is Entry =>
            typeof entry?.track?.ref === 'string'
            && !!entry.info
            && Number.isFinite(entry.bytes)
            && entry.bytes > 0,
        )
        .map((entry) => ({
          ...entry,
          pendingDeleteAt: typeof entry.pendingDeleteAt === 'number' ? entry.pendingDeleteAt : null,
        }));
      for (const e of entries) registerCoverAlias(e.track.cover_url, e.track.cover_small_url);
      return {
        size: clampWaveReserveSize(data.size),
        entries,
        recent: data.recent.filter((ref): ref is string => typeof ref === 'string').slice(0, RECENT_LIMIT),
        deferredDeletes: Array.isArray(data.deferredDeletes)
          ? data.deferredDeletes.filter((ref): ref is string => typeof ref === 'string')
          : [],
      };
    }
  } catch { /* The browser may have cleared storage. */ }
  return EMPTY;
}

function compactTrack(t: WaveTrackOut): WaveTrackOut {
  return {
    ...t,
    alternate_titles: [],
    corrections: [],
    hub_artist_ids: [],
  };
}

function write(active: Scope, data: Saved): boolean {
  if (scope !== active) return false;
  saved = data;
  let stored = true;
  try {
    localStorage.setItem(KEY + active.account, JSON.stringify(data));
  } catch (e) {
    stored = false;
    console.warn('offline wave: failed to save metadata', e);
  }
  emit();
  return stored;
}

async function withLock(active: Scope, run: () => Promise<void>, ifAvailable = false) {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    await navigator.locks.request(KEY + active.account, { ifAvailable }, async (lock) => {
      if (lock) await run();
    });
  } else {
    await run();
  }
}

async function deleteEntryFile(account: number, ref: string): Promise<boolean> {
  const key = fileKey(account, ref);
  if (isAudioBlobPinned('wave', key)) {
    releaseAudioBlob('wave', key);
    return false; // OPFS file removal deferred until active playback unpins the blob
  }
  releaseAudioBlob('wave', key);
  await removeFile('wave', key).catch((e) => console.debug('offline wave: file delete failed', key, e));
  return true;
}

async function flushDeferredDeletes(active: Scope) {
  const pending = [...(saved.deferredDeletes ?? [])];
  if (!pending.length) return;
  const deletedNow = new Set<string>();
  for (const ref of pending) {
    if (scope !== active) return;
    if (await deleteEntryFile(active.account, ref)) deletedNow.add(ref);
  }
  if (deletedNow.size > 0 && scope === active) {
    write(active, {
      ...saved,
      deferredDeletes: (saved.deferredDeletes ?? []).filter((ref) => !deletedNow.has(ref)),
    });
  }
}

function scheduleTopUp(delayMs = TOP_UP_DEBOUNCE_MS) {
  if (typeof window === 'undefined' || !scope || !saved.size) return;
  if (topUpTimer !== undefined) window.clearTimeout(topUpTimer);
  topUpTimer = window.setTimeout(() => {
    topUpTimer = undefined;
    if (hubReachable()) void refreshWaveReserve();
  }, delayMs);
}

function scheduleSkipSweep() {
  if (skipSweepTimer !== undefined || typeof window === 'undefined' || !scope) return;
  let earliest = Infinity;
  for (const entry of saved.entries) {
    if (entry.pendingDeleteAt != null && entry.pendingDeleteAt < earliest) {
      earliest = entry.pendingDeleteAt;
    }
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.max(50, earliest - Date.now());
  skipSweepTimer = window.setTimeout(() => {
    skipSweepTimer = undefined;
    void sweepExpiredWaveSkips();
  }, delay);
}

/** Delete any early-skipped pool entries whose 5-minute grace window has elapsed, freeing their `N/N` slots. */
export async function sweepExpiredWaveSkips(now = Date.now()): Promise<number> {
  if (skipSweepTimer !== undefined && typeof window !== 'undefined') {
    window.clearTimeout(skipSweepTimer);
    skipSweepTimer = undefined;
  }
  const active = scope;
  if (!active) return 0;
  await flushDeferredDeletes(active);
  if (scope !== active) return 0;
  const expired = saved.entries.filter((e) => e.pendingDeleteAt != null && e.pendingDeleteAt <= now);
  if (!expired.length) {
    scheduleSkipSweep();
    return 0;
  }
  const removedRefs = new Set<string>();
  const newlyDeferred = new Set<string>();
  for (const entry of expired) {
    if (scope !== active) return 0;
    const current = saved.entries.find((e) => e.track.ref === entry.track.ref);
    // Skip if listener cancelled pendingDeleteAt via ⏮ Back while another file was deleting!
    if (!current || current.pendingDeleteAt == null || current.pendingDeleteAt > now) continue;
    removedRefs.add(entry.track.ref);
    const deleted = await deleteEntryFile(active.account, entry.track.ref);
    if (!deleted) newlyDeferred.add(entry.track.ref);
  }
  if (!removedRefs.size || scope !== active) {
    scheduleSkipSweep();
    return 0;
  }
  const deferred = new Set([...(saved.deferredDeletes ?? []), ...newlyDeferred]);
  const recent = [
    ...Array.from(removedRefs),
    ...saved.recent.filter((r) => !removedRefs.has(r)),
  ].slice(0, RECENT_LIMIT);
  write(active, {
    ...saved,
    entries: saved.entries.filter((e) => !removedRefs.has(e.track.ref)),
    recent,
    deferredDeletes: Array.from(deferred),
  });
  scheduleSkipSweep();
  active.attemptedAt = 0;
  scheduleTopUp(1_500);
  return removedRefs.size;
}

/** Read an OPFS `wave/` file so `listenRecovery` can promote a finished (`>= 70%`) track into `heard/` with 0 network bytes. */
export async function readWaveEntryCopy(ref: string): Promise<{ blob: Blob; type?: string; info: ListenOut } | null> {
  const active = scope;
  if (!active) return null;
  const entry = saved.entries.find((e) => e.track.ref === ref);
  if (!entry) return null;
  try {
    const file = await readFile('wave', fileKey(active.account, ref));
    if (!file || !file.size) return null;
    return { blob: file, type: entry.type, info: entry.info };
  } catch (e) {
    console.debug('offline wave: copy read failed', ref, e);
    return null;
  }
}

/** Free a `wave/` slot (`30/30 -> 29/30`) immediately once its track graduated into permanent `heard/` cache,
 * and schedule a quiet 1-track background refill when online. */
export function graduateWaveTrack(ref: string) {
  const active = scope;
  if (!active || !saved.entries.some((e) => e.track.ref === ref)) return;
  const deferred = new Set(saved.deferredDeletes ?? []);
  const key = fileKey(active.account, ref);
  if (isAudioBlobPinned('wave', key)) {
    releaseAudioBlob('wave', key);
    deferred.add(ref);
  } else {
    void deleteEntryFile(active.account, ref);
  }
  write(active, {
    ...saved,
    entries: saved.entries.filter((e) => e.track.ref !== ref),
    recent: [ref, ...saved.recent.filter((old) => old !== ref)].slice(0, RECENT_LIMIT),
    deferredDeletes: Array.from(deferred),
  });
  active.attemptedAt = 0;
  scheduleTopUp();
}

/** Arm a 5-minute undoable deletion timer when an ungraduated `wave/` pool track is skipped before 70%. */
export function scheduleSkipWaveTrack(ref: string, delayMs = SKIP_GRACE_MS) {
  const active = scope;
  if (!active) return;
  const idx = saved.entries.findIndex((e) => e.track.ref === ref);
  if (idx < 0) return;
  const entries = [...saved.entries];
  entries[idx] = { ...entries[idx], pendingDeleteAt: Date.now() + Math.max(0, delayMs) };
  write(active, { ...saved, entries });
  scheduleSkipSweep();
}

/** Cancel pending 5-minute deletion when the listener returns to a skipped `wave/` track (e.g. via ⏮ Back). */
export function cancelSkipWaveTrack(ref: string) {
  const active = scope;
  if (!active) return;
  const idx = saved.entries.findIndex((e) => e.track.ref === ref);
  if (idx < 0 || saved.entries[idx].pendingDeleteAt == null) return;
  const entries = [...saved.entries];
  entries[idx] = { ...entries[idx], pendingDeleteAt: null };
  write(active, {
    ...saved,
    entries,
    recent: saved.recent.filter((r) => r !== ref),
  });
}

/** Remove spent/excess entries when resizing down. */
async function fit(active: Scope, count: number, resize: boolean) {
  const snapshot = [...saved.entries];
  const removedRefs = new Set<string>();
  while (snapshot.length > count) {
    let at = snapshot.findIndex(
      (entry) =>
        (!isUnplayed(entry) || entry.pendingDeleteAt != null)
        && entry.track.ref !== saved.recent[0]
        && !isAudioBlobPinned('wave', fileKey(active.account, entry.track.ref)),
    );
    if (at === -1 && resize) {
      at = snapshot.findIndex((entry) => !isAudioBlobPinned('wave', fileKey(active.account, entry.track.ref)));
    }
    if (at === -1) break;
    const [entry] = snapshot.splice(at, 1);
    if (entry) removedRefs.add(entry.track.ref);
  }
  if (removedRefs.size) {
    const newlyDeferred = new Set<string>();
    for (const ref of removedRefs) {
      if (scope !== active) return false;
      const deleted = await deleteEntryFile(active.account, ref);
      if (!deleted) newlyDeferred.add(ref);
    }
    if (scope !== active) return false;
    const deferred = new Set([...(saved.deferredDeletes ?? []), ...newlyDeferred]);
    write(active, {
      ...saved,
      entries: saved.entries.filter((e) => !removedRefs.has(e.track.ref)),
      deferredDeletes: Array.from(deferred),
    });
  }
  return saved.entries.length <= count;
}

async function checkFiles(active: Scope) {
  await withLock(active, async () => {
    if (scope !== active) return;
    if (typeof caches !== 'undefined') {
      await caches.delete(LEGACY_CACHE).catch((e) => console.debug('offline wave: legacy cache delete failed', e));
    }
    await sweepExpiredWaveSkips();
    if (scope !== active) return;
    const snapshot = [...saved.entries];
    const invalidRefs = new Set<string>();
    for (const entry of snapshot) {
      if (scope !== active) return;
      if (cantPlayType(entry.type)) {
        await deleteEntryFile(active.account, entry.track.ref);
        invalidRefs.add(entry.track.ref);
        continue;
      }
      try {
        const file = await readFile('wave', fileKey(active.account, entry.track.ref));
        if (!file || file.size !== entry.bytes) invalidRefs.add(entry.track.ref);
      } catch (e) {
        console.debug('offline wave: reconcile read skipped', entry.track.ref, e);
      }
    }
    if (scope !== active) return;
    if (invalidRefs.size > 0) {
      write(active, { ...saved, entries: saved.entries.filter((e) => !invalidRefs.has(e.track.ref)) });
    }
    await fit(active, saved.size, true);
  });
}

export function setOfflineWaveAccount(account: number | null, clearPrevious = false) {
  if (scope?.account === account || (!scope && account == null)) return;
  const previous = scope;
  if (topUpTimer !== undefined) {
    window.clearTimeout(topUpTimer);
    topUpTimer = undefined;
  }
  if (skipSweepTimer !== undefined) {
    window.clearTimeout(skipSweepTimer);
    skipSweepTimer = undefined;
  }
  if (previous) {
    previous.job?.abort();
    if (clearPrevious || (account != null && previous.account !== account)) {
      const prevSaved = read(previous.account);
      void withLock(previous, async () => {
        if (scope?.account === previous.account) return;
        localStorage.removeItem(KEY + previous.account);
        for (const entry of prevSaved.entries) await deleteEntryFile(previous.account, entry.track.ref);
        for (const ref of prevSaved.deferredDeletes ?? []) await deleteEntryFile(previous.account, ref);
        clearAudioBlobs('wave');
        if (typeof caches !== 'undefined') {
          await caches.delete(LEGACY_CACHE).catch((e) => console.debug('offline wave: legacy cache delete failed', e));
        }
      }).catch(console.warn);
    }
  }
  scope = account != null && offlineSupported() ? { account, attemptedAt: 0 } : null;
  saved = scope ? read(scope.account) : EMPTY;
  problem = null;
  emit();
  scheduleSkipSweep();
  if (scope) void checkFiles(scope).then(() => refreshWaveReserve()).catch(console.warn);
}

function warmOfflineIdentity(active: Scope) {
  const controller = navigator.serviceWorker?.controller;
  if (!controller || controller === active.primed) return;
  active.primed = controller;
  void api.me(apiSessionSignal()).catch(() => {
    if (active.primed === controller) active.primed = undefined;
  });
}

export function useWaveReserve() {
  useSyncExternalStore(subscribe, () => version, () => 0);
  const ready = saved.entries.filter(isActivePoolEntry).length;
  const pendingSkips = saved.entries.filter((e) => e.pendingDeleteAt != null).length;
  return {
    size: saved.size,
    ready,
    pendingSkips,
    bytes: space(),
    busy: !!scope?.job,
    problem,
  };
}

export const offlineWaveTracks = (): WaveTrackOut[] =>
  saved.size ? saved.entries.filter(isActivePoolEntry).map((entry) => entry.track) : [];
export const waveReserveEnabled = () => saved.size > 0;

/** Returns local `wave/` audio descriptor (including during the 5-min skip grace window so ⏮ Back plays immediately). */
export function waveAudio(ref: string): { key: string; url?: string; info: ListenOut } | null {
  const entry = saved.entries.find((e) => e.track.ref === ref);
  if (!scope || !saved.size || !entry || cantPlayType(entry.type)) return null;
  if (entry.pendingDeleteAt != null && entry.pendingDeleteAt <= Date.now()) return null;
  const key = fileKey(scope.account, ref);
  return { key, url: cachedAudioBlob('wave', key), info: entry.info };
}

export async function openWaveAudio(key: string): Promise<string | null> {
  if (!scope) return null;
  const prefix = `${scope.account}:`;
  if (!key.startsWith(prefix)) return null;
  const ref = key.slice(prefix.length);
  const entry = saved.entries.find((e) => e.track.ref === ref);
  if (!entry) return null;
  const result = await openAudioBlob('wave', key, entry.type, entry.bytes);
  if (result.status === 'ok') return result.url;
  if (result.status === 'missing') await dropWaveAudio(key);
  else console.warn('offline wave: OPFS file could not be read', key, result.error);
  return null;
}

export async function dropWaveAudio(key: string): Promise<void> {
  const active = scope;
  if (!active) return;
  const prefix = `${active.account}:`;
  if (!key.startsWith(prefix)) return;
  const ref = key.slice(prefix.length);
  await deleteEntryFile(active.account, ref);
  if (scope !== active) return;
  const next = saved.entries.filter((e) => e.track.ref !== ref);
  if (next.length !== saved.entries.length) write(active, { ...saved, entries: next });
}

export async function setWaveReserveSize(rawSize: number) {
  const active = scope;
  if (!active) return;
  const size = clampWaveReserveSize(rawSize);
  active.job?.abort();
  active.job = undefined;
  active.attemptedAt = 0;
  problem = null;
  try {
    write(active, { ...saved, size });
    if (size) void navigator.storage?.persist?.().catch((e) => console.debug('storage persist failed', e));
    await checkFiles(active);
    if (scope === active && saved.size) await refreshWaveReserve(true);
  } catch (e) {
    if (scope === active) {
      problem = errorMessage(e);
      emit();
    }
  }
}

/** Remember that a track was started in Wave (actual slot graduation happens at >= 70% / finish or after 5-min skip grace). */
export function heardWaveTrack(ref: string) {
  const active = scope;
  if (!active || !saved.size) return;
  void flushDeferredDeletes(active);
  // If the track was NOT one of our `wave/` pool entries, record it in `recent` so reserve never downloads what was just heard.
  const inPool = saved.entries.some((e) => e.track.ref === ref);
  if (!inPool && saved.recent[0] !== ref) {
    write(active, { ...saved, recent: [ref, ...saved.recent.filter((old) => old !== ref)].slice(0, RECENT_LIMIT) });
  }
  scheduleTopUp();
}

export function notePersonalWave(session: string) {
  if (scope && scope.session !== session) {
    scope.session = session;
    scope.attemptedAt = 0;
  }
  scheduleTopUp(4_000);
}

async function cacheWaveCover(track: WaveTrackOut) {
  const url = track.cover_small_url ?? track.cover_url;
  if (!url || !hubReachable()) return;
  try {
    if (!(await readFile('covers', url))) {
      const res = await hubFetch(imageUrl(url), { background: true, credentials: 'include' });
      if (!res.ok) return;
      await writeFile('covers', url, await res.blob());
    }
    registerCoverAlias(track.cover_url, track.cover_small_url);
    noteCoverKept(url, [track.cover_url]);
  } catch (e) {
    console.debug('offline wave: cover cache skipped', track.ref, e);
  }
}

async function download(active: Scope, track: WaveTrackOut, signal: AbortSignal) {
  const ref = track.library_track_id ? `lib:${track.library_track_id}` : track.ref;
  const info = await api.listen(ref, signal, undefined, true);
  // Compact `q=mobile` (~160 kbps Opus/AAC): ~3.3 MB per track instead of 7.5–35 MB raw files.
  const response = await hubFetch(`${listenStreamUrl(ref, undefined, info.file_uid)}&q=mobile`, {
    signal,
    background: true,
    cache: 'no-store',
    credentials: 'include',
    headers: {
      'X-HomeMusic-Account': String(active.account),
      'X-HomeMusic-Prefetch': '1',
    },
  });
  if (response.status !== 200 || !response.body) throw new Error('Не удалось скачать аудио целиком');
  const declared = Number(response.headers.get('content-length'));
  if (declared > MAX_SINGLE_TRACK_BYTES) {
    await response.body.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_SINGLE_TRACK_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value as Uint8Array<ArrayBuffer>);
  }
  if (!size || (declared && declared !== size && !response.headers.get('content-encoding'))) {
    throw new Error('Аудиофайл скачался не полностью');
  }
  const type = response.headers.get('content-type') ?? 'audio/mpeg';
  const audioRef = response.headers.get('x-homemusic-audio-ref');
  return { info: { ...info, audio_ref: audioRef ?? info.audio_ref }, type, blob: new Blob(chunks, { type }) };
}

function isAlreadyOnDevice(track: WaveTrackOut): boolean {
  const canonical = keptKey(track);
  return isKeptRef(canonical) || isKeptRef(track.ref) || isCommittedHeard(track.ref, track.library_track_id);
}

function buildExcludeList(current: Saved, priorityExcluded: ReadonlySet<string> = new Set()): string[] {
  const poolRefs = current.entries.flatMap(({ track }) => [
    track.ref,
    track.nd_song_id ? `nd:${track.nd_song_id}` : track.library_track_id ? `lib:${track.library_track_id}` : track.ref,
  ]);
  const combined = new Set<string>();
  for (const r of priorityExcluded) {
    if (combined.size >= MAX_EXCLUDE_REFS) break;
    combined.add(r);
  }
  for (const r of [...current.recent, ...poolRefs]) {
    if (combined.size >= MAX_EXCLUDE_REFS) break;
    combined.add(r);
  }
  for (const r of keptExcludedRefs()) {
    if (combined.size >= MAX_EXCLUDE_REFS) break;
    combined.add(r);
  }
  for (const r of heardExcludedRefs()) {
    if (combined.size >= MAX_EXCLUDE_REFS) break;
    combined.add(r);
  }
  return Array.from(combined);
}

export async function refreshWaveReserve(force = false) {
  const active = scope;
  if (!active || !saved.size || !hubReachable() || (typeof document !== 'undefined' && document.hidden) || active.job) return;
  if (!force && liveBufferingProbe?.()) {
    scheduleTopUp(4_000);
    return;
  }
  await sweepExpiredWaveSkips();
  warmOfflineIdentity(active);
  const currentReady = saved.entries.filter(isActivePoolEntry).length;
  if (currentReady >= saved.size) return;
  if (!force && active.attemptedAt > 0 && Date.now() - active.attemptedAt < 15_000) return;

  const job = new AbortController();
  const signal = AbortSignal.any([job.signal, apiSessionSignal()]);
  active.job = job;
  problem = null;
  emit();
  try {
    await withLock(active, async () => {
      signal.throwIfAborted();
      const size = saved.size;
      if (!size) return;
      let added = 0;
      let rounds = 0;
      const roundExcluded = new Set<string>();
      const maxRounds = Math.max(2, Math.ceil(size / 25) + 1);

      while (rounds++ < maxRounds) {
        signal.throwIfAborted();
        if (!force && liveBufferingProbe?.()) {
          scheduleTopUp(4_000);
          return;
        }
        if (saved.size !== size) return;
        const activeCount = saved.entries.filter(isActivePoolEntry).length;
        const remaining = size - activeCount;
        if (remaining <= 0) return;

        active.attemptedAt = Date.now();
        const batchAsk = Math.min(80, Math.max(RESERVE_BATCH_MIN, remaining * 3));
        const candidates = await api.waveReserve(
          { limit: batchAsk, exclude: buildExcludeList(saved, roundExcluded), session_id: active.session },
          signal,
        );
        if (!candidates.length) {
          if (!saved.entries.length && !added) {
            problem = 'Пока нет новых рекомендаций для запаса — послушайте немного музыки или выберите исполнителей';
          }
          return;
        }
        const freshCandidates = candidates.filter(
          (t) =>
            !saved.recent.includes(t.ref)
            && !saved.entries.some((e) => e.track.ref === t.ref)
            && !isAlreadyOnDevice(t),
        );
        if (!freshCandidates.length) {
          for (const c of candidates) roundExcluded.add(c.ref);
          continue;
        }

        let roundAdded = 0;
        for (const track of freshCandidates) {
          signal.throwIfAborted();
          if (!force && liveBufferingProbe?.()) {
            scheduleTopUp(4_000);
            return;
          }
          if (saved.size !== size || saved.entries.filter(isActivePoolEntry).length >= size) return;
          if (saved.recent.includes(track.ref) || saved.entries.some((e) => e.track.ref === track.ref) || isAlreadyOnDevice(track)) {
            roundExcluded.add(track.ref);
            continue;
          }
          let readyCopy: Awaited<ReturnType<typeof download>>;
          try {
            readyCopy = await download(active, track, AbortSignal.any([signal, AbortSignal.timeout(90_000)]));
          } catch (e) {
            signal.throwIfAborted();
            if (!hubReachable()) return;
            roundExcluded.add(track.ref);
            console.info('offline wave: track skipped', errorMessage(e));
            continue;
          }
          signal.throwIfAborted();
          if (saved.size !== size) return;
          if (!readyCopy || saved.recent.includes(track.ref) || saved.entries.some((e) => e.track.ref === track.ref)) continue;

          const key = fileKey(active.account, track.ref);
          await writeFile('wave', key, readyCopy.blob);
          releaseAudioBlob('wave', key);
          try {
            signal.throwIfAborted();
            if (saved.size !== size || saved.recent.includes(track.ref) || saved.entries.some((e) => e.track.ref === track.ref)) {
              await deleteEntryFile(active.account, track.ref);
              continue;
            }
            const stored = write(active, {
              ...saved,
              entries: [
                ...saved.entries,
                { track: compactTrack(track), info: readyCopy.info, bytes: readyCopy.blob.size, type: readyCopy.type, pendingDeleteAt: null },
              ],
            });
            if (!stored) {
              await deleteEntryFile(active.account, track.ref);
              problem = 'Память браузера для списка запаса заполнена — уменьшите число треков';
              return;
            }
            void cacheWaveCover(track);
            added++;
            roundAdded++;
          } catch (e) {
            await deleteEntryFile(active.account, track.ref);
            throw e;
          }
          // Gentle pacing on large pools so UI & Hub encoders stay responsive.
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, 100);
          });
        }
        if (!roundAdded) break;
      }
      if (!added && !saved.entries.length) problem = 'Пока не удалось скачать треки для запаса';
    }, !force);
  } catch (e) {
    if (!signal.aborted) problem = errorMessage(e);
  } finally {
    if (scope === active && active.job === job) {
      active.job = undefined;
      emit();
    }
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('storage', (event) => {
    const active = scope;
    if (!active || event.key !== KEY + active.account) return;
    const data = read(active.account);
    if (data.size !== saved.size) active.job?.abort();
    saved = data;
    emit();
  });
  onHubBack(() => {
    scheduleTopUp(2_500);
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      void sweepExpiredWaveSkips();
      scheduleTopUp(2_000);
    }
  });
  navigator.serviceWorker?.addEventListener('controllerchange', () => {
    if (scope && saved.size && hubReachable()) warmOfflineIdentity(scope);
  });
  window.setInterval(() => void refreshWaveReserve(), RETRY_MS);
}
