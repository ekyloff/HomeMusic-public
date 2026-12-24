import { TrackTitle } from './TrackTitle';
import { useEffect, useRef, type ReactNode } from 'react';
import type { Candidate, FileOut, TrackOut } from '../api/types';
import { fmtDate, fmtDuration } from '../lib/format';
import { ServiceBadge } from './ServiceBadge';
import { listen, touchTrack, useTrackListenPhase, watchOnScreen } from '../lib/listen';
import { type ListenTrack } from '../lib/listenTrack';
import { Icon } from './Icon';
import { SaveButton } from './PlaylistsButton';
import { TrackMenuButton } from './TrackMenu';
import { Cover, cx } from './ui';

/** A provider's file named like a catalog track: the Hub streams it (`/api/listen`) and downloads it by this ref.
 * The Hub remembers files it has just shown in search results or a download's details. */
export const fileRef = (c: Candidate) => `file:${c.provider}:${c.provider_id}`;

/** What a file says it is: its provider, its codec (hitmoz's are mp3; YouTube's `mp4a.*` is AAC), its bitrate. */
export function candidateFile(c: Candidate): FileOut {
  const audio = c.extra?.acodec;
  const codec = typeof audio === 'string' && audio !== 'none' ? audio : null;
  return {
    source: c.provider,
    bitrate_kbps: c.bitrate_kbps,
    codec: c.provider === 'hitmoz' || c.provider === 'hitmos_fm' ? 'mp3' : codec?.startsWith('mp4a.') ? 'aac' : codec,
    sounds_like_kbps: null,
    uid: null,
    loudness_lufs: null,
    sample_peak: null,
    music_start_ms: null,
    music_end_ms: null,
    bpm: null,
    musical_key: null,
  };
}

/** A file as a row of a track list (a download's «Выберите файл»): a song of no catalog, as the Hub makes one of a
 * file (`mixes.wave`), its file said beside it. */
export const candidateTrack = (c: Candidate): TrackOut & { page_url: string } => ({
  ref: fileRef(c), source: 'file', id: c.provider_id, title: c.title, alternate_titles: [],
  artist: c.artist, artists: [c.artist], artist_refs: [], credits_complete: false, artist_ref: null,
  album_ref: null, album_title: c.album, album_artist: null, duration_s: c.duration_s, track_no: null, disc_no: null,
  isrc: null, explicit: c.explicit, release_date: null, cover_url: c.cover_url, cover_small_url: c.cover_url,
  preview_url: null, rank: null, spotify_id: null, spotify_plays: null, corrections: [], verified_audio_ref: null,
  album_bonus: false, owned: false, versions: 0, file: candidateFile(c), library_track_id: null, release_id: null,
  hub_artist_id: null, hub_artist_ids: [], nd_song_id: null, downloading: false, unknown: false, unavailable: false,
  added_at: null, page_url: c.page_url,
});

const fileTrack = (c: Candidate): ListenTrack => ({
  ref: fileRef(c),
  title: c.title,
  artist: c.artist,
  album: c.album ?? undefined,
  cover_url: c.cover_url,
  page_url: c.page_url,
  duration_s: c.duration_s,
});

/** Plays the files of one search from `c` on. */
function listenFiles(list: readonly Candidate[], c: Candidate) {
  const tracks = list.map(fileTrack);
  const i = Math.max(0, list.indexOf(c));
  listen(tracks[i], tracks);
}

/** Uploads before this date predate the law of 2026-03-01 that got tracks edited (PLAN 3.2). */
const CENSORSHIP_LAW = '2026-03-01';

/** What a file says about censorship: its re-uploader's word, else its upload date (as the Hub's
 * `trusted_original`: an official YouTube Music copy doesn't count by date, labels replace its audio in place). */
function censorship(c: Candidate): { text: string; tone: 'good' | 'bad' } | null {
  const marker = c.extra?.uncensored;
  if (marker === true) return { text: 'без цензуры', tone: 'good' };
  if (marker === false) return { text: 'с цензурой', tone: 'bad' };
  const old = c.upload_date && c.upload_date < CENSORSHIP_LAW;
  if (old && c.explicit !== false && c.extra?.source !== 'ytmusic') return { text: 'до 01.03.2026', tone: 'good' };
  return null;
}

/** A raw downloadable file from a provider (hitmoz / hitmos.fm / YouTube / a re-upload …). With `queue` (the
 * search's files it is among) it can be listened to: ▷ plays the list from it on, and while the row is on screen
 * the Hub opens the file in the background (`watchOnScreen`), so the tap starts at once. ♥ downloads that very file
 * and stars it after the import, like ♥ on a catalog track. */
export function CandidateRow({ c, action, queue }: { c: Candidate; action?: ReactNode; queue?: readonly Candidate[] }) {
  const ref = fileRef(c);
  const listenable = !!queue;
  const rowRef = useRef<HTMLDivElement>(null);
  const phase = useTrackListenPhase(ref);
  const playing = phase === 'playing' || phase === 'resolving' || phase === 'loading';
  useEffect(() => (rowRef.current && listenable ? watchOnScreen(rowRef.current, ref) : undefined), [ref, listenable]);
  const str = (k: string) => (typeof c.extra?.[k] === 'string' ? (c.extra[k] as string) : null);
  // hitmoz's full title with the version; a re-upload's own title ("Трек – Исполнитель (без цензуры)")
  const version = str('full_title') ?? str('original_title');
  const channel = c.extra?.reupload ? str('channel') : null;
  const mark = censorship(c);
  const facts = [
    c.bitrate_kbps ? `${c.bitrate_kbps} kbps` : null,
    c.upload_date ? `загружен ${fmtDate(c.upload_date)}` : null,
  ].filter(Boolean);
  const cover = <Cover src={c.cover_url} size={44} alt="" />;
  return (
    <div ref={rowRef} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 py-1 pl-4 pr-1 hover:bg-hover lg:pl-6 lg:pr-3">
      {queue ? (
        <button type="button" className="relative row-span-2 mt-1 shrink-0" aria-label={(playing ? 'Пауза · ' : 'Послушать · ') + c.title}
          onPointerDown={() => touchTrack(ref)} onClick={() => listenFiles(queue, c)}>
          {cover}
          <span className="absolute inset-0 grid place-items-center rounded-lg bg-black/40 text-white">
            <Icon name={playing ? 'pause' : 'play'} filled size={18} />
          </span>
        </button>
      ) : cover}
      <div className="min-w-0">
        <div className={cx('truncate text-[15px] font-medium', playing && 'text-accent')}><TrackTitle title={c.title} track={c} /></div>
        <div className="truncate text-[13px] text-muted">{[c.artist, c.album, c.year].filter(Boolean).join(' · ')}</div>
      </div>
      <details className="group col-span-2 col-start-2">
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-xs text-muted [&::-webkit-details-marker]:hidden">
          <ServiceBadge service={c.provider} />
          <span className="tabular-nums">{fmtDuration(c.duration_s)}</span>
          {mark && <span className={cx('truncate', mark.tone === 'good' ? 'text-accent' : 'text-warn')}>{mark.text}</span>}
          <Icon name="down" size={14} className="shrink-0 group-open:rotate-180" />
          <span className="sr-only">Сведения о файле</span>
        </summary>
        <div className="space-y-1 pb-2 text-xs wrap-anywhere text-muted">
          {version && version !== c.title && <p>{version}</p>}
          {channel && <p>Канал {channel}</p>}
          <p>{facts.join(' · ')}{c.score ? ' · совпадение ' + Math.round(c.score * 100) + '%' : ''}</p>
          {c.page_url && <a href={c.page_url} target="_blank" rel="noreferrer noopener"
            className="inline-flex min-h-11 items-center gap-1 text-fg hover:underline">Открыть источник <Icon name="external" size={14} /></a>}
        </div>
      </details>
      <div className="col-start-3 row-start-1 flex shrink-0">
        {action}
        {queue && <>
          <SaveButton refId={ref} title={c.title} />
          <TrackMenuButton track={{ ...fileTrack(c), listen: fileTrack(c) }} />
        </>}
      </div>
    </div>
  );
}
