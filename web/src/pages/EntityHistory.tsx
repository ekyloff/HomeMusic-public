import { useState } from 'react';
import { api } from '../api/client';
import type { EntityHistoryOut, HistoryActorKind, HistoryEntityType, HistoryEventOut, TrackFileOut } from '../api/types';
import { fileWords } from '../components/FileInfo';
import { Icon, type IconName } from '../components/Icon';
import { MainStar } from '../components/MainStar';
import { ServiceIcon } from '../components/ServiceBadge';
import { Button, Cover, Empty, ErrorState, IconButton, Loading, PageHeader, SectionTitle, cx } from '../components/ui';
import { fmtWhen, providerLabel } from '../lib/format';
import { fileTaken } from '../lib/listen';
import { useHubQuery } from '../lib/query';
import { invalidateTrackEdited } from '../lib/queryClient';
import { qk } from '../lib/queryKeys';
import { Link } from '../lib/router';
import { attempt } from '../lib/ui';
import { Journal } from './DownloadDetail';

const PAGE_TITLE: Record<HistoryEntityType, string> = {
  track: 'История трека',
  album: 'История альбома',
  artist: 'История исполнителя',
};

const CATEGORIES: Record<HistoryEntityType, Array<{ id: string; label: string }>> = {
  track: [
    { id: '', label: 'Всё' },
    { id: 'meta', label: 'Метаданные' },
    { id: 'file', label: 'Файл' },
    { id: 'cover', label: 'Обложка' },
    { id: 'lyrics', label: 'Текст' },
    { id: 'link', label: 'Версии и слияния' },
    { id: 'tags', label: 'Теги и звук' },
    { id: 'birth', label: 'Появление' },
  ],
  album: [
    { id: '', label: 'Всё' },
    { id: 'meta', label: 'Метаданные' },
    { id: 'cover', label: 'Обложка' },
    { id: 'merge', label: 'Слияния' },
    { id: 'birth', label: 'Появление' },
  ],
  artist: [
    { id: '', label: 'Всё' },
    { id: 'meta', label: 'Имена и профили' },
    { id: 'cover', label: 'Фото и баннер' },
    { id: 'merge', label: 'Слияния' },
    { id: 'birth', label: 'Появление' },
  ],
};

const ACTORS: Array<{ id: string; label: string }> = [
  { id: '', label: 'Все авторы' },
  { id: 'user', label: 'Люди' },
  { id: 'ai', label: 'ИИ' },
  { id: 'rule', label: 'Правила' },
  { id: 'system', label: 'Высшие силы' },
];

const FIELD_NAMES: Record<string, string> = {
  title: 'Название',
  artist: 'Исполнитель',
  album: 'Альбом',
  album_artist: 'Исполнитель альбома',
  album_id: 'Альбом',
  year: 'Год',
  track_no: 'Номер трека',
  disc_no: 'Диск',
  genre: 'Жанр',
  producer: 'Продюсер',
  version_label: 'Метка версии',
  version_of: 'Версия песни',
  version_added: 'Добавлена версия',
  different_song_from: 'Отвязано от версий',
  main: 'Основное имя',
  name: 'Псевдоним',
  profile: 'Профиль в каталоге',
  cover: 'Обложка',
  photo: 'Фото',
  banner: 'Баннер',
  bpm: 'Темп (BPM)',
  musical_key: 'Тональность',
  instrumental: 'Инструментал',
  offset_ms: 'Сдвиг караоке',
  merged: 'Слияние',
  unmerged: 'Разделение',
};

const LYRICS_KINDS: Record<string, string> = {
  word: 'пословное караоке',
  synced: 'с таймингами',
  plain: 'обычный текст',
  none: 'нет текста',
};

const EVENT_TITLES: Record<string, string> = {
  'track.created': 'Трек появился в библиотеке',
  'album.created': 'Альбом появился в библиотеке',
  'artist.created': 'Исполнитель появился в библиотеке',
  'file.added': 'Добавлен аудиофайл',
  'file.main': 'Сменён главный файл',
  'file.trashed': 'Файл отправлен в корзину',
  'file.restored': 'Файл возвращён из корзины',
  'file.lost': 'Файл пропал с диска',
  'meta.edited': 'Изменены метаданные',
  'artist.renamed': 'Сменено основное имя',
  'artist.alias_added': 'Добавлено написание имени',
  'cover.changed': 'Сменена обложка',
  'photo.changed': 'Сменено фото',
  'banner.changed': 'Сменён баннер',
  'album.assigned': 'Изменена привязка к альбому',
  'version.linked': 'Привязан как версия песни',
  'version.added': 'Добавлена версия трека',
  'version.unlinked': 'Отвязан от версий',
  'version.labeled': 'Изменена метка версии',
  'tags.updated': 'Обновлены теги',
  'audio.analyzed': 'Анализ звучания',
  'lyrics.updated': 'Обновлён текст песни',
  'lyrics.offset': 'Откалиброван сдвиг текста',
  'track.merged': 'Объединён с дублем',
  'album.merged': 'Объединён с альбомом',
  'artist.merged': 'Объединён с исполнителем',
};

const WHY_TEXT: Record<string, string> = {
  download: 'Скачан загрузчиком',
  upload: 'Загружен вручную',
  picked: 'Выбран другой файл',
  upgrade: 'Автоматическая замена на лучшее качество',
  listener: 'Изменено слушателем',
  revert: 'Откат замены',
  double: 'Объединение дублей',
  missing: 'Файл не найден на диске',
};

function catIcon(category: string, kind: string): IconName {
  if (category === 'file') return 'note';
  if (category === 'cover') return 'image';
  if (category === 'lyrics') return 'lyrics';
  if (category === 'tags') return kind === 'audio.analyzed' ? 'sparkle' : 'tag';
  if (category === 'merge') return 'merge';
  if (category === 'link') return 'disc';
  if (category === 'birth') return 'history';
  return 'edit';
}

function dayHeader(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((today - target) / 86_400_000);
  if (diffDays === 0) return 'Сегодня';
  if (diffDays === 1) return 'Вчера';
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined });
}

function fmtVal(field: string, val: unknown, meta: Record<string, unknown>, side: 'from' | 'to'): string {
  if (field === 'album_id') {
    const label = side === 'from' ? meta.album_from : meta.album_to;
    if (typeof label === 'string' && label) return label;
    return typeof val === 'number' || typeof val === 'string' ? `альбом #${val}` : 'без альбома';
  }
  if (field === 'cover') {
    if (val === 'new') return 'своя обложка';
    if (val === 'album') return 'обложка альбома';
  }
  if (field === 'lyrics_kind' && typeof val === 'string') return LYRICS_KINDS[val] ?? val;
  if (field === 'instrumental') return val ? 'да (без слов)' : 'нет';
  if (field === 'offset_ms' && typeof val === 'number') return `${val >= 0 ? '+' : ''}${val} мс`;
  if (val == null || val === '') return '—';
  if (Array.isArray(val)) return val.map((x) => (typeof x === 'string' || typeof x === 'number' ? String(x) : JSON.stringify(x))).join(', ') || '—';
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return String(val);
  return JSON.stringify(val);
}

/** Unified history page (`/file/:id` for tracks, `/history/:kind/:id` for tracks, albums, and artists). */
export function EntityHistoryPage({ kind, id }: { kind: HistoryEntityType; id: number }) {
  const [category, setCategory] = useState('');
  const [actor, setActor] = useState('');
  const [extra, setExtra] = useState<HistoryEventOut[]>([]);
  const [moreCursor, setMoreCursor] = useState<number | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const res = useHubQuery({
    queryKey: qk.library.history(kind, id, category, actor),
    queryFn: (s) => api.entityHistory(kind, id, {
      ...(category ? { category } : {}),
      ...(actor ? { actor } : {}),
      limit: 80,
    }, s),
  });

  const d: EntityHistoryOut | undefined = res.data;
  const events = d ? [...d.events, ...extra] : [];
  const nextCursor = moreCursor !== undefined ? moreCursor : (d?.has_more ? d.next_before_id : null);

  const resetFilter = (nextCat: string, nextActor: string) => {
    setCategory(nextCat);
    setActor(nextActor);
    setExtra([]);
    setMoreCursor(undefined);
  };

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    const page = await attempt(() => api.entityHistory(kind, id, {
      ...(category ? { category } : {}),
      ...(actor ? { actor } : {}),
      limit: 80,
      before_id: nextCursor,
    }));
    setLoadingMore(false);
    if (page) {
      setExtra((prev) => [...prev, ...page.events]);
      setMoreCursor(page.has_more ? page.next_before_id : null);
    }
  };

  const act = async (key: string, fn: () => Promise<unknown>, done: string, switchedTrackFileId?: number) => {
    setBusy(key);
    const ok = await attempt(fn, done);
    setBusy(null);
    if (ok) {
      if (switchedTrackFileId != null) {
        invalidateTrackEdited();
        fileTaken(switchedTrackFileId);
      }
      setExtra([]);
      setMoreCursor(undefined);
      res.reload();
    }
  };

  const grouped: Array<{ day: string; items: HistoryEventOut[] }> = [];
  for (const ev of events) {
    const label = dayHeader(ev.at);
    const last = grouped[grouped.length - 1];
    if (last && last.day === label) last.items.push(ev);
    else grouped.push({ day: label, items: [ev] });
  }

  return (
    <div className="pb-12">
      <PageHeader
        title={PAGE_TITLE[kind]}
        sub={d ? (d.subtitle ? `${d.subtitle} — ${d.title}` : d.title) : undefined}
        back="/library"
      />
      {res.loading && !d ? (
        <Loading />
      ) : !d ? (
        <ErrorState text={res.error ?? 'Запись не найдена'} onRetry={() => res.reload()} />
      ) : (
        <>
          <div className="mx-4 mb-4 flex items-center gap-3 rounded-2xl bg-surface p-3">
            <Cover src={d.cover_url} size={56} round={kind === 'artist'} icon={kind === 'artist' ? 'user' : kind === 'album' ? 'disc' : 'note'} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-base font-semibold">{d.title}</div>
              {d.subtitle && <div className="truncate text-sm text-muted">{d.subtitle}</div>}
              <div className="mt-0.5 text-xs text-dim">В библиотеке с {fmtWhen(d.created_at)}</div>
            </div>
          </div>

          {kind === 'track' && (
            <section aria-label="Файлы сейчас" className="mb-4">
              <SectionTitle>Файлы сейчас</SectionTitle>
              {d.files.length ? (
                d.files.map((f) => (
                  <FileCard
                    key={f.id}
                    trackId={d.entity_id}
                    file={f}
                    busy={busy}
                    onMain={() => void act(`main:${f.id}`, () => api.makeFileMain(d.entity_id, f.id), 'Теперь играет этот файл', d.entity_id)}
                    onTrash={() => void act(`trash:${f.id}`, () => api.trashFile(d.entity_id, f.id), `Файл в корзине: вернуть можно ${d.trash_days} дн.`)}
                  />
                ))
              ) : (
                <p className="mx-4 rounded-xl bg-surface px-4 py-3 text-sm text-muted">У трека пока нет скачанного файла</p>
              )}
            </section>
          )}

          <div className="mx-4 mb-2 flex flex-wrap gap-1.5">
            {CATEGORIES[kind].map((c) => (
              <button
                key={c.id || 'all'}
                type="button"
                onClick={() => resetFilter(c.id, actor)}
                className={cx(
                  'rounded-full px-3 py-1 text-xs font-medium transition-colors',
                  category === c.id ? 'bg-accent text-on-accent' : 'bg-surface text-muted hover:text-fg',
                )}
              >
                {c.label}
              </button>
            ))}
          </div>

          <div className="mx-4 mb-4 flex flex-wrap gap-1.5">
            {ACTORS.map((a) => (
              <button
                key={a.id || 'all'}
                type="button"
                onClick={() => resetFilter(category, a.id)}
                className={cx(
                  'rounded-full border px-2.5 py-0.5 text-xs transition-colors',
                  actor === a.id
                    ? 'border-accent/60 bg-accent/15 text-accent'
                    : 'border-line bg-transparent text-dim hover:text-fg',
                )}
              >
                {a.label}
              </button>
            ))}
          </div>

          {!events.length ? (
            <Empty icon="history" title="Событий пока нет" text={category || actor ? 'Попробуй сбросить фильтры' : undefined} />
          ) : (
            grouped.map((g) => (
              <section key={g.day} className="mb-4">
                <SectionTitle>{g.day}</SectionTitle>
                <div className="mx-4 space-y-2">
                  {g.items.map((ev) => (
                    <EventCard
                      key={ev.id}
                      ev={ev}
                      busy={busy}
                      onRestore={() => void act(`restore:${ev.id}`, () => api.restoreFile(d.entity_id, ev.id), 'Файл возвращён и играет', d.entity_id)}
                      onRevert={() => ev.ref_id != null && void act(`revert:${ev.ref_id}`, () => api.tidyDecide(ev.ref_id!, 'revert'), 'Правка откачена')}
                    />
                  ))}
                </div>
              </section>
            ))
          )}

          {nextCursor != null && (
            <div className="mx-4 mt-4 flex justify-center">
              <Button variant="outline" small busy={loadingMore} onClick={() => void loadMore()}>
                Показать более ранние
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ActorBadge({ kind, name, isMe, via }: { kind: HistoryActorKind; name: string | null; isMe: boolean; via: string | null }) {
  const viaNote = via === 'tidy:ai' ? 'подтвердил ИИ' : via === 'tidy:rule' ? 'подтвердил правило' : via === 'tidy:revert' ? 'откат' : null;
  if (kind === 'user') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-fg/10 px-2 py-0.5 text-[11px] font-medium text-fg">
        <Icon name="user" size={11} />
        <span>{isMe ? 'Вы' : name || 'Пользователь'}</span>
        {viaNote && <span className="text-muted">· {viaNote}</span>}
      </span>
    );
  }
  if (kind === 'ai') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-ai/15 px-2 py-0.5 text-[11px] font-medium text-ai">
        <Icon name="sparkle" size={11} />
        <span>{name ? `ИИ · ${name}` : 'ИИ'}</span>
      </span>
    );
  }
  if (kind === 'rule') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-fg/10 px-2 py-0.5 text-[11px] font-medium text-muted">
        <span>{name ? `Правило · ${name}` : 'Правило'}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-warn/15 px-2 py-0.5 text-[11px] font-medium text-warn">
      <span>{name ? `Высшие силы · ${name}` : 'Высшие силы'}</span>
    </span>
  );
}

function EventCard({
  ev,
  busy,
  onRestore,
  onRevert,
}: {
  ev: HistoryEventOut;
  busy: string | null;
  onRestore: () => void;
  onRevert: () => void;
}) {
  const title = EVENT_TITLES[ev.kind] ?? ev.kind;
  const diffEntries = Object.entries(ev.diff ?? {}).filter(([k]) => k !== 'tags_added' && k !== 'tags_removed');
  const tagsAdded = Array.isArray(ev.diff?.tags_added) ? (ev.diff.tags_added as unknown[]).map(String) : [];
  const tagsRemoved = Array.isArray(ev.diff?.tags_removed) ? (ev.diff.tags_removed as unknown[]).map(String) : [];
  const fileMeta = (ev.meta?.file && typeof ev.meta.file === 'object' ? ev.meta.file : null) as
    | { source?: string | null; codec?: string | null; bitrate_kbps?: number | null }
    | null;
  const fileName = typeof ev.meta?.file_name === 'string' ? ev.meta.file_name : null;
  const whyCode = typeof ev.meta?.why === 'string' ? ev.meta.why : '';
  const reasonText = ev.reason || (whyCode ? WHY_TEXT[whyCode] : null);
  const lyrSource = ev.category === 'lyrics' && typeof ev.meta?.source === 'string' ? ev.meta.source : null;

  return (
    <div className="rounded-2xl bg-surface px-4 py-3">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-fg/10 text-muted">
          <Icon name={catIcon(ev.category, ev.kind)} size={16} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold">{title}</span>
            <span className="text-xs tabular-nums text-dim">{fmtWhen(ev.at)}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <ActorBadge kind={ev.actor_kind} name={ev.actor_name} isMe={ev.actor_is_me} via={ev.via} />
            {ev.merged_from_id != null && (
              <span className="rounded-full bg-fg/5 px-2 py-0.5 text-[11px] text-dim">
                до слияния (#{ev.merged_from_id})
              </span>
            )}
            {lyrSource && (
              <span className="rounded-full bg-fg/5 px-2 py-0.5 text-[11px] text-muted">
                источник: {lyrSource}
              </span>
            )}
          </div>

          {fileMeta && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted">
              {fileMeta.source && <ServiceIcon service={fileMeta.source} size={14} />}
              <span>
                {[fileWords(fileMeta), fileMeta.source ? providerLabel(fileMeta.source) : null, fileName].filter(Boolean).join(' · ')}
              </span>
            </div>
          )}

          {diffEntries.length > 0 && (
            <div className="mt-2 space-y-1 text-xs">
              {diffEntries.map(([field, raw]) => {
                const pair = Array.isArray(raw) && raw.length === 2 ? raw : [null, raw];
                const label = FIELD_NAMES[field] ?? field;
                const fromText = fmtVal(field, pair[0], ev.meta, 'from');
                const toText = fmtVal(field, pair[1], ev.meta, 'to');
                return (
                  <div key={field} className="flex flex-wrap items-baseline gap-1.5">
                    <span className="text-dim">{label}:</span>
                    {pair[0] != null && pair[0] !== '' && (
                      <>
                        <span className="text-muted line-through">{fromText}</span>
                        <span className="text-dim">→</span>
                      </>
                    )}
                    <span className="font-medium text-fg">{toText}</span>
                  </div>
                );
              })}
            </div>
          )}

          {(tagsAdded.length > 0 || tagsRemoved.length > 0) && (
            <div className="mt-2 flex flex-wrap gap-1">
              {tagsAdded.map((t) => (
                <span key={`+${t}`} className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent">
                  +{t}
                </span>
              ))}
              {tagsRemoved.map((t) => (
                <span key={`-${t}`} className="rounded-full bg-fg/10 px-2 py-0.5 text-[11px] text-muted line-through">
                  {t}
                </span>
              ))}
            </div>
          )}

          {reasonText && <p className="mt-1.5 text-xs text-muted">{reasonText}</p>}

          {(ev.can_restore || ev.can_revert_proposal || ev.download_id != null) && (
            <div className="mt-2.5 flex flex-wrap gap-2">
              {ev.can_restore && (
                <Button small variant="outline" busy={busy === `restore:${ev.id}`} disabled={!!busy} onClick={onRestore}>
                  Вернуть из корзины
                </Button>
              )}
              {ev.can_revert_proposal && ev.ref_id != null && (
                <Button small variant="outline" busy={busy === `revert:${ev.ref_id}`} disabled={!!busy} onClick={onRevert}>
                  Откатить
                </Button>
              )}
              {ev.download_id != null && (
                <Link to={`/downloads/${ev.download_id}`} className="inline-flex items-center gap-1 rounded-full border border-line px-3 py-1 text-xs text-muted hover:text-fg">
                  Шаги загрузки
                  <Icon name="chevron" size={14} />
                </Link>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function FileCard({ trackId, file, busy, onMain, onTrash }: { trackId: number; file: TrackFileOut; busy: string | null; onMain: () => void; onTrash: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mx-4 mb-2 rounded-2xl bg-surface">
      <div className="flex min-h-16 items-center gap-3 px-4 py-2">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-fg/10">
          {file.source ? <ServiceIcon service={file.source} size={20} /> : <Icon name="note" size={20} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-medium">
            {fileWords(file) || providerLabel(file.source)}
          </span>
          <span className="block truncate text-[13px] text-muted" title={file.name}>
            {[fileWords(file) && providerLabel(file.source), fmtWhen(file.acquired_at), file.name].filter(Boolean).join(' · ')}
          </span>
          {file.sounds_like_kbps ? <span className="block text-[13px] text-warn">По звуку около {file.sounds_like_kbps} кбит/с: похоже, файл сделан из худшего</span> : null}
        </span>
        <MainStar
          main={file.main}
          onMake={onMain}
          busy={busy === `main:${file.id}`}
          disabled={!!busy}
          label={file.main ? 'Главный файл' : 'Сделать главным'}
          title={file.main ? 'Главный файл: его слушают и его видят плееры' : 'Сделать главным — слушать этот файл'}
        />
        {!file.main && <IconButton icon="trash" label="В корзину" size={18} busy={busy === `trash:${file.id}`} disabled={!!busy} onClick={onTrash} />}
      </div>
      {file.download_id ? (
        <>
          <button
            type="button"
            onClick={() => setOpen(!open)}
            className="flex w-full items-center gap-1 border-t border-line px-4 py-2.5 text-left text-sm text-muted hover:text-fg"
            aria-expanded={open}
          >
            Как скачан
            <Icon name="chevron" size={16} className={open ? '-rotate-90' : 'rotate-90'} />
          </button>
          {open && <Steps trackId={trackId} fileId={file.id} />}
        </>
      ) : null}
    </div>
  );
}

function Steps({ trackId, fileId }: { trackId: number; fileId: number }) {
  const res = useHubQuery({
    queryKey: qk.library.fileSteps(trackId, fileId),
    queryFn: (s) => api.fileSteps(trackId, fileId, s),
  });
  if (res.loading) return <Loading />;
  if (!res.data) return <ErrorState text={res.error ?? 'Журнала загрузки нет'} onRetry={() => res.reload()} />;
  return (
    <div className="pb-2">
      <Journal steps={res.data.steps} />
      {res.data.download_id ? (
        <Link to={`/downloads/${res.data.download_id}`} className="mx-4 flex items-center gap-1 text-sm text-muted hover:text-fg">
          Загрузка
          <Icon name="chevron" size={16} />
        </Link>
      ) : null}
    </div>
  );
}
