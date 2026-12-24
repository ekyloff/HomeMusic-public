import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import { Icon } from '../components/Icon';
import { KaraokeCompareColumn, LabTimingLayersBar, fmtClockMs } from '../components/LyricsLabStage';
import { ServiceBadge } from '../components/ServiceBadge';
import { Badge, Button, Cover, Empty, ErrorState, Loading, PageHeader, Segmented, Spinner, cx } from '../components/ui';
import { useDesktop } from '../lib/desktop';
import { useInterval } from '../lib/hooks';
import { livePlaybackMs } from '../lib/karaokeClock';
import { getListenState, listen, seek, toggle, useListen } from '../lib/listen';
import { KIND_LABEL, type LabSearchHit, type LabVerdict, type LyricLabItem } from '../lib/lyrics';
import { listenTrack } from '../lib/playList';
import { useHubQuery } from '../lib/query';
import { qk } from '../lib/queryKeys';
import { invalidateLyrics } from '../lib/trackLyrics';
import { attempt, confirmDialog, toast } from '../lib/ui';
import { useDocumentVisible } from '../lib/visibility';

type BucketFilter = 'all' | 'locked_synced' | 'timing_conflict' | 'wrong_lyrics' | 'edge_ads' | 'custom';

const BUCKET_CHIPS: readonly [BucketFilter, string][] = [
  ['all', 'Все'],
  ['locked_synced', 'Построчный → Пословный'],
  ['timing_conflict', 'Конфликт таймингов'],
  ['wrong_lyrics', 'Чужой текст'],
  ['edge_ads', 'Реклама на краях'],
  ['custom', 'Вручную'],
];

export function LyricsLabPage() {
  const res = useHubQuery({ queryKey: qk.system.lyricsLab(), queryFn: (s) => api.lyricsLab(s) });
  const visible = useDocumentVisible();
  const desktop = useDesktop();
  const data = res.data;

  const [bucket, setBucket] = useState<BucketFilter>('all');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [mobileSide, setMobileSide] = useState<'after' | 'before'>('after');
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [searchQ, setSearchQ] = useState('');
  const [searchHits, setSearchHits] = useState<LabSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  const isRunning = Boolean(data && (data.running || data.queued_count > 0));
  useInterval(() => res.reload(true), isRunning && visible ? 2500 : null);

  useEffect(() => {
    const q = searchQ.trim();
    if (q.length < 2) return;
    const ctrl = new AbortController();
    const t = window.setTimeout(() => {
      api.lyricsLabSearchTracks(q, ctrl.signal)
        .then((hits) => {
          if (!ctrl.signal.aborted) {
            setSearchHits(hits);
            setSearching(false);
          }
        })
        .catch((err) => {
          if (!ctrl.signal.aborted) {
            console.debug('lab track search failed', err);
            setSearching(false);
          }
        });
    }, 220);
    return () => {
      ctrl.abort();
      window.clearTimeout(t);
    };
  }, [searchQ]);

  const visibleHits = searchQ.trim().length >= 2 ? searchHits : [];

  const filtered = useMemo(() => {
    const list = data?.items ?? [];
    if (bucket === 'all') return list;
    return list.filter((it) => it.bucket === bucket);
  }, [bucket, data?.items]);

  const activeItem = useMemo(() => {
    if (!filtered.length) return null;
    return filtered.find((it) => it.track_id === selectedId) ?? filtered[0];
  }, [filtered, selectedId]);

  const playingTrack = useListen((s) => s.track);
  const phase = useListen((s) => s.phase);
  const position = useListen((s) => s.position);
  const pendingSeek = useRef<{ ref: string; sec: number } | null>(null);

  const activeIsCurrent = Boolean(activeItem && playingTrack?.ref === activeItem.card.ref);
  const activeIsPlaying = activeIsCurrent && phase === 'playing';

  useEffect(() => {
    const target = pendingSeek.current;
    if (!target) return;
    if (playingTrack?.ref === target.ref && phase === 'playing') {
      pendingSeek.current = null;
      seek(target.sec);
    }
  }, [phase, playingTrack?.ref]);

  const clockRef = useRef({ pos: 0, at: 0 });
  useEffect(() => {
    clockRef.current = { pos: position, at: performance.now() };
  }, [position, playingTrack?.ref]);

  const [rafMs, setRafMs] = useState(0);
  useEffect(() => {
    if (!activeIsPlaying || !visible) return;
    let raf = 0;
    let last = 0;
    const step = desktop ? 0 : 33;
    const tick = (now: number) => {
      if (now - last >= step) {
        last = now;
        setRafMs(livePlaybackMs(clockRef.current, now));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [activeIsPlaying, desktop, visible]);

  const baseMs = position * 1000;
  const liveMs = activeIsPlaying && visible && Math.abs(rafMs - baseMs) < 750 ? rafMs : baseMs;

  const playAtPreview = (item: LyricLabItem, atMs = item.preview_ms) => {
    const sec = Math.max(0, atMs / 1000);
    const lt = listenTrack(item.card);
    const queue = filtered.map((x) => listenTrack(x.card));
    const snap = getListenState();
    if (snap.track?.ref === lt.ref) {
      seek(sec);
      if (snap.phase !== 'playing') toggle();
      return;
    }
    pendingSeek.current = { ref: lt.ref, sec };
    listen(lt, queue, 'other', 'lyrics_lab');
  };

  const seekRelative = (deltaS: number) => {
    const snap = getListenState();
    seek(Math.max(0, snap.position + deltaS));
  };

  const startStand = async (reset = false) => {
    if (
      reset &&
      !(await confirmDialog({
        title: 'Пересобрать стенд из 40 треков?',
        body: 'Текущая подборка по 4 корзинам будет собрана заново. Треки, добавленные вручную через поиск, останутся.',
        okLabel: 'Пересобрать',
      }))
    ) {
      return;
    }
    setBusyAction(reset ? 'reset' : 'run');
    const r = await attempt(() => api.lyricsLabRun({ per_bucket: 10, reset }));
    setBusyAction(null);
    if (r) {
      res.setData(r);
      toast('Стенд запущен — треки проверяются в фоне', 'success');
    }
  };

  const addCustomTrack = async (hit: LabSearchHit) => {
    setBusyAction(`add:${hit.track_id}`);
    const r = await attempt(() => api.lyricsLabAddTrack(hit.track_id));
    setBusyAction(null);
    if (r) {
      res.setData(r);
      setBucket('all');
      setSelectedId(hit.track_id);
      setSearchQ('');
      setSearchHits([]);
      setSearching(false);
      toast(`Добавлен на стенд: ${hit.artist} — ${hit.title}`, 'success');
    }
  };

  const markVerdict = async (item: LyricLabItem, next: 'good' | 'keep_old' | 'both_bad') => {
    const isKeepOld = next === 'keep_old' && (item.verdict === 'keep_old' || item.verdict === 'bad');
    const target: LabVerdict | null = item.verdict === next || isKeepOld ? null : next;
    setBusyAction(`verdict:${item.track_id}`);
    const r = await attempt(() => api.lyricsLabVerdict(item.track_id, target));
    setBusyAction(null);
    if (r) res.setData(r);
  };

  const pickTiming = async (item: LyricLabItem, timingId: number) => {
    setBusyAction(`timing:${item.track_id}`);
    const r = await attempt(() => api.lyricsLabPickTiming(item.track_id, timingId));
    setBusyAction(null);
    if (r) {
      res.setData(r);
      toast('Слой караоке переключён в «Стало» для прослушивания', 'success');
    }
  };

  const applyOne = async (item: LyricLabItem) => {
    setBusyAction(`apply:${item.track_id}`);
    const r = await attempt(() => api.lyricsLabApply(item.track_id));
    setBusyAction(null);
    if (r) {
      invalidateLyrics();
      res.setData(r);
      toast('Эталон применён к треку', 'success');
    }
  };

  const applyBatch = async (includeUnreviewed: boolean) => {
    if (
      includeUnreviewed &&
      !(await confirmDialog({
        title: 'Применить все готовые треки стенда?',
        body: 'Обновятся все готовые треки на стенде, кроме отмеченных «Было лучше» и «Оба мимо».',
        okLabel: 'Применить все',
      }))
    ) {
      return;
    }
    setBusyAction(includeUnreviewed ? 'batch-all' : 'batch-good');
    const r = await attempt(() => api.lyricsLabApplyBatch(includeUnreviewed));
    setBusyAction(null);
    if (r) {
      invalidateLyrics();
      res.setData(r);
      toast('Проверенные тексты применены в медиатеку', 'success');
    }
  };

  const toggleAutoV2 = async (enabled: boolean) => {
    if (
      enabled &&
      !(await confirmDialog({
        title: 'Включить автоэталон v2 для всей медиатеки?',
        body: 'Новые треки будут сразу проходить через судью текстов и очистку рекламы, фоновый GPU-анализ разблокирует обновление построчных треков до пословного караоке MMS_FA, а у обычных слушателей в плеере останется лаконичное окно «Свой текст».',
        okLabel: 'Включить для всех',
      }))
    ) {
      return;
    }
    setBusyAction('auto-v2');
    const r = await attempt(() => api.lyricsLabAutoV2(enabled));
    setBusyAction(null);
    if (r) {
      invalidateLyrics();
      res.setData(r);
      toast(
        enabled
          ? 'Автоэталон v2 включён — фоновое обновление караоке запущено'
          : 'Автоэталон v2 переведён обратно в теневой режим',
        'success',
      );
    }
  };

  const selectNext = (dir: -1 | 1) => {
    if (!filtered.length || !activeItem) return;
    const idx = filtered.findIndex((x) => x.track_id === activeItem.track_id);
    const next = filtered[(idx + dir + filtered.length) % filtered.length];
    if (next) setSelectedId(next.track_id);
  };

  if (res.loading && !data) {
    return (
      <div className="mx-auto max-w-7xl pb-10">
        <PageHeader title="Стенд текстов и караоке" back="/lyrics-sources" />
        <Loading />
      </div>
    );
  }

  if (res.error || !data) {
    return (
      <div className="mx-auto max-w-7xl pb-10">
        <PageHeader title="Стенд текстов и караоке" back="/lyrics-sources" />
        <ErrorState text={res.error ?? 'Не удалось загрузить стенд'} onRetry={() => res.reload()} />
      </div>
    );
  }

  const wordPct = data.stats.total_filed > 0 ? Math.round((data.stats.word_count / data.stats.total_filed) * 100) : 0;
  const totalLab = data.items.length;
  const donePct = totalLab > 0 ? Math.round((data.ready_count / totalLab) * 100) : 0;

  return (
    <div className="mx-auto max-w-7xl space-y-4 px-4 pb-12">
      <div className="-mx-4">
        <PageHeader title="Стенд текстов и караоке (Было ↔ Стало)" back="/lyrics-sources" />
      </div>

      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        <div className="card p-3.5">
          <div className="text-xs text-muted">Пословное караоке в медиатеке</div>
          <div className="mt-1 text-xl font-bold tabular-nums">
            {data.stats.word_count.toLocaleString('ru-RU')}{' '}
            <span className="text-sm font-normal text-muted">
              из {data.stats.total_filed.toLocaleString('ru-RU')} ({wordPct}%)
            </span>
          </div>
          <div className="mt-1 text-xs tabular-nums text-dim">
            по строкам {data.stats.synced_count.toLocaleString('ru-RU')} · без тайминга {data.stats.plain_count.toLocaleString('ru-RU')}
          </div>
        </div>

        <div className="card p-3.5">
          <div className="text-xs text-muted">Готовы к доразметке MMS_FA</div>
          <div className="mt-1 text-xl font-bold tabular-nums text-accent">
            {data.stats.locked_synced_count.toLocaleString('ru-RU')} <span className="text-sm font-normal text-muted">треков</span>
          </div>
          <div className="mt-1 text-xs text-dim">Текст уже подтверждён голосом, ждут пословных меток</div>
        </div>

        <div className="card p-3.5">
          <div className="text-xs text-muted">Вердикты на стенде</div>
          <div className="mt-1 flex flex-wrap items-baseline gap-1.5 text-xl font-bold tabular-nums">
            <span>
              {data.ready_count} <span className="text-sm font-normal text-muted">из {totalLab}</span>
            </span>
            <Badge tone="accent">Точно: {data.good_count}</Badge>
            {(data.keep_old_count ?? 0) > 0 && <Badge tone="warn">Было лучше: {data.keep_old_count}</Badge>}
            {(data.both_bad_count ?? 0) > 0 && <Badge tone="warn">Оба мимо: {data.both_bad_count}</Badge>}
          </div>
          <div className="mt-1 text-xs text-dim">
            {isRunning ? `В очереди: ${data.queued_count} (${donePct}%)` : 'Фоновая очередь свободна'}
          </div>
        </div>

        <div className="card flex flex-col justify-between gap-2 p-3.5">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="text-xs text-muted">Режим для всех слушателей</div>
              <div className="mt-0.5 text-sm font-semibold">
                {data.auto_v2 ? 'Автоэталон v2 включён' : 'Теневой стенд (безопасно)'}
              </div>
            </div>
            <Badge tone={data.auto_v2 ? 'accent' : 'muted'}>{data.auto_v2 ? 'Активен' : 'Тест'}</Badge>
          </div>
          <Button
            small
            variant={data.auto_v2 ? 'secondary' : 'primary'}
            busy={busyAction === 'auto-v2'}
            disabled={busyAction !== null}
            onClick={() => void toggleAutoV2(!data.auto_v2)}
          >
            {data.auto_v2 ? 'Вернуть в теневой режим' : 'Включить для всей базы'}
          </Button>
        </div>
      </div>

      <div className="card space-y-3 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              small
              variant={totalLab === 0 ? 'primary' : 'secondary'}
              icon="sparkle"
              busy={busyAction === 'run'}
              disabled={busyAction !== null}
              onClick={() => void startStand(false)}
            >
              {totalLab === 0 ? 'Собрать 40 треков по корзинам' : 'Дособрать 40 треков'}
            </Button>
            {totalLab > 0 && (
              <Button
                small
                icon="refresh"
                busy={busyAction === 'reset'}
                disabled={busyAction !== null}
                onClick={() => void startStand(true)}
              >
                Пересобрать
              </Button>
            )}
            {data.good_count > 0 && (
              <Button
                small
                variant="primary"
                icon="check"
                busy={busyAction === 'batch-good'}
                disabled={busyAction !== null}
                onClick={() => void applyBatch(false)}
              >
                Применить «Точно» ({data.good_count})
              </Button>
            )}
            {data.ready_count > 0 && (
              <Button
                small
                busy={busyAction === 'batch-all'}
                disabled={busyAction !== null}
                onClick={() => void applyBatch(true)}
              >
                Применить все готовые ({data.ready_count - data.bad_count})
              </Button>
            )}
          </div>

          <div className="relative min-w-[260px] flex-1 sm:max-w-sm">
            <input
              type="search"
              className="input w-full pr-8 text-sm"
              placeholder="Проверить любой трек медиатеки…"
              aria-label="Поиск трека для добавления на стенд"
              value={searchQ}
              onChange={(e) => {
                const v = e.target.value;
                setSearchQ(v);
                if (v.trim().length < 2) {
                  setSearchHits([]);
                  setSearching(false);
                } else {
                  setSearching(true);
                }
              }}
            />
            {searching && (
              <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted">
                <Spinner size={15} />
              </span>
            )}
            {visibleHits.length > 0 && (
              <ul className="absolute left-0 right-0 top-full z-30 mt-1 max-h-72 overflow-y-auto rounded-2xl border border-line bg-surface p-1 shadow-xl">
                {visibleHits.map((hit) => (
                  <li key={hit.track_id}>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void addCustomTrack(hit)}
                      className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm hover:bg-fg/10"
                    >
                      <span className="min-w-0 flex-1 truncate">
                        <span className="font-semibold">{hit.title}</span>
                        <span className="text-muted"> — {hit.artist}</span>
                      </span>
                      <span className="shrink-0 text-xs text-muted">
                        {hit.in_lab ? 'обновить' : KIND_LABEL[hit.kind]}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {isRunning && (
          <div className="space-y-1.5 rounded-xl bg-accent/10 px-3 py-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2 font-medium text-fg">
                <Spinner size={14} /> Идёт теневая сверка сервисов и пословная разметка MMS_FA на видеокарте…
              </span>
              <span className="tabular-nums text-accent">
                {data.ready_count} / {totalLab}
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-fg/10">
              <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${donePct}%` }} />
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Корзины проблем">
          {BUCKET_CHIPS.map(([id, label]) => {
            const count = id === 'all' ? data.items.length : data.items.filter((x) => x.bucket === id).length;
            if (id === 'custom' && count === 0) return null;
            const on = bucket === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={on}
                onClick={() => setBucket(id)}
                className={cx(
                  'inline-flex min-h-9 items-center gap-1.5 rounded-full px-3.5 text-xs font-medium transition-colors',
                  on ? 'bg-fg text-bg' : 'bg-fg/[0.07] text-muted hover:bg-fg/12 hover:text-fg',
                )}
              >
                <span>{label}</span>
                <span className={cx('tabular-nums', on ? 'text-bg/75' : 'text-dim')}>{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      {totalLab === 0 ? (
        <Empty
          icon="lyrics"
          title="Стенд пока пуст"
          text="Нажмите «Собрать 40 треков по корзинам» или найдите любую песню через поиск выше — живые тексты слушателей при этом не изменятся."
        >
          <Button variant="primary" icon="sparkle" busy={busyAction === 'run'} onClick={() => void startStand(false)}>
            Собрать 40 треков
          </Button>
        </Empty>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[330px_minmax(0,1fr)]">
          <aside className="card max-h-[76dvh] overflow-y-auto p-2" aria-label="Треки на стенде">
            <ul className="space-y-1">
              {filtered.map((it) => {
                const selected = activeItem?.track_id === it.track_id;
                const playingThis = playingTrack?.ref === it.card.ref && phase === 'playing';
                return (
                  <li key={it.track_id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(it.track_id)}
                      className={cx(
                        'flex w-full items-center gap-2.5 rounded-xl p-2 text-left transition-colors',
                        selected ? 'bg-accent/15 ring-1 ring-accent/45' : 'hover:bg-fg/[0.06]',
                      )}
                    >
                      <Cover src={it.card.cover_small_url ?? it.card.cover_url} size={44} className="shrink-0 rounded-lg" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          {playingThis && <Icon name="volume" size={14} className="shrink-0 text-accent" />}
                          <span className="truncate text-sm font-semibold">{it.card.title}</span>
                        </div>
                        <div className="truncate text-xs text-muted">{it.card.artist}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px]">
                          <span className="rounded bg-fg/10 px-1.5 py-0.5 text-muted">{it.bucket_title}</span>
                          {it.status === 'ready' ? (
                            <span className="tabular-nums text-accent">
                              {KIND_LABEL[it.before_kind]} → {KIND_LABEL[it.after_kind]}
                            </span>
                          ) : it.status === 'error' ? (
                            <span className="text-danger">ошибка</span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-muted">
                              <Spinner size={11} /> проверяю…
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1 text-xs">
                        {it.applied && (
                          <span className="rounded-full bg-accent/20 px-2 py-0.5 text-[10px] font-semibold text-accent">
                            В базе
                          </span>
                        )}
                        {it.verdict === 'good' && <span className="text-accent" title="Стало точно">✓</span>}
                        {(it.verdict === 'keep_old' || it.verdict === 'bad') && (
                          <span className="text-warn" title="Было лучше">←</span>
                        )}
                        {it.verdict === 'both_bad' && <span className="text-danger" title="Оба мимо">✕</span>}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </aside>

          {activeItem && (
            <section className="space-y-3">
              <div className="card space-y-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <Cover src={activeItem.card.cover_url} size={56} className="shrink-0 rounded-xl" />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="truncate text-lg font-bold">{activeItem.card.title}</h2>
                        <Badge tone="muted">{activeItem.bucket_title}</Badge>
                        {activeItem.applied && <Badge tone="accent">Уже применено в плеере</Badge>}
                      </div>
                      <div className="truncate text-sm text-muted">
                        {activeItem.card.artist}
                        {activeItem.card.album_title ? ` · ${activeItem.card.album_title}` : ''}
                      </div>
                      {activeItem.summary && (
                        <div className="mt-1 text-xs font-medium text-accent">{activeItem.summary}</div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <Button small variant="ghost" onClick={() => selectNext(-1)} aria-label="Предыдущий трек стенда">
                      ← Пред.
                    </Button>
                    <Button small variant="ghost" onClick={() => selectNext(1)} aria-label="Следующий трек стенда">
                      След. →
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-line/60 pt-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button small variant="primary" icon="play" onClick={() => playAtPreview(activeItem)}>
                      Слушать с куплета ({fmtClockMs(activeItem.preview_ms)})
                    </Button>
                    {activeIsCurrent && (
                      <>
                        <Button small icon={activeIsPlaying ? 'pause' : 'play'} onClick={() => toggle()}>
                          {activeIsPlaying ? 'Пауза' : 'Играть'}
                        </Button>
                        <Button small variant="ghost" onClick={() => seekRelative(-5)}>
                          −5 с
                        </Button>
                        <Button small variant="ghost" onClick={() => seekRelative(10)}>
                          +10 с
                        </Button>
                        <span className="px-1 text-xs font-semibold tabular-nums text-accent">
                          {fmtClockMs(liveMs)}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      small
                      variant={activeItem.verdict === 'good' ? 'primary' : 'secondary'}
                      icon="check"
                      busy={busyAction === `verdict:${activeItem.track_id}`}
                      disabled={busyAction !== null || activeItem.status !== 'ready'}
                      onClick={() => void markVerdict(activeItem, 'good')}
                    >
                      Стало точно
                    </Button>
                    <Button
                      small
                      variant={activeItem.verdict === 'keep_old' || activeItem.verdict === 'bad' ? 'danger' : 'secondary'}
                      busy={busyAction === `verdict:${activeItem.track_id}`}
                      disabled={busyAction !== null || activeItem.status !== 'ready'}
                      onClick={() => void markVerdict(activeItem, 'keep_old')}
                      title="Старый вариант в плеере попадал лучше — не трогать его"
                    >
                      ← Было лучше
                    </Button>
                    <Button
                      small
                      variant={activeItem.verdict === 'both_bad' ? 'danger' : 'secondary'}
                      icon="x"
                      busy={busyAction === `verdict:${activeItem.track_id}`}
                      disabled={busyAction !== null || activeItem.status !== 'ready'}
                      onClick={() => void markVerdict(activeItem, 'both_bad')}
                      title="И старый, и новый тайминг рассинхронены"
                    >
                      Оба мимо
                    </Button>
                    <Button
                      small
                      variant="outline"
                      busy={busyAction === `apply:${activeItem.track_id}`}
                      disabled={busyAction !== null || activeItem.status !== 'ready' || activeItem.applied}
                      onClick={() => void applyOne(activeItem)}
                    >
                      {activeItem.applied ? 'Применено' : 'Применить к треку'}
                    </Button>
                  </div>
                </div>

                {activeItem.after_text_sources.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                    <span>Слова подтвердили:</span>
                    {activeItem.after_text_sources.map((src) => (
                      <span key={src} className="rounded-full bg-fg/[0.07] px-2.5 py-0.5 text-fg">
                        <ServiceBadge service={src} />
                      </span>
                    ))}
                    <span className="text-dim">·</span>
                    <span>
                      Тайминг: <strong className="text-fg">{activeItem.after_timing_title}</strong>
                    </span>
                  </div>
                )}

                <LabTimingLayersBar
                  timings={activeItem.timings ?? []}
                  busy={busyAction !== null}
                  onPick={(tid) => void pickTiming(activeItem, tid)}
                />

                {activeItem.stripped_ads.length > 0 && (
                  <div className="rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-xs">
                    <div className="font-semibold text-danger">
                      Срезанный рекламный мусор и водяные знаки ({activeItem.stripped_ads.length}):
                    </div>
                    <ul className="mt-1 space-y-0.5 text-fg/75">
                      {activeItem.stripped_ads.map((ad, idx) => (
                        <li key={idx} className="line-through decoration-danger/80">
                          {ad}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              {!desktop && (
                <Segmented
                  label="Режим сравнения"
                  value={mobileSide}
                  onChange={setMobileSide}
                  options={[
                    { value: 'after', label: `Стало (${KIND_LABEL[activeItem.after_kind]})` },
                    { value: 'before', label: `Было (${KIND_LABEL[activeItem.before_kind]})` },
                  ]}
                />
              )}

              {activeItem.status !== 'ready' ? (
                <div className="card py-16">
                  <Loading text="Собираю источники, сверяю с голосом и строю пословное караоке…" />
                </div>
              ) : (
                <div className="grid gap-3 md:grid-cols-2">
                  {(desktop || mobileSide === 'before') && (
                    <KaraokeCompareColumn
                      title="Было в плеере"
                      accent={false}
                      kind={activeItem.before_kind}
                      sourceTitle={activeItem.before_source_title}
                      vocalMatch={activeItem.before_vocal_match}
                      driftIqrMs={activeItem.before_drift_iqr_ms}
                      offsetMs={activeItem.before_offset_ms}
                      lines={activeItem.before_lines ?? null}
                      plain={activeItem.before_plain ?? null}
                      liveMs={activeIsCurrent ? liveMs : activeItem.preview_ms}
                      followLive={activeIsCurrent}
                      onSeekLine={(lineMs) => playAtPreview(activeItem, lineMs)}
                    />
                  )}
                  {(desktop || mobileSide === 'after') && (
                    <KaraokeCompareColumn
                      title="Стало (Эталон v2)"
                      accent
                      kind={activeItem.after_kind}
                      sourceTitle={activeItem.after_timing_title}
                      vocalMatch={activeItem.after_vocal_match}
                      driftIqrMs={activeItem.after_drift_iqr_ms}
                      offsetMs={activeItem.after_offset_ms}
                      lines={activeItem.after_lines ?? null}
                      plain={activeItem.after_plain ?? null}
                      liveMs={activeIsCurrent ? liveMs : activeItem.preview_ms}
                      followLive={activeIsCurrent}
                      onSeekLine={(lineMs) => playAtPreview(activeItem, lineMs)}
                    />
                  )}
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
