import { useMarkActions } from './LibraryMarks';
import { menuGroup } from '../lib/menuLayout';
import { api } from '../api/client';
import type { AlbumOut, CatalogArtist, NdAlbumOut, NdArtistOut } from '../api/types';
import { startDownload } from '../lib/actions';
import { setDisliked, useDisliked } from '../lib/dislikes';
import { albumPath, artistPath, enc, navigate } from '../lib/router';
import { artistTo } from '../lib/listenTrack';
import { imageUrl } from '../lib/img';
import { hasPerm } from '../lib/permissions';
import { useSession } from '../lib/session';
import { copyImage, copyText } from '../lib/share';
import { openAlbumShare } from '../lib/sharePlaylist';
import { toggleLike, useLiked } from '../lib/stars';
import { attempt, toast } from '../lib/ui';
import { startWave } from '../lib/wave';
import { playCatalogAlbum, playNdAlbum } from '../lib/quickPlay';
import { BrandIcon } from './BrandIcon';
import { ContextMenu, type MenuItemSpec, type MenuAt } from './ContextMenu';
import { useMenuDestination } from './MenuDestination';
import { Cover } from './ui';

/** The menus of an album and an artist where they stand as a card (search, discography, the library, «похожие»):
 * a right click or a finger held on the card. Their pages have fuller ones (`pages/Album.tsx`, `pages/Artist.tsx`). */

const copyLink = async (path: string, what: string) => {
  const url = `${window.location.origin}/#${path}`;
  toast((await copyText(url)) ? `Ссылка на ${what} скопирована` : url, 'success');
};

const copyCover = async (src: string | null | undefined) => {
  const url = src ? imageUrl(src) : null;
  if (!url) return;
  const r = await copyImage(url);
  if (r) toast(r === 'image' ? 'Обложка скопирована' : 'Ссылка на обложку скопирована', 'success');
};

const serviceName = (s: string) => (s === 'yandex' ? 'Открыть в Яндекс Музыке' : s === 'spotify' ? 'Открыть в Spotify' : s === 'applemusic' ? 'Открыть в Apple Music' : 'Открыть в Deezer');

type MenuAlbum = Pick<AlbumOut, 'ref' | 'title' | 'artist'> & Partial<Pick<AlbumOut, 'release_id' | 'artist_ref' | 'hub_artist_id' | 'cover_small_url' | 'cover_url' | 'owned_status' | 'links'>>;
type MenuArtist = Pick<CatalogArtist, 'ref' | 'name'> & Partial<Pick<CatalogArtist, 'hub_artist_id' | 'picture_small_url' | 'picture_url'>>;
type MenuNdAlbum = Pick<NdAlbumOut, 'id' | 'title' | 'artist'> & Partial<Pick<NdAlbumOut, 'artist_id' | 'cover_url' | 'release_id'>>;
type MenuNdArtist = Pick<NdArtistOut, 'id' | 'name'> & Partial<Pick<NdArtistOut, 'cover_url'>>;

function useAlbumCommands(album: MenuAlbum | MenuNdAlbum): MenuItemSpec[] {
  const { title, artist } = album;
  const cover = album.cover_url || ('cover_small_url' in album ? album.cover_small_url : null);
  const ndId = 'id' in album ? album.id : undefined;
  const ref = album.release_id ? String(album.release_id) : 'ref' in album ? album.ref : undefined;
  const path = ref ? albumPath({ ref }) : '/lib/album/' + enc(ndId!);
  const target = { targetType: 'album' as const, ref, ndId, data: { title, artist, cover_url: cover } };
  const liked = useLiked(target);
  const { marks, toggle } = useMarkActions();
  const pinned = marks.some((m) => m.path === path && m.pinned);
  return [
    { icon: 'heart', label: liked ? 'Убрать из любимых' : 'Добавить в любимые', shortcut: 'L',
      active: liked, onSelect: () => void toggleLike(target) },
    { icon: 'pin', label: pinned ? 'Открепить альбом' : 'Закрепить альбом', active: pinned,
      onSelect: () => toggle({ kind: 'album', path, title, artist, cover }, 'pin', !pinned) },
  ];
}

export function AlbumMenu({ album, at, onClose }: { album: MenuAlbum; at: MenuAt | null; onClose: () => void }) {
  const to = albumPath(album);
  const artistTo = album.artist_ref || album.hub_artist_id ? artistPath({ ref: album.artist_ref ?? '', hub_artist_id: album.hub_artist_id }) : null;
  const commands = useAlbumCommands(album);
  const artistDestination = useMenuDestination('artist', { refId: album.hub_artist_id || album.artist_ref }, album.artist);
  const full = album.owned_status === 'full';
  return (
    <ContextMenu
      at={at}
      head={{ title: album.title, sub: album.artist, cover: <Cover src={album.cover_small_url || album.cover_url} size={44} icon="disc" /> }}
      onClose={onClose}
      entries={[
        { icon: 'play', label: 'Слушать', onSelect: () => void playCatalogAlbum(String(album.release_id ?? album.ref), to) },
        { icon: 'disc', label: 'Открыть альбом', onSelect: () => navigate(to) },
        ...commands,
        full ? { icon: 'download', label: 'Скачано', active: true, done: true, disabled: true, onSelect: () => {} }
          : { icon: 'download', label: album.owned_status === 'partial' ? 'Скачать недостающие' : 'Скачать альбом', shortcut: 'D', onSelect: () => void startDownload({ album_ref: String(album.release_id ?? album.ref) }) },
        'sep',
        artistTo && {
          ...artistDestination,
          label: 'Перейти к исполнителю', shortcut: 'Alt+A', onSelect: () => navigate(artistTo),
        },
        album.artist_ref && { icon: 'wave', label: 'Волна по исполнителю', shortcut: 'R', onSelect: () => void startWave({ artist_ref: album.artist_ref! }, 'artist_menu') },
        'sep',
        { icon: 'copy', priority: 'title', label: 'Скопировать название', onSelect: () => void copyText(album.title).then((ok) => ok && toast('Название скопировано', 'success')) },
        (album.cover_url || album.cover_small_url) && { icon: 'image', priority: 'cover', label: 'Скопировать обложку', onSelect: () => void copyCover(album.cover_url || album.cover_small_url) },
        { icon: 'share', label: 'Поделиться…', onSelect: () => openAlbumShare({ id: String(album.release_id ?? album.ref), name: album.title, artist: album.artist, albumRef: String(album.release_id ?? album.ref), cover_url: album.cover_url || album.cover_small_url }) },
        { icon: 'link', label: 'Скопировать ссылку', shortcut: 'C', onSelect: () => void copyLink(to, 'релиз') },
        menuGroup('external', 'Открыть в сервисе', (album.links ?? []).map((x) => ({ glyph: <BrandIcon service={x.service} size={18} />, label: serviceName(x.service), onSelect: () => void window.open(x.url, '_blank', 'noopener,noreferrer') }))),
      ]}
    />
  );
}

export function ArtistMenu({ artist, at, onClose, search }: {
  artist: MenuArtist;
  at: MenuAt | null;
  onClose: () => void;
  /** in the search: whether the profile is hidden from it by hand, and what follows a change */
  search?: { hidden: boolean; onChange: (hidden: boolean) => void };
}) {
  const to = artistPath(artist);
  const { me } = useSession();
  const canMap = !!me.artist_map;
  const canEditMeta = hasPerm(me, 'edit_metadata');
  const follow = { targetType: 'artist' as const, ref: artist.ref, data: { name: artist.name } };
  const followed = useLiked(follow);
  const off = { artist_ref: artist.ref, artist: artist.name };
  const hidden = useDisliked(off);
  return (
    <ContextMenu
      at={at}
      head={{ title: artist.name, sub: 'Исполнитель', cover: <Cover src={artist.picture_small_url || artist.picture_url} size={44} round icon="user" /> }}
      onClose={onClose}
      entries={[
        { icon: 'user', label: 'Открыть исполнителя', onSelect: () => navigate(to) },
        { icon: 'heart', label: followed ? 'Отписаться' : 'Подписаться', shortcut: 'L', active: followed, onSelect: () => void toggleLike(follow) },
        'sep',
        { icon: 'wave', label: 'Волна по исполнителю', shortcut: 'R', onSelect: () => void startWave({ artist_ref: artist.ref }, 'artist_menu') },
        canMap && artist.ref.startsWith('dz:') && { icon: 'nodes', label: 'Карта похожих', onSelect: () => navigate(`/map/${enc(artist.ref)}`) },
        'sep',
        (artist.picture_url || artist.picture_small_url) && { icon: 'image', priority: 'cover', label: 'Скопировать фото', onSelect: () => void copyCover(artist.picture_url || artist.picture_small_url) },
        { icon: 'copy', priority: 'title', label: 'Скопировать имя', onSelect: () => void copyText(artist.name).then((ok) => ok && toast('Имя скопировано', 'success')) },
        { icon: 'link', label: 'Скопировать ссылку', shortcut: 'C', onSelect: () => void copyLink(to, 'исполнителя') },
        'sep',
        { icon: 'ban', label: 'Не включать исполнителя', active: hidden, done: hidden, onSelect: () => void setDisliked(off, !hidden) },
        canEditMeta && search && {
          icon: search.hidden ? 'search' : 'clear',
          label: search.hidden ? 'Вернуть в поиск' : 'Скрыть из поиска',
          onSelect: () => void attempt(() => (search.hidden ? api.showArtist(artist.ref) : api.hideArtist({ ref: artist.ref, name: artist.name, picture_url: artist.picture_url ?? artist.picture_small_url ?? null })).then(() => true),
            search.hidden ? 'Исполнитель снова в поиске' : 'Скрыт из поиска — вернуть можно в «Скрытом»')
            .then((ok) => ok && search.onChange(!search.hidden)),
        },
      ]}
    />
  );
}

export function NdAlbumMenu({ album, at, onClose }: { album: MenuNdAlbum; at: MenuAt | null; onClose: () => void }) {
  const to = `/lib/album/${enc(album.id)}`;
  const commands = useAlbumCommands(album);
  const artistDestination = useMenuDestination('artist', { ndId: album.artist_id }, album.artist);
  return (
    <ContextMenu
      at={at}
      head={{ title: album.title, sub: album.artist, cover: <Cover src={album.cover_url} size={44} icon="disc" /> }}
      onClose={onClose}
      entries={[
        { icon: 'play', label: 'Слушать', onSelect: () => void playNdAlbum(album.id, to) },
        { icon: 'disc', label: 'Открыть альбом', onSelect: () => navigate(to) },
        ...commands,
        album.artist_id && {
          ...artistDestination,
          label: 'Перейти к исполнителю', shortcut: 'Alt+A', onSelect: () => navigate(`/lib/artist/${enc(album.artist_id!)}`),
        },
        album.artist_id && { icon: 'wave', label: 'Волна по исполнителю', shortcut: 'R', onSelect: () => void startWave({ nd_artist_id: album.artist_id! }, 'artist_menu') },
        'sep',
        { icon: 'copy', priority: 'title', label: 'Скопировать название', onSelect: () => void copyText(album.title).then((ok) => ok && toast('Название скопировано', 'success')) },
        album.cover_url && { icon: 'image', priority: 'cover', label: 'Скопировать обложку', onSelect: () => void copyCover(album.cover_url) },
        { icon: 'share', label: 'Поделиться…', onSelect: () => openAlbumShare({ id: album.id, name: album.title, artist: album.artist, albumRef: album.release_id ? String(album.release_id) : undefined, ndAlbumId: album.id, cover_url: album.cover_url }) },
        { icon: 'link', label: 'Скопировать ссылку', shortcut: 'C', onSelect: () => void copyLink(to, 'альбом') },
      ]}
    />
  );
}

export function NdArtistMenu({ artist, at, onClose }: { artist: MenuNdArtist; at: MenuAt | null; onClose: () => void }) {
  const to = `/lib/artist/${enc(artist.id)}`;
  const follow = { targetType: 'artist' as const, ndId: artist.id, data: { name: artist.name } };
  const followed = useLiked(follow);
  return (
    <ContextMenu
      at={at}
      head={{ title: artist.name, sub: 'Исполнитель', cover: <Cover src={artist.cover_url} size={44} round icon="user" /> }}
      onClose={onClose}
      entries={[
        { icon: 'user', label: 'Открыть исполнителя', onSelect: () => navigate(to) },
        { icon: 'heart', label: followed ? 'Отписаться' : 'Подписаться', shortcut: 'L', active: followed, onSelect: () => void toggleLike(follow) },
        'sep',
        { icon: 'wave', label: 'Волна по исполнителю', shortcut: 'R', onSelect: () => void startWave({ nd_artist_id: artist.id }, 'artist_menu') },
        'sep',
        (artist.cover_url) && { icon: 'image', priority: 'cover', label: 'Скопировать фото', onSelect: () => void copyCover(artist.cover_url) },
        { icon: 'copy', priority: 'title', label: 'Скопировать имя', onSelect: () => void copyText(artist.name).then((ok) => ok && toast('Имя скопировано', 'success')) },
        { icon: 'link', label: 'Скопировать ссылку', shortcut: 'C', onSelect: () => void copyLink(to, 'исполнителя') },
      ]}
    />
  );
}

/** Context menu for a credited artist entry (from player title/credits) regardless of whether we have a catalog ref,
 * Navidrome id, Hub id, or only a bare name. */
export function CreditedArtistMenu({ artist, picture, at, onClose }: {
  artist: { name: string; ref?: string | null; nd?: string | null; id?: number | null };
  picture?: string | null;
  at: MenuAt | null;
  onClose: () => void;
}) {
  if (artist.ref) {
    return (
      <ArtistMenu
        artist={{ ref: artist.ref, name: artist.name, hub_artist_id: artist.id ?? null, picture_url: picture ?? null, picture_small_url: picture ?? null }}
        at={at}
        onClose={onClose}
      />
    );
  }
  if (artist.nd) {
    return <NdArtistMenu artist={{ id: artist.nd, name: artist.name, cover_url: picture ?? null }} at={at} onClose={onClose} />;
  }
  const to = artistTo(artist);
  return (
    <ContextMenu
      at={at}
      head={{ title: artist.name, sub: 'Исполнитель', cover: <Cover src={picture ?? null} size={44} round icon="user" /> }}
      onClose={onClose}
      entries={[
        to && { icon: 'user', label: 'Открыть исполнителя', onSelect: () => navigate(to) },
        'sep',
        (picture) && { icon: 'image', priority: 'cover', label: 'Скопировать фото', onSelect: () => void copyCover(picture) },
        { icon: 'copy', priority: 'title', label: 'Скопировать имя', onSelect: () => void copyText(artist.name).then((ok) => ok && toast('Имя скопировано', 'success')) },
        to && { icon: 'link', label: 'Скопировать ссылку', shortcut: 'C', onSelect: () => void copyLink(to, 'исполнителя') },
      ]}
    />
  );
}
