import type { ListenTrack } from '../lib/listenTrack';
import type { RemoteQueueEntry } from '../lib/manualQueue';
import { formats, type Formats } from '../lib/formats';
import { clientExtras } from './clientExtras';
import type { StatsBy, StatsImportOut, StatsOut, StatsPeriod, StatsTrackOut } from '../lib/statsTypes';
import { timeZone } from '../lib/statsTypes';
import { hubFetch } from '../lib/reach';
import type { GenreSourcesData, Tag, TagSelection, TagsData } from '../lib/tags';
import type { TelegramChat, TelegramStatus } from '../lib/telegram';
import type {
  AboutOut,
  UpdatesOut,
  ServiceChecksOut,
  AndroidLatestOut,
  HubVersionOut,
  OutboundFilter,
  OutboundSummaryOut,
  ProxiesOut,
  ProxyOut,
  AdminUserDetailOut,
  ArtistMapOut,
  CatalogArtist,
  AdminUsersOut,
  AlbumCreateIn,
  AlbumEditionOut,
  SearchOut,
  AlbumEditOut,
  AlbumEditTarget,
  AlbumMergeIn,
  AlbumOut,
  ArtistPageOut, ArtistTracksOut,
  Candidate,
  ClearOut,
  DislikeIn,
  DislikeOut,
  DownloadBatchOut,
  ListenBrainzOut,
  ListenBrainzSentOut,
  DownloadIn,
  RecentPlaceOut,
  ReleasesOut,
  DownloadItemOut,
  DownloadsOverviewOut,
  IntegrationConnection,
  IntegrationGrant,
  IntegrationsOut,
  InviteIn,
  InviteOut,
  LibAlbumOut,
  LibTrackOut,
  LikedArtistOut,
  ListenOut,
  LoginIn,
  MeOut,
  MixSettingsIn,
  MixSettingsOut,
  DiscographyOut,
  CatalogPlaylistOut,
  NamesakeOut,
  DownloadStepsOut,
  EntityHistoryOut,
  HistoryEntityType,
  TrackFilesOut,
  HistoryOut,
  ForYouItem,
  ForYouOut,
  MixTodayOut,
  OkOut,
  PlayEventIn,
  PlayEventsOut,
  PlaylistAddIn,
  PlaylistOut,
  PlaylistOfSongOut,
  PlaylistOfSongsOut,
  PlaylistPageOut,
  NdAlbumList,
  NdAlbumOut,
  NdArtistOut,
  NdArtistPageOut,
  NdLikedOut,
  NdSongOut,
  ProviderSearchOut,
  RegisterIn,
  AuthOptionsOut,
  EmailCodeOut,
  EmailRegisterIn,
  RetryIn,
  SearchHistoryOut, ShuffleMode,
  SearchRecentIn,
  SourceStatus,
  SearchTracksOut,
  StarIn,
  StarOut,
  StarredOut,
  TasteOnboardingOut,
  CoverInfo,
  FileRowOut,
  VersionLabelOut,
  VersionOut,
  VersionsOut,
  ArtistCardOut,
  ArtistProfileOut,
  AudioIntelStatusOut,
  ArtistLooksOut,
  ArtistOtherIn,
  ArtistFindOut,
  PickOut,
  FileAnalyzeOut,
  FileComparisonOut,
  QualityPeaks,
  TrackPeaksOut,
  QualityOut,
  FindFileTrackOut,
  SplitAlbums,
  BackupOut,
  TidyLevel,
  TidyOverviewOut,
  TidyAlbumEvidence,
  TidyProposalOut,
  TidyWaitingOut,
  TidyTab,
  TidyRunOut,
  TidyTrustOut,
  TrackAlbumChoice,
  TrackAlbumOut,
  TrackEditEntry,
  CoverSearchOut,
  TrackEditOut,
  TrashedOut,
  TrackPatchIn,
  UploadCommitIn,
  UploadCommitOut,
  UploadOut,
  SmartAddOut,
  SmartNextIn,
  SmartOut,
  SmartStartIn,
  WaveNextIn,
  WaveOut,
  WaveStartIn,
  HiddenArtistOut,
  AlbumArtistsOut,
  ArtistPick,
  TrackArtistsOut,
  CoversOut,
  Answer,
} from './types';

import {
  accountHeaders,
  cachedGet,
  catalogPage,
  errorFromResponse,
  invalidateAlbumPages,
  invalidateCache,
  onUnauthorized,
  progressRequest,
  request,
  requestSignal,
  searchLive,
  searchTracksCacheKey,
  uploadWithProgress,
  withQuery,
} from './http';

export {
  ApiError,
  UNAUTHORIZED_EVENT,
  apiSessionSignal,
  currentApiAccount,
  errorMessage,
  invalidateCache,
  isAbort,
  peekCache,
  request,
  searchCacheKey,
  searchTracksCacheKey,
  setApiAccount,
  withQuery,
} from './http';

const enc = encodeURIComponent;

// --- typed endpoints ------------------------------------------------------------------------------

/** what can be done to a proposal of «Наведение порядка» (`review`: any decision taken back, the proposal open again) */
export type TidyDecision = 'accept' | 'duplicate' | 'reject' | 'reopen' | 'revert' | 'review' | 'project';

export const api = {
  manualQueue: (signal?: AbortSignal) => request<RemoteQueueEntry[]>('GET', '/api/playback/queue', { signal }),
  appendManualQueue: (tracks: readonly ListenTrack[], expected_user_id: number, request_id: string, finished: number[] = [], front = false, signal?: AbortSignal) =>
    request<Answer<'/api/playback/queue', 'post'>>('POST', '/api/playback/queue', { json: { tracks, expected_user_id, request_id, finished, ...(front ? { front: true } : {}) }, signal }),
  removeManualQueue: (ids: number[], source_keys: string[], expected_user_id: number, signal?: AbortSignal) =>
    request<Answer<'/api/playback/queue/remove', 'post'>>('POST', '/api/playback/queue/remove', { json: { ids, source_keys, expected_user_id }, signal }),
  moveManualQueue: (id: number, before_id: number | null) => request<OkOut>('POST', `/api/playback/queue/${id}/move`, { json: { before_id } }),
  claimManual: (id: number, token: string, signal?: AbortSignal) => request<OkOut>('POST', `/api/playback/queue/${id}/claim`, { json: { token }, signal }),
  releaseManual: (id: number, token: string) => request<OkOut>('POST', `/api/playback/queue/${id}/release`, { json: { token } }),
  confirmManual: (id: number, token: string) => request<OkOut>('POST', `/api/playback/queue/${id}/played`, { json: { token } }),
  shuffleModes: (signal?: AbortSignal) => request<Record<string, ShuffleMode>>('GET', '/api/playback/shuffle-modes', { signal }),
  setShuffleMode: (list_key: string, mode: ShuffleMode, signal?: AbortSignal) => request<{ list_key: string; mode: ShuffleMode }>('PUT', '/api/playback/shuffle-modes', { json: { list_key, mode }, signal }),
  // auth
  login: (body: LoginIn) => request<MeOut>('POST', '/api/auth/login', { json: body }),
  logout: () => request<OkOut>('POST', '/api/auth/logout'),
  me: (signal?: AbortSignal) => request<MeOut>('GET', '/api/auth/me', { signal }),
  register: (body: RegisterIn) => request<MeOut>('POST', '/api/auth/register', { json: body }),
  authOptions: (signal?: AbortSignal) => request<AuthOptionsOut>('GET', '/api/auth/options', { signal }),
  emailCode: (body: { email: string }) => request<EmailCodeOut>('POST', '/api/auth/email/code', { json: body }),
  emailRegister: (body: EmailRegisterIn) => request<MeOut>('POST', '/api/auth/email/register', { json: body }),

  // admin
  adminUsers: (signal?: AbortSignal) => request<AdminUsersOut>('GET', '/api/admin/users', { signal }),
  adminUser: (id: number, signal?: AbortSignal) => request<AdminUserDetailOut>('GET', `/api/admin/users/${id}`, { signal }),
  invites: (signal?: AbortSignal) => request<InviteOut[]>('GET', '/api/admin/invites', { signal }),
  createInvite: (body: InviteIn) => request<InviteOut>('POST', '/api/admin/invites', { json: body }),
  deleteInvite: (id: number) => request<OkOut>('DELETE', `/api/admin/invites/${id}`),

  // search / catalog
  searchLive,
  spotifyPlaylist: (id: string, signal?: AbortSignal) => cachedGet<CatalogPlaylistOut>(`/api/search/spotify/playlist/${enc(id)}`, signal),
  searchHistory: (signal?: AbortSignal) => request<SearchHistoryOut>('GET', '/api/search/history', { signal }),
  rememberSearch: (item: SearchRecentIn) => request<OkOut>('POST', '/api/search/history', { json: item }),
  forgetSearch: (key: string) => request<OkOut>('DELETE', withQuery('/api/search/history', { key })),
  clearSearchHistory: () => request<OkOut>('DELETE', '/api/search/history'),
  // more tracks of the same search, from `offset` (`SearchOut.tracks_next`, then `next_offset`)
  /** the search of «Библиотека»: the artists the listener follows and the tracks of their playlists and «Любимое» */
  searchMine: (q: string, signal?: AbortSignal) => request<Answer<'/api/search/mine', 'get'>>('GET', withQuery('/api/search/mine', { q }), { signal }),
  searchTracks: (q: string, offset: number, signal?: AbortSignal) =>
    cachedGet<SearchTracksOut>(withQuery('/api/search/tracks', { q: q.trim(), offset }), signal, false, searchTracksCacheKey(q, offset)),
  /** `group`: only the regular sources, or only re-uploads by small channels (slower). */
  searchProviders: (q: string, signal?: AbortSignal, group?: 'sources' | 'reuploads') =>
    cachedGet<ProviderSearchOut>(withQuery('/api/search/providers', { q, group }), signal),
  /** The same, told as it goes: each service's state as it answers (`onSources`), the files found so far (`onPartial`). */
  searchProvidersLive: (q: string, group: 'sources' | 'reuploads', signal: AbortSignal,
    onSources: (sources: SourceStatus[]) => void, onPartial: (found: ProviderSearchOut) => void) =>
    progressRequest<ProviderSearchOut>(withQuery('/api/search/providers', { q, group }), signal, {
      onSources, onPartial, unavailable: 'Поиск файлов недоступен', interrupted: 'Поиск файлов прервался',
    }),
  searchCovers: (q: string, album: boolean, signal?: AbortSignal) =>
    request<CoverSearchOut>('GET', withQuery('/api/search/covers', { q, album }), { signal }),
  coverImage: async (key: string, signal?: AbortSignal): Promise<{ file: File; info: CoverInfo }> => {
    const lifetime = requestSignal(signal);
    const path = `/api/search/covers/${enc(key)}`;
    const res = await hubFetch(path, { credentials: 'include', signal: lifetime, headers: accountHeaders('image/*') });
    lifetime.throwIfAborted();
    if (!res.ok) {
      const error = await errorFromResponse(res, lifetime);
      if (res.status === 401) onUnauthorized(path);
      throw error;
    }
    const image = await res.blob();
    lifetime.throwIfAborted();
    return {
      file: new File([image], 'cover', { type: image.type }),
      info: { w: Number(res.headers.get('X-Cover-Width')), h: Number(res.headers.get('X-Cover-Height')),
        format: res.headers.get('X-Cover-Format'), size: image.size },
    };
  },
  artist: (ref: string, signal?: AbortSignal, fresh = false, onSources?: (sources: SourceStatus[]) => void) =>
    catalogPage<ArtistPageOut>(`/api/catalog/artist/${enc(ref)}`, 'Не удалось загрузить исполнителя', signal, fresh, onSources),
  album: (ref: string, signal?: AbortSignal, fresh = false, onSources?: (sources: SourceStatus[]) => void) =>
    catalogPage<AlbumOut>(`/api/catalog/album/${enc(ref)}`, 'Не удалось загрузить альбом', signal, fresh, onSources),
  albumArtwork: (ref: string, signal?: AbortSignal) =>
    cachedGet<{ url: string | null; name: string | null }>(`/api/catalog/album/${enc(ref)}/artwork`, signal),
  albumEditions: (ref: string, signal?: AbortSignal, compareWith?: number) =>
    request<AlbumEditionOut[]>('GET', withQuery(`/api/catalog/album/${enc(ref)}/editions`, { compare_with: compareWith }), { signal }),
  addAlbumEdition: async (ref: string, sourceRef: string) => {
    const result = await request<Answer<'/api/catalog/album/{ref}/editions', 'post'>>('POST', `/api/catalog/album/${enc(ref)}/editions`, { json: { source_ref: sourceRef } });
    invalidateAlbumPages();
    return result;
  },
  searchAlbums: (q: string, signal?: AbortSignal) =>
    request<SearchOut>('GET', withQuery('/api/search', { q }), { signal }),
  searchLibraryAlbums: (q: string, signal?: AbortSignal) =>
    request<LibAlbumOut[]>('GET', withQuery('/api/library/albums', { q }), { signal }),

  // listening before download: picks the file (may take seconds), `stream_url` plays it
  /** `ahead`: the queue plays the track soon — the Hub opens its file and copies it to its disk now: 'whole' for
   * the track that plays next, 'head' (its start only) for the ones after it. */
  listen: (ref: string, signal?: AbortSignal, ahead?: 'whole' | 'head', background?: boolean) =>
    request<ListenOut>('GET', withQuery('/api/listen', ahead ? { ref, ahead, ...formats() } : { ref }), {
      signal,
      background: background ?? Boolean(ahead),
    }),
  // the catalog tracks on screen, top first: the Hub picks their files in the background (replaces the last list)
  /** these artists' pages are likely opened soon (of what plays now and next): the Hub puts them together beforehand */
  warmArtists: (refs: string[]) => request<void>('POST', '/api/catalog/artists/warm', { json: { refs } }),
  listenPrefetch: (refs: string[]) => request<Answer<'/api/listen/prefetch', 'post'>>('POST', '/api/listen/prefetch', { json: { refs } }),

  // downloads
  download: (body: DownloadIn, signal?: AbortSignal) => request<DownloadBatchOut>('POST', '/api/downloads', { json: body, signal }),
  /** The user's downloads, the newest first; `asked`: only the ones somebody asked for (what «Загрузки» shows —
   * not a transfer's thousands). */
  downloads: (status?: string, limit = 100, signal?: AbortSignal, asked = false) =>
    request<DownloadItemOut[]>('GET', withQuery('/api/downloads', { status, limit, quiet: asked ? false : undefined }), { signal }),
  /** One group of the overview (`own`, `import:<id>`, `mix`…), by pages: `before` — older than this id. */
  downloadGroup: (group: string, status: string, limit: number, before?: number, signal?: AbortSignal) =>
    request<DownloadItemOut[]>('GET', withQuery('/api/downloads', { group, status, limit, before }), { signal }),
  downloadsOverview: (signal?: AbortSignal) => request<DownloadsOverviewOut>('GET', '/api/downloads/overview', { signal }),
  retryDownloadGroup: (group: string) => request<Answer<'/api/downloads/retry-group', 'post'>>('POST', '/api/downloads/retry-group', { json: { group } }),
  downloadItem: (id: number, signal?: AbortSignal) =>
    request<DownloadItemOut>('GET', `/api/downloads/${id}`, { signal }),
  checkDownloadLink: (id: number, url: string) =>
    request<Candidate>('POST', `/api/downloads/items/${id}/check-link`, { json: { url } }),
  preparedDownloadFiles: (id: number, ref?: string, signal?: AbortSignal) =>
    request<string[]>('GET', withQuery(`/api/downloads/items/${id}/prepared`, { ref }), { signal }),
  prepareDownloadFile: (id: number, ref: string) =>
    request<string>('POST', `/api/downloads/items/${id}/prepare`, { json: { candidate_ref: ref } }),
  retry: (id: number, body: RetryIn = {}) =>
    request<DownloadItemOut>('POST', `/api/downloads/items/${id}/retry`, { json: body }),
  cancel: (id: number) => request<DownloadItemOut>('POST', `/api/downloads/items/${id}/cancel`),
  clearDownloads: () => request<ClearOut>('POST', '/api/downloads/clear'),
  removeDownloads: (ids: number[]) => request<Answer<'/api/downloads/remove', 'post'>>('POST', '/api/downloads/remove', { json: { ids } }),
  retryDownloads: (ids: number[]) => request<Answer<'/api/downloads/retry', 'post'>>('POST', '/api/downloads/retry', { json: { ids } }),

  // library
  createAlbum: (body: AlbumCreateIn) => request<LibAlbumOut>('POST', '/api/library/albums', { json: body }),
  albumEdit: (target: AlbumEditTarget, signal?: AbortSignal) =>
    request<AlbumEditOut>('GET', withQuery('/api/library/album-edit', target), { signal }),
  renameAlbum: (target: AlbumEditTarget, title: string, album_artist: string) =>
    request<AlbumEditOut>('PATCH', withQuery('/api/library/album-edit', target), { json: { title, album_artist } }),
  addAlbumName: (target: AlbumEditTarget, name: string) =>
    request<AlbumEditOut>('POST', withQuery('/api/library/album-edit/names', target), { json: { name } }),
  dropAlbumName: (target: AlbumEditTarget, id: number) =>
    request<AlbumEditOut>('DELETE', withQuery(`/api/library/album-edit/names/${id}`, target)),
  /** One of the names of an album of one's own, put right. */
  editAlbumName: (target: AlbumEditTarget, id: number, name: string) =>
    request<AlbumEditOut>('PATCH', withQuery(`/api/library/album-edit/names/${id}`, target), { json: { name } }),
  /** «Исполнители» of an album of one's own. */
  albumArtists: (id: number, signal?: AbortSignal) => request<AlbumArtistsOut>('GET', `/api/library/albums/${id}/artists`, { signal }),
  setAlbumArtists: (id: number, artists: ArtistPick[], tracks: boolean) =>
    request<AlbumArtistsOut>('PUT', `/api/library/albums/${id}/artists`, { json: { artists, tracks } }),
  /** «Исполнители» of a track of one's own: its artists and its guests. */
  trackArtists: (id: number, signal?: AbortSignal) => request<TrackArtistsOut>('GET', `/api/library/tracks/${id}/artists`, { signal }),
  setTrackArtists: (id: number, artists: ArtistPick[], feat: ArtistPick[]) =>
    request<TrackArtistsOut>('PUT', `/api/library/tracks/${id}/artists`, { json: { artists, feat } }),
  /** `source`: uploaded, or found by the search — where the variant came from */
  setAlbumCover: (id: number, file: File, source: 'upload' | 'search' = 'upload') => {
    const form = new FormData();
    form.append('file', file);
    form.append('source', source);
    return request<LibAlbumOut>('PUT', `/api/library/albums/${id}/cover`, { form });
  },
  setCatalogAlbumCover: (ref: string, file: File, source: 'upload' | 'search' = 'upload') => {
    const form = new FormData();
    form.append('file', file);
    form.append('source', source);
    return request<LibAlbumOut>('PUT', `/api/catalog/album/${enc(ref)}/cover`, { form });
  },
  mergeAlbums: async (body: AlbumMergeIn) => {
    const result = await request<LibAlbumOut>('POST', '/api/library/albums/merge', { json: body });
    invalidateAlbumPages();
    return result;
  },
  /** «Все файлы»: every track with a file that one looks after, the newest file first. */
  libFiles: (signal?: AbortSignal) => request<FileRowOut[]>('GET', '/api/library/files', { signal }),
  /** The tracks that are one recording twice, told by the sound: groups of `library_track_id`s. */
  fileDoubles: (signal?: AbortSignal) => request<number[][]>('GET', '/api/library/files/doubles', { signal }),
  /** Albums that are one album in pieces (the same name, artists that differ by a guest). */
  /** «Резервные копии» (admins): Google Drive, the last copy, the copies kept. */
  backup: (signal?: AbortSignal) => request<BackupOut>('GET', '/api/backup', { signal }),
  version: (signal?: AbortSignal) => request<HubVersionOut>('GET', '/api/version', { signal }),
  androidLatest: (signal?: AbortSignal) => request<AndroidLatestOut>('GET', '/api/android/latest', { signal }),
  about: (signal?: AbortSignal) => request<AboutOut>('GET', '/api/admin/about', { signal }),
  /** What the Hub is built of that is behind (the worker asks PyPI and GitHub once a day). */
  updates: (signal?: AbortSignal) => request<UpdatesOut>('GET', '/api/admin/updates', { signal }),
  checkUpdates: () => request<UpdatesOut>('POST', '/api/admin/updates/check'),
  /** «Проверка сервисов»: each outside service's checks (`hub/app/checks`). */
  serviceChecks: (signal?: AbortSignal) => request<ServiceChecksOut>('GET', '/api/admin/checks', { signal }),
  runServiceChecks: () => request<ServiceChecksOut>('POST', '/api/admin/checks/run'),
  proxies: (signal?: AbortSignal) => request<ProxiesOut>('GET', '/api/admin/proxies', { signal }),
  addProxy: async (url: string, name: string | null) => {
    const res = await request<ProxyOut>('POST', '/api/admin/proxies', { json: { url, name } });
    invalidateCache('/api/search');
    return res;
  },
  changeProxy: async (id: number, url: string, name: string | null) => {
    const res = await request<ProxyOut>('PATCH', `/api/admin/proxies/${id}`, { json: { url, name } });
    invalidateCache('/api/search');
    return res;
  },
  dropProxy: async (id: number) => {
    await request<void>('DELETE', `/api/admin/proxies/${id}`);
    invalidateCache('/api/search');
  },
  checkProxy: (id: number) => request<ProxyOut>('POST', `/api/admin/proxies/${id}/check`),
  serviceProxy: async (service: string, proxyId: number | null) => {
    await request<void>('PUT', `/api/admin/proxies/services/${enc(service)}`, { json: { proxy_id: proxyId } });
    invalidateCache('/api/search');
    invalidateCache('/api/catalog');
  },
  accountProxy: async (connectionId: number, proxyId: number | null) => {
    await request<void>('PUT', `/api/admin/proxies/accounts/${connectionId}`, { json: { proxy_id: proxyId } });
    invalidateCache('/api/search');
    invalidateCache('/api/catalog');
  },
  outboundSummary: (hours: number, signal?: AbortSignal) => request<OutboundSummaryOut>('GET', withQuery('/api/admin/outbound/summary', { hours }), { signal }),
  outboundRequests: (f: OutboundFilter, signal?: AbortSignal) => request<Answer<'/api/admin/outbound/requests', 'get'>>('GET', withQuery('/api/admin/outbound/requests', { ...f, limit: 100 }), { signal }),
  backupConnect: () => request<Answer<'/api/backup/connect', 'post'>>('POST', '/api/backup/connect'),
  backupPoll: () => request<Answer<'/api/backup/connect/poll', 'post'>>('POST', '/api/backup/connect/poll'),
  backupDisconnect: () => request<BackupOut>('DELETE', '/api/backup/connect'),
  backupRun: () => request<BackupOut>('POST', '/api/backup/run'),
  /** «Наведение порядка»: the sections and what waits in each, the last look-through, the AI's month. */
  tidy: (signal?: AbortSignal) => request<TidyOverviewOut>('GET', '/api/tidy', { signal }),
  tidyAudioStatus: (signal?: AbortSignal) => request<AudioIntelStatusOut>('GET', '/api/tidy/audio-status', { signal }),
  /** what waits for an answer: in the section, or in all of them (`null`: «Вопросы») */
  tidyProposals: (at: { tab: TidyTab | null; fix: string | null }, page: { offset?: number; limit: number; focus: number | null }, signal?: AbortSignal) =>
    request<TidyProposalOut[]>('GET', withQuery('/api/tidy/proposals', { tab: at.tab ?? undefined, fix: at.fix ?? undefined, ...page, focus: page.focus ?? undefined }), { signal }),
  /** «Доверие»: by area, done by itself / asked about / not looked for */
  tidyTrust: (signal?: AbortSignal) => request<TidyTrustOut>('GET', '/api/tidy/trust', { signal }),
  tidySetTrust: (body: { levels: Record<string, TidyLevel> }) =>
    request<TidyTrustOut>('PUT', '/api/tidy/trust', { json: body }),
  /** the latest look-throughs and what each did by itself */
  tidyRuns: (signal?: AbortSignal) => request<TidyRunOut[]>('GET', '/api/tidy/runs', { signal }),
  tidyRevertRun: (id: number) => request<Answer<'/api/tidy/runs/{run_id}/revert', 'post'>>('POST', `/api/tidy/runs/${id}/revert`),
  listenStorage: (signal?: AbortSignal) =>
    request<Answer<'/api/listen/storage', 'get'>>('GET', '/api/listen/storage', { signal }),
  tidyMarks: (signal?: AbortSignal) => request<TidyProposalOut[]>('GET', '/api/tidy/marks', { signal }),
  tidyWaiting: (q: string, signal?: AbortSignal) => request<TidyWaitingOut[]>('GET', withQuery('/api/tidy/waiting', { q: q || undefined }), { signal }),
  tidyAlbumEvidence: (q: string, signal?: AbortSignal) =>
    request<TidyAlbumEvidence[]>('GET', withQuery('/api/tidy/album-evidence', { q }), { signal }),
  tidyJournal: (before?: number, signal?: AbortSignal, applied?: boolean) =>
    request<TidyProposalOut[]>('GET', withQuery('/api/tidy/journal', { before, applied: applied ? 'true' : undefined }), { signal }),
  /** accept / reject / reopen (a rejection taken back) / revert (what an accepted one did, taken back) */
  /** `skip`: the steps of a case the listener left out (accepting a twin case): «artist», «album:<id>», «track:<id>» */
  tidyDecide: async (id: number, what: TidyDecision, skip?: string[]) => {
    const result = await request<TidyProposalOut>('POST', `/api/tidy/proposals/${id}/${what}`, skip ? { json: { skip } } : {});
    if (result.kind === 'album_edition') invalidateAlbumPages();
    return result;
  },
  tidyAcceptSure: (tab: TidyTab, fix: string | null) =>
    request<Answer<'/api/tidy/accept-sure', 'post'>>('POST', '/api/tidy/accept-sure', { json: { tab, fix } }),
  tidyScan: () => request<TidyOverviewOut>('POST', '/api/tidy/scan'),
  splitAlbums: (signal?: AbortSignal) => request<SplitAlbums[]>('GET', '/api/library/albums/split', { signal }),
  /** «Это разные альбомы» / and back: the group is (not) offered for joining. */
  splitDismiss: (album_ids: number[]) => request<Answer<'/api/library/albums/split/dismiss', 'post'>>('POST', '/api/library/albums/split/dismiss', { json: { album_ids } }),
  splitRestore: (album_ids: number[]) => request<Answer<'/api/library/albums/split/restore', 'post'>>('POST', '/api/library/albums/split/restore', { json: { album_ids } }),
  patchTrack: (id: number, body: TrackPatchIn) =>
    request<LibTrackOut>('PATCH', `/api/library/tracks/${id}`, { json: body }),
  trackAlbum: (id: number, signal?: AbortSignal) =>
    request<TrackAlbumOut>('GET', `/api/library/tracks/${id}/album`, { signal }),
  trackAlbumSuggestions: (id: number, q: string, signal?: AbortSignal) =>
    request<TrackAlbumChoice[]>('GET', withQuery(`/api/library/tracks/${id}/album-suggestions`, { q: q || undefined }), { signal }),
  setTrackAlbum: async (id: number, body: { album_id: number | null; release_id?: number }) => {
    const result = await request<TrackAlbumOut>('PUT', `/api/library/tracks/${id}/album`, { json: body });
    invalidateCache('/api/library/');
    invalidateCache('/api/nd/');
    invalidateCache('/api/playlists');
    invalidateAlbumPages();
    return result;
  },
  deleteTrack: (id: number) => request<OkOut>('DELETE', `/api/library/tracks/${id}`),
  /** The files of several tracks, deleted together (`dry`: only counted). `kept`: left alone — somebody else keeps
   * them; `others`, `mine`: of the deleted, the ones other listeners kept and the ones in one's own lists. */
  deleteTracks: (track_ids: number[], dry = false) =>
    request<Answer<'/api/library/tracks/delete', 'post'>>('POST', '/api/library/tracks/delete', { json: { track_ids, dry } }),
  /** What was changed of the track, the latest first. */
  trackEdits: (id: number) => request<TrackEditEntry[]>('GET', `/api/library/tracks/${id}/edits`),
  /** «Корзина»: the tracks deleted lately, and bringing one back. */
  trash: (signal?: AbortSignal) => request<TrashedOut[]>('GET', '/api/library/trash', { signal }),
  trashRestore: (id: number) => request<Answer<'/api/library/trash/{trashed_id}/restore', 'post'>>('POST', `/api/library/trash/${id}/restore`),
  /** May the file be deleted (nobody else keeps the track), and which of the asker's playlists keep it. */
  trackKeeping: (id: number) =>
    request<Answer<'/api/library/tracks/{track_id}/keeping', 'get'>>('GET', `/api/library/tracks/${id}/keeping`),
  /** A track's names and cover as they are, for the window that puts them right; a catalog song the Hub has not
   * met becomes a track by this. */
  trackEdit: (q: { track_id?: number; ref?: string; nd_song_id?: string }, signal?: AbortSignal) =>
    request<TrackEditOut>('GET', withQuery('/api/library/track-edit', q), { signal }),
  /** A song and its versions (the Hub's `app/library/versions.py`). */
  versions: (q: { track_id?: number; ref?: string; nd_song_id?: string }, signal?: AbortSignal) => request<VersionsOut>('GET', withQuery('/api/library/versions', q), { signal }),
  versionLabels: (signal?: AbortSignal) => request<VersionLabelOut[]>('GET', '/api/library/version-labels', { signal }),
  versionsFind: (id: number, q: string, signal?: AbortSignal) => request<VersionOut[]>('GET', withQuery(`/api/library/tracks/${id}/versions/find`, { q }), { signal }),
  /** `other`: a track of the Hub's, or a song of the catalog by its ref (it becomes a track, without a file) */
  versionAdd: (id: number, other: { track_id?: number; ref?: string }) => request<VersionsOut>('POST', `/api/library/tracks/${id}/versions`, { json: other }),
  versionPatch: (id: number, body: { label?: string; preferred?: boolean }) => request<VersionsOut>('PATCH', `/api/library/tracks/${id}/version`, { json: body }),
  versionDrop: (id: number, of?: number) => request<VersionsOut>('DELETE', withQuery(`/api/library/tracks/${id}/version`, { of })),
  addTrackName: (id: number, name: string) => request<TrackEditOut>('POST', `/api/library/tracks/${id}/names`, { json: { name } }),
  dropTrackName: (id: number, nameId: number) => request<TrackEditOut>('DELETE', `/api/library/tracks/${id}/names/${nameId}`),
  /** An artist's name, spellings and projects (the Hub's `app/library/artists.py`): by the catalog's own or by a name. */
  artistOf: (q: { name?: string; ref?: string }, signal?: AbortSignal) => request<ArtistCardOut | null>('GET', withQuery('/api/artists/of', q), { signal }),
  artistProfiles: (id: number, signal?: AbortSignal) => request<ArtistProfileOut[]>('GET', `/api/artists/${id}/profiles`, { signal }),
  artistDetachProfile: async (id: number, ref: string) => {
    const card = await request<ArtistCardOut>('DELETE', `/api/artists/${id}/profiles/${enc(ref)}`);
    invalidateCache('/api/catalog/artist/');
    invalidateCache('/api/search');
    return card;
  },
  artistFind: (q: string, signal?: AbortSignal) => request<ArtistFindOut[]>('GET', withQuery('/api/artists/find', { q }), { signal }),
  artistAddName: (id: number, name: string) => request<ArtistCardOut>('POST', `/api/artists/${id}/names`, { json: { name } }),
  artistDropName: (id: number, nameId: number) => request<ArtistCardOut>('DELETE', `/api/artists/${id}/names/${nameId}`),
  artistMain: (id: number, nameId: number) => request<ArtistCardOut>('POST', `/api/artists/${id}/main`, { json: { name_id: nameId } }),
  artistMerge: (id: number, other: ArtistOtherIn) => request<ArtistCardOut>('POST', `/api/artists/${id}/merge`, { json: other }),
  artistAddProject: (id: number, other: ArtistOtherIn) => request<ArtistCardOut>('POST', `/api/artists/${id}/projects`, { json: other }),
  artistDropProject: (id: number, otherId: number) => request<ArtistCardOut>('DELETE', `/api/artists/${id}/projects/${otherId}`),
  artistApart: (id: number, other: ArtistOtherIn) => request<ArtistCardOut>('POST', `/api/artists/${id}/apart`, { json: other }),
  /** How an artist is shown — the round photo, the wide picture over the page — and what it may be changed to. */
  artistLooks: (id: number, signal?: AbortSignal) => request<ArtistLooksOut>('GET', `/api/artists/${id}/looks`, { signal }),
  artistPhoto: (id: number, choice: string | null) => request<ArtistLooksOut>('PUT', `/api/artists/${id}/photo`, { json: { choice } }),
  artistBanner: (id: number, choice: string | null) => request<ArtistLooksOut>('PUT', `/api/artists/${id}/banner`, { json: { choice } }),
  artistPhotoUpload: (id: number, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<ArtistLooksOut>('POST', `/api/artists/${id}/photo`, { form });
  },
  artistBannerUpload: (id: number, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<ArtistLooksOut>('POST', `/api/artists/${id}/banner`, { form });
  },
  setTrackCover: (id: number, file: File, source: 'upload' | 'search' = 'upload') => {
    const form = new FormData();
    form.append('file', file);
    form.append('source', source);
    return request<TrackEditOut>('PUT', `/api/library/tracks/${id}/cover`, { form });
  },
  dropTrackCover: (id: number) => request<TrackEditOut>('DELETE', `/api/library/tracks/${id}/cover`),
  /** The pictures of an album or a track (looked for in its catalogs' releases now), the main one (★) first. */
  coverVariants: (of: { album_id?: number; track_id?: number }, signal?: AbortSignal) =>
    request<CoversOut>('GET', withQuery('/api/library/covers', of), { signal }),
  coverMain: (id: number) => request<CoversOut>('POST', `/api/library/covers/${id}/main`),
  /** «Как у альбома»: the track shows its album's picture again. */
  coverFollowAlbum: (trackId: number) => request<CoversOut>('POST', withQuery('/api/library/covers/follow', { track_id: trackId })),
  coverDrop: (id: number) => request<CoversOut>('DELETE', `/api/library/covers/${id}`),
  star: (body: StarIn, signal?: AbortSignal) => request<StarOut>('POST', '/api/star', { json: body, signal }),
  starred: (signal?: AbortSignal) => request<StarredOut>('GET', '/api/starred', { signal }),

  // listening data for mixes: player events, «Не нравится»
  playEvents: (events: PlayEventIn[], expectedUserId?: number) => request<PlayEventsOut>('POST', '/api/plays/events', { json: { events, expected_user_id: expectedUserId } }),
  dislikes: (signal?: AbortSignal) => request<DislikeOut[]>('GET', '/api/dislikes', { signal }),
  dislike: (body: DislikeIn) => request<DislikeOut>('POST', '/api/dislikes', { json: body }),
  undislike: (q: { track_id?: number | null; ref?: string | null; nd_song_id?: string | null; artist_ref?: string | null }) =>
    request<Answer<'/api/dislikes', 'delete'>>('DELETE', withQuery('/api/dislikes', q)),

  // «Микс дня» and the taste onboarding
  /** «История»: the listens, the newest first; and taking one out. */
  playsHistory: (q: { offset?: number; limit?: number; show?: string; q?: string }, signal?: AbortSignal) =>
    request<HistoryOut>('GET', withQuery('/api/plays/history', q), { signal }),
  forgetListen: (uid: string) => request<OkOut>('DELETE', withQuery('/api/plays/history', { uid })),
  /** The lists the user last played from («Продолжить» of the home). */
  recentPlaces: (signal?: AbortSignal) => request<RecentPlaceOut[]>('GET', '/api/plays/places', { signal }),
  /** Artist profiles hidden from the search by hand («Скрытое»). */
  hiddenArtists: (signal?: AbortSignal) => request<HiddenArtistOut[]>('GET', '/api/catalog/hidden-artists', { signal }),
  /** «Скрыть из поиска»: for everyone on the server; «Показать скрытые» still shows it. */
  hideArtist: async (artist: { ref: string; name: string; picture_url?: string | null }) => {
    await request<void>('POST', '/api/catalog/hidden-artists', { json: { ref: artist.ref, name: artist.name, picture_url: artist.picture_url ?? null } });
    invalidateCache('/api/search');
  },
  showArtist: async (ref: string) => {
    await request<void>('DELETE', `/api/catalog/hidden-artists/${enc(ref)}`);
    invalidateCache('/api/search');
  },
  /** Releases said to be a namesake's, of every artist («Скрытое»). */
  namesakes: (signal?: AbortSignal) => request<NamesakeOut[]>('GET', '/api/catalog/namesakes', { signal }),
  /** «Это другой TAK»: these releases are not this artist's — for everyone on the server. */
  namesakesExclude: async (artist_ref: string, album_refs: string[]) => {
    const r = await request<Answer<'/api/catalog/namesakes', 'post'>>('POST', '/api/catalog/namesakes', { json: { artist_ref, album_refs } });
    invalidateCache('/api/catalog');
    return r;
  },
  /** They are the artist's after all (`album_refs` omitted: everything excluded of the artist). */
  namesakesRestore: async (artist_ref: string, album_refs?: string[]) => {
    const r = await request<Answer<'/api/catalog/namesakes/restore', 'post'>>('POST', '/api/catalog/namesakes/restore', { json: { artist_ref, album_refs: album_refs ?? null } });
    invalidateCache('/api/catalog');
    return r;
  },
  /** The catalog's artist of this very name (`ref` null: nobody is called so). */
  artistNamed: (name: string, signal?: AbortSignal) => request<Answer<'/api/catalog/artist-named', 'get'>>('GET', `/api/catalog/artist-named?name=${enc(name)}`, { signal }),
  /** Every release of an artist with its tracks (the first asking of a long one takes seconds). */
  discography: (ref: string, signal: AbortSignal, onSources: (sources: SourceStatus[]) => void) =>
    progressRequest<DiscographyOut>(`/api/catalog/artist/${enc(ref)}/discography`, signal, { onSources, unavailable: 'Дискография недоступна', interrupted: 'Загрузка дискографии прервалась' }),
  artistTracks: (ref: string, signal?: AbortSignal) => request<ArtistTracksOut>('GET', `/api/catalog/artist/${enc(ref)}/tracks`, { signal }),
  catalogArtistPhoto: (ref: string, signal?: AbortSignal) =>
    cachedGet<{ url: string | null; name: string | null }>(`/api/catalog/artist/${enc(ref)}/photo`, signal),
  /** How a track's file came to the library: the journal of its download. */
  trackFiles: (trackId: number, signal?: AbortSignal) => request<TrackFilesOut>('GET', `/api/library/tracks/${trackId}/files`, { signal }),
  fileSteps: (trackId: number, fileId: number, signal?: AbortSignal) =>
    request<DownloadStepsOut>('GET', `/api/library/tracks/${trackId}/files/${fileId}/steps`, { signal }),
  makeFileMain: (trackId: number, fileId: number) => request<TrackFilesOut>('POST', `/api/library/tracks/${trackId}/files/${fileId}/main`),
  trashFile: (trackId: number, fileId: number) => request<TrackFilesOut>('POST', `/api/library/tracks/${trackId}/files/${fileId}/trash`),
  restoreFile: (trackId: number, eventId: number) => request<TrackFilesOut>('POST', `/api/library/tracks/${trackId}/files/restore/${eventId}`),
  entityHistory: (
    entityType: HistoryEntityType,
    entityId: number,
    opts?: { category?: string; actor?: string; limit?: number; before_id?: number },
    signal?: AbortSignal,
  ) => request<EntityHistoryOut>('GET', withQuery(`/api/library/history/${entityType}/${entityId}`, opts ?? {}), { signal }),
  /** «Для вас»: the lists the Hub makes by itself, and one of them as its page shows it. */
  forYou: (signal?: AbortSignal) => request<ForYouItem[]>('GET', '/api/for-you', { signal }),
  /** The list's latest mix or issue was opened: it is not «новый» any more. */
  forYouSeen: (kind: string) => request<OkOut>('POST', `/api/for-you/${kind}/seen`),
  forYouList: (kind: string, q: { mix?: number; issue?: number }, signal?: AbortSignal) =>
    request<ForYouOut>('GET', withQuery(`/api/for-you/${encodeURIComponent(kind)}`, q), { signal }),
  mixToday: (signal?: AbortSignal) => request<MixTodayOut>('GET', '/api/mixes/today', { signal }),
  mixSettingsGet: (signal?: AbortSignal) => request<MixSettingsOut>('GET', '/api/mixes/settings', { signal }),
  mixSettings: (body: MixSettingsIn) => request<MixSettingsOut>('PUT', '/api/mixes/settings', { json: body }),
  rebuildMix: () => request<Answer<'/api/mixes/rebuild', 'post'>>('POST', '/api/mixes/rebuild', { json: {} }),
  tasteOnboarding: (q?: string, signal?: AbortSignal) =>
    request<TasteOnboardingOut>('GET', withQuery('/api/taste/onboarding', { q }), { signal }),
  tasteSimilar: (ref: string, signal?: AbortSignal) => request<CatalogArtist[]>('GET', withQuery('/api/taste/similar', { ref }), { signal }),
  artistMap: (ref: string, n: number, signal?: AbortSignal) => request<ArtistMapOut>('GET', withQuery('/api/taste/map', { ref, n }), { signal }),
  pickArtists: (artist_refs: string[]) => request<MixSettingsOut>('POST', '/api/taste/artists', { json: { artist_refs } }),

  // «Моя волна»
  smartStart: (body: SmartStartIn) => request<SmartOut>('POST', '/api/smart-shuffle/start', { json: body }),
  smartNext: (id: string, body: SmartNextIn) => request<SmartOut>('POST', `/api/smart-shuffle/${encodeURIComponent(id)}/next`, { json: body }),
  smartHide: (id: string, body: { ref?: string | null; nd_song_id?: string | null }) =>
    request<Answer<'/api/smart-shuffle/{session_id}/hide', 'post'>>('POST', `/api/smart-shuffle/${encodeURIComponent(id)}/hide`, { json: body }),
  smartAdd: (id: string, body: { ref?: string | null; nd_song_id?: string | null }) =>
    request<SmartAddOut>('POST', `/api/smart-shuffle/${encodeURIComponent(id)}/add`, { json: body }),
  waveStart: (body: WaveStartIn) => request<WaveOut>('POST', '/api/wave/start', { json: body }),
  waveNext: (id: string, body: WaveNextIn) => request<WaveOut>('POST', `/api/wave/${encodeURIComponent(id)}/next`, { json: body }),
  waveReserve: (body: { limit: number; exclude: string[]; session_id?: string }, signal: AbortSignal) =>
    request<WaveOut['tracks']>('POST', '/api/wave/reserve', { json: body, signal }),

  // uploads
  uploads: (status = 'uploaded', signal?: AbortSignal) =>
    request<UploadOut[]>('GET', withQuery('/api/uploads', { status }), { signal }),
  uploadFiles: (files: File[], onProgress?: (f: number) => void, signal?: AbortSignal) => {
    const form = new FormData();
    for (const f of files) form.append('files', f, f.name);
    return uploadWithProgress<UploadOut[]>('/api/uploads', form, onProgress, signal);
  },
  deleteUpload: (id: number) => request<OkOut>('DELETE', `/api/uploads/${id}`),
  commitUploads: (payload: UploadCommitIn, signal?: AbortSignal) =>
    request<UploadCommitOut>('POST', '/api/uploads/commit', { json: payload, signal }),
  /** What the catalog's picture of an uploaded file's record is: its size in pixels, its kind, its weight. */
  uploadCatalogCover: (id: number) => request<CoverInfo | null>('GET', `/api/uploads/${id}/catalog-cover`),
  /** Half a minute of the catalog's record an uploaded file was told to be: where it is heard from. */
  uploadPreview: (id: number) => request<Answer<'/api/uploads/{upload_id}/preview', 'get'>>('GET', `/api/uploads/${id}/preview`),
  /** «Качество звука»: the weak files looked for anew, and how many nothing was looked for yet. */
  quality: (signal?: AbortSignal) => request<QualityOut>('GET', '/api/quality', { signal }),
  /** Look for a better file of these tracks (none: of every weak file one looks after). */
  qualityStart: (track_ids?: number[]) => request<Answer<'/api/quality/start', 'post'>>('POST', '/api/quality/start', { json: { track_ids: track_ids ?? null } }),
  /** `file`: «is it that record?» answered yes *and* the file found is to take the place of the track's own */
  qualityAccept: (id: number, file?: boolean) => request<OkOut>('POST', withQuery(`/api/quality/${id}/accept`, { file: file || undefined })),
  qualityDecline: (id: number) => request<OkOut>('POST', `/api/quality/${id}/decline`),
  /** the third answer to «is it that record?»: another version of the same song */
  qualityVersion: (id: number) => request<OkOut>('POST', `/api/quality/${id}/version`),
  /** A track of the library and the file it plays from («Найти другой файл»). */
  trackFile: (id: number, signal?: AbortSignal) => request<FindFileTrackOut>('GET', `/api/quality/track/${id}`, { signal }),
  resolveFilePickerTrack: (ref: string, signal?: AbortSignal) =>
    request<Answer<'/api/quality/track/resolve', 'post'>>('POST', '/api/quality/track/resolve', { json: { ref }, signal }),
  filePrepare: (id: number, pick: { ref?: string; url?: string }, signal?: AbortSignal) =>
    request<PickOut>('POST', `/api/quality/track/${id}/prepare`, { json: pick, signal }),
  fileUpload: (id: number, file: File, progress: (fraction: number) => void, signal?: AbortSignal) => {
    const form = new FormData();
    form.set('file', file);
    return uploadWithProgress<PickOut>(`/api/quality/track/${id}/upload`, form, progress, signal);
  },
  fileCompare: (id: number, pair: { ref: string; baseline_ref?: string; expected_file_uid?: string }, signal?: AbortSignal) =>
    request<FileComparisonOut>('POST', `/api/quality/track/${id}/compare`, { json: pair, signal }),
  fileAnalyze: (id: number, refs: string[], signal?: AbortSignal) =>
    request<FileAnalyzeOut>('POST', `/api/quality/track/${id}/analyze`, { json: { refs }, signal }),
  fileTake: (id: number, pick: { ref: string; expected_file_uid: string | null; sure?: boolean; import_review_id?: number }) =>
    request<OkOut>('POST', `/api/quality/track/${id}/take`, { json: pick }),
  /** Take back the file a track had before a better one was put in its place. */
  qualityRevert: (id: number) => request<OkOut>('POST', `/api/quality/${id}/revert`),
  qualityPeaks: (id: number, signal?: AbortSignal) => request<QualityPeaks>('GET', `/api/quality/${id}/peaks`, { signal }),
  trackPeaks: (trackId: number, fileUid?: string | null, signal?: AbortSignal) =>
    request<TrackPeaksOut>('GET', withQuery(`/api/quality/track/${trackId}/peaks`, { file_uid: fileUid ?? undefined }), { signal }),
  /** Which record of the catalog an uploaded file is: `ref` — this one, picked by hand; none — look for it again. */
  matchUpload: (id: number, ref?: string | null) => request<UploadOut>('POST', `/api/uploads/${id}/match`, { json: { ref: ref ?? null } }),

  // playlists
  playlists: (signal?: AbortSignal) => request<PlaylistOut[]>('GET', '/api/playlists', { signal }),
  createPlaylist: (name: string) => request<PlaylistOut>('POST', '/api/playlists', { json: { name } }),
  addToPlaylist: (id: string, body: PlaylistAddIn) =>
    request<OkOut>('POST', `/api/playlists/${enc(id)}/add`, { json: body }),
  playlistMembers: (signal?: AbortSignal) => request<Answer<'/api/playlists/members', 'get'>>('GET', '/api/playlists/members', { signal }),
  /** `track`, `tracks` here and below: the Hub's ids of tracks, as the pages keep them (`lib/tags.ts` `tagKey`) */
  playlistsOfTrack: (track: string, signal?: AbortSignal) => request<PlaylistOfSongOut[]>('GET', withQuery('/api/playlists/of-track', { track_id: track }), { signal }),
  playlistMembership: (body: { track: string; add: string[]; remove: string[] }) => request<PlaylistOfSongOut[]>('POST', '/api/playlists/membership', { json: { track_id: Number(body.track), add: body.add, remove: body.remove } }),
  playlistsOfTracks: (tracks: string[]) => request<PlaylistOfSongsOut[]>('POST', '/api/playlists/of-tracks', { json: { track_ids: tracks.map(Number) } }),
  playlistMembershipMany: (body: { tracks: string[]; add: string[]; remove: string[] }) => request<PlaylistOfSongsOut[]>('POST', '/api/playlists/membership-many', { json: { track_ids: body.tracks.map(Number), add: body.add, remove: body.remove } }),
  playlist: (id: string, signal?: AbortSignal) => request<PlaylistPageOut>('GET', `/api/playlists/${enc(id)}`, { signal }),
  /** Takes these tracks (the Hub's ids) out of the playlist: it holds a track once. */
  removeFromPlaylist: (id: string, trackIds: number[]) =>
    request<OkOut>('POST', `/api/playlists/${enc(id)}/remove`, { json: { track_ids: trackIds } }),
  renamePlaylist: (id: string, name: string) => request<PlaylistOut>('PUT', `/api/playlists/${enc(id)}`, { json: { name } }),
  setPlaylistCover: (id: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<PlaylistOut>('PUT', `/api/playlists/${enc(id)}/cover`, { form });
  },
  dropPlaylistCover: (id: string) => request<PlaylistOut>('DELETE', `/api/playlists/${enc(id)}/cover`),
  deletePlaylist: (id: string) => request<OkOut>('DELETE', `/api/playlists/${enc(id)}`),

  // the Navidrome library
  ndLiked: (signal?: AbortSignal) => request<NdLikedOut>('GET', '/api/nd/liked', { signal }),
  artistLiked: (id: number, signal?: AbortSignal, summary?: boolean) =>
    request<LikedArtistOut>('GET', withQuery(`/api/nd/liked/artist/${id}`, { summary }), { signal }),
  trackCards: (ids: number[], signal?: AbortSignal) => request<NdSongOut[]>('POST', '/api/tracks/cards', { json: { ids }, signal }),
  ndArtists: (signal?: AbortSignal) => cachedGet<NdArtistOut[]>('/api/nd/artists', signal),
  ndArtist: (id: string, signal?: AbortSignal) => request<NdArtistPageOut>('GET', `/api/nd/artists/${enc(id)}`, { signal }),
  ndAlbum: (id: string, signal?: AbortSignal) => request<NdAlbumOut>('GET', `/api/nd/albums/${enc(id)}`, { signal }),
  ndAlbums: (type: NdAlbumList, offset = 0, size = 50, signal?: AbortSignal) =>
    request<NdAlbumOut[]>('GET', withQuery('/api/nd/albums', { type, offset, size }), { signal }),

  // imports from music services
  // the Hub's shared Telegram bot (lib/telegram.ts)
  telegram: (signal?: AbortSignal) => request<TelegramStatus>('GET', '/api/telegram', { signal }),
  telegramLink: (signal?: AbortSignal) => request<TelegramStatus & { start_url: string | null }>('POST', '/api/telegram/link', { signal }),
  telegramCheck: (signal?: AbortSignal) => request<TelegramStatus>('POST', '/api/telegram/check', { signal }),
  telegramDisconnect: () => request<TelegramStatus>('DELETE', '/api/telegram'),
  telegramPrefs: (with_lyrics: boolean) => request<TelegramStatus>('PUT', '/api/telegram/prefs', { json: { with_lyrics } }),
  telegramChats: (signal?: AbortSignal) => request<TelegramChat[]>('GET', '/api/telegram/chats', { signal }),
  telegramChatsRefresh: () => request<TelegramChat[]>('POST', '/api/telegram/chats/refresh'),
  telegramSend: (body: { nd_song_id?: string | null; ref?: string | null; with_lyrics?: boolean | null; chat?: number | null; anonymous?: boolean }) =>
    request<Answer<'/api/telegram/send', 'post'>>('POST', '/api/telegram/send', { json: body }),
  telegramSendPlaylist: (body: { playlist_id: string; track_ids: number[]; chat?: number | null; anonymous?: boolean }) =>
    request<{ ok: boolean; name: string; tracks_sent: number; light: boolean }>('POST', '/api/telegram/send-playlist', { json: body }),
  // tags of tracks (lib/tags.ts)
  tags: () => request<TagsData>('GET', '/api/tags'),
  tagGenreSources: () => request<GenreSourcesData>('GET', '/api/tags/genre-sources'),
  tagCreate: (name: string, emoji?: string | null) => request<Tag>('POST', '/api/tags', { json: emoji ? { name, emoji } : { name } }),
  tagsAssign: (body: { tracks: string[]; add: number[]; remove: number[] }) => request<TagsData>('POST', '/api/tags/assign', { json: { track_ids: body.tracks.map(Number), add: body.add, remove: body.remove } }),
  tagRename: (id: number, name: string, emoji?: string | null) => request<TagsData>('PUT', `/api/tags/${id}`, { json: emoji === undefined ? { name } : { name, emoji } }),
  tagMerge: (id: number, into: number) => request<TagsData>('POST', `/api/tags/${id}/merge`, { json: { into } }),
  tagDelete: (id: number) => request<TagsData>('DELETE', `/api/tags/${id}`),
  tagSelections: (signal?: AbortSignal) => request<TagSelection[]>('GET', '/api/tags/selections/all', { signal }),
  tagSelectionCreate: (body: Omit<TagSelection, 'id'>) => request<TagSelection>('POST', '/api/tags/selections', { json: body }),
  tagSelectionSave: (id: number, body: Omit<TagSelection, 'id'>) => request<TagSelection>('PUT', `/api/tags/selections/${id}`, { json: body }),
  tagSelectionDelete: (id: number) => request<OkOut>('DELETE', `/api/tags/selections/${id}`),
  ndSongs: (signal?: AbortSignal) => request<NdSongOut[]>('GET', '/api/nd/songs', { signal }),
  /** a few songs of the library by their Navidrome ids, in the order asked (not the whole library) */
  ndSongsByIds: (ids: string[], signal?: AbortSignal) => request<NdSongOut[]>('POST', '/api/nd/songs/by-ids', { json: { ids }, signal }),
  // ListenBrainz
  listenbrainz: (signal?: AbortSignal) => request<ListenBrainzOut>('GET', '/api/listenbrainz', { signal }),
  listenbrainzConnect: (token: string) => request<ListenBrainzOut>('POST', '/api/listenbrainz/connect', { json: { token } }),
  listenbrainzSend: (again: boolean) => request<ListenBrainzSentOut>('POST', withQuery('/api/listenbrainz/send', { again: again || undefined })),
  integrations: (signal?: AbortSignal) => request<IntegrationsOut>('GET', '/api/integrations', { signal }),
  integrationConnect: (provider: 'spotify' | 'yandex', shared: boolean) => request<IntegrationGrant>('POST', `/api/integrations/${provider}/connect`, { json: { shared } }),
  /** The sign-in to Spotify finished on a phone: the address the browser was sent to after it (127.0.0.1…), pasted. */
  spotifyFinish: async (url: string) => {
    const res = await request<Answer<'/api/integrations/spotify/finish', 'post'>>('POST', '/api/integrations/spotify/finish', { json: { url } });
    if (res.stage === 'connected') {
      invalidateCache('/api/search');
      invalidateCache('/api/catalog');
    }
    return res;
  },
  integrationPoll: async (ticket: string, signal?: AbortSignal) => {
    const res = await request<Answer<'/api/integrations/auth/poll', 'post'>>('POST', '/api/integrations/auth/poll', { json: { ticket }, signal });
    if (res.stage === 'connected') {
      invalidateCache('/api/search');
      invalidateCache('/api/catalog');
    }
    return res;
  },
  integrationAccess: async (id: number, shared: boolean) => {
    const res = await request<IntegrationConnection>('PATCH', `/api/integrations/${id}`, { json: { shared } });
    invalidateCache('/api/search');
    invalidateCache('/api/catalog');
    return res;
  },
  integrationDisconnect: async (id: number) => {
    const res = await request<Answer<'/api/integrations/{connection_id}', 'delete'>>('DELETE', `/api/integrations/${id}`);
    invalidateCache('/api/search');
    invalidateCache('/api/catalog');
    return res;
  },
  integrationCheck: (id: number, playlist: string) => request<Answer<'/api/integrations/{connection_id}/check', 'post'>>('POST', `/api/integrations/${id}/check`, { json: { playlist } }),
  lastfmConnect: async (key: string) => {
    const res = await request<IntegrationConnection>('POST', '/api/integrations/lastfm', { json: { key } });
    invalidateCache('/api/search');
    invalidateCache('/api/catalog');
    return res;
  },
  // «Открытия недели»
  discoveriesBuild: () => request<OkOut>('POST', '/api/discoveries/build'),
  // «Релизы» (lib/releases.ts)
  releases: (signal?: AbortSignal) => request<ReleasesOut>('GET', '/api/releases', { signal }),
  releasesCount: () => request<Answer<'/api/releases/count', 'get'>>('GET', '/api/releases/count'),
  releasesSeen: (ids: number[]) => request<OkOut>('POST', '/api/releases/seen', { json: { ids } }),
  // «Статистика» (lib/stats.ts)
  stats: (q: { period: StatsPeriod; by: StatsBy; limit: number }, signal?: AbortSignal) => request<StatsOut>('GET', withQuery('/api/stats', { ...q, tz: timeZone() }), { signal }),
  statsTrack: (ndSongId: string) => request<StatsTrackOut>('GET', withQuery('/api/stats/track', { nd_song_id: ndSongId })),
  statsCounts: () => request<Record<string, number>>('GET', '/api/stats/counts'),
  statsImport: (files: File[], onProgress?: (f: number) => void) => {
    const form = new FormData();
    for (const f of files) form.append('files', f, f.name);
    return uploadWithProgress<StatsImportOut>('/api/stats/import', form, onProgress);
  },
  statsForget: () => request<OkOut>('DELETE', '/api/stats/import'),
  ...clientExtras,
};

export const libraryCoverUrl = (albumId: number, size = 300, bust?: string | number) =>
  withQuery(`/api/library/albums/${albumId}/cover`, { size, v: bust });

/** Audio of a catalog track for `<audio src>`; the Hub picks the file on the first request if needed. `play`: what this
 * browser does and does not play (`lib/formats`) — a file it cannot play comes as a copy it can. `v` differentiates
 * replaced file revisions so the browser's media range buffer never splices an old codec header with a new file. */
export const listenStreamUrl = (ref: string, play: Formats = formats(), v?: string | null) =>
  withQuery('/api/listen/stream', { ref, ...play, v: v || undefined });

export const uploadCoverUrl = (uploadId: number) => `/api/uploads/${uploadId}/cover`;
