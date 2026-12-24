import { describe, expect, it } from 'vitest';
import { groupWords } from '../components/LyricsKaraoke';
import { activeLine, type LyricsLine, type LyricsOut } from '../lib/lyrics';
import { qk } from '../lib/queryKeys';
import { invalidateLyrics, knownLyrics, putLyrics } from '../lib/trackLyrics';

describe('Lyrics Lab karaoke helpers & cache invalidation', () => {
  it('tracks active sung line with positive vocal delay offset_ms', () => {
    const lines: LyricsLine[] = [
      { t: 10_000, text: 'Первая строка куплета', end: null, words: null, opposite: false, bg: null },
      { t: 14_000, text: 'Вторая строка куплета', end: null, words: null, opposite: false, bg: null },
    ];
    const offsetMs = 1500;
    expect(activeLine(lines, 11_000 - offsetMs)).toBe(-1);
    expect(activeLine(lines, 11_600 - offsetMs)).toBe(0);
    expect(activeLine(lines, 15_600 - offsetMs)).toBe(1);
  });

  it('groups uncensored grafted word spans with preserved spaces and bounds', () => {
    const groups = groupWords(
      [
        { t: 20_000, end: 20_200, text: 'И ', part: false },
        { t: 20_200, end: 20_700, text: 'блин ', part: false },
        { t: 20_700, end: 21_300, text: 'ветер', part: false },
      ],
      'И блин ветер',
      21_300,
    );
    expect(groups).toHaveLength(3);
    expect(groups[1].items[0].text).toBe('блин');
    expect(groups[1].spaceAfter).toBe(true);
    expect(groups[2].spaceAfter).toBe(false);
  });

  it('clears in-memory player lyrics when Lab applies a new standard', () => {
    const sample: LyricsOut = {
      track_id: 42,
      variant_id: 7,
      kind: 'synced',
      source: 'lrclib',
      source_title: 'LRCLIB',
      text_sources: [{ id: 'lrclib', title: 'LRCLIB' }],
      lines: [{ t: 1000, text: 'Старая строка', end: null, words: null, opposite: false, bg: null }],
      plain: null,
      offset_ms: 0,
      pinned: false,
      text_pinned: false,
      auto_v2: false,
      reading: null,
    };
    putLyrics('lib:42', 'nd-42', sample);
    expect(knownLyrics('lib:42', 'nd-42')?.kind).toBe('synced');
    invalidateLyrics();
    expect(knownLyrics('lib:42', 'nd-42')).toBeUndefined();
    expect(qk.system.lyricsLab()).toEqual(['system', 'lyrics-lab']);
  });
});
