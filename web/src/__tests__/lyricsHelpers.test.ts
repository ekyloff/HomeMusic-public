import { describe, expect, it } from 'vitest';
import { extrapolatedMs, isAfterLastLine, meaningfulTranslation, sourcesCountLabel, type LyricsLine } from '../lib/lyrics';

const line = (t: number, end: number | null, text: string): LyricsLine => ({
  t,
  end,
  text,
  words: null,
  opposite: false,
  bg: null,
});

describe('lyrics timing and translation helpers', () => {
  it('detects end of the last line after its fade grace period', () => {
    const lines = [line(1000, 5000, 'I am not frightened of dying')];
    expect(isAfterLastLine(lines, 0, 6000)).toBe(false);
    expect(isAfterLastLine(lines, 0, 7500)).toBe(true);
    expect(isAfterLastLine(lines, -1, 10000)).toBe(false);
    expect(isAfterLastLine([line(1000, 5000, 'a'), line(9000, 12000, 'b')], 0, 8000)).toBe(false);
  });

  it('caps RAF clock extrapolation when audio stalls', () => {
    expect(extrapolatedMs(33, 1000, 1200)).toBe(33200);
    expect(extrapolatedMs(33, 1000, 10000)).toBe(33600);
    expect(extrapolatedMs(33, 0, 10000)).toBe(33000);
  });

  it('suppresses untranslated duplicate lines after punctuation and case normalization', () => {
    expect(meaningfulTranslation('溺れそうな夜も一人じゃないから', '溺れそうな夜も一人じゃないから')).toBeNull();
    expect(meaningfulTranslation('Just be by your side!', 'just be by your side')).toBeNull();
    expect(meaningfulTranslation('Just be by your side', '   ')).toBeNull();
    expect(meaningfulTranslation('Just be by your side', 'Просто будь рядом')).toBe('Просто будь рядом');
  });

  it('pluralizes consensus source counts in natural Russian', () => {
    expect(sourcesCountLabel(1)).toBe('1 источник');
    expect(sourcesCountLabel(2)).toBe('2 источника');
    expect(sourcesCountLabel(4)).toBe('4 источника');
    expect(sourcesCountLabel(5)).toBe('5 источников');
    expect(sourcesCountLabel(11)).toBe('11 источников');
    expect(sourcesCountLabel(14)).toBe('14 источников');
    expect(sourcesCountLabel(21)).toBe('21 источник');
  });
});
