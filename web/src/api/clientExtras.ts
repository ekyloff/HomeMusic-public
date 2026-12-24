import type {
  LabSearchHit,
  LabVerdict,
  LyricLabOverview,
  LyricsBgTranslateStatus,
  LyricsOut,
  LyricsPassport,
  LyricsSettings,
  LyricsTranslation,
  LyricsTranslators,
  LyricsVariant,
} from '../lib/lyrics';
import type {
  AdminUserDetailOut,
  Answer,
  CommunityMapOut,
  ImportActivityOut,
  ImportIn,
  ImportOut,
  ImportSource,
  ImportStartIn,
  OkOut,
  PendingUploadOut,
  PlaylistOut,
  ProfileUpdateIn,
  ReportOut,
  ReportReason,
  TrackAudience,
  TrackAudienceRequest,
  TrackPeaksOut,
  UserAccessIn,
  UserCardOut,
  UserProfileOut,
  WaveTrackOut,
} from './types';
import { cachedGet, request, withQuery } from './http';

const enc = encodeURIComponent;

export interface PlaylistRecsOut {
  tracks: WaveTrackOut[];
  has_more: boolean;
}

export interface PlaylistRecAddOut {
  ok: boolean;
  track_id: number;
  added: boolean;
}

/** Links, lyrics, external-import, Now Playing status, and Cast endpoints split out of `client.ts`. */
export interface NowPlayingSettingsOut {
  enabled: boolean;
  token: string;
  json_path: string;
  svg_path: string;
}

export interface NowPlayingReportIn {
  playing: boolean;
  artist?: string | null;
  title?: string | null;
  album?: string | null;
  cover_url?: string | null;
  track_id?: number | null;
  ref?: string | null;
  position_s?: number | null;
  duration_s?: number | null;
  source?: string;
  cleared?: boolean;
}

export interface CastMediaIn {
  ref: string;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  cover_url?: string | null;
  track_id?: number | null;
}

export interface CastMediaOut {
  stream_url: string;
  cover_url: string | null;
  content_type: string;
  title: string;
  artist: string;
  album: string | null;
  duration_s: number | null;
}

export const clientExtras = {
  // a track on music services («Поделиться ссылкой»)
  links: (q: { nd_song_id?: string | null; ref?: string | null }, signal?: AbortSignal) =>
    request<Answer<'/api/links', 'get'>>(
      'GET', withQuery('/api/links', { nd_song_id: q.nd_song_id ?? undefined, ref: q.ref ?? undefined }), { signal }),
  /** a «HomeMusic» link opened here: the library's track, the catalog's, or the words to search by */
  openLink: (
    q: {
      dz?: string | null;
      isrc?: string | null;
      sp?: string | null;
      a?: string | null;
      t?: string | null;
      url?: string | null;
      pl?: string | null;
      album?: string | null;
      nd_album?: string | null;
    },
    signal?: AbortSignal,
  ) =>
    request<Answer<'/api/links/open', 'get'> & { hub_playlist_id?: string | null; nd_album_id?: string | null }>(
      'GET',
      withQuery('/api/links/open', {
        dz: q.dz ?? undefined,
        isrc: q.isrc ?? undefined,
        sp: q.sp ?? undefined,
        a: q.a ?? undefined,
        t: q.t ?? undefined,
        url: q.url ?? undefined,
        pl: q.pl ?? undefined,
        album: q.album ?? undefined,
        nd_album: q.nd_album ?? undefined,
      }),
      { signal },
    ),
  telegramSendAlbum: (body: {
    album_ref?: string | null;
    nd_album_id?: string | null;
    track_ids: number[];
    chat?: number | null;
    anonymous?: boolean;
  }) =>
    request<{ ok: boolean; name: string; tracks_sent: number; light: boolean }>('POST', '/api/telegram/send-album', {
      json: body,
    }),
  spotifyTrack: (q: { nd_song_id?: string | null; ref?: string | null }, signal?: AbortSignal) =>
    cachedGet<{ spotify_plays?: number | null; spotify_id?: string | null }>(
      withQuery('/api/links/spotify-track', { nd_song_id: q.nd_song_id ?? undefined, ref: q.ref ?? undefined }), signal),
  trackAudience: (tracks: TrackAudienceRequest[], signal: AbortSignal) =>
    request<TrackAudience[]>('POST', '/api/links/track-audience', { json: { tracks }, signal }),
  // lyrics of a library track (lib/lyrics.ts)
  lyrics: (q: { nd_song_id?: string | null; ref?: string | null }, signal?: AbortSignal) =>
    request<LyricsOut>('GET', withQuery('/api/lyrics', { nd_song_id: q.nd_song_id ?? undefined, ref: q.ref ?? undefined }), { signal }),
  lyricsSearch: (q: string, signal?: AbortSignal) =>
    request<Answer<'/api/lyrics/search', 'get'>>('GET', withQuery('/api/lyrics/search', { q }), { signal }),
  lyricsVariants: (track_id: number) => request<LyricsVariant[]>('GET', withQuery('/api/lyrics/variants', { track_id })),
  lyricsPassport: (track_id: number, lang = 'ru', signal?: AbortSignal) =>
    request<LyricsPassport>('GET', withQuery('/api/lyrics/passport', { track_id, lang }), { signal }),
  // the lyrics in another language (lib/lyrics.ts): made on the first ask, then from the Hub's database
  lyricsTranslation: (track_id: number, lang: string, skip: readonly string[] = [], force = false, variant_id?: number | null) =>
    request<LyricsTranslation>('GET', withQuery('/api/lyrics/translation', { track_id, lang, skip: skip.join(',') || undefined, force: force || undefined, variant_id: variant_id ?? undefined })),
  lyricsRetranslate: (track_id: number, lang: string, provider: string | null, variant_id?: number | null) =>
    request<LyricsTranslation>('POST', '/api/lyrics/translation/redo', { json: { track_id, lang, provider, variant_id } }),
  lyricsTranslationLine: (track_id: number, lang: string, index: number, text: string, variant_id?: number | null) =>
    request<LyricsTranslation>('PUT', '/api/lyrics/translation/line', { json: { track_id, lang, index, text, variant_id } }),
  lyricsTranslators: (signal?: AbortSignal) => request<LyricsTranslators>('GET', '/api/lyrics/translators', { signal }),
  lyricsTranslateBg: (signal?: AbortSignal) => request<LyricsBgTranslateStatus>('GET', '/api/lyrics/translation/bg', { signal }),
  lyricsTranslateBgToggle: (enabled: boolean) => request<LyricsBgTranslateStatus>('PUT', '/api/lyrics/translation/bg', { json: { enabled } }),
  lyricsSources: () => request<Answer<'/api/lyrics/sources', 'get'>>('GET', '/api/lyrics/sources'),
  lyricsProbe: (track_id: number, source: string, refresh = false) =>
    request<Answer<'/api/lyrics/probe', 'get'>>('GET', withQuery('/api/lyrics/probe', { track_id, source, refresh: refresh || undefined })),
  lyricsReset: (track_id: number) => request<LyricsOut>('POST', '/api/lyrics/reset', { json: { track_id } }),
  lyricsChoose: (track_id: number, variant_id: number | null) => request<LyricsOut>('POST', '/api/lyrics/choose', { json: { track_id, variant_id } }),
  lyricsManual: (track_id: number, text: string) => request<LyricsOut>('POST', '/api/lyrics/manual', { json: { track_id, text } }),
  lyricsOffset: (track_id: number, offset_ms: number) => request<LyricsOut>('POST', '/api/lyrics/offset', { json: { track_id, offset_ms } }),
  lyricsSettings: (signal?: AbortSignal) => request<LyricsSettings>('GET', '/api/lyrics/settings', { signal }),
  lyricsSaveSettings: (body: { sources: { id: string; on: boolean }[]; retry_days: number; on_add: boolean; auto_v2?: boolean }) =>
    request<LyricsSettings>('PUT', '/api/lyrics/settings', { json: body }),
  lyricsScan: () => request<LyricsSettings>('POST', '/api/lyrics/scan'),
  lyricsLab: (signal?: AbortSignal) => request<LyricLabOverview>('GET', '/api/lyrics/lab', { signal }),
  lyricsLabSearchTracks: (q: string, signal?: AbortSignal) =>
    request<LabSearchHit[]>('GET', withQuery('/api/lyrics/lab/search-tracks', { q }), { signal }),
  lyricsLabRun: (body: { per_bucket?: number; reset?: boolean } = {}) =>
    request<LyricLabOverview>('POST', '/api/lyrics/lab/run', { json: body }),
  lyricsLabAddTrack: (track_id: number) =>
    request<LyricLabOverview>('POST', '/api/lyrics/lab/add-track', { json: { track_id } }),
  lyricsLabVerdict: (track_id: number, verdict: LabVerdict | null) =>
    request<LyricLabOverview>('POST', '/api/lyrics/lab/verdict', { json: { track_id, verdict } }),
  lyricsLabPickTiming: (track_id: number, timing_id: number) =>
    request<LyricLabOverview>('POST', '/api/lyrics/lab/pick-timing', { json: { track_id, timing_id } }),
  lyricsLabApply: (track_id: number) =>
    request<LyricLabOverview>('POST', '/api/lyrics/lab/apply', { json: { track_id } }),
  lyricsLabApplyBatch: (include_unreviewed = false) =>
    request<LyricLabOverview>('POST', '/api/lyrics/lab/apply-batch', { json: { include_unreviewed } }),
  lyricsLabAutoV2: (enabled: boolean) =>
    request<LyricLabOverview>('PUT', '/api/lyrics/lab/auto-v2', { json: { enabled } }),
  imports: (signal?: AbortSignal) => request<ImportOut[]>('GET', '/api/imports', { signal }),
  importAccounts: (source: ImportSource, signal?: AbortSignal) => request<Answer<'/api/imports/accounts/{source}', 'get'>>('GET', `/api/imports/accounts/${source}`, { signal }),
  disconnectVk: (id: number) => request<OkOut>('DELETE', `/api/imports/accounts/${id}`),
  createImport: (body: ImportIn) => request<ImportOut>('POST', '/api/imports', { json: body }),
  /** What VK asked for at the sign-in: the code it sent, or what its captcha page answered with. */
  importAuth: (id: number, body: { code?: string; captcha?: string }) => request<ImportOut>('POST', `/api/imports/${id}/auth`, { json: body }),
  importGet: (id: number, signal?: AbortSignal) => request<ImportOut>('GET', `/api/imports/${id}`, { signal }),
  importActivity: (id: number, signal?: AbortSignal) => request<ImportActivityOut>('GET', `/api/imports/${id}/activity`, { signal }),
  importStart: (id: number, body: ImportStartIn) => request<ImportOut>('POST', `/api/imports/${id}/start`, { json: body }),
  importDownloadAll: (id: number) => request<ImportOut>('POST', `/api/imports/${id}/download_all`),
  importSync: (id: number) => request<ImportOut>('POST', `/api/imports/${id}/sync`),
  importSetPaused: (id: number, paused: boolean) => request<ImportOut>('PUT', `/api/imports/${id}/pause`, { json: { paused } }),
  importDelete: (id: number) => request<OkOut>('DELETE', `/api/imports/${id}`),
  // Public «Now Playing» status API & SVG banner
  nowPlayingSettings: (signal?: AbortSignal) => request<NowPlayingSettingsOut>('GET', '/api/now-playing/settings', { signal }),
  nowPlayingUpdate: (body: { enabled?: boolean; regenerate?: boolean }) =>
    request<NowPlayingSettingsOut>('POST', '/api/now-playing/settings', { json: body }),
  nowPlayingReport: (body: NowPlayingReportIn) => request<OkOut>('POST', '/api/now-playing/report', { json: body }),
  // Chromecast signed stream/cover URLs
  castMedia: (body: CastMediaIn) => request<CastMediaOut>('POST', '/api/cast/media', { json: body }),
  // Playlist bottom recommendations («На основе этого плейлиста»)
  playlistRecs: (id: string, opts?: { limit?: number; refresh?: boolean; exclude?: string[] }, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.refresh) params.set('refresh', 'true');
    for (const ref of opts?.exclude ?? []) params.append('exclude', ref);
    const qs = params.toString();
    return request<PlaylistRecsOut>('GET', `/api/playlists/${enc(id)}/recommendations${qs ? `?${qs}` : ''}`, { signal });
  },
  playlistRecAdd: (id: string, ref: string) =>
    request<PlaylistRecAddOut>('POST', `/api/playlists/${enc(id)}/recommendations/add`, { json: { ref } }),
  playlistRecHide: (id: string, body: { ref: string; artist?: string; title?: string }) =>
    request<OkOut>('POST', `/api/playlists/${enc(id)}/recommendations/hide`, { json: body }),
  // Admin roles, permissions & quotas
  adminSetUserAccess: (userId: number, body: UserAccessIn) =>
    request<AdminUserDetailOut>('PUT', `/api/admin/users/${userId}/access`, { json: body }),
  // Listener track reports & sandbox upload review
  createReport: (body: { track_id: number; reason: ReportReason; comment?: string | null }) =>
    request<OkOut>('POST', '/api/reports', { json: body }),
  reports: (status: 'open' | 'resolved' | 'dismissed' | 'all' = 'open', signal?: AbortSignal) =>
    request<ReportOut[]>('GET', withQuery('/api/reports', { status }), { signal }),
  resolveReport: (id: number, note?: string | null) =>
    request<OkOut>('POST', `/api/reports/${id}/resolve`, { json: { note: note ?? null } }),
  dismissReport: (id: number, note?: string | null) =>
    request<OkOut>('POST', `/api/reports/${id}/dismiss`, { json: { note: note ?? null } }),
  tidyUploads: (signal?: AbortSignal) =>
    request<PendingUploadOut[]>('GET', '/api/tidy/uploads', { signal }),
  approveUpload: (trackId: number) =>
    request<OkOut>('POST', `/api/tidy/uploads/${trackId}/approve`),
  keepUploadPersonal: (trackId: number) =>
    request<OkOut>('POST', `/api/tidy/uploads/${trackId}/keep-personal`),
  rejectUpload: (trackId: number) =>
    request<OkOut>('DELETE', `/api/tidy/uploads/${trackId}`),
  // Public playlists visibility & save
  playlistSetVisibility: (id: string, is_public: boolean) =>
    request<PlaylistOut>('PUT', `/api/playlists/${enc(id)}/visibility`, { json: { is_public } }),
  playlistSetMix: (id: string, mix_enabled: boolean) =>
    request<PlaylistOut>('PUT', `/api/playlists/${enc(id)}/mix`, { json: { mix_enabled } }),
  playlistSetTransition: (
    id: string,
    trackId: number,
    body: { preset: 'auto' | 'fade' | 'rise' | 'beat'; bars: 2 | 4 | 8 },
  ) =>
    request<{ preset: 'auto' | 'fade' | 'rise' | 'beat'; bars: 2 | 4 | 8 }>(
      'PUT',
      `/api/playlists/${enc(id)}/transitions/${trackId}`,
      { json: body },
    ),
  playlistTrackPeaks: (trackId: number, signal?: AbortSignal) =>
    request<TrackPeaksOut>('GET', `/api/playlists/peaks/${trackId}`, { signal }),
  playlistSave: (id: string) =>
    request<OkOut>('POST', `/api/playlists/${enc(id)}/save`),
  playlistUnsave: (id: string) =>
    request<OkOut>('DELETE', `/api/playlists/${enc(id)}/save`),
  // Social profiles, compatibility & community map
  users: (signal?: AbortSignal) =>
    request<UserCardOut[]>('GET', '/api/users', { signal }),
  userProfile: (id: number | 'me', signal?: AbortSignal) =>
    request<UserProfileOut>('GET', `/api/users/${id}`, { signal }),
  updateProfile: (body: ProfileUpdateIn) =>
    request<UserProfileOut>('PUT', '/api/profile', { json: body }),
  uploadAvatar: (file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<UserProfileOut>('PUT', '/api/profile/avatar', { form });
  },
  deleteAvatar: () => request<OkOut>('DELETE', '/api/profile/avatar'),
  uploadBanner: (file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<UserProfileOut>('PUT', '/api/profile/banner', { form });
  },
  deleteBanner: () => request<OkOut>('DELETE', '/api/profile/banner'),
  communityMap: (signal?: AbortSignal) =>
    request<CommunityMapOut>('GET', '/api/community/map', { signal }),
};
