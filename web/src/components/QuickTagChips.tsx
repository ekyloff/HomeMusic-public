import { useMemo } from 'react';
import { tracksWord } from '../lib/format';
import {
  filterActive,
  tagLabel,
  UNTAGGED,
  useTags,
  type Tag,
  type TagFilter,
} from '../lib/tags';
import { Icon } from './Icon';
import { cx } from './ui';

export interface QuickTagItem {
  key: string;
  label: string;
  count: number;
  group: string;
  mode?: 'yes' | 'no';
}

const QUICK_GROUPS = new Set(['mood', 'context', 'genre', 'own']);

/**
 * Rank immediate Spotify-style filter pills for a track list («Любимое» or a playlist)
 * from the mood, context, genre, and personal tags actually present on its tracks.
 */
export function rankQuickTags(
  songIds: readonly (string | null | undefined)[],
  tagMap: Readonly<Record<string, readonly number[]>>,
  byId: ReadonlyMap<number, Tag>,
  filter: TagFilter,
  limit = 14,
): QuickTagItem[] {
  const counts = new Map<number, number>();
  let totalWithKey = 0;
  for (const rawId of songIds) {
    if (!rawId) continue;
    totalWithKey++;
    const ids = tagMap[rawId];
    if (!ids) continue;
    for (const tid of ids) {
      counts.set(tid, (counts.get(tid) ?? 0) + 1);
    }
  }

  const activeKeys = Object.keys(filter);
  if (totalWithKey < 2 && activeKeys.length === 0) return [];

  const pinned: QuickTagItem[] = [];
  const seen = new Set<string>();
  for (const key of activeKeys) {
    seen.add(key);
    if (key === UNTAGGED) {
      pinned.push({ key, label: 'без своих тегов', count: 0, group: 'own', mode: filter[key] });
      continue;
    }
    const found = byId.get(Number(key));
    pinned.push({
      key,
      label: found ? tagLabel(found) : '?',
      count: found ? (counts.get(found.id) ?? 0) : 0,
      group: found?.group ?? 'own',
      mode: filter[key],
    });
  }
  pinned.sort((a, b) => Number(a.mode === 'no') - Number(b.mode === 'no') || b.count - a.count);

  const minCount = totalWithKey >= 6 ? 2 : 1;
  const moods: QuickTagItem[] = [];
  const own: QuickTagItem[] = [];
  const genres: QuickTagItem[] = [];

  for (const [tid, count] of counts) {
    const key = String(tid);
    if (seen.has(key) || count < minCount) continue;
    if (totalWithKey >= 4 && count >= totalWithKey) continue;
    const tag = byId.get(tid);
    if (!tag || !QUICK_GROUPS.has(tag.group)) continue;
    const item: QuickTagItem = { key, label: tagLabel(tag), count, group: tag.group };
    if (tag.group === 'mood' || tag.group === 'context') moods.push(item);
    else if (tag.group === 'own') own.push(item);
    else if (tag.group === 'genre') genres.push(item);
  }

  const byFreq = (a: QuickTagItem, b: QuickTagItem) =>
    b.count - a.count || a.label.localeCompare(b.label, 'ru');
  moods.sort(byFreq);
  own.sort(byFreq);
  genres.sort(byFreq);

  const candidates: QuickTagItem[] = [
    ...own.slice(0, 3),
    ...moods.slice(0, 6),
    ...genres.slice(0, 7),
  ];

  return [...pinned, ...candidates].slice(0, Math.max(pinned.length, limit));
}

export function QuickTagChips({
  songIds,
  filter,
  onChange,
  onSave,
  count,
}: {
  songIds: readonly (string | null | undefined)[];
  filter: TagFilter;
  onChange: (next: TagFilter) => void;
  onSave?: () => void;
  count: number;
}) {
  const tags = useTags();
  const active = filterActive(filter);
  const items = useMemo(
    () => (tags.loaded ? rankQuickTags(songIds, tags.map, tags.byId, filter) : []),
    [songIds, tags.loaded, tags.map, tags.byId, filter],
  );

  if (!items.length) return null;

  const toggle = (key: string) => {
    const next = { ...filter };
    if (next[key]) delete next[key];
    else next[key] = 'yes';
    onChange(next);
  };

  return (
    <div
      role="region"
      aria-label="Быстрый фильтр по настроению и жанру"
      className="sticky top-[calc(var(--hm-page-bar-height)+var(--page-top))] z-10 flex items-center gap-2 bg-bg/95 px-4 py-2 backdrop-blur-md lg:px-6"
    >
      <div className="no-scrollbar flex min-w-0 flex-1 snap-x snap-proximity items-center gap-1.5 overflow-x-auto">
        {active && (
          <button
            type="button"
            onClick={() => onChange({})}
            aria-label="Сбросить фильтр по тегам"
            title="Сбросить фильтр"
            className="flex h-8 w-8 shrink-0 snap-start items-center justify-center rounded-full bg-fg/12 text-fg transition-[background-color,transform] duration-150 hover:bg-fg/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent active:scale-[0.96]"
          >
            <Icon name="x" size={14} />
          </button>
        )}
        {items.map((item) => {
          const isYes = item.mode === 'yes';
          const isNo = item.mode === 'no';
          return (
            <button
              key={item.key}
              type="button"
              aria-pressed={Boolean(item.mode)}
              onClick={() => toggle(item.key)}
              title={
                isYes
                  ? `Убрать фильтр «${item.label}»`
                  : isNo
                    ? `Снять исключение «${item.label}»`
                    : `${item.label} (${tracksWord(item.count)})`
              }
              className={cx(
                'flex h-8 shrink-0 snap-start items-center gap-1.5 whitespace-nowrap rounded-full px-3.5 text-[13px] font-medium transition-[background-color,color,transform] duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent active:scale-[0.97]',
                isYes
                  ? 'bg-accent text-on-accent'
                  : isNo
                    ? 'bg-danger/20 text-danger line-through hover:bg-danger/30'
                    : 'bg-fg/[0.08] text-fg/90 hover:bg-fg/[0.14]',
              )}
            >
              <span>{item.label}</span>
              {isYes && <Icon name="x" size={12} className="opacity-75" />}
            </button>
          );
        })}
        {active && onSave && (
          <button
            type="button"
            onClick={onSave}
            className="flex h-8 shrink-0 snap-start items-center gap-1.5 whitespace-nowrap rounded-full border border-accent/40 bg-accent/10 px-3 text-xs font-semibold text-accent transition hover:bg-accent/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent active:scale-[0.97]"
          >
            <Icon name="filter" size={13} />
            В подборку
          </button>
        )}
      </div>
      {active && (
        <span className="shrink-0 text-xs tabular-nums text-muted">{tracksWord(count)}</span>
      )}
    </div>
  );
}
