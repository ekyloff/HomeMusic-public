import type { DBSchema } from 'idb';
import { api } from '../api/client';
import type { ListenOut } from '../api/types';
import { noteCoverKept, readFile, writeFile } from './deviceFiles';
import { createCachedDb } from './idb';
import { imageUrl } from './img';
import type { ListenTrack } from './listenTrack';
import { translatePrefs, type LyricsOut, type LyricsTranslation } from './lyrics';
import { offlineSupported, translationKey } from './offline';
import { hubFetch, hubReachable } from './reach';
import type { LikeTarget } from './stars';
import { setFallbackDeviceLyrics } from './trackLyrics';

const DB = 'homemusic-heard';

export interface HeardTrackMeta {
  ref: string;
  nd_song_id?: string | null;
  library_track_id?: number | null;
  title: string;
  artist: string;
  cover_url?: string | null;
  cover_small_url?: string | null;
  album_ref?: string | null;
  artist_ref?: string | null;
  artists?: ListenTrack['artists'];
  album?: string | null;
  isrc?: string | null;
  year?: number | null;
  duration_s?: number | null;
}

export interface HeardTrack {
  ref: string; // playback ref (`lib:<id>` for library tracks)
  alias: string; // row's ref
  info: ListenOut;
  like: LikeTarget;
  songId: string | null;
  size: number;
  type?: string;
  at: number; // last heard / committed timestamp
  /** Undefined on v1 entries -> treated as committed (`true`) so pre-existing cache is preserved. */
  committed?: boolean;
  /** Epoch ms when an early-skipped uncommitted track should be purged from OPFS. */
  pendingDeleteAt?: number | null;
  track?: HeardTrackMeta;
  covered?: boolean;
}

export interface HeardLyricsRecord {
  ref: string;
  songId: string | null;
  trackId: number | null;
  text: LyricsOut | null;
  translation?: { key: string; value: LyricsTranslation } | null;
}

interface HeardSchema extends DBSchema {
  tracks: { key: string; value: HeardTrack };
  lyrics: {
    key: string;
    value: HeardLyricsRecord;
    indexes: { 'by-song': string; 'by-track': number };
  };
}

export const heardDb = createCachedDb<HeardSchema>(DB, 2, (db) => {
  if (!db.objectStoreNames.contains('tracks')) {
    db.createObjectStore('tracks', { keyPath: 'ref' });
  }
  if (!db.objectStoreNames.contains('lyrics')) {
    const store = db.createObjectStore('lyrics', { keyPath: 'ref' });
    store.createIndex('by-song', 'songId');
    store.createIndex('by-track', 'trackId');
  }
});

export function toHeardMeta(t: ListenTrack): HeardTrackMeta {
  return {
    ref: t.ref,
    nd_song_id: t.nd_song_id ?? null,
    library_track_id: t.library_track_id ?? null,
    title: t.title,
    artist: t.artist,
    cover_url: t.cover_url ?? null,
    cover_small_url: t.cover_small_url ?? null,
    album_ref: t.album_ref ?? null,
    artist_ref: t.artist_ref ?? null,
    artists: t.artists ?? null,
    album: t.album ?? null,
    isrc: t.isrc ?? null,
    year: t.year ?? null,
    duration_s: t.duration_s ?? null,
  };
}

export function heardToListenTrack(h: HeardTrack): ListenTrack {
  if (h.track) {
    return {
      ...h.track,
      file: h.info.file_uid
        ? {
            uid: h.info.file_uid,
            codec: h.info.codec ?? null,
            bitrate_kbps: h.info.bitrate_kbps ?? null,
            sounds_like_kbps: h.info.sounds_like_kbps ?? null,
            source: h.info.source ?? null,
            loudness_lufs: h.info.loudness_lufs ?? null,
            sample_peak: h.info.sample_peak ?? null,
            music_start_ms: h.info.music_start_ms ?? null,
            music_end_ms: h.info.music_end_ms ?? null,
            bpm: h.info.bpm ?? null,
            musical_key: h.info.musical_key ?? null,
          }
        : undefined,
      verified_audio_ref: h.info.audio_ref ?? null,
    };
  }
  return {
    ref: h.alias || h.ref,
    nd_song_id: h.info.nd_song_id ?? h.songId ?? null,
    library_track_id: h.info.track_id ?? (h.ref.startsWith('lib:') ? Number(h.ref.slice(4)) || null : null),
    title: h.info.title,
    artist: h.info.artist,
    duration_s: h.info.duration_s ?? null,
    verified_audio_ref: h.info.audio_ref ?? null,
  };
}

export function wireHeardDeviceLyrics(
  ensureInit: () => Promise<void>,
  canonicalOf: (ref: string) => string | undefined,
) {
  async function readHeardLyrics(ref: string, songId?: string | null): Promise<LyricsOut | null | undefined> {
    if (!offlineSupported()) return undefined;
    try {
      await ensureInit();
      const canonical = canonicalOf(ref);
      const rec = await heardDb.run(async (db) => {
        if (canonical) {
          const direct = await db.get('lyrics', canonical);
          if (direct) return direct;
        }
        const byRaw = await db.get('lyrics', ref);
        if (byRaw) return byRaw;
        if (songId) return db.getFromIndex('lyrics', 'by-song', songId);
        return undefined;
      });
      return rec ? rec.text : undefined;
    } catch (e) {
      console.debug('heard: lyrics read skipped', ref, e);
      return undefined;
    }
  }

  async function readHeardTranslation(trackId: number, key: string): Promise<LyricsTranslation | undefined> {
    if (!offlineSupported()) return undefined;
    try {
      await ensureInit();
      const rows = await heardDb.run((db) => db.getAllFromIndex('lyrics', 'by-track', trackId));
      const hit = rows.find((r) => r.translation?.key === key);
      return hit?.translation?.value;
    } catch (e) {
      console.debug('heard: translation read skipped', trackId, e);
      return undefined;
    }
  }

  function syncFreshHeardLyrics(ref: string, songId: string | null | undefined, text: LyricsOut) {
    if (!offlineSupported()) return;
    void ensureInit().then(async () => {
      const canonical = canonicalOf(ref);
      if (!canonical) return;
      const existing = await heardDb.run((db) => db.get('lyrics', canonical)).catch(() => undefined);
      const record: HeardLyricsRecord = {
        ref: canonical,
        songId: songId ?? existing?.songId ?? null,
        trackId: text.track_id ?? existing?.trackId ?? null,
        text: text.kind === 'none' ? null : text,
        translation: existing?.translation ?? null,
      };
      await heardDb.run((db) => db.put('lyrics', record)).catch((e) => console.debug('heard: lyrics sync skipped', e));
    });
  }

  setFallbackDeviceLyrics(readHeardLyrics, readHeardTranslation, syncFreshHeardLyrics);
}

export async function saveHeardCover(
  h: HeardTrack,
  getCurrent: (ref: string) => HeardTrack | undefined,
  onPut: (updated: HeardTrack) => void,
): Promise<void> {
  const url = h.track?.cover_small_url ?? h.track?.cover_url;
  if (!url || h.covered || !hubReachable()) return;
  try {
    if (!(await readFile('covers', url))) {
      const res = await hubFetch(imageUrl(url), { background: true, credentials: 'include' });
      if (!res.ok) return;
      await writeFile('covers', url, await res.blob());
    }
    const cur = getCurrent(h.ref);
    if (!cur) return;
    const updated = { ...cur, covered: true };
    onPut(updated);
    await heardDb.run((db) => db.put('tracks', updated));
    noteCoverKept(url, [h.track?.cover_url]);
  } catch (e) {
    console.debug('heard: cover cache skipped', h.ref, e);
  }
}

export async function saveHeardLyrics(h: HeardTrack, hasTrack: (ref: string) => boolean): Promise<void> {
  if (!hubReachable()) return;
  try {
    const existing = await heardDb.run((db) => db.get('lyrics', h.ref));
    if (existing) return;
    const ndSongId = h.info.nd_song_id ?? h.track?.nd_song_id ?? null;
    const text = await api.lyrics({ nd_song_id: ndSongId, ref: h.alias || h.ref });
    const tr = translatePrefs();
    let translation: HeardLyricsRecord['translation'] = null;
    if (tr.on && text.track_id != null && text.kind !== 'none') {
      const value = await api.lyricsTranslation(text.track_id, tr.lang, tr.skip, false, text.variant_id).catch((e) => {
        console.debug('heard: lyrics translation fetch skipped', e);
        return null;
      });
      if (value) translation = { key: translationKey(text.track_id, tr.lang, tr.skip, text.variant_id), value };
    }
    if (!hasTrack(h.ref)) return;
    const record: HeardLyricsRecord = {
      ref: h.ref,
      songId: ndSongId,
      trackId: text.track_id ?? h.info.track_id ?? h.track?.library_track_id ?? null,
      text: text.kind === 'none' ? null : text,
      translation,
    };
    await heardDb.run((db) => db.put('lyrics', record));
  } catch (e) {
    console.debug('heard: lyrics cache skipped', h.ref, e);
  }
}
