import { copyImage, copyText } from '../lib/share';
import { openAlbumShare } from '../lib/sharePlaylist';
import { useState } from 'react';
import { api, invalidateCache } from '../api/client';
import type { AlbumEditOut, AlbumEditTarget } from '../api/types';
import { isCommittedEnter } from '../lib/keys';
import { useHubQuery } from '../lib/query';
import { invalidateTrackEdited } from '../lib/queryClient';
import { qk } from '../lib/queryKeys';
import { attempt } from '../lib/ui';
import { AlbumArtists } from './ArtistsEdit';
import { ContextMenu, useContextMenu } from './ContextMenu';
import { Icon } from './Icon';
import { MainStar } from './MainStar';
import { OtherTitles } from './OtherTitles';
import { Button, ErrorState, IconButton, Sheet, Spinner, cx } from './ui';

/** ⋯ of an album of the library: «Названия альбома…» of a catalog's release, «Переименовать» and «Исполнители…» of
 * one's own (the artists of a catalog's release are the catalog's). */
export function LibraryAlbumMenu({ id, title, onSaved, onCover, onMerge, shared, cover }: {
  shared?: ReturnType<typeof useContextMenu>;
  cover?: string | null;
  id: number;
  title: string;
  onSaved: (album: AlbumEditOut) => void;
  onCover?: () => void;
  onMerge?: () => void;
}) {
  const localMenu = useContextMenu();
  const menu = shared ?? localMenu;
  const [open, setOpen] = useState<'names' | 'artists' | null>(null);
  const info = useHubQuery({
    queryKey: qk.catalog.albumEdit(`album:${id}`),
    queryFn: (signal) => api.albumEdit({ album_id: id }, signal),
    enabled: menu.shown,
  });
  const own = info.data ? !info.data.from_catalog : null;
  return (
    <>
      <IconButton icon="more" label="Ещё" onClick={menu.fromButton} />
      {menu.shown && (
        <ContextMenu
          at={menu.at}
          head={{ title, sub: own === false ? 'Альбом из каталога' : own ? 'Свой альбом' : 'Альбом' }}
          onClose={menu.close}
          entries={[
            { icon: 'share', label: 'Поделиться…', onSelect: () => openAlbumShare({ id: `lib:${id}`, name: title, albumRef: `lib:${id}`, cover_url: cover }) },
            { icon: 'copy', priority: 'title', label: 'Скопировать название', onSelect: () => void copyText(title) },
            cover && { icon: 'image', priority: 'cover', label: 'Скопировать обложку', onSelect: () => void copyImage(cover) },
            { icon: 'edit', priority: 'title', label: own === false ? 'Названия альбома…' : 'Переименовать', shortcut: 'F2', onSelect: () => setOpen('names') },
            own && { icon: 'user', label: 'Исполнители…', onSelect: () => setOpen('artists') },
            onCover && { icon: 'image', priority: 'cover', label: 'Сменить обложку', onSelect: onCover },
            onMerge && { icon: 'merge', label: 'Объединить с другим альбомом', onSelect: onMerge },
          ]}
        />
      )}
      {open === 'names' && <AlbumEdit target={{ album_id: id }} onClose={() => setOpen(null)} onSaved={onSaved} />}
      {open === 'artists' && <AlbumArtists albumId={id} onClose={() => setOpen(null)} />}
    </>
  );
}

/** The names of an album: a catalog's release keeps the catalog's names — one is chosen (★), one's own may be added;
 * an album of one's own has every name put right here, and its artists in «Исполнители». */
export function AlbumEdit({ target, onClose, onSaved }: {
  target: AlbumEditTarget;
  onClose: () => void;
  onSaved: (album: AlbumEditOut) => void;
}) {
  const result = useHubQuery({
    queryKey: qk.catalog.albumEdit(JSON.stringify(target)),
    queryFn: (signal) => api.albumEdit(target, signal),
  });
  const info = result.data;
  const [artists, setArtists] = useState(false);
  if (artists && info?.album_id != null) return <AlbumArtists albumId={info.album_id} onClose={onClose} />;
  return (
    <Sheet open onClose={onClose} title={info?.from_catalog ? 'Названия альбома' : 'Переименовать альбом'}>
      {result.error ? <ErrorState text={result.error} onRetry={() => result.reload()} /> : !info ? (
        <div className="flex justify-center py-10"><Spinner className="text-accent" /></div>
      ) : info.from_catalog ? (
        <CatalogNames info={info} target={target} onChanged={result.setData} onSaved={onSaved} onClose={onClose} />
      ) : (
        <OwnNames info={info} target={target} onChanged={result.setData} onSaved={onSaved} onClose={onClose} onArtists={() => setArtists(true)} />
      )}
    </Sheet>
  );
}

function refresh() {
  invalidateCache('/api/catalog/');
  invalidateCache('/api/search');
  invalidateTrackEdited();
}

interface Variant {
  info: AlbumEditOut;
  target: AlbumEditTarget;
  onChanged: (info: AlbumEditOut) => void;
  onSaved: (album: AlbumEditOut) => void;
  onClose: () => void;
}

/** A catalog's release: its names (the catalog's, and one's own added), the one shown chosen by a star. */
function CatalogNames({ info, target, onChanged, onSaved, onClose }: Variant) {
  const [busy, setBusy] = useState(false);
  const run = async (change: () => Promise<AlbumEditOut>, done?: string) => {
    setBusy(true);
    const changed = await attempt(change, done);
    setBusy(false);
    if (!changed) return false;
    onChanged(changed);
    refresh();
    return true;
  };
  return (
    <div className="space-y-4">
      <p className="flex items-center gap-1.5 text-[13px] text-muted"><Icon name="lock" size={14} />{info.album_artist} · альбом из каталога</p>
      <OtherTitles subject="альбом" main={info.title} names={info.names} readOnly={!info.can_edit} busy={busy} maxLength={512}
        onChoose={(name) => void run(() => api.renameAlbum(target, name, info.album_artist), 'Название изменено у всех').then((ok) => ok && onSaved({ ...info, title: name }))}
        onAdd={(name) => run(() => api.addAlbumName(target, name))}
        onRemove={(id) => void run(() => api.dropAlbumName(target, id))} />
      <p className="rounded-xl bg-raised px-3.5 py-3 text-[13px] leading-relaxed text-muted">
        Названия и исполнитель — каталога, их не правят. Звездой выбирают, какое название показывать; своё можно добавить,
        чтобы альбом находился и по нему. Исполнителя переименовывают на его странице — так изменится вся его музыка.
      </p>
      <div className="flex justify-end"><Button onClick={onClose}>Готово</Button></div>
    </div>
  );
}

/** An album of one's own: every name put right in place, the main one (★) is the album's; its artists elsewhere. */
function OwnNames({ info, target, onChanged, onSaved, onClose, onArtists }: Variant & { onArtists: () => void }) {
  const [title, setTitle] = useState(info.title);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [adding, setAdding] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const others = info.names.filter((n) => n.id != null) as (typeof info.names[number] & { id: number })[];
  const run = async (what: string, change: () => Promise<AlbumEditOut>, done?: string) => {
    setBusy(what);
    const changed = await attempt(change, done);
    setBusy(null);
    if (!changed) return null;
    onChanged(changed);
    refresh();
    return changed;
  };
  const putRight = async (id: number, was: string) => {
    const name = (drafts[id] ?? was).trim();
    if (!name || name === was) return;
    if (await run(`name:${id}`, () => api.editAlbumName(target, id, name))) {
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };
  const makeMain = async (name: string) => {
    const saved = await run('main', () => api.renameAlbum(target, name, info.album_artist), 'Название изменено у всех');
    if (saved) {
      setTitle(saved.title);
      onSaved(saved);
    }
  };
  const save = async () => {
    const saved = await run('save', () => api.renameAlbum(target, title.trim(), info.album_artist), 'Название изменено у всех');
    if (!saved) return;
    onSaved(saved);
    onClose();
  };
  const input = 'h-10 min-w-0 flex-1 rounded-lg border border-line bg-raised px-3 text-[15px] focus:border-accent focus:outline-none disabled:opacity-60';
  return (
    <div className="space-y-4">
      <p className="text-[13px] text-muted">Названия — каждое можно исправить; звезда — то, под которым альбом видят все и которое пишется в файлы</p>
      <ul>
        <li className="flex min-h-12 items-center gap-1">
          <MainStar main label="Основное название" title="Основное название: его видят все, оно записано в файлах" />
          <label className="flex min-w-0 flex-1">
            <span className="sr-only">Основное название</span>
            <input className={cx(input, 'font-bold')} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={512} autoComplete="off" disabled={!info.can_edit} />
          </label>
          <span className="w-9 shrink-0" />
        </li>
        {others.map((n) => (
          <li key={n.id} className="flex min-h-12 items-center gap-1">
            <MainStar main={false} disabled={!info.can_edit || !!busy} busy={busy === 'main'} onMake={() => void makeMain(drafts[n.id]?.trim() || n.name)}
              label={`Сделать основным: ${n.name}`} title="Сделать основным" />
            <label className="flex min-w-0 flex-1">
              <span className="sr-only">Название</span>
              <input className={input} value={drafts[n.id] ?? n.name} maxLength={512} autoComplete="off" disabled={!info.can_edit}
                onChange={(e) => setDrafts({ ...drafts, [n.id]: e.target.value })}
                onBlur={() => void putRight(n.id, n.name)}
                onKeyDown={(e) => { if (isCommittedEnter(e)) { e.preventDefault(); void putRight(n.id, n.name); } }} />
            </label>
            {info.can_edit ? (
              <IconButton icon="x" size={14} disabled={!!busy} className="!h-9 !w-9 text-dim hover:text-fg"
                label={`Убрать название: ${n.name}`} title="Убрать" onClick={() => void run(`drop:${n.id}`, () => api.dropAlbumName(target, n.id))} />
            ) : <span className="w-9 shrink-0" />}
          </li>
        ))}
      </ul>
      {info.can_edit && (
        <div className="flex gap-2">
          <input className="input min-w-0 flex-1" placeholder="Ещё название" aria-label="Ещё название" value={adding} maxLength={512} autoComplete="off"
            onChange={(e) => setAdding(e.target.value)}
            onKeyDown={(e) => { if (isCommittedEnter(e) && adding.trim()) { e.preventDefault(); void run('add', () => api.addAlbumName(target, adding.trim())).then((ok) => ok && setAdding('')); } }} />
          <Button small busy={busy === 'add'} disabled={!adding.trim() || !!busy}
            onClick={() => void run('add', () => api.addAlbumName(target, adding.trim())).then((ok) => ok && setAdding(''))}>Добавить</Button>
        </div>
      )}
      {info.album_id != null && info.can_edit && (
        <button type="button" onClick={onArtists} className="flex min-h-14 w-full items-center gap-3 rounded-xl bg-raised px-3.5 py-2 text-left hover:bg-fg/10">
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] font-semibold">Исполнители: {info.album_artist}</span>
            <span className="block text-[12px] text-muted">меняются в отдельном окне «Исполнители»</span>
          </span>
          <Icon name="chevron" size={18} className="text-muted" />
        </button>
      )}
      <p className="text-[13px] text-dim">{info.can_edit ? 'Изменится у всех на этом сервере.' : 'Изменить названия этого альбома может администратор.'}</p>
      {info.can_edit && (
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Отмена</Button>
          <Button busy={busy === 'save'} disabled={!!busy || !title.trim() || title.trim() === info.title} onClick={() => void save()}>Сохранить</Button>
        </div>
      )}
    </div>
  );
}
