import { useSyncExternalStore } from 'react';
import type { Schemas } from '../api/types';

/** Lyrics of a library track as the Hub keeps them (`/api/lyrics`, hub `app/lyrics`). */

export type LyricsWord = Schemas['LyricsWord'];

export type LyricsBg = Schemas['LyricsBg'];

export type LyricsLine = Schemas['LyricsLine'];

export type LyricsKind = 'word' | 'synced' | 'plain' | 'none';

export type LyricsOut = Schemas['LyricsOut'];

export type LyricsReading = Schemas['Reading'];


export type LyricsVariant = Schemas['VariantOut'];

export type LyricsSettings = Schemas['SettingsOut'];

export type LyricLabOverview = Schemas['LyricLabOverviewOut'];

export type LyricLabItem = Schemas['LyricLabItemOut'];

export type LabTimingOption = Schemas['LabTimingOptionOut'];

export type LabVerdict = NonNullable<LyricLabItem['verdict']>;

export type LabSearchHit = Schemas['LabSearchHitOut'];

export type LyricsPassport = Schemas['LyricsPassportOut'];

export type PassportStep = Schemas['PassportStepOut'];

const ruPlural = new Intl.PluralRules('ru');

export function sourcesCountLabel(n: number): string {
  const cat = ruPlural.select(n);
  const word = cat === 'one' ? 'источник' : cat === 'few' ? 'источника' : 'источников';
  return `${n} ${word}`;
}

export const KIND_LABEL: Record<LyricsKind, string> = { word: 'по словам', synced: 'по строкам', plain: 'без таймингов', none: 'нет текста' };

/** The line that is sung at `ms` (-1: before the first one). */
export function activeLine(lines: readonly LyricsLine[], ms: number): number {
  let lo = 0, hi = lines.length - 1, at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].t <= ms) {
      at = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return at;
}

/** Where the singing stops for a while (an intro, a solo): shown as a countdown instead of a line that hangs lit.
 * A line with no end of its own is taken to last as long as its words would take to sing. */
const BREAK_MS = 6000;
const OUTRO_FADE_MS = 2500;
const MAX_EXTRAPOLATE_MS = 600;

/** Estimated end time of a lyric line in ms (explicit `end` or a reading-length estimate). */
export function lineEndMs(line: LyricsLine): number {
  return line.end ?? line.t + Math.min(6000, 1500 + line.text.length * 120);
}

/** True when playback has moved past the last sung line plus its fade grace period. */
export function isAfterLastLine(lines: readonly LyricsLine[], at: number, ms: number): boolean {
  return lines.length > 0 && at === lines.length - 1 && ms >= lineEndMs(lines[at]) + OUTRO_FADE_MS;
}

/** Cap RAF extrapolation between real audio `timeupdate` ticks so captions freeze when audio stalls. */
export function extrapolatedMs(posS: number, reportedAt: number, now: number): number {
  return posS * 1000 + (reportedAt ? Math.min(MAX_EXTRAPOLATE_MS, Math.max(0, now - reportedAt)) : 0);
}

const COMPARE_STRIP = /[\p{P}\p{S}\s]+/gu;

/** Returns trimmed translation when it actually differs from the source line, else null. */
export function meaningfulTranslation(orig: string | null | undefined, trans: string | null | undefined): string | null {
  const clean = trans?.trim() ?? '';
  if (!clean) return null;
  const norm = (s: string) => s.toLocaleLowerCase().replace(COMPARE_STRIP, '');
  const o = norm(orig ?? '');
  const t = norm(clean);
  if (!t || (o && t === o)) return null;
  return clean;
}

export function breakAt(lines: readonly LyricsLine[], at: number, ms: number): { left: number; total: number } | null {
  const next = lines[at + 1];
  if (!next) return null;
  if (at < 0) return next.t >= BREAK_MS && ms < next.t ? { left: next.t - ms, total: next.t } : null;
  const sung = lineEndMs(lines[at]);
  const gap = next.t - sung;
  return gap >= BREAK_MS && ms >= sung ? { left: next.t - ms, total: gap } : null;
}

// --- the look of the text -------------------------------------------------------------------------------

/** How this listener wants the text to look (kept in the browser). Things to try on and take off: each is a
 * switch, off until switched on. */
export interface LyricsLook {
  /** Latin letters under a line of a Japanese, Chinese or Korean text */
  reading: boolean;
  /** kana over the kanji of a Japanese text */
  furigana: boolean;
  /** the lines away from the one that is sung are blurred */
  blur: boolean;
}

const LOOK_KEY = 'hm-lyrics-look';
const LOOK_DEFAULT: LyricsLook = { reading: false, furigana: false, blur: false };

function loadLook(): LyricsLook {
  try {
    const v = JSON.parse(localStorage.getItem(LOOK_KEY) ?? '{}') as Partial<LyricsLook>;
    return { reading: v.reading === true, furigana: v.furigana === true, blur: v.blur === true };
  } catch {
    return LOOK_DEFAULT;
  }
}

let look = loadLook();
const lookSubs = new Set<() => void>();

export function setLyricsLook(next: Partial<LyricsLook>) {
  look = { ...look, ...next };
  try {
    localStorage.setItem(LOOK_KEY, JSON.stringify(look));
  } catch {
    /* storage unavailable: the choice lives until the page is closed */
  }
  lookSubs.forEach((f) => f());
}

export const useLyricsLook = (): LyricsLook =>
  useSyncExternalStore(
    (cb) => {
      lookSubs.add(cb);
      return () => void lookSubs.delete(cb);
    },
    () => look,
    () => LOOK_DEFAULT,
  );

// --- translation ----------------------------------------------------------------------------------------

export type LyricsTranslation = Schemas['TranslationOut'];

export type LyricsTranslators = Schemas['TranslatorsOut'];

export type LyricsBgTranslateStatus = Schemas['BgTranslateStatusOut'];

/** How this listener wants translations (kept in the browser): on or off, into what language, under each line or
 * in its place, and the languages they read — songs in those are left alone. */
export interface TranslatePrefs {
  on: boolean;
  lang: string;
  mode: 'below' | 'replace';
  skip: string[];
}

const PREFS_KEY = 'hm-lyrics-translate';
const PREFS_DEFAULT: TranslatePrefs = { on: false, lang: 'ru', mode: 'below', skip: [] };

function loadPrefs(): TranslatePrefs {
  try {
    const v = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<TranslatePrefs>;
    return {
      on: v.on === true,
      lang: typeof v.lang === 'string' && v.lang ? v.lang : 'ru',
      mode: v.mode === 'replace' ? 'replace' : 'below',
      skip: Array.isArray(v.skip) ? v.skip.filter((x) => typeof x === 'string') : [],
    };
  } catch {
    return PREFS_DEFAULT;
  }
}

let prefs = loadPrefs();
const prefSubs = new Set<() => void>();

export function setTranslatePrefs(next: Partial<TranslatePrefs>) {
  prefs = { ...prefs, ...next };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* storage unavailable: the choice lives until the page is closed */
  }
  prefSubs.forEach((f) => f());
}

/** The translation as it is set now, outside a component (`lib/offline.ts`: a kept track's text is kept with it). */
export const translatePrefs = (): TranslatePrefs => prefs;

export const useTranslatePrefs = (): TranslatePrefs =>
  useSyncExternalStore(
    (cb) => {
      prefSubs.add(cb);
      return () => void prefSubs.delete(cb);
    },
    () => prefs,
    () => PREFS_DEFAULT,
  );
