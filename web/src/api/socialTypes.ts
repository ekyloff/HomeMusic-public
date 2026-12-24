import type { components } from './schema.gen';

type Schemas = components['schemas'];

export type ISODate = string;
export type ISODateTime = string;
export type UserRole = 'admin' | 'moderator' | 'user';
export type QuotaSummaryOut = Schemas['QuotaSummaryOut'];

export interface PlaylistSocialFields {
  is_public?: boolean;
  mix_enabled?: boolean;
  saved?: boolean;
  owner_id?: number | null;
  owner_name?: string | null;
}

export type PlaylistOut = Omit<Schemas['PlaylistOut'], keyof PlaylistSocialFields> & PlaylistSocialFields;
export type PlaylistOfSongOut = Omit<Schemas['PlaylistOfSongOut'], keyof PlaylistSocialFields> & PlaylistSocialFields;
export type PlaylistOfSongsOut = Omit<Schemas['PlaylistOfSongsOut'], keyof PlaylistSocialFields> & PlaylistSocialFields;
export type PlaylistPageOut = Omit<Schemas['PlaylistPageOut'], keyof PlaylistSocialFields | 'transitions'> &
  PlaylistSocialFields & {
    transitions?: Schemas['PlaylistPageOut']['transitions'];
  };

export type BackupOut = Schemas['BackupOut'];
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

export type HubReleaseOut = Schemas['HubReleaseOut'];
export type AndroidLatestOut = Schemas['AndroidLatestOut'];
export type HubVersionOut = Schemas['HubVersionOut'];
export type AboutOut = Schemas['AboutOut'];
export type UpdatesOut = Schemas['UpdatesOut'];

export type CheckState = 'ok' | 'flaky' | 'changed' | 'broken' | 'off' | 'none';
export type ServiceCheckOut = Schemas['ServiceCheckOut'];
export type ServiceStateOut = Schemas['ServiceStateOut'];
export type ServiceChecksOut = Schemas['ServiceChecksOut'];
export type SearchArtistOut = Schemas['SearchArtistOut'];
export type HiddenArtistOut = Schemas['HiddenArtistOut'];
export type ArtistPick = Schemas['ArtistPickIn'] & { name: string };
export type AlbumArtistsOut = Schemas['AlbumArtistsOut'];
export type TrackArtistsOut = Schemas['TrackArtistsOut'];
export type CoverVariantOut = Schemas['CoverVariantOut'];
export type CoversOut = Schemas['CoversOut'];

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
  track: Schemas['NdSongOut'] | null;
  codec: string | null;
  bitrate_kbps: number | null;
  source: string | null;
}

export interface PendingUploadOut {
  track_id: number;
  uploader_id: number | null;
  uploader_name: string | null;
  created_at: ISODateTime;
  track: Schemas['NdSongOut'];
  codec: string | null;
  bitrate_kbps: number | null;
  size_bytes: number | null;
}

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
  shared_tracks: Schemas['NdSongOut'][];
  discover_tracks: Schemas['NdSongOut'][];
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
