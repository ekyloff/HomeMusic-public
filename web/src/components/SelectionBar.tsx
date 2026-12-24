import { useEffect, useState } from 'react';
import type { PickedTrack } from './PlaylistsButton';
import { tracksWord } from '../lib/format';
import { deleteFiles } from '../lib/deleteFile';
import { addToQueue } from '../lib/manualQueue';
import { useRoute } from '../lib/router';
import { hasPerm } from '../lib/permissions';
import { useSession } from '../lib/session';
import { clearSelection, playable, selData, selectAll, selectedTracks, useSelectionCount } from '../lib/selection';
import { MAX_PLAYLIST_SHARE_TRACKS, openAlbumShare, openPlaylistShare } from '../lib/sharePlaylist';
import { openShare } from '../lib/shareTrack';
import { openTagsSheet } from '../lib/tags';
import { toast } from '../lib/ui';
import { inPlaylists, useMembershipChanges } from '../lib/inPlaylists';
import { isLiked, useLiked } from '../lib/stars';
import { BulkPlaylists, SaveMark } from './PlaylistsButton';
import { IconButton, cx, iconButtonClass } from './ui';

/** What to do with the tracks picked in a list (`lib/selection.ts`): a bar over the player while something is
 * picked. Esc and leaving the page drop the selection. */
export function SelectionBar() {
  const { me } = useSession();
  const canDelete = hasPerm(me, 'delete_files');
  const count = useSelectionCount();
  const route = useRoute();
  const [lists, setLists] = useState<PickedTrack[] | null>(null);
  useLiked({}); // the bar follows where the picked tracks are kept
  useMembershipChanges(count > 0);
  useEffect(() => clearSelection(), [route.path]);
  // Ctrl+A (⌘A): every track of the lists on the screen, not the page's text. Where something is being typed, or a
  // window is open over the page, the keys are that field's and that window's own.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.code !== 'KeyA') return;
      const at = e.target as HTMLElement | null;
      if (at?.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') || document.querySelector('[role="dialog"]')) return;
      if (selectAll()) e.preventDefault();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  useEffect(() => {
    if (!count || lists) return; // while the playlists window is open, Esc closes it, not the selection
    const key = (e: KeyboardEvent) => e.key === 'Escape' && clearSelection();
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [count, lists]);
  if (!count) return null;

  const take = () => {
    const list = selectedTracks();
    clearSelection();
    return list;
  };
  const picked = selectedTracks();
  const likes = picked.map((t) => isLiked({ trackId: t.tag_key ? Number(t.tag_key) : null, songId: t.nd_song_id, ref: t.ref }));
  // as a row's button, for them all: ♥ when every one is in «Любимое», ✓ when every one is kept somewhere, else «+»
  const kept = likes.every(Boolean) ? 'liked' : picked.every((t, i) => likes[i] || inPlaylists(t.nd_song_id)) ? 'listed' : 'none';
  const tagKeys = picked.map((t) => t.tag_key).filter((x): x is string => !!x);
  // the picked tracks the library has files of, by the Hub's ids of them
  const fileIds = picked.filter((t) => t.nd_song_id && t.tag_key && /^\d+$/.test(t.tag_key)).map((t) => Number(t.tag_key));
  const btn = '!h-10 !w-10';
  return (
    <div className="pointer-events-none fixed bottom-[calc(var(--tabbar-h)+var(--player-h,0px)+12px+env(safe-area-inset-bottom))] left-(--side-w) right-0 z-40 flex justify-center px-3" role="region" aria-label="Выбранные треки">
      <div className="anim-up pointer-events-auto flex max-w-full items-center gap-1 rounded-2xl border border-line bg-raised py-1.5 pl-4 pr-1.5 shadow-2xl">
        <span className="mr-2 whitespace-nowrap text-sm font-semibold">{tracksWord(count)}</span>
        <button
          type="button"
          aria-label="В «Любимое» и плейлисты: добавить или убрать"
          title="В «Любимое» и плейлисты"
          onClick={() => setLists(picked.map((t) => ({ ref: t.ref, nd_song_id: t.nd_song_id, key: t.tag_key, data: selData(t) })))}
          className={iconButtonClass(cx('!h-10 !w-10', kept === 'none' ? 'text-muted hover:text-fg' : '!text-accent'))}
        >
          <SaveMark state={kept} size={18} />
        </button>
        <IconButton
          icon="tag"
          size={20}
          label="Теги: поставить или снять"
          onClick={() => (tagKeys.length ? openTagsSheet(tagKeys, '') : toast('Хаб ещё не знает эти треки — добавьте их в плейлист или «Любимое»', 'info'))}
          className={cx(btn, 'text-muted hover:text-fg')}
        />
        <IconButton
          icon="queue"
          size={20}
          label="В очередь"
          onClick={async () => {
            const list = take();
            const n = await addToQueue(playable(list));
            if (n) toast(`В очереди: ${tracksWord(n)}`, 'success');
          }}
          className={cx(btn, 'text-muted hover:text-fg')}
        />
        <IconButton
          icon="share"
          size={20}
          label="Поделиться"
          onClick={() => {
            if (fileIds.length >= 1 && fileIds.length <= MAX_PLAYLIST_SHARE_TRACKS && fileIds.length === picked.length) {
              const plMatch = /^\/playlist\/(\d+)$/.exec(route.path);
              if (plMatch) {
                clearSelection();
                openPlaylistShare({ id: plMatch[1], name: 'Плейлист', initialTrackIds: fileIds });
                return;
              }
              const albumMatch = /^\/album\/([^/]+)$/.exec(route.path);
              if (albumMatch) {
                const ref = decodeURIComponent(albumMatch[1]);
                clearSelection();
                openAlbumShare({ id: ref, name: 'Альбом', albumRef: ref, initialTrackIds: fileIds });
                return;
              }
              const ndAlbumMatch = /^\/lib\/album\/([^/]+)$/.exec(route.path);
              if (ndAlbumMatch) {
                const ndId = decodeURIComponent(ndAlbumMatch[1]);
                clearSelection();
                openAlbumShare({ id: ndId, name: 'Альбом', ndAlbumId: ndId, initialTrackIds: fileIds });
                return;
              }
            }
            openShare(take());
          }}
          className={cx(btn, 'text-muted hover:text-fg')}
        />
        {canDelete && fileIds.length > 0 && (
          <IconButton
            icon="trash"
            size={20}
            label="Удалить файлы с сервера"
            onClick={() => void deleteFiles(fileIds).then((gone) => gone && clearSelection())}
            className={cx(btn, 'text-muted hover:text-danger')}
          />
        )}
        <span className="mx-1 h-6 w-px bg-line" aria-hidden="true" />
        <IconButton icon="x" size={18} label="Снять выделение" onClick={clearSelection} className={cx(btn, 'text-muted hover:text-fg')} />
      </div>
      {lists && (
        <div className="pointer-events-auto">
          {/* done with them: the bar goes — as after «В очередь» and «Поделиться»; only closed: they stay picked */}
          <BulkPlaylists tracks={lists} onClose={() => setLists(null)} onDone={clearSelection} />
        </div>
      )}
    </div>
  );
}
