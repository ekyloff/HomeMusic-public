import { menuGroup } from '../lib/menuLayout';
import { withAlbumCover } from '../lib/albumTracks';
import { PinButton } from '../components/LibraryMarks';
import { LikeButton } from '../components/LikeButton';
import { useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import type { TrackOut } from '../api/types';
import { AlbumEdit } from '../components/AlbumEdit';
import { AlbumEditions } from '../components/AlbumEditions';
import { CatalogCorrectionMark } from '../components/CatalogCorrectionMark';
import { AlbumArtists } from '../components/ArtistsEdit';
import { TrackRow, TrackTableHeader, listenTrack } from '../components/catalog';
import { ContextMenu, menuPressProps, useContextMenu } from '../components/ContextMenu';
import { addToQueue } from '../lib/manualQueue';
import { TrackTable } from '../components/TrackTable';
import { ListBar } from '../components/ListBar';
import { useMenuDestination } from '../components/MenuDestination';
import { BrandIcon } from '../components/BrandIcon';
import { Cover, ErrorState, HeroSkeleton, IconButton, PageHeader } from '../components/ui';
import { startDownload } from '../lib/actions';
import { openAlbumArtwork } from '../lib/coverPicker';
import { useHubEvent } from '../lib/events';
import { needsTrackFile, withRecordingAvailability } from '../lib/findFile';
import { fmtLength, recordTypeLabel, tracksWord, yearOf } from '../lib/format';
import { SourceStatuses } from '../components/SourceStatuses';
import { useSourceRequest } from '../lib/hooks';
import { AlbumHero, catalogLook } from '../components/Album';
import { albumListId } from '../lib/playbackModes';
import { albumPath, artistPath, enc, navigate, useCanonicalPath } from '../lib/router';
import { hasPerm } from '../lib/permissions';
import { useSession } from '../lib/session';
import { imageUrl as menuImage } from '../lib/img';
import { copyImage, copyText } from '../lib/share';
import { openAlbumShare } from '../lib/sharePlaylist';
import { attempt, confirmDialog, toast } from '../lib/ui';

/** A release of the catalog (`/album/<ref>`), in the shape of every list: the head — the cover, the kind of release
 * over its name, the artist, the year, the tracks and their length, ▶ and the shuffle — then a row of buttons
 * (at the top of the page: ⋯ — the link, the release in its catalog, the artist — and «Скачать
 * альбом»), the tracks by their numbers and,
 * under them, the day it came out. */

export function AlbumPage({ refId }: { refId: string }) {
  const { me } = useSession();
  const canEditMeta = hasPerm(me, 'edit_metadata');
  const canEditArt = hasPerm(me, 'edit_artwork');
  const menu = useContextMenu();
  const [rename, setRename] = useState(false);
  const [artistsOpen, setArtistsOpen] = useState(false);
  const [editionsOpen, setEditionsOpen] = useState(false);
  const [rev, setRev] = useState(0);
  const { res, sources } = useSourceRequest(`album:${refId}`, (s, update) => api.album(refId, s, rev > 0, update), rev);
  const artistDestination = useMenuDestination('artist',
    { refId: res.data?.hub_artist_id || res.data?.artist_ref }, res.data?.artist, menu.shown);
  const status = sources.length > 0 && <SourceStatuses sources={sources} label="Статусы источников альбома" />;
  useCanonicalPath(`/album/${enc(refId)}`, res.data?.release_id ? albumPath(res.data) : undefined);
  const [dlBusy, setDlBusy] = useState(false);

  const reloadTimer = useRef<number | undefined>(undefined);

  // New imports may complete tracks of this album: refetch (debounced, bypassing the cache).
  useHubEvent('library', (e) => {
    if (e.kind !== 'imported') return;
    window.clearTimeout(reloadTimer.current);
    reloadTimer.current = window.setTimeout(() => setRev((r) => r + 1), 1500);
  });
  useHubEvent('recording', (event) => res.setData((prev) => {
    if (!prev?.tracks) return prev;
    const tracks = withRecordingAvailability(prev.tracks, event);
    return tracks === prev.tracks ? prev : { ...prev, tracks };
  }));

  const tracks = useMemo(() => withAlbumCover(res.data?.tracks, res.data?.cover_url), [res.data]);
  const mainTracks = useMemo(() => tracks.filter((track) => !track.album_bonus), [tracks]);
  const bonusTracks = useMemo(() => tracks.filter((track) => track.album_bonus), [tracks]);
  const playableTracks = useMemo(() => mainTracks.filter((track) => !needsTrackFile(track)), [mainTracks]);
  const playableBonus = useMemo(() => bonusTracks.filter((track) => !needsTrackFile(track)), [bonusTracks]);
  const discs = useMemo(() => {
    const m = new Map<number, TrackOut[]>();
    for (const t of mainTracks) {
      const d = t.disc_no ?? 1;
      if (!m.has(d)) m.set(d, []);
      m.get(d)!.push(t);
    }
    return [...m.entries()].sort((a, b) => a[0] - b[0]);
  }, [mainTracks]);

  if (res.loading && !res.data)
    return (
      <>
        <PageHeader hero title="Альбом" back="/search" right={status} />
        <HeroSkeleton />
      </>
    );
  if (res.error || !res.data)
    return (
      <>
        <PageHeader hero title="Альбом" back="/search" right={status} />
        <ErrorState text={res.error ?? 'Альбом не найден'} onRetry={() => res.reload()} />
      </>
    );

  const album = res.data;
  const editionCount = album.edition_count ?? 1;
  // an album of one's own: the library's, with no catalog's record — its artists are the person's to say
  const own = album.ref.startsWith('lib:');
  const year = yearOf(album);
  const total = tracks.reduce((s, t) => s + (t.duration_s ?? 0), 0);
  const missing = tracks.filter((t) => !t.owned);
  const owned = tracks.filter((t) => t.owned);
  const markDownloading = (refs: Set<string>) =>
    res.setData((prev) => (prev ? { ...prev, tracks: (prev.tracks ?? []).map((t) => (refs.has(t.ref) ? { ...t, downloading: true } : t)) } : prev));

  const downloadAlbum = async () => {
    setDlBusy(true);
    const r = await startDownload({ album_ref: String(album.release_id ?? album.ref) });
    setDlBusy(false);
    if (r) markDownloading(new Set(missing.map((t) => t.ref)));
  };

  const shareAlbumRef = String(album.release_id ?? album.ref);
  const openTelegramShare = () =>
    openAlbumShare({
      id: shareAlbumRef,
      name: album.title,
      artist: album.artist,
      albumRef: shareAlbumRef,
      cover_url: album.cover_url,
      tracks,
    });

  const share = async () => {
    const url = `${window.location.origin}/#${albumPath(album)}`;
    toast((await copyText(url)) ? 'Ссылка на релиз скопирована' : url, 'success');
  };
  /** The catalog keeps namesakes under one artist: this release is not of the one whose page led here. */
  const namesake = async () => {
    const artistRef = album.artist_ref;
    if (!artistRef) return;
    const ok = await confirmDialog({
      title: `Это другой ${album.artist}?`,
      body: `Каталог держит тёзок под одним исполнителем. «${album.title}» пропадёт со страницы этого исполнителя, из его дискографии и из «Релизов» — у всех на этом сервере. Сами треки останутся доступны. Вернуть можно в «Меню → Скрытое».`,
      okLabel: 'Убрать у исполнителя',
      danger: true,
    });
    if (!ok) return;
    if (await attempt(() => api.namesakesExclude(artistRef, [album.ref]))) toast('Релиз убран у исполнителя', 'success', { label: 'Скрытое', to: '/hidden' });
  };
  const allHere = tracks.length > 0 && missing.length === 0;
  const facts = [year, tracks.length ? tracksWord(tracks.length) : null, total ? fmtLength(total) : null].filter(Boolean);
  const artwork = { albumId: album.library_album_id, catalogRef: album.ref, title: album.title, artist: album.artist, src: album.cover_url, tracks };
  const listId = albumListId(album.ref, album.release_id);

  return (
    <div>
      <ListBar
        title={album.title}
        kind={recordTypeLabel(album.record_type) || 'Альбом'}
        back={album.hub_artist_id || album.artist_ref ? artistPath({ hub_artist_id: album.hub_artist_id, ref: album.artist_ref ?? '' }) : '/search'}
        tracks={playableTracks}
        context="album"
        listId={listId}
        before={(res.loading || sources.some((s) => s.state === 'searching')) ? status : undefined}
        menu={
          <div className="flex items-center">
            <IconButton icon="share" label="Поделиться альбомом" onClick={openTelegramShare} className="text-muted hover:text-fg" />
            <IconButton icon="more" label="Ещё" onClick={menu.fromButton} className="text-muted hover:text-fg" />
          </div>
        }
        pin={
          <PinButton target={{ kind: 'album', path: albumPath(album), title: album.title, artist: album.artist, cover: album.cover_url }} />
        }
        offline={playableTracks.length ? { key: `album:${album.release_id ?? album.ref}`, to: albumPath(album), tracks: playableTracks } : undefined}
        like={
          <LikeButton
            targetType="album"
            refId={String(album.release_id ?? album.ref)}
            title={album.title}
            data={{ title: album.title, artist: album.artist, cover_url: album.cover_url }}
          />
        }
      />
      <div {...menuPressProps(menu.openAt)}><AlbumHero
        album={{ ...catalogLook(album), cover: album.cover_url }}
        mark={album.library_album_id ? { album: album.library_album_id } : null}
        /* everyone the release is credited to, each with their page */
        artists={(album.artists?.length ? album.artists.map((name, i) => ({ name, ref: album.artist_refs?.[i], id: album.hub_artist_ids?.[i] })) : [{ name: album.artist, ref: album.artist_ref, id: album.hub_artist_id }])
          .map((a) => ({ name: a.name, to: a.ref || a.id ? artistPath({ ref: a.ref ?? '', hub_artist_id: a.id }) : null, id: a.id, photo: a.id ? String(a.id) : a.ref }))}
        facts={facts}
        yearMark={<CatalogCorrectionMark corrections={album.corrections} original={album.original_release} />}
        onCover={() => openAlbumArtwork(artwork)}
        tracks={playableTracks}
        listId={listId}
      /></div>

      <section aria-label="Треки" className="pt-2">
        <TrackTable tracks={mainTracks} numbered kind="album">
          {mainTracks.length > 0 && <TrackTableHeader numbered />}
          {discs.map(([disc, list]) => (
            <div key={disc}>
              {discs.length > 1 && <div className="px-4 pb-1 pt-3 text-sm font-semibold text-muted">Диск {disc}</div>}
              {list.map((t, i) => (
                <TrackRow key={t.ref} track={t} number={t.track_no ?? i + 1} queue={playableTracks} rows={mainTracks} />
              ))}
            </div>
          ))}
        </TrackTable>
        {!mainTracks.length && <p className="px-4 py-6 text-center text-muted">Треклист недоступен</p>}
      </section>

      {bonusTracks.length > 0 && (
        <section aria-labelledby="album-bonus-tracks" className="pt-6">
          <h2 id="album-bonus-tracks" className="px-4 pb-2 text-lg font-bold lg:px-6">Дополнительные треки</h2>
          <TrackTable tracks={bonusTracks} kind="album">
            {bonusTracks.map((track) => (
              <TrackRow key={track.ref} track={track} queue={playableBonus} rows={bonusTracks} />
            ))}
          </TrackTable>
        </section>
      )}

      {album.release_date && <p className="px-4 pb-4 pt-4 text-xs text-dim lg:px-6">{new Date(album.release_date).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })}</p>}

      {menu.shown && (
        <ContextMenu
          at={menu.at}
          head={{ title: album.title, sub: album.artist, cover: <Cover src={album.cover_url} size={44} icon="disc" /> }}
          onClose={menu.close}
          entries={[
            tracks.length > 0 && (allHere
              ? { icon: 'download', label: 'В медиатеке', active: true, done: true, disabled: true, onSelect: () => {} }
              : { icon: 'download', label: owned.length ? `Скачать в медиатеку (${missing.length})` : 'Скачать в медиатеку', shortcut: 'D', disabled: dlBusy, onSelect: () => void downloadAlbum() }),
            playableTracks.length > 0 && { icon: 'queue', label: 'Добавить в очередь', shortcut: 'Q', onSelect: () => void addToQueue(playableTracks.map(listenTrack)) },
            'sep',
            (album.artist_ref || album.hub_artist_id) && {
              ...artistDestination,
              label: 'Перейти к исполнителю', shortcut: 'Alt+A',
              onSelect: () => navigate(artistPath({ ref: album.artist_ref ?? '', hub_artist_id: album.hub_artist_id })),
            },
            'sep',
            menuGroup('edit', 'Редактировать альбом', [
              { icon: 'copy', priority: 'title', label: 'Скопировать название', onSelect: () => void copyText(album.title) },
              canEditMeta && { icon: 'edit', priority: 'title', label: own ? 'Переименовать' : 'Названия альбома…', shortcut: 'F2', onSelect: () => setRename(true) },
              canEditMeta && own && album.library_album_id != null && { icon: 'user', label: 'Исполнители…', onSelect: () => setArtistsOpen(true) },
              canEditArt && { icon: 'image', priority: 'cover', label: 'Сменить обложку', onSelect: () => openAlbumArtwork(artwork, 'edit') },
              canEditMeta && {
                icon: 'merge',
                label: 'Слияние',
                detail: editionCount > 2 ? <span className="tabular-nums text-xs text-muted">{editionCount}</span> : undefined,
                onSelect: () => setEditionsOpen(true),
              },
              album.library_album_id != null && { icon: 'history', label: 'История альбома', onSelect: () => navigate(`/history/album/${album.library_album_id}`) },
              'sep',
              album.cover_url && { icon: 'image', priority: 'cover', label: 'Скопировать обложку', onSelect: () => void copyImage(menuImage(album.cover_url)!) },
            ]),
            { icon: 'share', label: 'Поделиться…', onSelect: openTelegramShare },
            { icon: 'link', label: 'Скопировать ссылку', shortcut: 'C', onSelect: () => void share() },
            menuGroup('external', 'Открыть в сервисе',
              // every service that has the release: the catalog its record is of, and the other one where it is too
              (album.links ?? []).filter((x, i, links) => links.findIndex((link) => link.service === x.service) === i).map((x) => ({
                glyph: <BrandIcon service={x.service} size={18} />,
                label: x.service === 'yandex' ? 'Открыть в Яндекс Музыке' : x.service === 'spotify' ? 'Открыть в Spotify' : 'Открыть в Deezer',
                onSelect: () => void window.open(x.url, '_blank', 'noopener,noreferrer'),
              })),
            ),
            canEditMeta && album.artist_ref?.startsWith('dz:') && 'sep',
            canEditMeta && album.artist_ref?.startsWith('dz:') && { icon: 'ban', label: `Это другой ${album.artist}`, danger: true, onSelect: () => void namesake() },
          ]}
        />
      )}
      {artistsOpen && album.library_album_id != null && <AlbumArtists albumId={album.library_album_id} onClose={() => { setArtistsOpen(false); res.reload(true); }} />}
      {editionsOpen && <AlbumEditions album={album} onClose={() => setEditionsOpen(false)} onMerged={(id) => {
        if (id !== album.release_id) navigate(albumPath({ ref: album.ref, release_id: id }));
        setRev((r) => r + 1);
      }} />}
      {rename && <AlbumEdit target={{ ref: String(album.release_id ?? album.ref) }} onClose={() => setRename(false)} onSaved={(saved) => {
        res.setData((prev) => prev && { ...prev, title: saved.title, artist: saved.album_artist,
          artists: saved.album_artist === prev.artist ? prev.artists : [saved.album_artist], library_album_id: saved.album_id });
        res.reload(true);
      }} />}

    </div>
  );
}
