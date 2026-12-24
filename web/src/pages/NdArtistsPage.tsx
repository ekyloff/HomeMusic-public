import { useMemo, useState } from 'react';
import { api } from '../api/client';
import type { NdArtistOut } from '../api/types';
import { ArtistRow, artistLine } from '../components/Artist';
import { ArtistLooksWindow } from '../components/ArtistLooks';
import { ArtistProjects, ArtistWindow, artistHint, useArtistCard } from '../components/ArtistNames';
import { TrackRow, TrackTableHeader } from '../components/catalog';
import { ContextMenu, menuAtButton, menuPressProps, useContextMenu, type MenuAt } from '../components/ContextMenu';
import { NdArtistMenu } from '../components/EntityMenus';
import { Icon } from '../components/Icon';
import { ListBar } from '../components/ListBar';
import { TrackTable } from '../components/TrackTable';
import {
  Empty,
  ErrorState,
  HeroSkeleton,
  IconButton,
  PageHeader,
  SectionTitle,
  SkeletonRows,
  iconButtonClass,
} from '../components/ui';
import { useDesktop } from '../lib/desktop';
import { tracksWord } from '../lib/format';
import { useRememberScrollX } from '../lib/hooks';
import { useSavedListSearch } from '../lib/listSearchStore';
import { ndArtistListId } from '../lib/playbackModes';
import { useHubQuery } from '../lib/query';
import { qk } from '../lib/queryKeys';
import { enc } from '../lib/router';
import { toggleLike, useLiked } from '../lib/stars';
import { seedKey, startWave, useWave } from '../lib/wave';
import { ArtistBanner, ArtistPage } from './Artist';
import { NdAlbumCard } from './NdAlbumsPage';

const albumsWord = (n: number) => {
  const m10 = n % 10, m100 = n % 100;
  const w = m10 === 1 && m100 !== 11 ? 'альбом' : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? 'альбома' : 'альбомов';
  return `${n} ${w}`;
};

export function ArtistsPage() {
  const res = useHubQuery({
    queryKey: qk.library.ndArtists(),
    queryFn: (s) => api.ndArtists(s),
    keep: 'nd-artists',
  });
  const [q, setQ] = useSavedListSearch('/artists');
  const shown = useMemo(() => {
    const needle = q.trim().toLocaleLowerCase('ru');
    return (res.data ?? []).filter((a) => !needle || a.name.toLocaleLowerCase('ru').includes(needle));
  }, [res.data, q]);
  return (
    <div>
      <PageHeader title="Исполнители" back="/more" sub={res.data ? `${res.data.length}` : undefined} toolbar={
        <div className="px-4 pb-2">
          <input className="input" type="search" placeholder="Найти исполнителя" aria-label="Найти исполнителя" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      } />
      {res.loading ? (
        <SkeletonRows />
      ) : res.error ? (
        <ErrorState text={res.error} onRetry={() => res.reload()} />
      ) : !shown.length ? (
        <Empty icon="user" title={q ? 'Никого не нашлось' : 'В библиотеке пока нет исполнителей'} />
      ) : (
        <ul>
          {shown.map((a) => (
            <li key={a.id}>
              <LibArtistRow artist={a} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function LibArtistRow({ artist }: { artist: NdArtistOut }) {
  const menu = useContextMenu();
  return (
    <>
      <ArtistRow
        artist={{ name: artist.name, to: `/lib/artist/${enc(artist.id)}`, photo: artist.cover_url }}
        sub={artistLine(albumsWord(artist.album_count))}
        actions={artist.starred && <Icon name="heart" filled size={16} className="shrink-0 text-accent" />}
        onMenu={menu.openAt}
        className="hover:bg-fg/5"
      />
      {menu.shown && <NdArtistMenu artist={artist} at={menu.at} onClose={menu.close} />}
    </>
  );
}

export function NdArtistPage({ id }: { id: string }) {
  const desktop = useDesktop();
  const artistMenu = useContextMenu();
  const res = useHubQuery({
    queryKey: qk.library.ndArtist(id),
    queryFn: (s) => api.ndArtist(id, s),
    keep: `nd-artist:${id}`,
  });
  const { starting } = useWave();
  const d = res.data;
  const target = { targetType: 'artist' as const, ndId: id, data: { name: d?.artist.name ?? '' } };
  const followed = useLiked(target);
  const [busy, setBusy] = useState(false);
  const row = useRememberScrollX(`nd-artist:${id}`);
  const names = useArtistCard(d && !d.catalog_ref ? d.artist.name : null);
  const [naming, setNaming] = useState<'names' | 'looks' | 'menu' | null>(null);
  const [namingAt, setNamingAt] = useState<MenuAt | null>(null);
  if (res.loading && !d) return (<><PageHeader hero title="Исполнитель" back="/artists" /><HeroSkeleton round /></>);
  if (!d) return (<><PageHeader hero title="Исполнитель" back="/artists" /><ErrorState text={res.error ?? 'Исполнитель не найден'} onRetry={() => res.reload()} /></>);
  if (d.hub_artist_id || d.catalog_ref) {
    return <ArtistPage refId={String(d.hub_artist_id ?? d.catalog_ref)} initialPath={`/lib/artist/${enc(id)}`} />;
  }
  const { artist, albums } = d;
  const tracks = d.tracks ?? [];
  const photo = artist.cover_url ?? albums[0]?.cover_url ?? tracks[0]?.cover_small_url;
  const follow = async () => {
    setBusy(true);
    try {
      await toggleLike(target);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <ListBar
        title={artist.name}
        kind="Артист"
        back="/artists"
        tracks={tracks}
        context="artist"
        listId={ndArtistListId(id)}
        menu={
          names.card ? (
            <button type="button" onClick={(e) => {
              setNamingAt(menuAtButton(e.currentTarget));
              setNaming('menu');
            }} aria-label="Ещё" title="Ещё" className={iconButtonClass('relative !h-10 !w-10 text-muted hover:text-fg')}>
              <Icon name="more" size={22} />
              {artistHint(names.card) && <span aria-hidden="true" className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-ai" />}
            </button>
          ) : undefined
        }
        like={
          <IconButton
            icon="heart"
            filled={followed}
            size={20}
            busy={busy}
            aria-pressed={followed}
            label={followed ? 'Вы подписаны на исполнителя' : 'Подписаться на исполнителя'}
            onClick={() => void follow()}
            className={followed ? '!text-accent' : 'text-muted hover:text-fg'}
          />
        }
      />
      {artistMenu.shown && <NdArtistMenu artist={artist} at={artistMenu.at} onClose={artistMenu.close} />}
      <div {...menuPressProps(artistMenu.openAt)}><ArtistBanner name={artist.name} photo={photo ?? null} sub={[tracks.length ? tracksWord(tracks.length) : null, albums.length ? albumsWord(albums.length) : null, 'только в медиатеке'].filter(Boolean).join(' · ')} /></div>
      <div className="relative z-[1] min-h-[60dvh] bg-bg">
        <div className="flex items-center px-4 pb-3 pt-2.5 lg:px-6">
          <div className="no-scrollbar -ml-2 flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto pr-5 [mask-image:linear-gradient(to_right,#000_calc(100%-1.25rem),transparent)] [&>*]:shrink-0">
            <button
              type="button"
              disabled={starting === seedKey({ nd_artist_id: artist.id })}
              onClick={() => void startWave({ nd_artist_id: artist.id }, 'radio')}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-sm font-semibold text-fg transition hover:bg-fg/[0.08] active:scale-[0.98] disabled:opacity-60"
            >
              <Icon name="wave" size={16} className="text-accent" />
              Волна по исполнителю
            </button>
            {(names.card?.projects?.length ?? 0) > 0 && <span aria-hidden="true" className="mx-1.5 h-3.5 w-px shrink-0 bg-fg/[0.12]" />}
            <ArtistProjects card={names.card} collapse={desktop ? 2 : undefined} />
          </div>
        </div>
        {naming === 'menu' && (
          <ContextMenu
            at={namingAt}
            head={{ title: artist.name, sub: 'Исполнитель' }}
            onClose={() => setNaming(null)}
            entries={[
              { icon: 'user', label: 'Соцсети, проекты и псевдонимы', shortcut: 'F2', dot: !!artistHint(names.card), onSelect: () => setNaming('names') },
              { icon: 'image', label: 'Фото и обложка', onSelect: () => setNaming('looks') },
            ]}
          />
        )}
        <ArtistWindow open={naming === 'names'} card={names.card} onChange={(next) => { names.set(next); res.reload(true); }} onClose={() => setNaming(null)} />
        {naming === 'looks' && names.card && <ArtistLooksWindow artistId={names.card.id} onChanged={() => res.reload()} onClose={() => setNaming(null)} />}

        {tracks.length > 0 && (
          <section aria-label="Треки">
            <SectionTitle page note="в медиатеке">Треки</SectionTitle>
            <TrackTable tracks={tracks} numbered>
              <TrackTableHeader numbered />
              {tracks.map((t, i) => (
                <TrackRow key={t.ref} track={t} number={i + 1} queue={tracks} />
              ))}
            </TrackTable>
          </section>
        )}
        {albums.length > 0 && (
          <section aria-label="Альбомы" className="pb-4">
            <SectionTitle page>Альбомы</SectionTitle>
            <div ref={row} className="no-scrollbar flex gap-4 overflow-x-auto px-4 pb-1 lg:px-6">
              {albums.map((a) => (
                <div key={a.id} className="w-36 shrink-0 lg:w-44">
                  <NdAlbumCard album={a} showArtist={false} />
                </div>
              ))}
            </div>
          </section>
        )}
        {!tracks.length && !albums.length && <Empty icon="user" title="Здесь пока пусто" text="В медиатеке нет треков этого исполнителя." />}
      </div>
    </div>
  );
}
