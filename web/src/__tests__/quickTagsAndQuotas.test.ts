import { describe, expect, it } from 'vitest';
import { rankQuickTags } from '../components/QuickTagChips';
import { parseRangeIntQuota } from '../components/UserAccessPanel';
import type { Tag } from '../lib/tags';
import { isDocumentHidden } from '../lib/visibility';

function makeTag(id: number, name: string, group: Tag['group'], emoji: string | null = null): Tag {
  return { id, name, group, code: name.toLowerCase(), count: 10, emoji };
}

describe('rankQuickTags (#F-034)', () => {
  const tags: Tag[] = [
    makeTag(1, 'Спокойное', 'mood', '🌙'),
    makeTag(2, 'Бодрое', 'mood', '⚡'),
    makeTag(3, 'В дорогу', 'context', '🚗'),
    makeTag(4, 'Синтвейв', 'genre'),
    makeTag(5, 'Инди-рок', 'genre'),
    makeTag(6, 'Общий', 'genre'),
    makeTag(7, 'Любимый вайб', 'own'),
    makeTag(8, 'Русский', 'lang', '🇷🇺'),
  ];
  const byId = new Map(tags.map((t) => [t.id, t] as const));

  it('surfaces frequent moods, own tags, and genres while omitting tags on 100% of tracks', () => {
    const songIds = ['101', '102', '103', '104', '105', '106'];
    const tagMap: Record<string, number[]> = {
      '101': [1, 4, 6, 7, 8],
      '102': [1, 4, 6, 7, 8],
      '103': [1, 4, 6, 8],
      '104': [2, 5, 6],
      '105': [2, 5, 6],
      '106': [3, 6],
    };

    const ranked = rankQuickTags(songIds, tagMap, byId, {});
    const keys = ranked.map((r) => r.key);
    expect(keys).toContain('7');
    expect(keys).toContain('1');
    expect(keys).toContain('2');
    expect(keys).toContain('4');
    expect(keys).toContain('5');
    // Tag 6 covers 6/6 tracks (100%), tag 8 is lang, tag 3 only appears once (< 2 on >=6-track list)
    expect(keys).not.toContain('6');
    expect(keys).not.toContain('8');
    expect(keys).not.toContain('3');
  });

  it('pins active filter keys first even for language or exclusion tags', () => {
    const songIds = ['101', '102'];
    const tagMap: Record<string, number[]> = {
      '101': [1, 8],
      '102': [4],
    };
    const ranked = rankQuickTags(songIds, tagMap, byId, { '8': 'yes', '4': 'no' });
    expect(ranked[0]).toMatchObject({ key: '8', mode: 'yes' });
    expect(ranked[1]).toMatchObject({ key: '4', mode: 'no' });
  });
});

describe('parseRangeIntQuota (#F-009)', () => {
  it('validates 5..100 Telegram track quota overrides and allows empty reset', () => {
    expect(parseRangeIntQuota('', 5, 100)).toEqual({ ok: true, value: null });
    expect(parseRangeIntQuota('  ', 5, 100)).toEqual({ ok: true, value: null });
    expect(parseRangeIntQuota('5', 5, 100)).toEqual({ ok: true, value: 5 });
    expect(parseRangeIntQuota('50', 5, 100)).toEqual({ ok: true, value: 50 });
    expect(parseRangeIntQuota('100', 5, 100)).toEqual({ ok: true, value: 100 });
    expect(parseRangeIntQuota('4', 5, 100)).toEqual({ ok: false });
    expect(parseRangeIntQuota('101', 5, 100)).toEqual({ ok: false });
    expect(parseRangeIntQuota('12.5', 5, 100)).toEqual({ ok: false });
  });
});

describe('isDocumentHidden (#F-023)', () => {
  it('reflects document.visibilityState safely', () => {
    expect(typeof isDocumentHidden()).toBe('boolean');
  });
});
