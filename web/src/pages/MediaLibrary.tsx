import { useMutation, useMutationState } from '@tanstack/react-query';
import { queryClient } from '../lib/queryClient';
import { refreshPlaylist } from '../lib/querySync';
import { withoutTracks } from '../lib/playlistRemoval';
import { useDesktop } from '../lib/desktop';
import { withAlbumCover } from '../lib/albumTracks';
import { PinButton } from '../components/LibraryMarks';
import { LikeButton } from '../components/LikeButton';
import { OrderEditor, PlaylistOrder, useOrderMode } from '../components/PlaylistOrder';
import { request } from '../api/http';
import { Children, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../api/client';
import type { LikedArtistOut, NdLikedOut, NdSongOut, PlaylistPageOut, TrackOut } from '../api/types';
import { LibraryAlbumMenu } from '../components/AlbumEdit';
import { TrackRow, TrackTableHeader, type ListSort } from '../components/catalog';
import { TrackTable } from '../components/TrackTable';
import { Icon } from '../components/Icon';
import { InlineTagsPanel, ListBar } from '../components/ListBar';
import { useListSearch, type Found } from '../components/ListSearch';
import { CoverView, ownCover } from '../components/PlaylistMenu';
import { menuPressProps, menuAtButton, useContextMenu } from '../components/ContextMenu';
import { NdAlbumMenu } from '../components/EntityMenus';
import { AlbumHero } from '../components/Album';
export { NdAlbumsPage } from './NdAlbumsPage';
export { ArtistsPage, NdArtistPage } from './NdArtistsPage';
import { LIKED_MARK, PlaylistHero, playlistLook } from '../components/Playlist';
import { useSession } from '../lib/session';
import { listChanged, patch, useCardUpdates } from '../lib/cards';
import { QuickTagChips } from '../components/QuickTagChips';
import { SaveSelection, TagFilterChips } from '../components/Tags';
import { Button, Empty, ErrorState, HeroSkeleton, IconButton, PageHeader, SkeletonRows } from '../components/ui';
import { fmtLength, tracksWord } from '../lib/format';
import { usePlayCounts } from '../lib/stats';
import { openAlbumArtwork } from '../lib/coverPicker';
import { useHubEvent } from '../lib/events';
import { needsTrackFile, withRecordingAvailability } from '../lib/findFile';
import { useListSort } from '../lib/listSort';
import { orderedDisplayedTracks, splitDisplayedRows } from '../lib/listOrder';
import { useCoalesced } from '../lib/hooks';
import { useHubQuery } from '../lib/query';
import { qk } from '../lib/queryKeys';
import { enc, navigate, useCanonicalPath, useRoute } from '../lib/router';
import { filterActive, filterOfQuery, filterWords, passes, selectionsChanged, tagKey, useTags, type TagFilter } from '../lib/tags';
import { useSavedTagFilter } from '../lib/tagFilterStore';
import { attempt, confirmDialog, toast, toastError } from '../lib/ui';
import { openPlaylistMenu, playlistMenuProps } from '../lib/playlistMenu';
import { openAlbumShare, openPlaylistShare } from '../lib/sharePlaylist';
import { useSmartPage } from '../lib/smartShuffle';
import { filteredListId, likedListId, ndAlbumListId, playlistListId, selectionListId } from '../lib/playbackModes';
import { titleWithVersion } from '../lib/versionLabels';
import { linkAlbumAlias } from '../lib/stars';
import { PlaylistRecs } from '../components/PlaylistRecs';
import {
  PlaylistMixToolbar,
  PlaylistTransitionSheet,
  TrackMixMetaBadge,
  TransitionConnectorRow,
} from '../components/PlaylistMixSheet';
import { VirtualRows } from '../components/VirtualRows';
import { IOS } from '../lib/listenState';
import { normalizeMixTransition, syncPlaylistMixState, type MixTransitionConfig } from '../lib/playlistMix';

/** The Navidrome library as a player shows it. Songs are `NdSongOut` (owned catalog-like tracks), so `TrackRow` plays them. */

// --- pieces ------------------------------------------------------------------------------------------------

export { Hero, PlayPair } from '../components/PageHero';

/** What else can be done with a list, in a row under its head (nothing: no row). */
function ListActions({ children }: { children?: ReactNode }) {
  if (!Children.toArray(children).length) return null;
  return <div className="flex flex-wrap items-center gap-2 px-4 pb-3 lg:px-6">{children}</div>;
}

/** The rows of a list that the search and the tag filter leave (null: neither is on — the whole list). */
export function useShown(tracks: readonly TrackOut[], found: Found[] | null, filter: TagFilter): Found[] | null {
  const tags = useTags();
  return useMemo(() => {
    if (!filterActive(filter)) return found;
    const base: Found[] = found ?? tracks.map((_, index) => ({ index }));
    return base.filter((f) => {
      const id = tracks[f.index] ? tagKey(tracks[f.index]) : null;
      return passes(id ? tags.map[id] : undefined, filter, tags.byId);
    });
  }, [tracks, found, filter, tags.map, tags.byId]);
}

const songRowKey = (row: { t: TrackOut; i: number }) => `${row.t.ref}:${row.i}`;

export interface SongListMixOptions<T extends TrackOut> {
  enabled: boolean;
  transitions?: Record<string, { preset?: string | null; bars?: number | null }> | null;
  onInspect: (outTrack: T, inTrack: T) => void;
}

export function SongList<T extends TrackOut>({ tracks, extra, found, sort, onSort, period, listId, mix }: { period?: { label: string; of: Record<string, number> }; tracks: readonly T[]; extra?: (t: T, i: number) => Parameters<typeof TrackRow>[0]['menuExtra']; found?: Found[] | null; sort: ListSort; onSort: (next: ListSort) => void; listId?: string | null; mix?: SongListMixOptions<T> }) {
  const setSort = onSort;
  const dated = useMemo(() => tracks.some((t) => t.added_at), [tracks]);
  const counts = usePlayCounts();
  const sortCounts = sort === 'most' || sort === 'least' ? counts : undefined;
  const { ranked, primary, lyrics } = useMemo(
    () => splitDisplayedRows(tracks, found, sort, sortCounts),
    [tracks, found, sort, sortCounts],
  );
  const allRows = useMemo(() => (lyrics.length ? [...primary, ...lyrics] : primary), [primary, lyrics]);
  const displayed = useMemo(() => allRows.map(({ t }) => t), [allRows]);
  const queue = useMemo(() => plays(found || sort ? displayed : tracks), [displayed, tracks, found, sort]);
  if (found && !allRows.length) return <p className="px-4 py-10 text-center text-sm text-muted">Ничего не подходит — ни под поиск, ни под выбранные теги.</p>;
  return (
    <>
      {primary.length > 0 && (
        <TrackTable tracks={displayed} numbered album tags plays added={dated} periodPlays={!!period}>
          <TrackTableHeader numbered album tags plays playsLabel={period?.label} added={dated} sort={ranked ? null : sort} onSort={setSort} />
          <VirtualRows
            items={primary}
            rowKey={songRowKey}
            render={({ t, i }, at) => {
              const mixActive = Boolean(mix?.enabled && !IOS);
              const nextRow = mixActive && at + 1 < primary.length ? primary[at + 1] : null;
              const cfg: MixTransitionConfig = normalizeMixTransition(
                t.library_track_id != null ? mix?.transitions?.[String(t.library_track_id)] : undefined,
              );
              return (
                <>
                  <TrackRow
                    track={t}
                    queue={queue}
                    listId={listId}
                    rows={displayed}
                    showAlbum
                    showTags
                    showPlays
                    playsOf={period ? (period.of[t.nd_song_id ?? ''] ?? 0) : undefined}
                    showAdded={dated}
                    menuExtra={extra?.(t, i)}
                    note={mixActive ? <TrackMixMetaBadge track={t} /> : undefined}
                    index={sort || ranked ? at + 1 : i + 1}
                  />
                  {nextRow && mix && (
                    <TransitionConnectorRow
                      outTrack={t}
                      inTrack={nextRow.t}
                      config={cfg}
                      onOpen={() => mix.onInspect(t, nextRow.t)}
                    />
                  )}
                </>
              );
            }}
          />
        </TrackTable>
      )}
      {lyrics.length > 0 && (
        <section aria-label="По тексту песни" className={primary.length > 0 ? 'pt-4' : undefined}>
          <div className="flex items-center gap-2 px-4 pb-2 text-xs font-semibold uppercase tracking-wider text-muted lg:px-6">
            <Icon name="lyrics" size={14} className="shrink-0 text-accent" />
            <span>По тексту песни</span>
            <span className="tabular-nums text-dim">{lyrics.length}</span>
          </div>
          <TrackTable tracks={displayed} numbered album tags plays added={dated} periodPlays={!!period}>
            {primary.length === 0 && <TrackTableHeader numbered album tags plays playsLabel={period?.label} added={dated} sort={null} onSort={setSort} />}
            <VirtualRows
              items={lyrics}
              rowKey={songRowKey}
              render={({ t, i, line }, at) => (
                <>
                  <TrackRow track={t} queue={queue} listId={listId} rows={displayed} showAlbum showTags showPlays playsOf={period ? (period.of[t.nd_song_id ?? ''] ?? 0) : undefined} showAdded={dated} menuExtra={extra?.(t, i)} index={primary.length + at + 1} />
                  <div className="-mt-1 flex items-center gap-1.5 truncate pb-2 pl-16 pr-4 text-xs text-muted">
                    <Icon name="lyrics" size={13} className="shrink-0 text-accent" />
                    <span className="truncate">{line ? `«${line}»` : 'найдено в тексте'}</span>
                  </div>
                </>
              )}
            />
          </TrackTable>
        </section>
      )}
    </>
  );
}

const plays = <T extends TrackOut>(tracks: readonly T[]): T[] => tracks.filter((t) => !needsTrackFile(t));
const NO_SONGS: NdSongOut[] = [];

// --- pages -------------------------------------------------------------------------------------------------

export function LikedPage({ artistId }: { artistId?: number }) {
  const { me } = useSession();
  const scoped = artistId !== undefined;
  const res = useHubQuery<LikedArtistOut | NdLikedOut>({
    queryKey: qk.library.liked(artistId),
    queryFn: (s) => (scoped ? api.artistLiked(artistId, s) : api.ndLiked(s)),
    keep: scoped ? `liked:artist:${artistId}` : 'liked',
  });
  useSmartPage('liked', null);
  // what only changes cards comes as their own event (`lib/cards.ts`): the list is not read again for it
  // a transfer sends an event per track: the list of thousands is read again once for a burst of them
  const later = useCoalesced(() => res.reload(true));
  useHubEvent('library', (e) => scoped && !listChanged(e) && later());
  useCardUpdates(res.data?.songs, (cards) => res.setData((prev) => {
    if (!prev) return prev;
    const songs = patch(prev.songs, cards);
    return songs === prev.songs ? prev : { ...prev, songs: [...songs] };
  }));
  useHubEvent('recording', (event) => res.setData((prev) => {
    if (!prev) return prev;
    const songs = withRecordingAvailability(prev.songs, event);
    return songs === prev.songs ? prev : { ...prev, songs };
  }));
  const { reload } = res;
  useEffect(() => {
    const wake = () => { if (document.visibilityState === 'visible') reload(true); };
    document.addEventListener('visibilitychange', wake);
    return () => {
      document.removeEventListener('visibilitychange', wake);
    };
  }, [reload]);
  const songs = res.data?.songs ?? NO_SONGS;
  const by = res.data && 'artist_name' in res.data ? res.data : undefined;
  const length = useMemo(() => songs.reduce((sum, t) => sum + (t.duration_s ?? 0), 0), [songs]);
  const title = by ? `Вам нравится · ${by.artist_name}` : scoped ? 'Вам нравится' : 'Любимое';
  const back = scoped ? `/artist/${by?.artist_id ?? artistId}` : '/library';
  const desktop = useDesktop();
  const search = useListSearch(songs);
  const [sort, setSort] = useListSort('liked');
  const [filter, setFilter] = useSavedTagFilter(scoped ? `liked:artist:${artistId}` : 'liked');
  const [tagsOpen, setTagsOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const shown = useShown(songs, search.found, filter);
  const counts = usePlayCounts();
  const sortCounts = sort === 'most' || sort === 'least' ? counts : undefined;
  const songIds = useMemo(() => songs.map(tagKey), [songs]);
  const playing = useMemo(
    () => plays(orderedDisplayedTracks(songs, shown, sort, sortCounts)),
    [songs, shown, sort, sortCounts],
  );

  const listId = likedListId(artistId);
  const effectiveListId = shown ? filteredListId(listId) : listId;
  const tagsCfg = songs.length ? { songIds, filter, onChange: setFilter, onSave: () => setSaving(true), count: shown ? shown.length : songs.length } : undefined;
  const showInlineTags = desktop && tagsOpen && !!tagsCfg;

  return (
    <div>
      {saving && <SaveSelection scope="liked" filter={filter} onClose={() => setSaving(false)} onSaved={(r) => navigate(`/selection/${r.id}`)} />}
      <ListBar
        title={title}
        kind={by ? 'Из «Любимого»' : 'Плейлист'}
        back={back}
        tracks={playing}
        context="liked"
        listId={effectiveListId}
        offline={!scoped && res.data ? { key: 'liked', to: '/liked', tracks: plays(songs) } : undefined}
        search={songs.length ? search : undefined}
        tags={tagsCfg}
        tagsOpen={tagsOpen}
        onTagsToggle={() => setTagsOpen((v) => !v)}
      />
      {res.data && !search.alone && (
        <PlaylistHero
          playlist={{ title, kind: by ? 'Из «Любимого»' : 'Плейлист', owners: [me.username], mark: LIKED_MARK }}
          facts={[tracksWord(songs.length), length ? fmtLength(length) : null]}
          tracks={playing}
          context="liked"
          listId={effectiveListId}
          tagsPanel={showInlineTags ? <InlineTagsPanel tags={tagsCfg!} onClose={() => setTagsOpen(false)} /> : undefined}
        />
      )}
      {res.loading ? (
        res.data ? <SkeletonRows /> : <HeroSkeleton />
      ) : res.error ? (
        <ErrorState text={res.error} onRetry={() => res.reload()} />
      ) : !songs.length ? (
        <Empty icon="heart" title="Пока ничего" text="Нажмите «+» у трека — он окажется здесь." />
      ) : (
        <>
          {!showInlineTags && (
            <QuickTagChips
              songIds={songIds}
              filter={filter}
              onChange={setFilter}
              onSave={() => setSaving(true)}
              count={shown ? shown.length : songs.length}
            />
          )}
          <SongList tracks={songs} found={shown} sort={sort} onSort={setSort} listId={effectiveListId} />
        </>
      )}
    </div>
  );
}

/** «Подборка по тегам» (`/selection/<id>`): a saved filter over «Любимое», a playlist or the whole library — its
 * tracks are found anew each time. `/selection/library?yes=…&no=…` is the same over the whole library, not saved
 * yet (the page of tags opens it). The filter can be changed here and saved again. */
export function SelectionPage({ id }: { id: string }) {
  const { me } = useSession();
  const route = useRoute();
  const tags = useTags();
  const unsaved = id === 'library';
  const selections = useHubQuery({
    queryKey: qk.library.selections(),
    queryFn: (s) => api.tagSelections(s),
    enabled: !unsaved,
    keep: 'selections',
  });
  const sel = { ...selections, data: selections.data?.find((x) => String(x.id) === id) };
  const scope = unsaved ? 'library' : sel.data?.scope;
  const src = useHubQuery({
    queryKey: qk.library.selectionScope(scope ?? ''),
    queryFn: async (s) => {
      if (!scope) return null;
      if (scope === 'liked') return { title: 'Любимое', tracks: (await api.ndLiked(s)).songs };
      if (scope.startsWith('playlist:')) {
        const p = await api.playlist(scope.slice(9), s);
        return { title: p.name, tracks: p.tracks };
      }
      return { title: 'Вся библиотека', tracks: await api.ndSongs(s) };
    },
    enabled: !!scope,
  });
  useHubEvent('recording', (event) => src.setData((prev) => {
    if (!prev) return prev;
    const tracks = withRecordingAvailability(prev.tracks, event);
    return tracks === prev.tracks ? prev : { ...prev, tracks };
  }));
  const laterSrc = useCoalesced(() => src.reload(true));
  useHubEvent('library', laterSrc);
  useHubEvent('reconnect', () => src.reload(true));
  const desktop = useDesktop();
  const [filter, setFilter] = useState<TagFilter>({});
  const [tagsOpen, setTagsOpen] = useState(false);
  const [sort, setSort] = useListSort(`selection:${id}`);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const saved = sel.data?.filter;
  const [prevFilterSrc, setPrevFilterSrc] = useState<{ id: string | undefined; saved: TagFilter | undefined }>({ id, saved });
  if (prevFilterSrc.id !== id || prevFilterSrc.saved !== saved) {
    setPrevFilterSrc({ id, saved });
    setFilter(unsaved ? filterOfQuery(route.query) : (saved ?? {}));
  }
  const tracks = useMemo(() => src.data?.tracks ?? [], [src.data]);
  const search = useListSearch(tracks);
  const shown = useShown(tracks, search.found, filter);
  const counts = usePlayCounts();
  const sortCounts = sort === 'most' || sort === 'least' ? counts : undefined;
  const songIds = useMemo(() => tracks.map(tagKey), [tracks]);
  const changed = !unsaved && !!saved && JSON.stringify(Object.entries(saved).sort(([a], [b]) => a.localeCompare(b))) !== JSON.stringify(Object.entries(filter).sort(([a], [b]) => a.localeCompare(b)));
  const name = unsaved ? 'Вся библиотека' : (sel.data?.name ?? 'Подборка');

  const save = async () => {
    if (!sel.data) return;
    setBusy(true);
    const r = await attempt(() => api.tagSelectionSave(sel.data!.id, { name: sel.data!.name, scope: sel.data!.scope, filter }), 'Подборка обновлена');
    setBusy(false);
    if (r) {
      selections.setData((list) => list?.map((t) => t.id === r.id ? r : t));
      selectionsChanged();
    }
  };
  const drop = async () => {
    if (!sel.data || !(await confirmDialog({ title: `Удалить подборку «${sel.data.name}»?`, body: 'Треки и их теги останутся.', okLabel: 'Удалить', danger: true }))) return;
    if (await attempt(() => api.tagSelectionDelete(sel.data!.id), 'Подборка удалена')) {
      selectionsChanged();
      navigate('/tags', { replace: true });
    }
  };

  if (sel.loading || src.loading) return (<><PageHeader hero title="Подборка" back="/tags" /><HeroSkeleton /></>);
  if (!unsaved && !sel.data) return (<><PageHeader hero title="Подборка" back="/tags" /><ErrorState text={sel.error ?? 'Подборка не найдена'} onRetry={() => sel.reload()} /></>);
  if (!src.data) return (<><PageHeader hero title={name} back="/tags" /><ErrorState text={src.error ?? 'Не удалось получить треки'} onRetry={() => src.reload()} /></>);
  const displayedFound = shown ?? (filterActive(filter) ? [] : null);
  const playing = orderedDisplayedTracks(tracks, displayedFound, sort, sortCounts);
  const list = shown ? shown.map((f) => tracks[f.index]) : tracks;
  const listId = selectionListId(id);
  const effectiveListId = search.found ? (filteredListId(listId) ?? filteredListId('selection')) : listId;
  const selTagsCfg = { songIds, filter, onChange: setFilter, onSave: unsaved ? () => setSaving(true) : undefined, count: list.length };
  const showInlineTags = desktop && tagsOpen;
  return (
    <div>
      {saving && <SaveSelection scope="library" filter={filter} onClose={() => setSaving(false)} onSaved={(r) => navigate(`/selection/${r.id}`, { replace: true })} />}
      <ListBar
        title={name}
        kind={unsaved ? 'Фильтр по тегам' : 'Подборка'}
        back="/tags"
        tracks={playing}
        context="selection"
        listId={effectiveListId}
        pin={!unsaved ? <PinButton target={{ kind: 'playlist', path: `/selection/${enc(id)}`, title: name }} /> : undefined}
        offline={!unsaved && list.length ? { key: `selection:${id}`, to: `/selection/${enc(id)}`, tracks: plays(list) } : undefined}
        search={search}
        tags={selTagsCfg}
        tagsOpen={tagsOpen}
        onTagsToggle={() => setTagsOpen((v) => !v)}
      />
      {!search.alone && <PlaylistHero
        playlist={{ title: name, kind: unsaved ? 'Фильтр по тегам' : 'Подборка по тегам', owners: [me.username], mark: { icon: 'filter' } }}
        facts={[unsaved ? null : src.data.title, filterActive(filter) ? filterWords(filter, tags.byId) : 'теги не выбраны', `${tracksWord(list.length)}${list.length ? ` · ${fmtLength(list.reduce((n, t) => n + (t.duration_s ?? 0), 0))}` : ''}`]}
        tracks={playing}
        context="selection"
        listId={effectiveListId}
        tagsPanel={showInlineTags ? <InlineTagsPanel tags={selTagsCfg} onClose={() => setTagsOpen(false)} /> : undefined}
      />}
      <ListActions>
        {!unsaved && changed && filterActive(filter) && (
          <Button small variant="primary" busy={busy} onClick={() => void save()}>
            Сохранить изменения
          </Button>
        )}
        {!unsaved && <IconButton icon="trash" size={24} label="Удалить подборку" onClick={() => void drop()} className="text-muted hover:text-danger" />}
      </ListActions>
      {!showInlineTags && <TagFilterChips filter={filter} onChange={setFilter} count={list.length} />}
      <SongList tracks={tracks} found={displayedFound} sort={sort} onSort={setSort} listId={effectiveListId} />
    </div>
  );
}

export function PlaylistPage({ id }: { id: string }) {
  const { editing, edit, close } = useOrderMode();
  const res = useHubQuery({
    queryKey: qk.library.playlist(id),
    queryFn: (s) => api.playlist(id, s),
    keep: `playlist:${id}`,
  });
  const mutationKey = ['remove-track', id];
  const pending = useMutationState<number>({
    filters: { mutationKey, status: 'pending' },
    select: (m) => (m.state.variables as { trackId: number }).trackId,
  });
  const p = useMemo(() => res.data && withoutTracks(res.data, new Set(pending)), [res.data, pending]);
  const { mutate } = useMutation({
    mutationKey,
    mutationFn: ({ playlistId, trackId }: { playlistId: string; trackId: number; title: string }) =>
      api.removeFromPlaylist(playlistId, [trackId]),
    onMutate: ({ playlistId }) => queryClient.getQueryCache().find({ queryKey: qk.library.playlist(playlistId) }),
    onSuccess: (_, { playlistId, trackId, title }, original) => {
      const key = qk.library.playlist(playlistId);
      if (!original || queryClient.getQueryCache().find({ queryKey: key }) !== original) return;
      queryClient.setQueryData<PlaylistPageOut>(key, (latest) => latest && withoutTracks(latest, new Set([trackId])));
      refreshPlaylist(playlistId);
      toast('«' + title + '» убран из плейлиста', 'success');
    },
    onError: (error, { playlistId }, original) => {
      if (original && queryClient.getQueryCache().find({ queryKey: qk.library.playlist(playlistId) }) === original) toastError(error);
    },
  });
  const desktop = useDesktop();
  const parent = desktop ? '/playlists' : '/library';
  useSmartPage(`playlist:${id}`, p?.name ?? null);
  // the playlist is the Hub's: every track stands in its place, whether the library has its file yet or not
  const all = useMemo(() => p?.tracks ?? [], [p]);
  const search = useListSearch(all);
  const [sort, setSort] = useListSort(`playlist:${id}`);
  const [viewing, setViewing] = useState(false);
  const [filter, setFilter] = useSavedTagFilter(`playlist:${id}`);
  const [tagsOpen, setTagsOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savingPublic, setSavingPublic] = useState(false);
  const [inspectPair, setInspectPair] = useState<{ out: NdSongOut; in: NdSongOut } | null>(null);
  const shown = useShown(all, search.found, filter);
  const plListId = playlistListId(id);
  useEffect(() => {
    syncPlaylistMixState(plListId, Boolean(p?.mix_enabled), p?.transitions);
  }, [plListId, p?.mix_enabled, p?.transitions]);
  const counts = usePlayCounts();
  const sortCounts = sort === 'most' || sort === 'least' ? counts : undefined;
  const songIds = useMemo(() => all.map(tagKey), [all]);
  const closeCover = useCallback(() => setViewing(false), []);
  // The shared library listener handles playlist changes even while this page is unmounted.
  useCardUpdates(res.data?.tracks, (cards) => res.setData((prev) => {
    if (!prev) return prev;
    const tracks = patch(prev.tracks, cards);
    return tracks === prev.tracks ? prev : { ...prev, tracks: [...tracks] };
  }));
  useHubEvent('recording', (event) => res.setData((prev) => {
    if (!prev) return prev;
    const tracks = withRecordingAvailability(prev.tracks, event);
    return tracks === prev.tracks ? prev : { ...prev, tracks };
  }));
  const remove = (t: NdSongOut) => {
    const trackId = t.library_track_id;
    if (trackId != null && !pending.includes(trackId))
      mutate({ playlistId: id, trackId, title: titleWithVersion(t.title, t) });
  };

  if (res.loading && !p) return (<><PageHeader hero title="Плейлист" back={parent} /><HeroSkeleton /></>);
  if (!p) return (<><PageHeader hero title="Плейлист" back={parent} /><ErrorState text={res.error ?? 'Плейлист не найден'} onRetry={() => res.reload()} /></>);
  const cover = p.cover_url ? `${p.cover_url}&size=600` : p.tracks[0]?.cover_url;
  const playing = plays(orderedDisplayedTracks(all, shown, sort, sortCounts));
  const listId = playlistListId(id);
  const effectiveListId = shown ? filteredListId(listId) : listId;
  const plTagsCfg = !editing && all.length ? { songIds, filter, onChange: setFilter, onSave: () => setSaving(true), count: shown ? shown.length : all.length } : undefined;
  const showInlineTags = desktop && tagsOpen && !!plTagsCfg;
  const isForeignPublic = p.editable === false && p.kind === 'user';
  const toggleSaveForeign = async () => {
    setSavingPublic(true);
    const wasSaved = Boolean(p.saved);
    const ok = await attempt(
      () => (wasSaved ? api.playlistUnsave(id) : api.playlistSave(id)),
      wasSaved ? 'Убрано из вашей медиатеки' : 'Плейлист сохранён в медиатеку',
    );
    setSavingPublic(false);
    if (ok) {
      res.setData((prev) => (prev ? { ...prev, saved: !wasSaved } : prev));
    }
  };
  return (
    <div>
      <ListBar
        title={p.name}
        kind={isForeignPublic && p.owner_name ? `Плейлист · ${p.owner_name}` : 'Плейлист'}
        back={parent}
        tracks={playing}
        context="playlist"
        listId={effectiveListId}
        menu={
          p.editable !== false ? (
            <div className="flex items-center">
              {p.kind === 'user' && (
                <IconButton
                  icon="share"
                  label="Поделиться плейлистом"
                  className="text-muted hover:text-fg"
                  onClick={() => openPlaylistShare({ id, name: p.name, is_public: p.is_public, editable: p.editable, cover_url: p.cover_url, tracks: all })}
                />
              )}
              <IconButton icon="more" label="Ещё" className="text-muted hover:text-fg" onClick={(e) => openPlaylistMenu({ id, name: p.name, is_public: p.is_public, cover_url: p.cover_url }, menuAtButton(e.currentTarget))} />
            </div>
          ) : isForeignPublic ? (
            <div className="flex items-center">
              <IconButton
                icon="share"
                label="Поделиться плейлистом"
                className="text-muted hover:text-fg"
                onClick={() => openPlaylistShare({ id, name: p.name, is_public: p.is_public, editable: false, cover_url: p.cover_url, tracks: all })}
              />
              <IconButton
                icon="heart"
                filled={Boolean(p.saved)}
                busy={savingPublic}
                label={p.saved ? 'Убрать из медиатеки' : 'Сохранить плейлист в медиатеку'}
                className={p.saved ? '!text-accent' : 'text-muted hover:text-fg'}
                onClick={() => void toggleSaveForeign()}
              />
            </div>
          ) : undefined
        }
        pin={<PinButton target={{ kind: 'playlist', path: `/playlist/${enc(id)}`, title: p.name, cover: p.cover_url }} />}
        offline={{ key: `playlist:${id}`, to: `/playlist/${id}`, tracks: plays(all) }}
        search={!editing && all.length ? search : undefined}
        tags={plTagsCfg}
        tagsOpen={tagsOpen}
        onTagsToggle={() => setTagsOpen((v) => !v)}
      />
      {viewing && <CoverView src={cover} title={p.name} playlistId={p.editable !== false ? id : undefined} own={ownCover(p.cover_url)} onClose={closeCover} />}
      {!search.alone && <div {...(p.editable !== false ? playlistMenuProps({ id, name: p.name, is_public: p.is_public, cover_url: p.cover_url }) : {})}><PlaylistHero
        playlist={{ ...playlistLook(p), cover }}
        onCover={() => setViewing(true)}
        facts={[
          isForeignPublic && p.owner_name ? `от ${p.owner_name}` : null,
          p.editable !== false && p.is_public === false ? 'скрытый' : null,
          tracksWord(all.length),
          p.duration_s ? fmtLength(p.duration_s) : null,
        ]}
        tracks={playing}
        context="playlist"
        listId={effectiveListId}
        tagsPanel={showInlineTags ? <InlineTagsPanel tags={plTagsCfg!} onClose={() => setTagsOpen(false)} /> : undefined}
      /></div>}
      {isForeignPublic && p.owner_id != null && !search.alone && (
        <div className="flex flex-wrap items-center gap-2 px-4 pb-3 lg:px-6">
          <Button
            small
            variant={p.saved ? 'outline' : 'primary'}
            icon={p.saved ? 'check' : 'heart'}
            busy={savingPublic}
            onClick={() => void toggleSaveForeign()}
          >
            {p.saved ? 'В моей медиатеке' : 'Сохранить в медиатеку'}
          </Button>
          {p.owner_name && (
            <Button small variant="ghost" icon="user" onClick={() => navigate(`/user/${p.owner_id}`)}>
              Профиль {p.owner_name}
            </Button>
          )}
        </div>
      )}
      {!editing && all.length > 1 && !search.alone && (
        <>
          <PlaylistMixToolbar
            tracks={all}
            mixEnabled={Boolean(p.mix_enabled)}
            editable={p.editable !== false}
            filtered={Boolean(shown || sort)}
            onToggleMix={async (nextEnabled) => {
              const updated = await attempt(
                () => api.playlistSetMix(id, nextEnabled),
                nextEnabled ? 'Режим «Микс» включён' : 'Режим «Микс» выключен',
              );
              if (updated) {
                res.setData((prev) => (prev ? { ...prev, mix_enabled: updated.mix_enabled } : prev));
              }
            }}
            onHarmonicallySorted={async (sortedTracks) => {
              const previous = all.map((t) => t.library_track_id);
              const track_ids = sortedTracks.map((t) => t.library_track_id);
              res.setData({ ...p, tracks: sortedTracks });
              try {
                await request('PUT', '/api/playlists/' + encodeURIComponent(id) + '/order', { json: { previous, track_ids } });
                setSort(null);
                toast('Треки выстроены по темпу и тональности', 'success');
              } catch (e) {
                res.setData((latest) => (latest ? { ...latest, tracks: all } : latest));
                toastError(e);
              } finally {
                res.reload(true);
              }
            }}
          />
          <PlaylistOrder tracks={all} editable={p.editable !== false && !shown} pending={pending.length > 0} sort={sort} setSort={setSort}
            edit={edit} />
        </>
      )}
      {editing ? <OrderEditor rows={all} close={close}
        identify={(t) => String(t.library_track_id)}
        describe={(t) => ({ title: t.title, subtitle: t.artist, album: t.album_title, cover: t.cover_url })}
        save={async (tracks) => {
          const previous = all.map((t) => t.library_track_id);
          const track_ids = tracks.map((t) => t.library_track_id);
          res.setData({ ...p, tracks });
          try {
            await request('PUT', '/api/playlists/' + encodeURIComponent(id) + '/order', { json: { previous, track_ids } });
            setSort(null);
          } catch (e) {
            res.setData((latest) => latest && latest.tracks.length === track_ids.length
              && latest.tracks.every((t, i) => t.library_track_id === track_ids[i]) ? { ...latest, tracks: all } : latest);
            throw e;
          } finally { res.reload(true); }
        }} /> : all.length ? (
        <>
          {saving && <SaveSelection scope={`playlist:${id}`} filter={filter} onClose={() => setSaving(false)} onSaved={(r) => navigate(`/selection/${r.id}`)} />}
          {!showInlineTags && (
            <QuickTagChips
              songIds={songIds}
              filter={filter}
              onChange={setFilter}
              onSave={() => setSaving(true)}
              count={shown ? shown.length : all.length}
            />
          )}
          <SongList
            tracks={all}
            found={shown}
            sort={sort}
            onSort={setSort}
            listId={effectiveListId}
            mix={{
              enabled: Boolean(p.mix_enabled),
              transitions: p.transitions,
              onInspect: (outTrack, inTrack) => setInspectPair({ out: outTrack, in: inTrack }),
            }}
            extra={(t) => [{ icon: 'x', label: 'Убрать из плейлиста', shortcut: 'Del', onClick: () => remove(t) }]}
          />
          {inspectPair && (
            <PlaylistTransitionSheet
              playlistId={id}
              listId={effectiveListId ?? plListId}
              outTrack={inspectPair.out}
              inTrack={inspectPair.in}
              initial={inspectPair.out.library_track_id != null ? p.transitions?.[String(inspectPair.out.library_track_id)] : undefined}
              editable={p.editable !== false}
              onSaved={(trackId, cfg) => {
                res.setData((prev) => {
                  if (!prev) return prev;
                  const nextTransitions = { ...prev.transitions };
                  if (cfg.preset === 'auto' && cfg.bars === 4) delete nextTransitions[String(trackId)];
                  else nextTransitions[String(trackId)] = cfg;
                  return { ...prev, transitions: nextTransitions };
                });
              }}
              onClose={() => setInspectPair(null)}
            />
          )}
          {p.editable !== false && !shown && !search.alone && <PlaylistRecs key={id} playlistId={id} trackCount={all.length} />}
        </>
      ) : (
        <Empty icon="playlist" title="Плейлист пуст" text="Добавляйте треки через ⋯ → «Добавить в плейлист»." />
      )}
    </div>
  );
}

export function NdAlbumPage({ id }: { id: string }) {
  const menu = useContextMenu();
  const res = useHubQuery({
    queryKey: qk.library.ndAlbum(id),
    queryFn: (s) => api.ndAlbum(id, s),
    keep: `nd-album:${id}`,
  });
  const tracks = useMemo(() => withAlbumCover(res.data?.tracks, res.data?.cover_url), [res.data]);
  const releaseId = res.data?.release_id;
  const libraryAlbumId = res.data?.library_album_id;
  useEffect(() => {
    if (releaseId) linkAlbumAlias(id, releaseId);
  }, [id, releaseId]);
  const canonicalPath = releaseId
    ? `/album/${releaseId}`
    : libraryAlbumId != null
      ? `/album/${enc(`lib:${libraryAlbumId}`)}`
      : undefined;
  useCanonicalPath(`/lib/album/${enc(id)}`, canonicalPath);
  if (res.loading) return (<><PageHeader hero title="Альбом" back="/lib/albums" /><HeroSkeleton /></>);
  if (!res.data) return (<><PageHeader hero title="Альбом" back="/lib/albums" /><ErrorState text={res.error ?? 'Альбом не найден'} onRetry={() => res.reload()} /></>);
  const a = res.data;
  const artwork = { albumId: a.library_album_id, title: a.title, artist: a.artist,
    src: a.cover_url?.replace(/size=\d+/, 'size=1000'), tracks };
  const albumRoutePath = a.release_id ? '/album/' + a.release_id : '/lib/album/' + enc(id);
  const shareAlbumRef = a.release_id ? String(a.release_id) : a.library_album_id != null ? `lib:${a.library_album_id}` : undefined;
  const openTelegramShare = () =>
    openAlbumShare({
      id: shareAlbumRef ?? id,
      name: a.title,
      artist: a.artist,
      albumRef: shareAlbumRef,
      ndAlbumId: id,
      cover_url: a.cover_url,
      tracks,
    });
  return (
    <div>
      <ListBar
        title={a.title}
        kind="Альбом"
        back="/lib/albums"
        tracks={tracks}
        context="album"
        listId={ndAlbumListId(id)}
        menu={
          <div className="flex items-center">
            <IconButton icon="share" label="Поделиться альбомом" onClick={openTelegramShare} className="text-muted hover:text-fg" />
            {artwork.albumId != null ? (
              <LibraryAlbumMenu shared={menu} cover={a.cover_url} id={artwork.albumId} title={a.title}
                onCover={() => openAlbumArtwork(artwork, 'edit')}
                onSaved={(saved) => res.setData((prev) => prev && { ...prev, title: saved.title, artist: saved.album_artist })} />
            ) : (
              <IconButton icon="more" label="Ещё" onClick={menu.fromButton} className="text-muted hover:text-fg" />
            )}
          </div>
        }
        pin={
          <PinButton target={{ kind: 'album', path: albumRoutePath, title: a.title, artist: a.artist, cover: a.cover_url }} />
        }
        offline={tracks.length ? { key: `nd-album:${id}`, to: albumRoutePath, tracks } : undefined}
        like={
          <LikeButton targetType="album" ndId={id} refId={a.release_id ? String(a.release_id) : undefined}
            title={a.title} data={{ title: a.title, artist: a.artist, cover_url: a.cover_url }} />
        }
      />
      <div {...menuPressProps(menu.openAt)}><AlbumHero
        album={{ title: a.title, cover: a.cover_url?.replace(/size=\d+/, 'size=600') }}
        mark={a.library_album_id ? { album: a.library_album_id } : null}
        artists={[{ name: a.artist, to: a.artist_id ? `/lib/artist/${enc(a.artist_id)}` : null }]}
        facts={[a.year, tracksWord(a.song_count), a.duration_s ? fmtLength(a.duration_s) : null]}
        onCover={() => openAlbumArtwork(artwork)}
        tracks={tracks}
        listId={ndAlbumListId(id)}
      /></div>
      {menu.shown && artwork.albumId == null && <NdAlbumMenu album={a} at={menu.at} onClose={menu.close} />}
      <TrackTable tracks={tracks} numbered kind="album">
        <ul>
          {tracks.length > 0 && <li><TrackTableHeader numbered /></li>}
          {tracks.map((t, i) => (
            <li key={`${t.nd_song_id}:${i}`}>
              <TrackRow track={t} number={t.track_no ?? i + 1} queue={tracks} />
            </li>
          ))}
        </ul>
      </TrackTable>
    </div>
  );
}
