import { useSyncExternalStore } from 'react';
import type { VersionIdentity } from './versionLabels';

export interface ShareTrackItem extends VersionIdentity {
  title: string;
  artist?: string | null;
  cover_url?: string | null;
  added_at?: string | null;
}

/** «Поделиться плейлистом или альбомом» (`components/SharePlaylistSheet.tsx`): link copy, optional visibility toggle,
 * and Telegram delivery with `0 .. st.max_tracks` (`5..100`) selected tracks. */
export interface SharePlaylistTarget {
  kind?: 'playlist' | 'album';
  id: string;
  name: string;
  artist?: string | null;
  albumRef?: string | null;
  ndAlbumId?: string | null;
  is_public?: boolean;
  editable?: boolean;
  cover_url?: string | null;
  tracks?: readonly ShareTrackItem[];
  /** Pre-selected library track ids (e.g. when triggered from SelectionBar inside a playlist or album). */
  initialTrackIds?: readonly number[];
}

export const DEFAULT_SHARE_TRACKS = 10;
export const MAX_PLAYLIST_SHARE_TRACKS = 100;

let current: SharePlaylistTarget | null = null;
const subs = new Set<() => void>();
const set = (next: SharePlaylistTarget | null) => {
  current = next;
  subs.forEach((f) => f());
};
const subscribe = (cb: () => void) => {
  subs.add(cb);
  return () => void subs.delete(cb);
};

export const usePlaylistShare = (): SharePlaylistTarget | null =>
  useSyncExternalStore(subscribe, () => current, () => current);

export const openPlaylistShare = (target: SharePlaylistTarget) => set({ kind: 'playlist', ...target });
export const openAlbumShare = (target: Omit<SharePlaylistTarget, 'kind'>) => set({ ...target, kind: 'album' });
export const closePlaylistShare = () => set(null);
