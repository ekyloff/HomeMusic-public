// The Hub's API as the web names it: the schemas of its OpenAPI (`schema.gen.ts`, written by `scripts/dev.sh api`).
// Dates arrive as ISO strings ("YYYY-MM-DD" for date, ISO 8601 for datetime).

import type { components, paths } from './schema.gen';

export type Schemas = components['schemas'];

type JsonOf<R> = R extends { content: { 'application/json': infer B } } ? B : never;
type Operation<P extends keyof paths, M extends keyof paths[P]> = paths[P][M] extends { responses: infer R } ? R : never;

/** What an endpoint answers, as the Hub declares it: `Answer<'/api/playlists/members', 'get'>`. */
export type Answer<P extends keyof paths, M extends keyof paths[P]> =
  Operation<P, M> extends { 200: infer R } ? JsonOf<R> : Operation<P, M> extends { 201: infer R } ? JsonOf<R> : never;

export type ISODate = string;
export type ISODateTime = string;

// --- auth ---------------------------------------------------------------------------------

export type LoginIn = Schemas['LoginIn'];

export type UserRole = 'admin' | 'moderator' | 'user';

export interface PermSpecOut {
  key: string;
  title: string;
  description: string;
  default_for_moderator: boolean;
}

export interface QuotaSummaryOut {
  tracks_used: number;
  tracks_limit: number;
  download_gb_used: number;
  download_gb_limit: number;
  upload_gb_used: number;
  upload_gb_limit: number;
  upload_files_used: number;
  upload_files_limit: number;
  overrides: {
    quota_tracks: number | null;
    quota_download_gb: number | null;
    quota_upload_gb: number | null;
    quota_upload_files: number | null;
  };
}

export interface UserAccessIn {
  role: UserRole;
  permissions?: string[] | null;
  quotas?: {
    quota_tracks?: number | null;
    quota_download_gb?: number | null;
    quota_upload_gb?: number | null;
    quota_upload_files?: number | null;
  } | null;
}

export type MeOut = Schemas['MeOut'] & {
  role?: UserRole;
  permissions?: string[];
  avatar_url?: string | null;
  banner_url?: string | null;
};

export type RegisterIn = Schemas['RegisterIn'];

export type AuthOptionsOut = Schemas['AuthOptionsOut'];

export type EmailCodeOut = Schemas['EmailCodeOut'];

export type EmailRegisterIn = Schemas['EmailRegisterIn'];

// --- admin ---------------------------------------------------------------------------------

export type InviteIn = Schemas['InviteIn'];

export type InviteOut = Schemas['InviteOut'];

export type AdminUserOut = Schemas['AdminUserOut'] & {
  role?: UserRole;
  permissions?: string[];
  avatar_url?: string | null;
};

export type AdminUsersOut = Omit<Schemas['AdminUsersOut'], 'users'> & {
  users: AdminUserOut[];
};

export type AdminUserDetailOut = Schemas['AdminUserDetailOut'] & {
  role?: UserRole;
  permissions?: string[];
  avatar_url?: string | null;
  quotas?: QuotaSummaryOut | null;
  available_permissions?: PermSpecOut[];
};

export type OkOut = Schemas['OkOut'];

// --- providers ------------------------------------------------------------------------------

export type Candidate = Schemas['Candidate-Output'];

// --- catalog ----------------------------------------------------------------------------------

/** `nd`: a library-only song; `file`: an exact search file used as a wave seed. */
export type ShuffleMode = 'off' | 'on' | 'smart';
export type ArtistTracksOut = Schemas['ArtistTracksOut'];

export type CatalogSource = Schemas['TrackOut']['source'];
export type OwnedStatus = 'full' | 'partial' | 'none';

export type CatalogCorrection = Schemas['CatalogCorrectionOut'];

export type ReleaseDate = Schemas['ReleaseDate'];

export type CatalogArtist = Schemas['CatalogArtist'];

export type TrackAudience = Schemas['AudienceOut'];

export type TrackAudienceRequest = Schemas['AudienceTrackIn'];

export interface AudioLoudnessFields {
  loudness_lufs?: number | null;
  sample_peak?: number | null;
  music_start_ms?: number | null;
  music_end_ms?: number | null;
}

/** The file a track plays from: where it came from (a provider; `upload`), what it is (mp3, flac, opus…), its bitrate,
 * and what it sounds like when that is less than it says. */
export type FileOut = Schemas['FileOut'] & AudioLoudnessFields;

/** A file of a track in the library: the main one plays, the others are kept beside it. */
export type TrackFileOut = Schemas['TrackFileOut'];

/** A line of the journal of a track's files. */
export type FileEventOut = Schemas['FileEventOut'];

/** A track's files (`/file/<track>`): the main one first, and their journal, the latest first. */
export type TrackFilesOut = Schemas['TrackFilesOut'];

/** How a file came: the journal of the download that brought it. */
export type DownloadStepsOut = Schemas['DownloadStepsOut'];

export type HistoryEntityType = 'track' | 'album' | 'artist';
export type HistoryActorKind = 'user' | 'ai' | 'rule' | 'system';

export interface HistoryEventOut {
  id: number;
  at: ISODateTime;
  category: string;
  kind: string;
  actor_kind: HistoryActorKind;
  actor_name: string | null;
  actor_is_me: boolean;
  via: string | null;
  reason: string | null;
  diff: Record<string, unknown>;
  meta: Record<string, unknown>;
  ref_type: string | null;
  ref_id: number | null;
  merged_from_id: number | null;
  file_id: number | null;
  download_id: number | null;
  can_restore: boolean;
  can_revert_proposal: boolean;
}

export interface EntityHistoryOut {
  entity_type: HistoryEntityType;
  entity_id: number;
  title: string;
  subtitle: string | null;
  cover_url: string | null;
  created_at: ISODateTime;
  files: TrackFileOut[];
  trash_days: number;
  events: HistoryEventOut[];
  has_more: boolean;
  next_before_id: number | null;
}

export type TrackOut = Schemas['TrackOut'];

export type AlbumOut = Schemas['AlbumOut'];

export type AlbumEditionOut = Schemas['AlbumEditionOut'];

export type AlbumEditionTrack = Schemas['AlbumEditionTrackOut'];

export type ArtistPageOut = Schemas['ArtistPageOut'];

/** A place an artist is known in, as that place shows them: a record of a catalog. */
export type ArtistSourceOut = Schemas['ArtistSourceOut'];

/** A release the catalog files under an artist that is a namesake's — said so by someone here, for everyone. */
export type NamesakeOut = Schemas['NamesakeOut'];

// --- library ----------------------------------------------------------------------------------

export type ReleaseType = 'album' | 'single' | 'ep' | 'compilation';

export type LibTrackOut = Schemas['LibTrackOut'];

export type LibAlbumOut = Schemas['LibAlbumOut'];

export type AlbumCreateIn = Schemas['AlbumCreateIn'];

export type AlbumMergeIn = Schemas['AlbumMergeIn'];

export type TrackPatchIn = Schemas['TrackPatchIn'];

/** GET /api/starred: own typed decisions plus Navidrome/import snapshot fallbacks. */
export type StarredOut = Schemas['StarredOut'];

export type FavoriteType = 'track' | 'album' | 'artist';

export type FavoriteTarget = Schemas['FavoriteTarget'];

export type FavoriteSubject = Schemas['FavoriteSubjectOut'];

export type StarOut = Schemas['StarOut'];

export type StarIn = Schemas['StarIn'];

// --- search -----------------------------------------------------------------------------------

/** A line of «Недавнее» of the search: a result that was opened, or a query asked for with Enter. */
export type SearchRecent = Schemas['SearchRecentOut'];

export type SearchRecentIn = Schemas['SearchRecentIn'];

export type SearchHistoryOut = Schemas['SearchHistoryOut'];

export type SearchTrackOut = Schemas['SearchTrackOut'];

export type SearchOut = Schemas['SearchOut'];

export type SearchScope = 'catalog' | 'sources' | 'reuploads';
export type SourceStatus = {
  service: string;
  state: 'searching' | 'ready' | 'empty' | 'error';
};
export type LiveSearchResult = SearchOut | ProviderSearchOut;
export type SearchSnapshot = { sources: SourceStatus[]; data?: LiveSearchResult };
export type ProgressEvent<T> =
  | { type: 'sources'; data: SourceStatus[] }
  | { type: 'source'; data: SourceStatus }
  | { type: 'partial'; data: T }
  | { type: 'done'; data: T }
  | { type: 'error'; data: string };

export type CatalogPlaylist = Schemas['CatalogPlaylist'];

export type CatalogPlaylistOut = Schemas['CatalogPlaylistOut'];

export type SearchTracksOut = Schemas['SearchTracksOut'];

export type ProviderSearchOut = Schemas['ProviderSearchOut'];

// --- downloads --------------------------------------------------------------------------------

export type DownloadStatus =
  | 'queued'
  | 'searching'
  | 'downloading'
  | 'tagging'
  | 'importing'
  | 'done'
  | 'failed'
  | 'needs_review'
  | 'cancelled';

export type DownloadTrackIn = Schemas['DownloadTrackIn'];

export type DownloadIn = Schemas['DownloadIn'];

/** GET /api/listen: what plays for a catalog track before it is downloaded. */
export type ListenOut = Schemas['ListenOut'] & AudioLoudnessFields;

export type DownloadBatchOut = Schemas['DownloadBatchOut'];

/** A line of a download's journal: what happened, and the file it is about. */
export type DownloadStep = Schemas['DownloadStepOut'];

export type DownloadItemOut = Schemas['DownloadItemOut'];

export type RetryIn = Schemas['RetryIn'];

export type ClearOut = Schemas['RemovedOut'];

// --- uploads ----------------------------------------------------------------------------------

/** A picture's size and kind: of one inside a file (`CoverInfoOut`, with the mark of its bytes) or of one the browser
 * measured itself. */
/** A cover as the Hub describes it (`CoverInfoOut`), or a picked image before it is sent: what of it is known. */
export type CoverInfo = Partial<Schemas['CoverInfoOut']>;

export type CoverOption = Schemas['CoverOptionOut'];

export type CoverSearchOut = Schemas['CoverSearchOut'];

export type UploadTags = Schemas['UploadTagsOut'];

export type UploadOut = Schemas['UploadOut'];

/** The library's track an uploaded file is of already. */
export type UploadTwin = Schemas['UploadTwin'];

/** A file to bring into the library. `catalog`: as the song of the catalog it was told to be (`UploadOut.match`) —
 * the fields below are not read then. Else by them: `album` empty (or the track's own name) makes a single. */
export type UploadTrackIn = Schemas['UploadTrackIn'];

/** An album the files of a request go into, as it was chosen among what its files and the catalog say.
 * `release_of`: an upload whose catalog record stands on this release; the cover — the catalog's picture of an
 * upload's record, or the picture inside an uploaded file. */
export type UploadAlbumIn = Schemas['UploadAlbumIn'];

/** The song of the catalog an uploaded file was told to be: `found` — it is that song; `doubt` — a record is like
 * the file but not surely it (`why`), used only when the listener says so; `none` — the catalog has nothing like it. */
export type UploadMatch = Schemas['UploadMatch'];

/** Albums that are one album in pieces («Объединение альбомов»): `target_id` — the one the rest are joined into by
 * default; `dismissed` — someone said they are separate releases. Each album's tracks in order (`track_ids`: their
 * cards are `api.trackCards`). */
export type SplitAlbums = Schemas['SplitAlbumsOut'];

export type UploadCommitIn = Schemas['UploadCommitIn'];

export type UploadCommitOut = Schemas['UploadCommitOut'];

/** A track of «Качество звука»: a weak file a better one is looked for in the place of. `state`: queued, searching,
 * found (a file is kept aside for the listener to say), replaced, none (nothing better: `note` says why), kept. */
export type QualityRow = Schemas['QualityRow'];

/** A track of the library and the file it plays from, as «Найти другой файл» shows it. */
export type FindFileTrackOut = Schemas['FindFileTrackOut'];

export type CandidateCheckOut = Schemas['CandidateCheckOut'];

export type PickOut = Schemas['PickOut'];

export type FileComparisonOut = Schemas['ComparisonOut'];

export type FileAnalyzeOut = Schemas['AnalyzeOut'];

export type AnalyzedCandidateOut = Schemas['AnalyzedCandidateOut'];

/** A place where two files of one recording part — what a censor's cut shows as: `at`…`to` in the first file (the
 * track's own, the upper lane), `other_at`…`other_to` in the second; `quieter` — which of them falls quiet there. */
export type FileGap = Schemas['FileGap'];

export type QualityPeaks = Schemas['PeaksOut'];

export interface TrackPeaksOut {
  peaks: number[];
  length: number | null;
}

export interface CensorHitOut {
  at_ms: number;
  end_ms: number;
  word: string;
  kind: string;
  confidence: number;
}

export type QualityOut = Schemas['QualityOut'];

// --- playlists --------------------------------------------------------------------------------

export interface PlaylistSocialFields {
  is_public?: boolean;
  saved?: boolean;
  owner_id?: number | null;
  owner_name?: string | null;
}

export type PlaylistOut = Schemas['PlaylistOut'] & PlaylistSocialFields;

export type PlaylistOfSongOut = Schemas['PlaylistOfSongOut'] & PlaylistSocialFields;

export type PlaylistOfSongsOut = Schemas['PlaylistOfSongsOut'] & PlaylistSocialFields;

export type PlaylistPageOut = Schemas['PlaylistPageOut'] & PlaylistSocialFields;

// --- the Navidrome library (the PWA in a browser: /api/nd) ------------------------------------

/** A library song or a catalog-only favorite (/nd/liked, without nd_song_id until downloaded). */
/** A track of «Все файлы»: the track as every list shows it (`added_at` — when its file came), and what the page
 * sorts it out by. */
export type FileRowOut = Schemas['FileRowOut'];

export type NdSongOut = Schemas['NdSongOut'];

export type NdAlbumOut = Schemas['NdAlbumOut'];

export type NdArtistOut = Schemas['NdArtistOut'];

/** Everything an artist released, newest first, each release with its tracks. */
export type DiscographyOut = Schemas['DiscographyOut'];

export type NdArtistPageOut = Schemas['NdArtistPageOut'];

export type NdLikedOut = Schemas['NdLikedOut'];

export type LikedArtistOut = Schemas['LikedArtistOut'];

export type NdAlbumList = 'recent' | 'frequent' | 'newest' | 'starred' | 'alphabeticalByName' | 'alphabeticalByArtist' | 'random';

export type PlaylistAddIn = Schemas['PlaylistAddIn'];

// --- imports from music services ------------------------------------------------------------

export type ImportSource = 'yandex' | 'spotify' | 'vk';
/** A transfer's song matched with a library track not surely: the question of «Наведение порядка» («Импорт») a file
 * is picked for (`lib/findFile.ts`). `id`: the transfer's row. */
export interface ImportDoubt {
  id: number;
  source: ImportSource;
  title: string;
  artist: string;
  duration_s?: number | null;
  cover_url?: string | null;
}
export type ImportMethod = 'device' | 'token' | 'profile' | 'password' | 'link' | 'saved';
export type ImportMode = 'economy' | 'full';
export type ImportStatus = 'auth' | 'fetching' | 'preview' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled';
export type ImportCollectionKind = 'likes' | 'playlist' | 'albums' | 'artists' | 'dislikes';

export type ImportIn = Schemas['ImportIn'];

export type IntegrationProvider = Schemas['IntegrationConnectionOut']['provider'];

export type IntegrationConnection = Schemas['IntegrationConnectionOut'];

export type BuiltInIntegration = Schemas['BuiltInIntegrationOut'];

export type IntegrationsOut = Schemas['IntegrationsOut'];

export type IntegrationGrant = Schemas['IntegrationGrantOut'];

/** A sign-in in progress. `device` (Yandex): `user_code` is entered at `verification_url`. `code` (VK): the service
 * sent the user a code, it is typed in the Hub (`hint`: where it went; `wrong`: the last one did not fit). `captcha`
 * (VK): the page at `verification_url` has to be passed, what it answers with is given to the Hub. */
export type ImportAuthOut = Schemas['ImportAuthOut'];

export type ImportStatsOut = Schemas['ImportStatsOut'];

export type ImportCollectionOut = Schemas['ImportCollectionOut'];

export type ImportActivityOut = Schemas['ImportActivityOut'];

/** How the reading of a collection goes (`status` «fetching»). */
export type ImportFetchOut = Schemas['ImportFetchOut'];

export type ImportOut = Schemas['ImportOut'];

export type ImportStartIn = Schemas['ImportStartIn'];

export interface ImportEvent {
  id: number;
  status: string;
}

// --- events (SSE) -------------------------------------------------------------------------------

/** The user's ListenBrainz account (pages/ListenBrainz.tsx). */
export type ListenBrainzOut = Schemas['ListenBrainzOut'];

export type ListenBrainzSentOut = Schemas['ListenBrainzSentOut'];

/** A track's names as they are, what the catalog calls it and who changed it last (`components/TrackEdit.tsx`). */
export type TrackAlbumOut = Schemas['TrackAlbumOut'];

export type TrackAlbumChoice = Schemas['TrackAlbumChoice'];

export type TrackEditOut = Schemas['TrackEditOut'];

/** A recording of a song: a track of its own, and what it is among the others (`components/Versions.tsx`). */
export type VersionOut = Schemas['VersionOut'];

/** The song a track is: every version of it, the preferred one first (one alone: the track is nobody's version). */
export type VersionLabelOut = Schemas['VersionLabelOut'];

export type VersionsOut = Schemas['VersionsOut'];

export type AlternateNameOut = Schemas['AlternateNameOut'];

export type AlbumEditTarget = { album_id: number } | { ref: string };

export type AlbumEditOut = Schemas['AlbumEditOut'];

/** An artist as the Hub knows them: the one name, the other spellings, the projects linked, and who looks like the
 * same artist under another spelling. `rewriting`: the library is being written in the name just now. */
export type ArtistCardOut = Schemas['ArtistCardOut'];

export type ArtistProfileOut = Schemas['ArtistProfileOut'];

/** The photos and the wide pictures an artist may be shown with, and which is chosen (none: as by itself — the
 * photo of the catalog's record the page is of, the wide picture the Hub finds). */
export type ArtistLooksOut = Schemas['ArtistLooksOut'];

export type ArtistLookOption = Schemas['ArtistLookOptionOut'];

/** Another artist, as a page names them: the catalog's record that leads to their page, and a picture. */
export type ArtistBriefOut = Schemas['ArtistBriefOut'];

export type ArtistFindOut = Schemas['ArtistFindOut'];

/** Another artist: one the Hub knows, or a name. */
export type ArtistOtherIn = Schemas['ArtistOtherIn'];

/** A list the user played from lately («Продолжить» of the home): where it leads and how it is drawn. */
export type RecentPlaceOut = Schemas['RecentPlace'];

/** A release of a followed artist («Подписки», pages/Subscriptions.tsx). */
export type ReleaseOut = Schemas['FeedReleaseOut'];

/** An artist the user follows. */
export type FollowOut = Schemas['FollowOut'];

export type ReleasesOut = Schemas['ReleasesOut'];

export interface LibraryEvent {
  kind: 'imported' | 'changed' | 'starred' | 'unstarred' | 'playlist' | 'releases' | 'discoveries';
  playlist_id?: string | null;
  album_id?: number | null;
  track_id?: number | null;
  /** starred / unstarred: songs the Hub (an import, a download queued with ♥) starred or unstarred */
  song_ids?: string[];
}

export interface BatchEvent {
  batch_id: number;
  queued: number;
}

export interface RemotePlaybackState {
  playing: boolean;
  title?: string | null;
  artist?: string | null;
  cover_url?: string | null;
  ref?: string | null;
  position_s: number;
  duration_s: number;
  volume: number;
  updated_at_ms: number;
}

export type RemoteAction = 'toggle' | 'play' | 'pause' | 'next' | 'prev' | 'seek' | 'volume' | 'transfer_here';

export interface JamTrack {
  ref: string;
  title: string;
  artist: string;
  album?: string | null;
  cover_url?: string | null;
  cover_small_url?: string | null;
  duration_s?: number | null;
  nd_song_id?: string | null;
  library_track_id?: number | null;
}

export interface JamAnchor {
  track: JamTrack | null;
  queue: JamTrack[];
  index: number;
  playing: boolean;
  position_ms: number;
  server_time_ms: number;
}

export interface JamParticipant {
  user_id: number;
  username: string;
  device_id: string;
  is_host: boolean;
}

export interface JamRoom {
  code: string;
  host_user_id: number;
  host_device_id: string;
  host_name: string;
  anchor: JamAnchor;
  participants: JamParticipant[];
  server_time_ms: number;
}

export interface JamSummary {
  code: string;
  host_name: string;
  participant_count: number;
  track_title?: string | null;
  track_artist?: string | null;
  cover_url?: string | null;
  playing: boolean;
}

export interface HubEventMap {
  download: DownloadItemOut;
  library: LibraryEvent;
  recording: { ref: string; unavailable: boolean };
  /** the cards of these tracks changed (a file came, a name, a cover…): a list showing them takes them anew
   * (`lib/cards.ts`) — sent to everybody, the cards are the same for all */
  cards: { ids: number[] };
  batch: BatchEvent;
  import: ImportEvent;
  library_marks: Record<string, never>;
  search_history: Record<string, never>;
  genres: Record<string, never>;
  playback_queue: Record<string, never>;
  playback_devices: Record<string, never>;
  playback_state: { device: string; playback: RemotePlaybackState };
  playback_command: { source: string; target: string; action: RemoteAction; value?: number | null };
  jam_sync: { room: JamRoom };
  jam_update: { room: JamRoom | null; code?: string };
  shuffle_mode: { list_key: string; mode: ShuffleMode };
  ping: Record<string, never>;
  /** «Наведение порядка» looked through the library, or somebody answered it: its counts are new */
  tidy: { kind: 'checked' | 'decided' | 'answered' };
  /** the look-through's progress; `{}` when it is over */
  tidy_progress: TidyProgressOut | Record<string, never>;
  /** live GPU audio intelligence tick (`hub/app/tidy/audio_status.py`) */
  audio_intel: { state?: string; artist?: string | null; title?: string | null; note?: string | null; updated_at?: string };
  /** an artist's page was put together anew (`hub/app/artist_pages.py`): a page of theirs open takes it, quietly —
   * `id` the Hub's artist, `refs` their records in the catalogs */
  artist: { id: number; refs: string[] };
  /** Pseudo event: the stream (re)connected after a drop; refetch state. */
  reconnect: Record<string, never>;
}

// --- misc ---------------------------------------------------------------------------------------

export type HealthOut = Schemas['HealthOut'];

// --- listening data -----------------------------------------------------------------

export type PlayKind = 'start' | 'progress' | 'interrupted' | 'error' | 'skip' | 'finish' | 'like' | 'unlike' | 'dislike' | 'undislike';

export interface PlayEventIn {
  target_type?: FavoriteType;
  /** a track: the Hub's id of it, if the Hub knows it */
  track_id?: number | null;
  nd_album_id?: string | null;
  nd_artist_id?: string | null;
  target_data?: Record<string, unknown> | null;
  reverts_event_id?: string | null;
  event_id: string;
  /** ISO 8601, UTC */
  ts: string;
  kind: PlayKind;
  ref?: string | null;
  nd_song_id?: string | null;
  playback_id?: string | null;
  device_id?: string | null;
  queue_entry_id?: number;
  queue_claim?: string;
  listened_ms?: number | null;
  track_metadata?: { title?: string; album?: string | null; artist_credit?: string; artists?: { name: string; ref?: string | null }[] | null; duration_s?: number | null; isrc?: string | null; year?: number | null } | null;
  position_s?: number | null;
  duration_s?: number | null;
  /** where the list was started from: album, playlist, search, liked, queue, other (mix:<id>, wave:<id> later) */
  context?: string | null;
  /** the page the list was started on (`/playlist/12`): «История» names the list by it */
  page?: string | null;
  client: string;
  /** analytics only: one id for every event of a launched list (`wave:<id>` for a wave) */
  launch_id?: string | null;
  /** where the list was launched: `mix_page`, `mix_page_track`, `album`, `search`, `wave`… */
  launch_origin?: LaunchOrigin | null;
}

/** Where in the interface a list or a wave was launched: `^[a-z][a-z0-9_]*$`, ≤ 32. */
export type LaunchOrigin = string;

export type PlayEventsOut = Schemas['PlayEventsOut'];

export type DislikeIn = Schemas['DislikeIn'];

export type DislikeOut = Schemas['DislikeOut'];

// --- «Микс дня» and the taste ----------------------------------------------------------

export type MixMode = 'normal' | 'favorites' | 'discover' | 'popular';

export type MixOut = Schemas['MixOut'];

export type MixSettingsOut = Schemas['MixSettingsOut'];

/** A listen of «История» (`/api/plays/history`). */
export type HistoryItem = Schemas['HistoryItemOut'];

export type HistoryOut = Schemas['HistoryOut'];

/** A list of «Для вас» (`/api/for-you`): `mix`, `weekly` or a kind of the lists of a rule. */
export type ForYouItem = Schemas['ForYouItem'];

/** A change somebody made to a track (`components/TrackEdit.tsx`): each field as it was and as it became. */
export type TrackEditEntry = Schemas['EditOut'];

/** A track whose file was deleted lately and is still kept («Корзина», pages/Trash.tsx). */
export type TrashedOut = Schemas['TrashedOut'];

/** A list of «Для вас» as its page shows it: the tracks, and what is the list's own beside them. */
export type ForYouOut = Schemas['ForYouOut'];

export type MixTodayOut = Schemas['MixTodayOut'];

export type MixSettingsIn = Schemas['MixSettingsIn'];

/** «Карта»: an artist and those Last.fm holds to be near them, nearest first; `match` 0…1 */
export type ArtistMapOut = Schemas['ArtistMapOut'];

export type TasteOnboardingOut = Schemas['TasteOnboardingOut'];

// «Моя волна» (hub/API.md «Моя волна»)

/** What a wave starts from («Волна по треку», артист, или завершившийся список): one of them. */
export type WaveSeedIn = Schemas['WaveSeedIn'] & { tracks?: string[] | null; exclude?: string[] | null; playlist_id?: number | null; title?: string | null };

export type WaveTagFilter = Record<string, 'yes' | 'no'>;

export type WaveStartIn = Omit<Schemas['WaveStartIn'], 'seed'> & { seed?: WaveSeedIn | null; autoplay?: boolean; tag_filter?: WaveTagFilter | null };

export type WaveOrigin = 'home_card' | 'catalog_card' | 'track_menu' | 'artist_menu' | 'player' | 'artist_page' | 'radio'
  | 'search_file' | 'offline_wave' | 'restart' | 'autoplay';

export type WaveNextIn = Schemas['WaveNextIn'] & { tag_filter?: WaveTagFilter | null };

export type WaveTrackOut = Schemas['WaveTrackOut'];

// «Умное перемешивание» (hub/API.md «Умное перемешивание»)

export type SmartStartIn = Schemas['SmartStartIn'];

export type SmartNextIn = Schemas['SmartNextIn'];

/** A recommendation: it goes right after the own song `after` (an id from `SmartOut.own`). */
export type SmartRecOut = Schemas['SmartRecOut'];

export type SmartOut = Schemas['SmartOut'];

export type SmartAddOut = Schemas['SmartAddOut'];

export type WaveOut = Schemas['WaveOut'] & { tag_filter?: WaveTagFilter };

/** A group of «Загрузки» (`GET /api/downloads/overview`): a transfer's downloads, a mix's, the wave's, the better
 * files' — or the user's own («own»). */
export type DownloadGroupOut = Schemas['DownloadGroupOut'];

export type DownloadsOverviewOut = Schemas['DownloadsOverviewOut'];

// --- «Наведение порядка» (hub/app/api/tidy.py) ------------------------------------------------------------------

/** What a proposal may not be asked of its subject twice at a time with (`hub/app/tidy/kinds.py` `section`). */
export type TidyProposalSection = Schemas['TidyProposalOut']['section'];
/** A tab of the page: what the questions are about. */
export type TidyTab = Schemas['TidyProposalOut']['tab'];

export type TidySectionOut = Schemas['TidySectionOut'];

/** How far the look-through going on has got: its step, how much of it is done, what it did by itself so far. */
export type TidyProgressOut = Schemas['TidyProgressOut'];

export type TidyOverviewOut = Schemas['TidyOverviewOut'] & {
  reports_open?: number;
  uploads_pending?: number;
};

export type AudioIntelStatusOut = Schemas['AudioIntelStatusOut'];

export type TidyLevel = Schemas['TidyTrustIn']['levels'][string];

/** «Доверие» of «Наведение порядка». */
export type TidyTrustOut = Schemas['TidyTrustOut'];

/** A look-through and what it did by itself (by kind, still standing). */
export type TidyRunOut = Schemas['TidyRunOut'];

/** What a page draws of a proposal's subject; which of the keys there are depends on the kind. */
/** A clue of a twin case: an alias in the name, recordings that sound the same, an album of one name. */
export type TwinClue = Schemas['TwinClueOut'];

/** An album of a twin case as it is now. */
export type TwinAlbum = Schemas['TwinAlbumOut'];

/** A track of a twin case: its name, artist and the file that plays. */
export type TwinTrack = Schemas['TwinTrackOut'];

/** What joining a twin case does to the library as it is now: each album of the one that goes into the album of
 * that name of the one that stays, each recording of both into one track. */

export type TidyShow = Schemas['TidyShowOut'];

export type TidyProposalOut = Omit<Schemas['TidyProposalOut'], 'show'> & {
  show: Schemas['TidyProposalOut']['show'] & {
    file_uid?: string | null;
    hits?: CensorHitOut[] | null;
  };
};

export type TidyWaitingOut = Schemas['WaitingOut'];

export type TidyAlbumEvidence = Schemas['AlbumEvidenceOut'];

// --- «Резервные копии» (hub/app/api/backup.py) -----------------------------------------------------------------

export type BackupOut = Schemas['BackupOut'];

// --- the Hub's outside requests (admins: «Прокси и запросы», `hub/app/outbound.py`) ---------------------------

export type ProxyOut = Schemas['ProxyOut'];

export type ProxiesOut = Schemas['ProxiesOut'];

export type OutboundSummaryRow = Schemas['OutboundSummaryRow'];

export type OutboundSummaryOut = Schemas['OutboundSummaryOut'];

export type OutboundRequestOut = Schemas['OutboundRequestOut'];

export interface OutboundFilter {
  service?: string;
  outcome?: 'ok' | 'error' | 'limited';
  proxy_id?: number;
  connection_id?: number;
  purpose?: string;
  before?: number;
}

// --- the version and «Что нового» (`hub/app/version.py`) ----------------------------------------------------------

export type HubReleaseOut = Schemas['HubReleaseOut'];

export type AndroidLatestOut = Schemas['AndroidLatestOut'];
export type HubVersionOut = Schemas['HubVersionOut'];

export type AboutOut = Schemas['AboutOut'];

/** What is behind of what the Hub is built of: the libraries and the Hub itself (`app.updates`). */
export type UpdatesOut = Schemas['UpdatesOut'];

/** «Проверка сервисов» (admins, `hub/app/checks`): is each outside service working, and answering as it used to. */
export type CheckState = 'ok' | 'flaky' | 'changed' | 'broken' | 'off' | 'none';
export type ServiceCheckOut = Schemas['ServiceCheckOut'];
export type ServiceStateOut = Schemas['ServiceStateOut'];
export type ServiceChecksOut = Schemas['ServiceChecksOut'];

export type SearchArtistOut = Schemas['SearchArtistOut'];

/** An artist profile hidden from the search by hand («Скрытое»). */
export type HiddenArtistOut = Schemas['HiddenArtistOut'];

/** An artist picked in «Исполнители»: one the Hub has (`id`), or a new name. */
/** An artist picked in a form: the web always knows the name it shows. */
export type ArtistPick = Schemas['ArtistPickIn'] & { name: string };

export type AlbumArtistsOut = Schemas['AlbumArtistsOut'];

export type TrackArtistsOut = Schemas['TrackArtistsOut'];

/** A picture an album or a track has been met with: where (the places of one picture), how large; ★ the main one. */
export type CoverVariantOut = Schemas['CoverVariantOut'];

export type CoversOut = Schemas['CoversOut'];

// --- Reports & Moderation (`hub/app/api/reports.py`) -------------------------------------------------------------

export type ReportReason = 'bad_file' | 'censored' | 'wrong_lyrics' | 'wrong_meta' | 'other';
export type ReportStatus = 'open' | 'resolved' | 'dismissed';

export interface ReportOut {
  id: number;
  track_id: number;
  reason: ReportReason;
  reason_label: string;
  comment: string | null;
  status: ReportStatus;
  reporter_id: number;
  reporter_name: string;
  created_at: ISODateTime;
  resolved_by_name: string | null;
  resolved_at: ISODateTime | null;
  resolution_note: string | null;
  track: NdSongOut | null;
  codec: string | null;
  bitrate_kbps: number | null;
  source: string | null;
}

export interface PendingUploadOut {
  track_id: number;
  uploader_id: number | null;
  uploader_name: string | null;
  created_at: ISODateTime;
  track: NdSongOut;
  codec: string | null;
  bitrate_kbps: number | null;
  size_bytes: number | null;
}

// --- Social Profiles, Compatibility & Community Map (`hub/app/api/social.py`) ------------------------------------

export interface SocialArtistOut {
  id: number;
  name: string;
  photo_url: string | null;
}

export interface UserCardOut {
  id: number;
  username: string;
  role: UserRole;
  is_admin: boolean;
  avatar_url: string | null;
  bio: string | null;
  online: boolean;
  last_seen_at: ISODateTime | null;
  last_seen_label: string;
  public_playlists_count: number;
  liked_count: number;
  plays_count: number;
  match_pct: number | null;
  top_genres: string[];
}

export interface UserStatsSummaryOut {
  plays_count: number;
  hours_listened: number;
  liked_count: number;
  top_artists: SocialArtistOut[];
  top_genres: string[];
}

export interface CompatibilityOut {
  score_pct: number | null;
  verdict: string;
  artist_pct: number;
  vibe_pct: number;
  track_pct: number;
  my_tracks_count: number;
  their_tracks_count: number;
  shared_tracks_count: number;
  shared_artists: SocialArtistOut[];
  my_only_artists?: SocialArtistOut[];
  their_only_artists?: SocialArtistOut[];
  my_only_genres?: string[];
  shared_genres?: string[];
  their_only_genres?: string[];
  shared_tracks: NdSongOut[];
  discover_tracks: NdSongOut[];
}

export interface ProfilePrivacyOut {
  show_stats: boolean;
  show_playlists: boolean;
  show_online: boolean;
}

export interface UserProfileOut {
  id: number;
  username: string;
  role: UserRole;
  is_admin: boolean;
  is_me: boolean;
  avatar_url: string | null;
  banner_url: string | null;
  bio: string | null;
  online: boolean;
  last_seen_at: ISODateTime | null;
  last_seen_label: string;
  created_at: ISODateTime;
  show_stats: boolean;
  show_playlists: boolean;
  privacy: ProfilePrivacyOut | null;
  quotas: QuotaSummaryOut | null;
  stats: UserStatsSummaryOut | null;
  playlists: PlaylistOut[];
  compatibility: CompatibilityOut | null;
}

export interface ProfileUpdateIn {
  bio?: string | null;
  show_stats?: boolean;
  show_playlists?: boolean;
  show_online?: boolean;
}

export interface MapNodeOut {
  id: number;
  username: string;
  role: UserRole;
  avatar_url: string | null;
  online: boolean;
  x: number;
  y: number;
  has_taste: boolean;
  match_with_me: number | null;
  top_genres: string[];
  top_artists: string[];
}

export interface MapEdgeOut {
  source: number;
  target: number;
  match_pct: number;
  shared_artists: string[];
}

export interface MapAnchorOut {
  label: string;
  x: number;
  y: number;
}

export interface CommunityMapOut {
  me_id: number;
  nodes: MapNodeOut[];
  edges: MapEdgeOut[];
  anchors: MapAnchorOut[];
}
