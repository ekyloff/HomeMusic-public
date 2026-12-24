import './components/shell.css';
import './components/collection.css';
import { useAccent } from './components/Accent';
import { PageScrollbar } from './components/PageScrollbar';
import { startupStep } from './lib/startup';
import { useVersionLabelsSync } from './lib/versionLabels';
import { useTidyMarksSync } from './lib/tidyMarks';
import { setListeningAccount } from './lib/plays';
import { hydrateCoreSnapshots, resetQueryCache, setQueryAccount } from './lib/queryClient';
import { startQuerySync } from './lib/querySync';
import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, UNAUTHORIZED_EVENT, api, errorMessage, isAbort, setApiAccount } from './api/client';
import { clearAccountMessages, toastError } from './lib/ui';
import type { MeOut } from './api/types';
import { lazyNamed } from './components/ErrorBoundary';
import { DesktopPlayer } from './components/DesktopPlayer';
import { PlaybackTransferOffer } from './components/PlaybackDevices';
import { ScrobblerBridge } from './components/ScrobblerBridge';
import { UpdateBanner } from './components/UpdateBanner';
import { MiniPlayer, PlayerSpacer } from './components/MiniPlayer';
import { Sidebar } from './components/Sidebar';
import { closeAccountOverlays, Overlays } from './components/Overlays';
import { SelectionBar } from './components/SelectionBar';
import { TabBar, type Tab } from './components/TabBar';
import { ErrorState, Spinner, cx } from './components/ui';
import { useDesktop } from './lib/desktop';
import { installHorizontalWheel } from './lib/horizontalWheel';
import { useMobileKeyboardOpen, useMobileSearchActive } from './lib/mobileSearch';
import { hubEvents } from './lib/events';
import { isDismissEntry } from './lib/backDismiss';
import { getListenState } from './lib/listenState';
import { isUpload } from './lib/listenTrack';
import { initNativeAndroidBridge, isAndroidBrowser, isNativeAndroid, pushNativeLiked } from './lib/nativeAndroid';
import { useAndroidUpdateState } from './lib/androidUpdate';
import { restoreListening, stopListening, watchManualQueue } from './lib/listen';
import { startNowPlayingReporter } from './lib/nowPlayingReporter';
import { joinJam, watchJam } from './lib/jam';
import { watchPlaybackDevices } from './lib/playbackDevices';
import { restoreWave } from './lib/wave';
import './lib/autoplay';
import { resetInPlaylists, setInPlaylistsAccount } from './lib/inPlaylists';
import { resetPlaybackModes, setPlaybackModesAccount } from './lib/playbackModes';
import { resetReleases } from './lib/releases';
import { isLiked, resetStars, setStarsAccount, subscribeStars, toggleLike } from './lib/stars';
import { refreshLoadedTags, resetTags, setTagsAccount } from './lib/tags';
import { resetPlayCounts } from './lib/stats';
import { clearSelection } from './lib/selection';
import { cancelDragAction } from './lib/dragAction';
import { startActiveDownloads, stopActiveDownloads } from './lib/activeDownloads';
import { SessionContext } from './lib/session';
import { CANONICAL_EVENT, RouteBackground, backgroundRoute, matchPath, navigate, parseHash, useRoute, type Route } from './lib/router';
import { usePagePull } from './lib/topPull';
import { LibraryContextMenu } from './components/LibraryContextMenu';
import { LibraryVisits } from './components/LibraryList';
import { refreshDislikes, resetDislikes } from './lib/dislikes';
import { forgetAccount, initOffline, syncKept } from './lib/offline';
import { getOfflineOwner, setOfflineOwner } from './lib/offlineAudit';
import { clearHeard, initHeard } from './lib/heard';
import { setOfflineWaveAccount } from './lib/offlineWave';

const searchTab = (v: string | null): 'catalog' | 'files' | 'reuploads' =>
  v === 'files' || v === 'reuploads' ? v : 'catalog';

// Route screens and platform-only overlays are code-split so cold start only parses the shell + active route.
const AndroidUpdateSheet = lazyNamed(() => import('./components/AndroidUpdateSheet'), 'AndroidUpdateSheet');
const HomePage = lazyNamed(() => import('./pages/Home'), 'HomePage');
const AlbumPage = lazyNamed(() => import('./pages/Album'), 'AlbumPage');
const ArtistPage = lazyNamed(() => import('./pages/Artist'), 'ArtistPage');
const ArtistNamedPage = lazyNamed(() => import('./pages/Artist'), 'ArtistNamedPage');
const ForYouPage = lazyNamed(() => import('./pages/ForYou'), 'ForYouPage');
const HistoryPage = lazyNamed(() => import('./pages/History'), 'HistoryPage');
const FavoriteAlbumsPage = lazyNamed(() => import('./pages/Library'), 'FavoriteAlbumsPage');
const LibraryPage = lazyNamed(() => import('./pages/Library'), 'LibraryPage');
const LibrarySearchPage = lazyNamed(() => import('./pages/Library'), 'LibrarySearchPage');
const LoginPage = lazyNamed(() => import('./pages/Login'), 'LoginPage');
const ArtistsPage = lazyNamed(() => import('./pages/MediaLibrary'), 'ArtistsPage');
const LikedPage = lazyNamed(() => import('./pages/MediaLibrary'), 'LikedPage');
const NdAlbumPage = lazyNamed(() => import('./pages/MediaLibrary'), 'NdAlbumPage');
const NdAlbumsPage = lazyNamed(() => import('./pages/MediaLibrary'), 'NdAlbumsPage');
const NdArtistPage = lazyNamed(() => import('./pages/MediaLibrary'), 'NdArtistPage');
const PlaylistPage = lazyNamed(() => import('./pages/MediaLibrary'), 'PlaylistPage');
const SelectionPage = lazyNamed(() => import('./pages/MediaLibrary'), 'SelectionPage');
const MorePage = lazyNamed(() => import('./pages/More'), 'MorePage');
const OfflinePage = lazyNamed(() => import('./pages/Offline'), 'OfflinePage');
const MobilePlayerSheet = lazyNamed(() => import('./pages/Player'), 'MobilePlayerSheet');
const PlayerPage = lazyNamed(() => import('./pages/Player'), 'PlayerPage');
const PlaylistsPage = lazyNamed(() => import('./pages/Playlists'), 'PlaylistsPage');
const SearchPage = lazyNamed(() => import('./pages/Search'), 'SearchPage');
const TagsPage = lazyNamed(() => import('./pages/Tags'), 'TagsPage');

const AdminPage = lazyNamed(() => import('./pages/Admin'), 'AdminPage');
const AdminUserPage = lazyNamed(() => import('./pages/AdminUser'), 'AdminUserPage');
const ArtistMapPage = lazyNamed(() => import('./pages/ArtistMapPage'), 'ArtistMapPage');
const BackupPage = lazyNamed(() => import('./pages/Backup'), 'BackupPage');
const DiscographyPage = lazyNamed(() => import('./pages/Discography'), 'DiscographyPage');
const DownloadDetailPage = lazyNamed(() => import('./pages/DownloadDetail'), 'DownloadDetailPage');
const DownloadsPage = lazyNamed(() => import('./pages/Downloads'), 'DownloadsPage');
const EntityHistoryPage = lazyNamed(() => import('./pages/EntityHistory'), 'EntityHistoryPage');
const FilesPage = lazyNamed(() => import('./pages/Files'), 'FilesPage');
const HiddenPage = lazyNamed(() => import('./pages/Hidden'), 'HiddenPage');
const ImportPage = lazyNamed(() => import('./pages/Import'), 'ImportPage');
const ImportsPage = lazyNamed(() => import('./pages/Import'), 'ImportsPage');
const InsightsOverviewPage = lazyNamed(() => import('./pages/insights/Overview'), 'InsightsOverviewPage');
const IntegrationsPage = lazyNamed(() => import('./pages/Integrations'), 'IntegrationsPage');
const LyricsLabPage = lazyNamed(() => import('./pages/LyricsLab'), 'LyricsLabPage');
const LyricsSettingsPage = lazyNamed(() => import('./pages/LyricsSettings'), 'LyricsSettingsPage');
const MixDetailPage = lazyNamed(() => import('./pages/insights/Recs'), 'MixDetailPage');
const OpenPage = lazyNamed(() => import('./pages/Open'), 'OpenPage');
const OutboundPage = lazyNamed(() => import('./pages/Outbound'), 'OutboundPage');
const QualityPage = lazyNamed(() => import('./pages/Quality'), 'QualityPage');
const ServiceChecksPage = lazyNamed(() => import('./pages/ServiceChecks'), 'ServiceChecksPage');
const SharePage = lazyNamed(() => import('./pages/Share'), 'SharePage');
const SpotifyPlaylistPage = lazyNamed(() => import('./pages/SpotifyPlaylist'), 'SpotifyPlaylistPage');
const StatsPage = lazyNamed(() => import('./pages/Stats'), 'StatsPage');
const SubscriptionsPage = lazyNamed(() => import('./pages/Subscriptions'), 'SubscriptionsPage');
const TasteMatrixPage = lazyNamed(() => import('./pages/insights/Matrix'), 'TasteMatrixPage');
const TastePage = lazyNamed(() => import('./pages/Mix'), 'TastePage');
const TidyJournalPage = lazyNamed(() => import('./pages/Tidy'), 'TidyJournalPage');
const TidyPage = lazyNamed(() => import('./pages/Tidy'), 'TidyPage');
const TidyTrustPage = lazyNamed(() => import('./pages/TidyTrust'), 'TidyTrustPage');
const TrackWeightPage = lazyNamed(() => import('./pages/insights/Track'), 'TrackWeightPage');
const UploadPage = lazyNamed(() => import('./pages/Upload'), 'UploadPage');
const WaveDetailPage = lazyNamed(() => import('./pages/insights/Recs'), 'WaveDetailPage');
const AboutPage = lazyNamed(() => import('./pages/WhatsNew'), 'AboutPage');
const WhatsNewPage = lazyNamed(() => import('./pages/WhatsNew'), 'WhatsNewPage');
const UsersPage = lazyNamed(() => import('./pages/Users'), 'UsersPage');
const UserProfilePage = lazyNamed(() => import('./pages/UserProfile'), 'UserProfilePage');
const CommunityMapPage = lazyNamed(() => import('./pages/CommunityMap'), 'CommunityMapPage');

/** How wide a page is on a computer. Nothing: the whole panel — a list of tracks, an artist, an album, a grid,
 * the home: they are made to fill what they are given. 'text': a column in the middle (`--app-w`) — settings, forms,
 * a page of rows to read, which stretched over a wide window is a line of text a metre long. 'wide': the admin's
 * analytics, tables up to their own width. A phone's page is the screen's width whatever this says.
 *
 * It is said here, by the route, once: a page that fills the panel was the exception before, kept in a list by
 * name, and every new one (an artist, an album, the home) came out as a narrow column until somebody noticed. */
type Width = 'text' | 'wide';
type RouteDef = [pattern: string, tab: Tab | null, render: (p: Record<string, string>, r: Route) => ReactNode, width?: Width];

/** The screens of listening: the home, the player, the library. */
const LISTENING_ROUTES: RouteDef[] = [
  ['/home', 'home', () => <HomePage />],
  ['/player', null, () => <PlayerPage />],
  ['/liked/albums', 'library', () => <FavoriteAlbumsPage />],
  ['/liked', 'library', () => <LikedPage />],
  ['/liked/artist/:id', 'library', (p) => <LikedPage key={p.id} artistId={Number(p.id)} />],
  ['/artists', 'library', () => <ArtistsPage />],
  ['/playlist/:id', 'library', (p) => <PlaylistPage key={p.id} id={p.id} />],
  ['/selection/:id', 'library', (p) => <SelectionPage key={p.id} id={p.id} />],
  ['/tags', 'library', () => <TagsPage />, 'text'],
  ['/stats', 'more', () => <StatsPage />, 'text'],
  ['/history', 'more', () => <HistoryPage />],
  ['/hidden', 'more', () => <HiddenPage />, 'text'],
  ['/trash', 'more', () => <FilesPage key="trash" trash />],
  ['/offline', 'more', () => <OfflinePage />, 'text'],
  ['/subscriptions', 'library', () => <SubscriptionsPage />],
  ['/discoveries', 'library', () => <ForYouPage key="weekly" kind="weekly" />],
  ['/integrations', 'more', () => <IntegrationsPage />, 'text'],
  ['/auto/:kind', 'library', (p) => <ForYouPage key={p.kind} kind={p.kind} />],
  ['/lib/albums', 'library', () => <NdAlbumsPage />],
  ['/lib/album/:id', 'library', (p) => <NdAlbumPage key={p.id} id={p.id} />],
  ['/lib/artist/:id', 'library', (p) => <NdArtistPage key={p.id} id={p.id} />],
];

/** Where an unknown or empty route goes. */
const START = '/home';

const ROUTES: RouteDef[] = [
  ...LISTENING_ROUTES,
  ['/search', 'search', (_, r) => <SearchPage initialQuery={r.query.get('q') ?? ''} initialTab={searchTab(r.query.get('tab'))} />],
  ['/spotify/playlist/:id', 'search', (p, r) => <SpotifyPlaylistPage key={p.id} id={p.id} query={r.query.get('q')} />],
  ['/artist/:ref/discography', 'search', (p) => <DiscographyPage key={p.ref} refId={p.ref} />],
  ['/artist/:ref', 'search', (p) => <ArtistPage key={p.ref} refId={p.ref} />],
  ['/artist-named/:name', 'search', (p) => <ArtistNamedPage key={p.name} name={p.name} />],
  ['/album/:ref', 'search', (p) => <AlbumPage key={p.ref} refId={p.ref} />],
  ['/mix/:id', 'library', (p) => <ForYouPage key={`mix:${p.id}`} kind="mix" mix={Number(p.id)} />],
  // «Микс дня» by its name: no mix has the number 0, so the page opens today's
  ['/mix', 'library', () => <ForYouPage key="mix" kind="mix" />],
  ['/taste', 'search', () => <TastePage />, 'text'],
  ['/map/:ref', 'search', (p) => <ArtistMapPage refId={p.ref} />],
  ['/map', 'search', () => <ArtistMapPage />],
  ['/downloads', 'downloads', () => <DownloadsPage />],
  ['/downloads/:id', 'downloads', (p) => <DownloadDetailPage key={p.id} id={Number(p.id)} />, 'wide'],
  ['/library/search', 'library', () => <LibrarySearchPage />],
  ['/library', 'library', () => <LibraryPage />],
  ['/files', 'more', () => <FilesPage key="files" />],
  ['/tidy/journal', 'more', () => <TidyJournalPage />],
  ['/tidy/trust', 'more', () => <TidyTrustPage />],
  ['/tidy', 'more', () => <TidyPage />],
  ['/quality', 'more', () => <QualityPage />],
  ['/upload', 'more', () => <UploadPage />],
  ['/playlists', 'library', () => <PlaylistsPage />],
  ['/file/:id', 'library', (p) => <EntityHistoryPage key={`track:${p.id}`} kind="track" id={Number(p.id)} />, 'text'],
  ['/history/:kind/:id', 'library', (p) => {
    const kind = p.kind === 'album' || p.kind === 'artist' ? p.kind : 'track';
    return <EntityHistoryPage key={`${kind}:${p.id}`} kind={kind} id={Number(p.id)} />;
  }, 'text'],
  ['/import', 'more', (_, r) => <ImportsPage key={r.query.get('from') ?? ''} from={(['yandex', 'spotify', 'vk'] as const).find((x) => x === r.query.get('from')) ?? null} token={r.query.get('token') === '1'} />, 'text'],
  ['/import/:id', 'more', (p) => <ImportPage key={p.id} id={Number(p.id)} />, 'text'],
  ['/more', 'more', () => <MorePage />, 'text'],
  ['/users', 'more', () => <UsersPage />],
  ['/user/me', 'more', () => <UserProfilePage key="me" id="me" />],
  ['/user/:id', 'more', (p) => <UserProfilePage key={p.id} id={Number(p.id)} />],
  ['/community/map', 'more', () => <CommunityMapPage />],
  ['/admin', 'more', () => <AdminPage />],
  ['/admin/backup', 'more', () => <BackupPage />, 'text'],
  ['/admin/outbound', 'more', () => <OutboundPage />, 'wide'],
  ['/admin/about', 'more', () => <AboutPage />, 'text'],
  ['/admin/checks', 'more', () => <ServiceChecksPage />, 'text'],
  ['/whats-new', 'more', () => <WhatsNewPage />, 'text'],
  ['/lyrics-sources', 'more', () => <LyricsSettingsPage />, 'text'],
  ['/lyrics-lab', 'more', () => <LyricsLabPage />, 'wide'],
  ['/admin/user/:id', 'more', (p) => <AdminUserPage key={p.id} id={Number(p.id)} />, 'wide'],
  ['/admin/insights', 'more', () => <InsightsOverviewPage />, 'wide'],
  ['/admin/taste', 'more', () => <TasteMatrixPage />, 'wide'],
  ['/admin/user/:id/track', 'more', (p) => <TrackWeightPage key={p.id} userId={Number(p.id)} />, 'wide'],
  ['/admin/mix/:id', 'more', (p) => <MixDetailPage key={p.id} id={Number(p.id)} />, 'wide'],
  ['/admin/wave/:sid', 'more', (p) => <WaveDetailPage key={p.sid} sid={p.sid} />, 'wide'],
  ['/share', null, () => <SharePage />, 'text'],
  ['/open', null, (_, r) => <OpenPage key={r.full} query={r.query} />, 'text'],
];

const TAB_ROOT: Record<Tab, string> = {
  home: '/home',
  search: '/search',
  downloads: '/downloads',
  library: '/library',
  more: '/more',
};
const lastByTab: Partial<Record<Tab, string>> = {};
const prevByTab: Partial<Record<Tab, string>> = {};

function resolve(route: Route): { tab: Tab | null; node: ReactNode; width?: Width } | null {
  for (const [pattern, tab, render, width] of ROUTES) {
    const params = matchPath(pattern, route.path);
    if (params) return { tab, node: render(params, route), width };
  }
  return null;
}

/** Who was signed in on this device, kept for the next opening: the app opens for them at once, and asks the Hub in
 * the background (`boot`) — without the network, or with one that hangs, it opened only when the Hub answered. The
 * Hub's word wins when it comes: another account, or none (the session gone). Not the e-mail: nothing to show it. */
const ME_KEY = 'hm-me';

function rememberedMe(): MeOut | null {
  try {
    const raw = localStorage.getItem(ME_KEY);
    const me = raw ? (JSON.parse(raw) as MeOut) : null;
    return me && typeof me.id === 'number' && typeof me.username === 'string' ? me : null;
  } catch {
    return null;
  }
}

function rememberMe(me: MeOut | null) {
  try {
    if (me) localStorage.setItem(ME_KEY, JSON.stringify({ ...me, email: undefined }));
    else localStorage.removeItem(ME_KEY);
  } catch {
    /* no storage: the next opening asks the Hub first */
  }
}

export function App() {
  const [initialKnown] = useState<MeOut | null>(() => rememberedMe());
  const [me, setMe] = useState<MeOut | null | undefined>(() => initialKnown ?? undefined);
  const [bootError, setBootError] = useState<string>();
  const route = useRoute();
  // a computer: the sections and the playlists in a panel on the left, the player in a bar along the bottom
  const desktop = useDesktop();
  const accountRef = useRef<number | null>(null);
  const accountChannel = useRef<BroadcastChannel | null>(null);

  useEffect(() => {
    if (!isNativeAndroid()) return;
    const currentLikeTarget = () => {
      const { track, info } = getListenState();
      if (!track || isUpload(track)) return null;
      return {
        trackId: info?.track_id ?? track.library_track_id,
        songId: info?.nd_song_id ?? track.nd_song_id,
        ref: track.ref,
      };
    };
    const currentLiked = () => {
      const target = currentLikeTarget();
      return target ? isLiked(target) : false;
    };
    initNativeAndroidBridge({
      getCurrentLiked: currentLiked,
      onToggleLike: () => {
        const target = currentLikeTarget();
        if (target) void toggleLike(target, true);
      },
      onBack: () => {
        const st = window.history.state as { idx?: number } | null;
        if (isDismissEntry() || (typeof st?.idx === 'number' && st.idx > 0)) {
          window.history.back();
          return true;
        }
        return false;
      },
      onOpenRoute: (path) => navigate(path),
    });
    return subscribeStars(() => pushNativeLiked(currentLiked()));
  }, []);

  // who is signed in is told to what outlives a logout in the page's memory, before that user's screens are shown
  const updateSession = useCallback((next: MeOut | null, opts?: { clearDevice?: boolean }) => {
    const account = next?.id ?? null;
    const clearDevice = opts?.clearDevice === true;
    const prevOwner = getOfflineOwner();
    const switchedUser = account != null && prevOwner != null && prevOwner !== account;
    if (accountRef.current !== account || clearDevice || switchedUser) {
      if (accountRef.current != null || clearDevice || switchedUser) {
        hubEvents.stop();
        stopListening();
        resetQueryCache();
        if (clearDevice) {
          forgetAccount('account_logout');
          void clearHeard();
          setOfflineOwner(null);
        } else if (switchedUser) {
          forgetAccount('account_switch');
          void clearHeard();
        }
        resetStars();
        resetDislikes();
        resetInPlaylists();
        resetReleases();
        resetTags();
        resetPlaybackModes();
        resetPlayCounts();
        clearSelection();
        cancelDragAction();
        closeAccountOverlays();
        clearAccountMessages();
        for (const tab of Object.keys(lastByTab) as Tab[]) delete lastByTab[tab];
      }
      if (account != null) setOfflineOwner(account);
      accountRef.current = account;
      setApiAccount(account);
      if (account != null) hydrateCoreSnapshots();
      setStarsAccount(account);
      setInPlaylistsAccount(account);
      setTagsAccount(account);
      setPlaybackModesAccount(account);
      setOfflineWaveAccount(account, clearDevice || switchedUser);
    }
    rememberMe(next);
    setMe(next);
  }, []);

  const refresh = useCallback(async () => {
    const next = await api.me().catch((e) => {
      console.debug('session refresh failed', e);
      return undefined;
    });
    if (next) updateSession(next);
  }, [updateSession]);

  const runBoot = useCallback(() => {
    api
      .me()
      .then((next) => {
        setBootError(undefined);
        startupStep('hub_said_who');
        updateSession(next);
      })
      .catch((e) => {
        if (isAbort(e)) return;
        if (e instanceof ApiError && e.status === 401) updateSession(null);
        // the Hub not reached: the app opened for whom it knows goes on as it is — the Hub is asked again by what
        // the pages read; nobody known yet: the error, with «Повторить»
        else if (accountRef.current == null) setBootError(errorMessage(e));
      });
  }, [updateSession]);

  const boot = useCallback(() => {
    setBootError(undefined);
    runBoot();
  }, [runBoot]);

  // whom this device knows: opened for them before the first paint, the Hub asked meanwhile
  useLayoutEffect(() => {
    if (initialKnown && accountRef.current !== initialKnown.id) {
      startupStep('opened_for_known');
      accountRef.current = initialKnown.id;
      setOfflineOwner(initialKnown.id);
      setApiAccount(initialKnown.id);
      setQueryAccount(initialKnown.id);
      hydrateCoreSnapshots();
      setStarsAccount(initialKnown.id);
      setInPlaylistsAccount(initialKnown.id);
      setTagsAccount(initialKnown.id);
      setPlaybackModesAccount(initialKnown.id);
      setOfflineWaveAccount(initialKnown.id);
    }
  }, [initialKnown]);
  // the app on screen: its tabs, for somebody
  useEffect(() => { if (me) startupStep('app_on_screen'); }, [me]);
  useEffect(() => installHorizontalWheel(), []);
  useEffect(() => { runBoot(); }, [runBoot]);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('homemusic-account');
    accountChannel.current = channel;
    channel.onmessage = ({ data }) => {
      if (data === accountRef.current) return;
      updateSession(null);
      boot();
    };
    return () => {
      accountChannel.current = null;
      channel.close();
    };
  }, [boot, updateSession]);

  useEffect(() => {
    const account = me?.id ?? null;
    setListeningAccount(account);
    restoreListening(account);
    restoreWave(account);
  }, [me?.id]);

  useEffect(() => {
    const onUnauthorized = () => {
      updateSession(null);
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [updateSession]);

  useEffect(() => {
    if (!me) return;
    const offGenres = hubEvents.on('genres', refreshLoadedTags);
    const offReconnect = hubEvents.on('reconnect', refreshLoadedTags);
    const offLibrary = hubEvents.on('library', ({ kind }) => {
      if (kind === 'imported') refreshLoadedTags();
    });
    hubEvents.start();
    const offQuerySync = startQuerySync();
    const offNowPlaying = startNowPlayingReporter();
    startActiveDownloads();
    return () => {
      offNowPlaying();
      offQuerySync();
      offGenres();
      offReconnect();
      offLibrary();
      stopActiveDownloads();
      hubEvents.stop();
    };
  }, [me]);

  const fullPlayer = route.path === '/player';
  const mobilePlayer = !desktop && fullPlayer;
  const mobileSearch = useMobileSearchActive();
  const mobileKeyboard = useMobileKeyboardOpen();
  const hideMobileDock = mobileSearch || mobileKeyboard;
  const page = useRef<HTMLElement>(null);
  usePagePull(page, me != null && !desktop && !fullPlayer && !hideMobileDock, route.full);
  const background = mobilePlayer ? backgroundRoute() ?? parseHash(START) : null;
  // Keep the previous screen mounted so it shows through as the mobile player slides away.
  const resolved = background ? resolve(background) ?? resolve(parseHash(START)) : resolve(route);
  // Each tab remembers where you were (Spotify-like); tapping the active tab goes to its root.
  const resolvedTab = resolved?.tab;
  useEffect(() => {
    if (background || !resolvedTab) return;
    // Never record a route that a child already redirected away from via useCanonicalPath.
    if (parseHash(window.location.hash).full !== route.full) return;
    if (lastByTab[resolvedTab] && lastByTab[resolvedTab] !== route.full) {
      prevByTab[resolvedTab] = lastByTab[resolvedTab];
    }
    lastByTab[resolvedTab] = route.full;
  }, [background, resolvedTab, route.full]);
  useEffect(() => {
    const onCanonical = (e: Event) => {
      const { from } = (e as CustomEvent<{ from: string; to: string }>).detail ?? {};
      if (!from) return;
      for (const tab of Object.keys(lastByTab) as Tab[]) {
        if (lastByTab[tab] === from) {
          lastByTab[tab] = prevByTab[tab] && prevByTab[tab] !== from ? prevByTab[tab] : TAB_ROOT[tab];
        }
      }
    };
    window.addEventListener(CANONICAL_EVENT, onCanonical);
    return () => window.removeEventListener(CANONICAL_EVENT, onCanonical);
  }, []);
  useEffect(() => {
    if (me && !resolved) navigate(START, { replace: true });
  }, [me, resolved]);

  // what is kept on the device is read once, and what was not fetched to the end goes on
  useEffect(() => {
    void initOffline();
    void initHeard();
  }, []);
  // whom the user does not listen to: the player needs it from the start, to go past their tracks
  const uid = me?.id;
  useAccent(uid);
  useEffect(() => uid != null ? watchManualQueue() : undefined, [uid]);
  // the kept lists, as subscriptions: brought up to date when the app opens for the account
  useEffect(() => { if (uid != null) void initOffline().then(() => syncKept()); }, [uid]);
  useEffect(() => uid != null ? watchPlaybackDevices() : undefined, [uid]);
  useEffect(() => uid != null ? watchJam() : undefined, [uid]);
  useEffect(() => {
    if (uid == null) return;
    const m = route.path.match(/^\/jam\/([A-Za-z0-9]{4,8})$/);
    if (m) {
      void joinJam(m[1]).then(() => navigate('/', { replace: true }));
    }
  }, [uid, route.path]);
  useVersionLabelsSync(uid);
  useTidyMarksSync(uid);
  useEffect(() => {
    if (uid != null) void refreshDislikes(true);
  }, [uid]);
  const logout = useCallback(async () => {
    const account = accountRef.current;
    try {
      await api.logout();
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) toastError(e);
      return;
    }
    if (accountRef.current != null && accountRef.current !== account) return;
    updateSession(null, { clearDevice: true });
    accountChannel.current?.postMessage(null);
    navigate(START, { replace: true });
  }, [updateSession]);

  if (me === undefined) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-4">
        {bootError ? (
          <ErrorState text={`Не удалось связаться с сервером. ${bootError}`} onRetry={boot} />
        ) : (
          <>
            <img src="/icons/icon.svg" alt="" width={72} height={72} className="rounded-2xl" />
            <Spinner className="text-accent" />
          </>
        )}
        <Overlays />
      </div>
    );
  }

  if (me === null) {
    return (
      <>
        <Suspense fallback={<div className="flex min-h-dvh items-center justify-center"><Spinner className="text-accent" /></div>}>
          <LoginPage onLogin={(next) => {
            updateSession(next);
            accountChannel.current?.postMessage(next.id);
          }} />
        </Suspense>
        <Overlays />
      </>
    );
  }

  const playerPage = fullPlayer && !mobilePlayer;
  const panel = desktop && !playerPage;
  // a computer's page fills the panel unless its route says otherwise (`Width`); a phone's is a phone's column
  const width = playerPage ? '' : !panel ? 'max-w-(--app-w)' : resolved?.width === 'text' ? 'max-w-(--app-w)' : resolved?.width === 'wide' ? 'max-w-6xl' : '';
  return (
    <SessionContext.Provider key={me.id} value={{ me, logout, refresh }}>
      <LibraryVisits />
      <LibraryContextMenu />
      <RouteBackground.Provider value={background}>
        <div inert={mobilePlayer}>
          <div className={cx(panel && 'pl-[calc(var(--side-w)+8px)] pr-2 pt-(--page-top)')}>
            <div className={cx(playerPage ? 'h-dvh overflow-hidden' : 'min-h-dvh overflow-x-clip', panel && 'hm-page')}>
              <main ref={page} className={cx('mx-auto', width, playerPage ? 'h-full pb-(--tabbar-h)' : 'pb-[calc(var(--tabbar-h)+16px+env(safe-area-inset-bottom))]')}>
                <Suspense fallback={<div role="status" aria-label="Загрузка страницы" className="mx-5 mt-5 h-8 w-40 rounded-md bg-surface" />}>
                  {resolved?.node}
                </Suspense>
                {!playerPage && <PlayerSpacer />}
              </main>
            </div>
          </div>
          {/* the page's scrollbar at its own edge, not the browser's at the window's (a mouse only) */}
          <PageScrollbar panel={panel} />
          {desktop ? (
            <>
              {panel && <Sidebar active={resolved?.tab ?? null} last={lastByTab} />}
              <DesktopPlayer />
            </>
          ) : !hideMobileDock ? (
            <>
              <MiniPlayer />
              <TabBar active={resolved?.tab ?? null} last={lastByTab} />
            </>
          ) : null}
          {!fullPlayer && <SelectionBar />}
        </div>
      </RouteBackground.Provider>
      {mobilePlayer && (
        <Suspense fallback={null}>
          <MobilePlayerSheet />
        </Suspense>
      )}
      <PlaybackTransferOffer />
      <ScrobblerBridge />
      <UpdateBanner />
      <AndroidUpdateHost />
      <Overlays />
    </SessionContext.Provider>
  );
}

function AndroidUpdateHost() {
  const { manualOpen } = useAndroidUpdateState();
  if (!manualOpen && !isNativeAndroid() && !isAndroidBrowser()) return null;
  return (
    <Suspense fallback={null}>
      <AndroidUpdateSheet />
    </Suspense>
  );
}
