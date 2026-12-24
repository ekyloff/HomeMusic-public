import { useEffect, useSyncExternalStore } from 'react';
import { api, listenStreamUrl } from '../api/client';
import type { ListenOut, TrackOut } from '../api/types';
import { cantPlayType } from './formats';
import { createOfflineSync } from './offlineSync';
import type { ListenTrack } from './listenTrack';
import { hubFetch, hubReachable, onHubBack } from './reach';
import { translatePrefs, type LyricsOut, type LyricsTranslation } from './lyrics';
import { startupFacts } from './startup';
import { setDeviceLyrics } from './trackLyrics';
import { cachedAudioBlob, clearAudioBlobs, openAudioBlob, releaseAudioBlob } from './audioBlobs';
import { clearKeptImages, filesSupported, noteCoverKept, readFile, registerCoverAlias, removeFile, removeFolder, roomRanOut, writeFile } from './deviceFiles';
import { offlineLimitBytes, onOfflineLimitChanged, recordOfflineEvent, type OfflineAuditReason } from './offlineAudit';
import { dropOldCache, moveFromCache } from './offlineCache';
import {
  clearLists,
  clearTracks,
  deleteList,
  deleteTrack,
  estimateTracksBytes,
  getAllLists,
  getAllTracks,
  isTrackOutdated,
  keptKey,
  putList,
  putTrack,
  translationKey,
  type KeptList,
  type KeptTrack,
} from './offlineDb';
export { translationKey };
import { imageUrl } from './img';

/** «Офлайн»: lists kept on the device — a playlist, «Любимое», a list of «Для вас» — so they play without the network.
 *
 * A list kept is written down here (IndexedDB: the list and each of its tracks, with what the Hub said of its file),
 * and the audio of its tracks is fetched one after another into files of the device (`lib/deviceFiles.ts`), a track's
 * cover with it. The player plays a kept track from its file (`keptAudioUrl`) — with the network and without; a page
 * shows a kept cover from its file. The lists a page reads are kept by the service worker, so the pages open offline.
 * What was kept before in the browser's cache (`hm-audio-v1`) is moved into files once (`moveFromCache`).
 *
 * A kept list is kept up to date by itself (`syncKept`), as a subscription: when the app opens, when the library
 * changes (a ♥, a track added to a playlist or taken out of it), when the Hub is back and when the app is looked at
 * again — its new tracks are fetched, the ones taken out of it leave the device.
 *
 * A kept track is the Hub's track, not the name a list gives it: it is kept under `lib:<its id>` (`keptKey`), while a
 * list's `ref` of it changes — from its Navidrome song to the catalog's record once the Hub knows it, to another song
 * once its file is renamed (a title put right) and Navidrome reads it anew. A changed `ref` is the same track: its
 * copy stays. Only another file of it (`outdated`) is fetched anew. A track the library does not have (a catalog's
 * record, an upload) is kept under its `ref`. What was kept under a list's `ref` before is moved under its key as the
 * app opens (`rekey`), its audio with it — not fetched again.
 *
 * A track is kept while some kept list has it; a list opened again is brought up to date (`syncList`) — and so is a
 * kept track whose file was put another in its place (another file picked, an upgrade: `FileOut.uid` is not the one
 * kept): it is fetched anew, and until then plays from the Hub where the Hub is reached (`keptPlays`). Needs a
 * service worker, so a secure address (https or localhost).
 *
 * A copy in a format this browser does not play (`cantPlayType`: Ogg Opus kept on an iPhone before the Hub served it
 * Opus in MP4 or AAC) is fetched anew as well, in the format the Hub serves it now; until then it is not played.
 *
 * A kept track's text is asked for as it is kept (`keepText`) — and its translation, when the translation is on —
 * under the very address the player asks it by: the service worker keeps the answer (`/api/lyrics`), so the text
 * shows offline. The tracks kept before that are given theirs by the next `syncKept`. */

const PARALLEL = 2;
const CHECKED_AT_ONCE = 16; // kept tracks looked up in OPFS together (`reconcile`)

export const offlineSupported = (): boolean => typeof indexedDB !== 'undefined' && filesSupported() && 'serviceWorker' in navigator && window.isSecureContext;

// --- state --------------------------------------------------------------------------------------------------

const tracks = new Map<string, KeptTrack>();
const byRef = new Map<string, string>(); // a list's ref of a kept track -> its key: a row knows a track by its ref

function hold(kept: KeptTrack) {
  const had = tracks.get(kept.ref);
  if (had && byRef.get(had.track.ref) === had.ref) byRef.delete(had.track.ref);
  tracks.set(kept.ref, kept);
  byRef.set(kept.track.ref, kept.ref);
  registerCoverAlias(kept.track.cover_url, kept.track.cover_small_url);
  indexText(kept);
}

function release(key: string) {
  releaseAudioBlob('audio', key);
  const had = tracks.get(key);
  if (had && byRef.get(had.track.ref) === key) byRef.delete(had.track.ref);
  tracks.delete(key);
  if (had) {
    for (const song of [had.info.nd_song_id, had.track.nd_song_id]) if (song && textBySong.get(song) === had) textBySong.delete(song);
    const id = had.text?.track_id;
    if (id != null && textByTrack.get(id) === had) textByTrack.delete(id);
  }
}

/** The kept track a row's ref (or a key) is of. */
const keptOf = (ref: string): KeptTrack | undefined => tracks.get(ref) ?? tracks.get(byRef.get(ref) ?? '');
const lists = new Map<string, KeptList>();
const failed = new Map<string, string>(); // ref -> why it was not fetched (tried again when its list is opened)
const stale = new Set<string>(); // kept with a file the track has no more: fetched anew
const waiting: string[] = [];
const busy = new Set<string>();
let wanted = new Map<string, TrackOut>(); // what a track is, for the ones still to fetch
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
const useVersion = () => useSyncExternalStore(subscribe, () => version, () => 0);

// --- the store ----------------------------------------------------------------------------------------------

/** Reads what is kept (once), and goes on with what was not fetched to the end. What the device has of it is checked
 * after, apart (`settle`): the lists show at once. */
export function initOffline(): Promise<void> {
  if (!offlineSupported()) return Promise.resolve();
  ready ??= (async () => {
    try {
      for (const t of await getAllTracks()) hold(t);
      for (const l of await getAllLists()) lists.set(l.key, l);
    } catch (e) {
      console.warn('offline: what is kept could not be read', e);
      startupFacts({ offline_failed: `read: ${e instanceof Error ? `${e.name} ${e.message}` : String(e)}`.slice(0, 200) });
    }
    emit();
    void settle();
  })();
  return ready;
}

let settled: Promise<void> | null = null;
/** As the app opens: the browser asked not to clear what is kept when the device runs short (asked each time — iOS
 * decides by how the app is used); what the browser's cache held moved into files; then each kept track checked
 * against its file. A step that fails is told, and the next goes on. */
function settle(): Promise<void> {
  settled ??= (async () => {
    const persisted = await navigator.storage?.persist?.().catch((e) => {
      console.debug('storage persist failed', e);
      return undefined;
    });
    if (persisted !== undefined) startupFacts({ offline_persisted: persisted });
    for (const [step, run] of [['rekey', rekey], ['move', moveOld], ['reconcile', reconcile]] as const) {
      try {
        await run();
      } catch (e) {
        console.warn(`offline: ${step} failed`, e);
        startupFacts({ offline_failed: `${step}: ${e instanceof Error ? `${e.name} ${e.message}` : String(e)}`.slice(0, 200) });
      }
    }
    void refetchUnplayable();
  })();
  return settled;
}

/** What was kept under a list's ref before the tracks were kept by their keys (`keptKey`): moved under its key, its
 * file with it — not fetched again. A second copy of one track (two refs of it kept apart) leaves. */
async function rekey() {
  const moved = new Map<string, string>(); // the old key -> the new one
  for (const kept of Array.from(tracks.values())) {
    const key = keptKey(kept.track);
    if (key === kept.ref) continue;
    moved.set(kept.ref, key);
    const file = await readFile('audio', kept.ref);
    if (!tracks.has(key) && file) {
      await writeFile('audio', key, file);
      const now = { ...kept, ref: key };
      await putTrack(now);
      hold(now);
    }
    await removeFile('audio', kept.ref);
    await deleteTrack(kept.ref);
    if (tracks.get(kept.ref) === kept) release(kept.ref);
  }
  if (!moved.size) return;
  for (const list of Array.from(lists.values())) {
    const refs = [...new Set(list.refs.map((r) => moved.get(r) ?? r))];
    if (refs.length === list.refs.length && refs.every((r, i) => r === list.refs[i])) continue;
    const now = { ...list, refs };
    lists.set(list.key, now);
    await putList(now);
  }
}

/** What the browser's cache held before the tracks were files, moved into files (`lib/offlineCache.ts`). */
async function moveOld() {
  const done = await moveFromCache([...tracks.values()], async (ref, size) => {
    const kept = tracks.get(ref);
    if (!kept) return;
    kept.size = size;
    await putTrack(kept);
  });
  if (done) startupFacts({ offline_moved: done.moved, offline_broken: done.broken });
}

/** Copies in a format this browser does not play are fetched anew. What was kept without its type said, its type
 * is read from the cache and written down (once). */
async function refetchUnplayable() {
  try {
    for (const kept of Array.from(tracks.values())) {
      if (!cantPlayType(kept.type)) continue;
      stale.add(kept.ref);
      if (!wanted.has(kept.ref)) wanted.set(kept.ref, kept.track);
      if (!busy.has(kept.ref) && !waiting.includes(kept.ref)) waiting.push(kept.ref);
    }
  } catch (e) {
    console.warn('offline: the kept copies could not be checked', e);
  }
  emit();
  pump();
}

// --- texts kept with the tracks ------------------------------------------------------------------------------

const textBySong = new Map<string, KeptTrack>(); // a kept track by its Navidrome song (the player asks by it)
const textByTrack = new Map<number, KeptTrack>(); // … by the Hub's track the text is of

function indexText(kept: KeptTrack) {
  for (const song of [kept.info.nd_song_id, kept.track.nd_song_id]) if (song) textBySong.set(song, kept);
  if (kept.text?.track_id != null) textByTrack.set(kept.text.track_id, kept);
}

/** The text of a track kept on the device, if it has one (null: it has none, said; undefined: not kept). */
function keptLyrics(ref: string, songId?: string | null): LyricsOut | null | undefined {
  const kept = (songId ? textBySong.get(songId) : undefined) ?? keptOf(ref);
  return kept?.texted ? kept.text : undefined;
}

function keptTranslation(trackId: number, key: string): LyricsTranslation | undefined {
  const kept = textByTrack.get(trackId);
  return kept?.translation?.key === key ? kept.translation.value : undefined;
}

setDeviceLyrics(keptLyrics, keptTranslation);

// --- what is on the device, and the room for it --------------------------------------------------------------

let full = false; // the browser said there is no more room (`QuotaExceededError`)
let limitReached = false; // user's own GB cap (`offlineLimitBytes`) was reached
let lost = 0; // kept tracks whose audio the browser no longer had (`reconcile`), since the app opened
const keptBytes = (): number => [...tracks.values()].reduce((n, t) => n + t.size, 0);

/** What the list of kept tracks says against what the browser has: a browser may clear a site's caches by itself
 * (iOS, when they grow large), the list staying. A track whose audio is gone is kept no more — it is fetched again
 * (or said not to fit) — so the page never says «on the device» of what is not. As the app opens, and when it is
 * looked at again after a while. */
async function reconcile() {
  const started = performance.now();
  const all = [...tracks.values()];
  const gone: KeptTrack[] = [];
  let readErrors = 0;
  for (let i = 0; i < all.length; i += CHECKED_AT_ONCE) {
    const part = all.slice(i, i + CHECKED_AT_ONCE);
    const results = await Promise.all(part.map(async (k) => {
      try {
        return { ok: true as const, file: await readFile('audio', k.ref) };
      } catch (e) {
        console.debug('offline reconcile read failed', k.ref, e);
        return { ok: false as const, file: null };
      }
    }));
    part.forEach((k, j) => {
      const res = results[j];
      if (!res.ok) {
        readErrors += 1;
        return;
      }
      // a file cut short (the app closed as it was written) is no copy either
      if (!res.file || res.file.size !== k.size) gone.push(k);
    });
  }
  for (const kept of gone) {
    if (!wanted.has(kept.ref)) wanted.set(kept.ref, kept.track);
    await deleteTrack(kept.ref);
    release(kept.ref);
    if (!busy.has(kept.ref) && !waiting.includes(kept.ref)) waiting.push(kept.ref);
  }
  lost += gone.length;
  const room = await navigator.storage?.estimate?.().catch((e) => {
    console.debug('storage estimate failed', e);
    return undefined;
  });
  startupFacts({
    offline_kept: tracks.size, offline_lost: gone.length, offline_checked_in: Math.round(performance.now() - started),
    ...(readErrors ? { offline_read_errors: readErrors } : {}),
    ...(room?.usage != null ? { offline_usage_mb: Math.round(room.usage / 2 ** 20) } : {}),
    ...(room?.quota != null ? { offline_quota_mb: Math.round(room.quota / 2 ** 20) } : {}),
  });
  emit();
  if (gone.length) {
    const usageMb = room?.usage != null ? Math.round(room.usage / 2 ** 20) : null;
    const quotaMb = room?.quota != null ? Math.round(room.quota / 2 ** 20) : null;
    recordOfflineEvent('ios_evicted', gone.length, usageMb != null && quotaMb != null ? `${usageMb}/${quotaMb} МБ` : undefined);
    console.warn(`offline: ${gone.length} kept tracks had no file on the device any more: fetched again`);
    pump();
  }
}

/** The file a kept track plays from (an object URL), once opened on demand (`openKept`). */
export const keptAudioUrl = (key: string): string | undefined => cachedAudioBlob('audio', key);

/** A kept track's file opened now: its URL, or null — the device has it no more (kept no more, fetched again)
 * or OPFS could not be read right now (track metadata preserved). */
export async function openKept(key: string): Promise<string | null> {
  const kept = tracks.get(key);
  if (!kept) return null;
  const result = await openAudioBlob('audio', key, kept.type, kept.size);
  if (result.status === 'ok') return result.url;
  if (result.status === 'missing') {
    await lose(key);
    return null;
  }
  console.warn('offline: kept file could not be read', key, result.error);
  return null;
}

/** A kept track's cover kept with it, as small as the lists show it (the player shows it too when the Hub cannot be
 * reached); a cover several tracks share, once. */
async function keepCover(kept: KeptTrack): Promise<void> {
  const url = kept.track.cover_small_url ?? kept.track.cover_url;
  if (!url) return;
  if (!(await readFile('covers', url))) {
    const res = await hubFetch(imageUrl(url), { credentials: 'include' });
    if (!res.ok) throw new Error(`обложка: ${res.status}`);
    await writeFile('covers', url, await res.blob());
  }
  if (tracks.get(kept.ref) !== kept) return;
  kept.covered = true;
  await putTrack(kept);
  noteCoverKept(url, [kept.track.cover_url]);
}

/** Covers of the tracks kept before covers were kept with them, a few at a time. */
async function keepCovers(): Promise<void> {
  for (const kept of tracks.values()) {
    if (kept.covered || !hubReachable()) continue;
    try {
      await keepCover(kept);
    } catch (e) {
      console.info('offline: a kept track\'s cover was not kept', kept.ref, e);
    }
  }
}

/** A kept track whose file was not found, or did not play: the device has it no more — kept no more, fetched again.
 * What `reconcile` finds as the app opens, found as it is played. */
export const dropKept = (key: string): Promise<void> => lose(key);
async function lose(key: string) {
  const kept = tracks.get(key);
  if (!kept) return;
  if (!wanted.has(key)) wanted.set(key, kept.track);
  release(key);
  lost += 1;
  recordOfflineEvent('ios_evicted', 1, key);
  if (!busy.has(key) && !waiting.includes(key)) waiting.push(key);
  emit();
  pump();
  await deleteTrack(key);
}

let reconciledAt = Date.now();
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !ready || Date.now() - reconciledAt < 10 * 60_000) return;
  reconciledAt = Date.now();
  void reconcile().catch((e) => console.debug('offline reconcile failed', e));
});

interface DeviceRoom {
  /** bytes this site takes on the device, and the most the browser gives it */
  usage: number | null;
  quota: number | null;
  /** the browser said there is no more room: fetching stopped */
  full: boolean;
  /** the user's configured GB cap was reached: fetching paused */
  limitReached: boolean;
  /** tracks the browser cleared by itself since the app opened (fetched again) */
  lost: number;
}

let room: DeviceRoom = { usage: null, quota: null, full: false, limitReached: false, lost: 0 };
let roomAsked = 0;
/** The room on the device (read again at most every few seconds, as what is kept changes). */
export function useDeviceRoom(): DeviceRoom {
  const ver = useVersion();
  useEffect(() => {
    if (Date.now() - roomAsked <= 5000 || !navigator.storage?.estimate) return;
    roomAsked = Date.now();
    void navigator.storage.estimate().then(
      (e) => {
        room = { usage: e.usage ?? null, quota: e.quota ?? null, full, limitReached, lost };
        emit();
      },
      (e) => console.debug('storage estimate failed', e),
    );
  }, [ver]);
  return { ...room, full, limitReached, lost };
}

/** About how much a list takes on the device, as it is fetched (`fetchOne`: a light copy of a heavy file). */
export const sizeOf = (items: readonly TrackOut[]): number => estimateTracksBytes(items, (k) => tracks.has(k));

// --- fetching -----------------------------------------------------------------------------------------------

function needed(): Set<string> {
  const out = new Set<string>();
  for (const l of lists.values()) for (const r of l.refs) out.add(r);
  return out;
}

/** A track fetched by its key (`keptKey`): a library track as the Hub plays it, its main file. */
async function fetchOne(ref: string): Promise<void> {
  const track = wanted.get(ref);
  if (!track) return;
  const info = await api.listen(ref);
  // `X-HomeMusic-Prefetch`: this is no listen (the Hub counts a stream as one). `q=mobile`: the light copy (`app.light`:
  // about 160 kbit/s, as good to the ear) — a phone keeps thousands of tracks, and a browser gives a site only so much
  const res = await fetch(`${listenStreamUrl(ref, undefined, info.file_uid)}&q=mobile`, { credentials: 'include', headers: { 'X-HomeMusic-Prefetch': '1' } });
  if (!res.ok) throw new Error(`сервер ответил ${res.status}`);
  const blob = await res.blob();
  if (!blob.size) throw new Error('пустой файл');
  if (!needed().has(ref)) return; // its list was let go meanwhile
  const cap = offlineLimitBytes();
  if (cap != null && keptBytes() + blob.size > cap) {
    if (!limitReached) {
      limitReached = true;
      recordOfflineEvent('limit_reached', tracks.size, `${Math.round(cap / 2 ** 30)} ГБ`);
    }
    return;
  }
  const type = res.headers.get('content-type') || 'audio/mpeg';
  const audioRef = res.headers.get('x-homemusic-audio-ref');
  try {
    await writeFile('audio', ref, blob);
  } catch (e) {
    if (roomRanOut(e)) {
      full = true; // the browser gives no more room: nothing more is fetched (`pump`), and it is said
      recordOfflineEvent('quota_full', tracks.size, ref);
    }
    throw e;
  }
  const kept: KeptTrack = { ref, info: { ...info, audio_ref: audioRef }, track, size: blob.size, at: Date.now(), type };
  await putTrack(kept);
  // Drop any stale cached blob URL safely (pinAudioBlob defers revoke if currently playing).
  releaseAudioBlob('audio', ref);
  hold(kept);
  stale.delete(ref);
  void keepCover(kept).catch((e: unknown) => console.info('offline: a kept track\'s cover was not kept', ref, e));
  void keepText(kept);
}

/** Ask for the track's text — by the song the player asks it by (`pages/Player.tsx`: the file's, else the
 * track's) — and, with the translation on, for its translation as the player asks for it; the service worker keeps
 * both. A text not found is an answer as well: the track is not asked again. A failure: asked by the next sync. */
async function keepText(kept: KeptTrack): Promise<void> {
  try {
    const text = await api.lyrics({ nd_song_id: kept.info.nd_song_id ?? kept.track.nd_song_id ?? null, ref: kept.ref });
    const tr = translatePrefs();
    let translation: KeptTrack['translation'] = null;
    if (tr.on && text.track_id != null && text.kind !== 'none') {
      const value = await api.lyricsTranslation(text.track_id, tr.lang, tr.skip, false, text.variant_id).catch((e) => {
        console.debug('offline lyrics translation fetch failed', e);
        return null;
      });
      if (value) translation = { key: translationKey(text.track_id, tr.lang, tr.skip, text.variant_id), value };
    }
    if (tracks.get(kept.ref) !== kept) return; // let go or fetched anew meanwhile
    kept.texted = true;
    kept.text = text.kind === 'none' ? null : text;
    kept.translation = translation;
    await putTrack(kept);
    indexText(kept);
  } catch (e) {
    console.info('offline: a kept track\'s text was not asked for', kept.ref, e);
  }
}

/** The kept tracks whose text is not on the device yet (kept before it was asked for, or asked without the Hub),
 * one after another while the Hub is reached. */
async function keepTexts(): Promise<void> {
  for (const kept of Array.from(tracks.values())) {
    if (!hubReachable()) return;
    // kept before the text was kept with the track (only asked for): asked again, for the text itself
    if ((!kept.texted || kept.text === undefined) && tracks.get(kept.ref) === kept) await keepText(kept);
  }
}

function pump() {
  if (full || limitReached) {
    waiting.length = 0; // no room or user cap reached: what waits would only fail in turn
    return;
  }
  const cap = offlineLimitBytes();
  if (cap != null && keptBytes() >= cap) {
    limitReached = true;
    waiting.length = 0;
    recordOfflineEvent('limit_reached', tracks.size, `${Math.round(cap / 2 ** 30)} ГБ`);
    emit();
    return;
  }
  while (busy.size < PARALLEL && waiting.length && hubReachable()) {
    const ref = waiting.shift() as string;
    if ((tracks.has(ref) && !stale.has(ref)) || busy.has(ref) || !needed().has(ref)) continue;
    busy.add(ref);
    failed.delete(ref);
    emit();
    fetchOne(ref)
      .catch((e: unknown) => {
        failed.set(ref, e instanceof Error ? e.message : 'не удалось скачать');
      })
      .finally(() => {
        busy.delete(ref);
        emit();
        pump();
      });
  }
}

function enqueue(items: readonly TrackOut[]) {
  for (const t of items) {
    const key = keptKey(t);
    wanted.set(key, t);
    const kept = tracks.get(key);
    if (kept && kept.track.ref !== t.ref) { // the list names it otherwise now: the same track, its copy stays
      const now = { ...kept, track: t };
      hold(now);
      void putTrack(now).catch((e) => console.debug('offline: track ref update failed', e));
    }
    if (kept && isTrackOutdated(kept, t)) stale.add(key);
    if ((!kept || stale.has(key)) && !busy.has(key) && !waiting.includes(key)) waiting.push(key);
  }
  pump();
}

/** The file of a track was put another in its place here (`FindFile`, «Качество звука»): a copy of it kept on the
 * device is fetched anew. The track by its ref or the library's id. */
export function fileReplaced(track: { ref?: string | null; library_track_id?: number | null }) {
  const libRef = track.library_track_id != null ? `lib:${track.library_track_id}` : null;
  const hits = [...tracks.values()].filter((k) =>
    (track.ref != null && (k.ref === track.ref || k.track.ref === track.ref))
    || (libRef != null && k.ref === libRef)
    || (track.library_track_id != null && k.track.library_track_id === track.library_track_id));
  for (const kept of hits) {
    stale.add(kept.ref);
    if (!wanted.has(kept.ref)) wanted.set(kept.ref, kept.track);
    if (!busy.has(kept.ref) && !waiting.includes(kept.ref)) waiting.push(kept.ref);
  }
  if (!hits.length) return;
  emit();
  pump();
}

/** The kept copy is what plays this track: it is the track's file — or the Hub cannot be reached (the old file is
 * better than none). Never a copy this browser does not play. */
export function keptPlays(t: Pick<ListenTrack, 'ref' | 'library_track_id' | 'file' | 'verified_audio_ref'>): boolean {
  const kept = tracks.get(keptKey(t)) ?? keptOf(t.ref);
  if (!kept || cantPlayType(kept.type)) return false;
  return !hubReachable() || !(stale.has(kept.ref) || isTrackOutdated(kept, t));
}

/** The address a kept track plays by (the service worker answers it from the device): its key. */
export const keptRef = (t: Pick<ListenTrack, 'ref' | 'library_track_id'>): string =>
  (tracks.get(keptKey(t)) ?? keptOf(t.ref))?.ref ?? t.ref;

/** Tracks no kept list has any more leave the device. */
async function sweep(reason: OfflineAuditReason = 'sweep', detail?: string) {
  const keep = needed();
  const gone = [...tracks.keys()].filter((r) => !keep.has(r));
  for (const ref of gone) {
    await removeFile('audio', ref);
    await deleteTrack(ref);
    release(ref);
  }
  if (gone.length) recordOfflineEvent(reason, gone.length, detail);
  for (let i = waiting.length - 1; i >= 0; i--) if (!keep.has(waiting[i])) waiting.splice(i, 1);
  if (gone.length && (full || limitReached)) {
    full = false; // room was made: what still waits is fetched
    limitReached = false;
    for (const ref of keep) if (!tracks.has(ref) && wanted.has(ref) && !waiting.includes(ref)) waiting.push(ref);
    pump();
  }
  emit();
}

// --- what a page does -----------------------------------------------------------------------------------------

/** Keeps a list on the device: it is written down, and its tracks are fetched. */
export async function keepList(key: string, title: string, to: string, items: readonly TrackOut[]) {
  await initOffline();
  const list: KeptList = { key, title, to, refs: [...new Set(items.map(keptKey))], at: Date.now() };
  lists.set(key, list);
  await putList(list);
  // the browser is asked not to clear this site's storage when the device runs short
  void navigator.storage?.persist?.().catch((e) => console.debug('storage persist failed', e));
  enqueue(items);
  emit();
}

/** A kept list as the page has it now: new tracks are fetched, the ones taken out of it leave. */
export async function syncList(key: string, title: string, items: readonly TrackOut[]) {
  await initOffline();
  const had = lists.get(key);
  if (!had || !hubReachable()) return;
  // Never wipe an existing non-empty kept list on an empty snapshot (loading skeleton or transient empty API response);
  // explicit removal goes through `dropList`.
  if (!items.length && had.refs.length > 0) return;
  const refs = [...new Set(items.map(keptKey))];
  const same = had.title === title && had.refs.length === refs.length && had.refs.every((r, i) => r === refs[i]);
  if (!same) {
    const list = { ...had, title, refs };
    lists.set(key, list);
    await putList(list);
    await sweep('sweep', key);
  }
  enqueue(items); // also what failed last time
}

export async function dropList(key: string) {
  await initOffline();
  if (!lists.delete(key)) return;
  await deleteList(key);
  await sweep('user_drop', key);
}

/** Everything kept leaves the device (and what the pages read for this account: `forget` of the service worker). */
export async function clearOffline(reason: OfflineAuditReason = 'user_drop') {
  const prevCount = tracks.size;
  lists.clear();
  clearAudioBlobs('audio');
  clearKeptImages();
  tracks.clear();
  byRef.clear();
  failed.clear();
  waiting.length = 0;
  wanted = new Map();
  full = false;
  limitReached = false;
  if (prevCount > 0) recordOfflineEvent(reason, prevCount);
  try {
    await clearLists();
    await clearTracks();
    await removeFolder('audio');
    await removeFolder('covers');
    await dropOldCache();
  } catch (e) {
    console.warn('offline: could not clear', e);
  }
  emit();
}

/** The account leaves this device: nothing of it stays for the next one. */
export function forgetAccount(reason: OfflineAuditReason = 'account_logout') {
  if (!offlineSupported()) return;
  void clearOffline(reason);
  navigator.serviceWorker.controller?.postMessage({ type: 'hm-forget' });
}

/** A track is kept on the device by some list (whether or not it is the track's file now). */
export const isKeptRef = (ref: string): boolean => !!keptOf(ref);

/** Playable downloaded tracks currently on this device («Любимое» and pinned playlists), for local offline wave mixing. */
export const keptPlayableTracks = (): TrackOut[] =>
  [...tracks.values()].filter((k) => !cantPlayType(k.type)).map((k) => k.track);

/** All canonical keys and catalog refs currently pinned in `audio/`, so offline wave reserve avoids duplicating them. */
export function keptExcludedRefs(): string[] {
  const out = new Set<string>();
  for (const k of tracks.values()) {
    out.add(k.ref);
    out.add(k.track.ref);
    if (k.track.nd_song_id) out.add(`nd:${k.track.nd_song_id}`);
  }
  return Array.from(out);
}

/** What the Hub said of a kept track's file: the player shows it when the Hub cannot be asked. */
export const keptInfo = (ref: string): ListenOut | null => keptOf(ref)?.info ?? null;
// --- for the screen -----------------------------------------------------------------------------------------

interface ListState {
  kept: boolean;
  total: number;
  done: number;
  failed: number;
  busy: boolean;
}

// Scan the local lists once per offline update, not once for every visible row.
let downloadedVersion = -1;
const downloaded = new Map<string, number>();
function downloadedCount(path: string) {
  if (downloadedVersion !== version) {
    downloadedVersion = version;
    downloaded.clear();
    for (const list of lists.values()) {
      if (list.refs.length && list.refs.every((ref) => tracks.has(ref) && !failed.has(ref) && !stale.has(ref) && !busy.has(ref))) {
        downloaded.set(list.to, list.refs.length);
      }
    }
  }
  return downloaded.get(path);
}

export function useDownloadedPlaylist(path: string, expected?: number) {
  return useSyncExternalStore(subscribe, () => {
    const count = downloadedCount(path);
    return count !== undefined && (expected == null || count === expected);
  }, () => false);
}

export function useKeptList(key: string | null | undefined): ListState {
  useVersion();
  const l = key ? lists.get(key) : undefined;
  if (!l) return { kept: false, total: 0, done: 0, failed: 0, busy: false };
  const done = l.refs.filter((r) => tracks.has(r)).length;
  const bad = l.refs.filter((r) => failed.has(r)).length;
  return { kept: true, total: l.refs.length, done, failed: bad, busy: l.refs.some((r) => busy.has(r) || waiting.includes(r)) };
}

export function useKept(ref: string | null | undefined, libraryId?: number | null): boolean {
  useVersion();
  if (!ref) return false;
  return tracks.has(keptKey({ ref, library_track_id: libraryId })) || !!keptOf(ref);
}

export function useKeptLists(): { lists: KeptList[]; bytes: number; tracks: number; sizeOf: (l: KeptList) => number; stateOf: (l: KeptList) => ListState } {
  useVersion();
  const stateOf = (l: KeptList): ListState => ({
    kept: true,
    total: l.refs.length,
    done: l.refs.filter((r) => tracks.has(r)).length,
    failed: l.refs.filter((r) => failed.has(r)).length,
    busy: l.refs.some((r) => busy.has(r) || waiting.includes(r)),
  });
  return {
    lists: [...lists.values()].sort((a, b) => b.at - a.at),
    bytes: [...tracks.values()].reduce((n, t) => n + t.size, 0),
    tracks: tracks.size,
    sizeOf: (l) => l.refs.reduce((n, r) => n + (tracks.get(r)?.size ?? 0), 0),
    stateOf,
  };
}

// the Hub is reachable again: what was waiting is fetched
onHubBack(() => {
  for (const ref of needed()) if ((!tracks.has(ref) || stale.has(ref)) && !waiting.includes(ref) && wanted.has(ref)) waiting.push(ref);
  pump();
});

onOfflineLimitChanged(() => {
  limitReached = false;
  for (const ref of needed()) if ((!tracks.has(ref) || stale.has(ref)) && !waiting.includes(ref) && wanted.has(ref)) waiting.push(ref);
  emit();
  pump();
});

// --- a kept list as a subscription ----------------------------------------------------------------------------

export const { keepLiked, syncKept } = createOfflineSync({
  lists,
  offlineSupported,
  initOffline,
  dropList,
  keepList,
  syncList,
  sizeOf,
  keepTexts,
  keepCovers,
});

export function useLikedKept(): boolean {
  useVersion();
  return lists.has('liked');
}
