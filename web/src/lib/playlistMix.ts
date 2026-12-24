import type { ListenOut } from '../api/types';
import { IOS } from './listenState';
import type { ListenTrack } from './listenTrack';

export type MixPreset = 'auto' | 'fade' | 'rise' | 'beat';
export type MixBars = 2 | 4 | 8;

export interface MixTransitionConfig {
  preset: MixPreset;
  bars: MixBars;
}

export const DEFAULT_MIX_TRANSITION: MixTransitionConfig = {
  preset: 'auto',
  bars: 4,
};

export const MIX_PRESET_LABELS: Record<MixPreset, string> = {
  auto: 'Авто',
  fade: 'Затухание',
  rise: 'Нарастание',
  beat: 'В бит',
};

export const MIX_BARS_CHOICES: readonly MixBars[] = [2, 4, 8] as const;

const CAMELOT_MAP: Record<string, string> = {
  'g#m': '1A', 'abm': '1A',
  'd#m': '2A', 'ebm': '2A',
  'a#m': '3A', 'bbm': '3A',
  'fm': '4A',
  'cm': '5A',
  'gm': '6A',
  'dm': '7A',
  'am': '8A',
  'em': '9A',
  'bm': '10A', 'cbm': '10A',
  'f#m': '11A', 'gbm': '11A',
  'c#m': '12A', 'dbm': '12A',
  'b': '1B', 'cb': '1B',
  'f#': '2B', 'gb': '2B',
  'c#': '3B', 'db': '3B',
  'g#': '4B', 'ab': '4B',
  'd#': '5B', 'eb': '5B',
  'a#': '6B', 'bb': '6B',
  'f': '7B',
  'c': '8B',
  'g': '9B',
  'd': '10B',
  'a': '11B',
  'e': '12B',
};

const CAMELOT_TONES: Record<number, string> = {
  1: 'bg-teal-500/18 text-teal-300 border-teal-400/25',
  2: 'bg-emerald-500/18 text-emerald-300 border-emerald-400/25',
  3: 'bg-green-500/18 text-green-300 border-green-400/25',
  4: 'bg-lime-500/18 text-lime-300 border-lime-400/25',
  5: 'bg-amber-500/18 text-amber-300 border-amber-400/25',
  6: 'bg-orange-500/18 text-orange-300 border-orange-400/25',
  7: 'bg-rose-500/18 text-rose-300 border-rose-400/25',
  8: 'bg-pink-500/18 text-pink-300 border-pink-400/25',
  9: 'bg-fuchsia-500/18 text-fuchsia-300 border-fuchsia-400/25',
  10: 'bg-violet-500/18 text-violet-300 border-violet-400/25',
  11: 'bg-indigo-500/18 text-indigo-300 border-indigo-400/25',
  12: 'bg-cyan-500/18 text-cyan-300 border-cyan-400/25',
};

/** Convert standard musical key notation (`"Am"`, `"F#m"`, `"C"`, `"Eb"`) or an existing Camelot code to `"1A".."12B"`. */
export function toCamelot(musicalKey?: string | null): string | null {
  if (!musicalKey) return null;
  const raw = musicalKey.trim();
  if (!raw) return null;
  const direct = /^([1-9]|1[0-2])([AB])$/i.exec(raw);
  if (direct) return `${direct[1]}${direct[2].toUpperCase()}`;
  const cleaned = raw
    .replace(/♯/g, '#')
    .replace(/♭/g, 'b')
    .replace(/\s*(?:minor|min)$/i, 'm')
    .replace(/\s*(?:major|maj)$/i, '')
    .replace(/\s+/g, '')
    .toLowerCase();
  return CAMELOT_MAP[cleaned] ?? null;
}

export function parseCamelot(code?: string | null): { hour: number; letter: 'A' | 'B' } | null {
  if (!code) return null;
  const m = /^([1-9]|1[0-2])([AB])$/.exec(code);
  if (!m) return null;
  return { hour: Number(m[1]), letter: m[2] === 'A' ? 'A' : 'B' };
}

export function camelotToneClass(camelot?: string | null): string {
  const parsed = parseCamelot(camelot);
  return parsed ? (CAMELOT_TONES[parsed.hour] ?? 'bg-fg/10 text-fg border-fg/15') : 'bg-fg/10 text-muted border-fg/15';
}

/** Harmonic distance on the 12-hour Camelot wheel (`0` = identical, `1` = adjacent hour or A/B relative, `2..7` = further). */
export function camelotDistance(keyA?: string | null, keyB?: string | null): number | null {
  const a = parseCamelot(toCamelot(keyA) ?? keyA);
  const b = parseCamelot(toCamelot(keyB) ?? keyB);
  if (!a || !b) return null;
  const diff = Math.abs(a.hour - b.hour);
  const wheelSteps = Math.min(diff, 12 - diff);
  const modeStep = a.letter === b.letter ? 0 : 1;
  if (wheelSteps === 0) return modeStep;
  return wheelSteps + modeStep;
}

/** Effective BPM distance accounting for half-time / double-time compatibility (e.g. `70 BPM` <-> `140 BPM`). */
export function effectiveBpmGap(bpmA?: number | null, bpmB?: number | null): number | null {
  if (!bpmA || !bpmB || bpmA <= 0 || bpmB <= 0) return null;
  return Math.min(
    Math.abs(bpmA - bpmB),
    Math.abs(bpmA * 2 - bpmB),
    Math.abs(bpmA - bpmB * 2),
  );
}

/** Convert musical bars (4 beats/bar) at `bpm` into overlap duration in seconds, clamped to `2.0..16.0` s. */
export function barsToSeconds(bpm: number | null | undefined, bars: MixBars): number {
  const safeBpm = bpm && Number.isFinite(bpm) && bpm >= 45 && bpm <= 220 ? bpm : 120;
  const raw = (bars * 4 * 60) / safeBpm;
  return Math.round(Math.max(2.0, Math.min(16.0, raw)) * 10) / 10;
}

export function barsWord(bars: MixBars): string {
  return bars === 8 ? '8 тактов' : `${bars} такта`;
}

/** Pick the smartest concrete curve when the transition is set to `'auto'`. */
export function resolveAutoPreset(
  outBpm?: number | null,
  outKey?: string | null,
  inBpm?: number | null,
  inKey?: string | null,
): Exclude<MixPreset, 'auto'> | 'auto' {
  const gap = effectiveBpmGap(outBpm, inBpm);
  const dist = camelotDistance(outKey, inKey);
  if (gap !== null && gap <= 6 && (dist === null || dist <= 1)) return 'beat';
  if (gap !== null && gap > 18) return 'fade';
  return 'auto';
}

export function harmonicHint(
  outBpm?: number | null,
  outKey?: string | null,
  inBpm?: number | null,
  inKey?: string | null,
): { compatible: boolean; text: string } {
  const dist = camelotDistance(outKey, inKey);
  const gap = effectiveBpmGap(outBpm, inBpm);
  if (dist !== null && dist <= 1 && gap !== null && gap <= 6) {
    return { compatible: true, text: 'Идеальная связка по темпу и тональности' };
  }
  if (dist !== null && dist <= 1) {
    return { compatible: true, text: 'Гармоничные тональности по кругу Камелота' };
  }
  if (gap !== null && gap <= 6) {
    return { compatible: true, text: 'Близкий темп — ровный переход в бит' };
  }
  if (gap !== null && gap > 18) {
    return { compatible: false, text: 'Разный темп — мягкое затухание без сбоя ритма' };
  }
  return { compatible: dist === null && gap === null, text: 'Плавное сведение с выравниванием громкости' };
}

/** Gain multipliers `{ out, in }` at normalized progress `t` (`0..1`) for each Mix envelope preset. */
export function mixEnvelopeGains(t: number, preset: MixPreset): { out: number; in: number } {
  const clamped = Math.max(0, Math.min(1, t));
  if (preset === 'fade') {
    return {
      out: Math.pow(1 - clamped, 1.65),
      in: Math.min(1, Math.pow(clamped, 0.78)),
    };
  }
  if (preset === 'rise') {
    const out = clamped < 0.55 ? 1 : Math.cos(((clamped - 0.55) / 0.45) * (Math.PI / 2));
    return {
      out: Math.max(0, out),
      in: Math.pow(clamped, 1.25),
    };
  }
  if (preset === 'beat') {
    const sCurve = 0.5 - 0.5 * Math.cos(clamped * Math.PI);
    return {
      out: Math.max(0, 1 - Math.pow(sCurve, 1.15)),
      in: Math.min(1, Math.pow(sCurve, 0.9)),
    };
  }
  return {
    out: Math.cos((clamped * Math.PI) / 2),
    in: Math.sin((clamped * Math.PI) / 2),
  };
}

/** Greedy harmonic + BPM chain sort: orders analyzed tracks along smooth Camelot + tempo steps, keeping unanalyzed tracks in order after. */
export function sortTracksHarmonically<T extends { file?: { bpm?: number | null; musical_key?: string | null } | null }>(
  tracks: readonly T[],
): T[] {
  if (tracks.length <= 2) return [...tracks];
  const analyzed: T[] = [];
  const rest: T[] = [];
  for (const t of tracks) {
    if (t.file?.bpm || toCamelot(t.file?.musical_key)) analyzed.push(t);
    else rest.push(t);
  }
  if (analyzed.length <= 1) return [...tracks];

  const pool = [...analyzed].sort((a, b) => (a.file?.bpm ?? 999) - (b.file?.bpm ?? 999));
  const ordered: T[] = [pool.shift()!];

  while (pool.length > 0) {
    const cur = ordered[ordered.length - 1];
    const curBpm = cur.file?.bpm ?? null;
    const curKey = cur.file?.musical_key ?? null;
    let bestIdx = 0;
    let bestCost = Infinity;
    for (let i = 0; i < pool.length; i++) {
      const cand = pool[i];
      const dist = camelotDistance(curKey, cand.file?.musical_key);
      const gap = effectiveBpmGap(curBpm, cand.file?.bpm);
      const keyCost = dist === null ? 22 : dist <= 1 ? dist * 6 : dist * 16;
      const bpmCost = gap === null ? 14 : gap;
      const cost = keyCost + bpmCost;
      if (cost < bestCost) {
        bestCost = cost;
        bestIdx = i;
      }
    }
    ordered.push(pool.splice(bestIdx, 1)[0]);
  }
  return [...ordered, ...rest];
}

// --- Active runtime registry read by `listenCrossfade.ts` ----------------------------------------------------

interface ActivePlaylistMixEntry {
  enabled: boolean;
  transitions: Record<string, MixTransitionConfig>;
}

const activePlaylists = new Map<string, ActivePlaylistMixEntry>();
let previewOverride: { outRef: string; inRef: string; config: MixTransitionConfig; expiresAt: number } | null = null;

function basePlaylistListId(listId?: string | null): string | null {
  if (!listId) return null;
  return listId.endsWith(':filtered') ? listId.slice(0, -':filtered'.length) : listId;
}

export function normalizeMixTransition(
  raw?: { preset?: string | null; bars?: number | null } | null,
): MixTransitionConfig {
  const p = raw?.preset;
  const preset: MixPreset = p === 'fade' || p === 'rise' || p === 'beat' || p === 'auto' ? p : 'auto';
  const b = raw?.bars;
  const bars: MixBars = b === 2 || b === 4 || b === 8 ? b : 4;
  return { preset, bars };
}

export function syncPlaylistMixState(
  listId: string,
  enabled: boolean,
  rawTransitions?: Record<string, { preset?: string | null; bars?: number | null }> | null,
) {
  const base = basePlaylistListId(listId);
  if (!base) return;
  const transitions: Record<string, MixTransitionConfig> = {};
  if (rawTransitions) {
    for (const [trackId, cfg] of Object.entries(rawTransitions)) {
      transitions[trackId] = normalizeMixTransition(cfg);
    }
  }
  activePlaylists.set(base, { enabled, transitions });
}

export interface ActiveMixPlan {
  durationSec: number;
  preset: MixPreset;
  bars: MixBars;
}

export function resolveActiveMixTransition(
  listId: string | null | undefined,
  shuffle: boolean,
  outTrack: ListenTrack,
  outInfo: ListenOut | null,
  inTrack: ListenTrack,
  inInfo: ListenOut | null,
): ActiveMixPlan | null {
  if (IOS) return null;
  const outBpm = outInfo?.bpm ?? outTrack.file?.bpm ?? null;
  const outKey = outInfo?.musical_key ?? outTrack.file?.musical_key ?? null;
  const inBpm = inInfo?.bpm ?? inTrack.file?.bpm ?? null;
  const inKey = inInfo?.musical_key ?? inTrack.file?.musical_key ?? null;

  if (
    previewOverride
    && previewOverride.expiresAt > Date.now()
    && previewOverride.outRef === outTrack.ref
    && previewOverride.inRef === inTrack.ref
  ) {
    const cfg = previewOverride.config;
    previewOverride = null;
    const effective = cfg.preset === 'auto' ? resolveAutoPreset(outBpm, outKey, inBpm, inKey) : cfg.preset;
    return {
      durationSec: barsToSeconds(outBpm ?? inBpm, cfg.bars),
      preset: effective,
      bars: cfg.bars,
    };
  }

  if (shuffle) return null;
  const base = basePlaylistListId(listId);
  if (!base) return null;
  const entry = activePlaylists.get(base);
  if (!entry?.enabled) return null;

  const trackKey = outTrack.library_track_id != null ? String(outTrack.library_track_id) : '';
  const cfg = (trackKey && entry.transitions[trackKey]) ? entry.transitions[trackKey] : DEFAULT_MIX_TRANSITION;
  const effective = cfg.preset === 'auto' ? resolveAutoPreset(outBpm, outKey, inBpm, inKey) : cfg.preset;
  return {
    durationSec: barsToSeconds(outBpm ?? inBpm, cfg.bars),
    preset: effective,
    bars: cfg.bars,
  };
}

/** Arm a 30-second preview override for `outRef -> inRef` so «Прослушать переход» plays the unsaved draft curve. */
export function armPreviewMixTransition(outRef: string, inRef: string, config: MixTransitionConfig) {
  previewOverride = {
    outRef,
    inRef,
    config,
    expiresAt: Date.now() + 30_000,
  };
}
