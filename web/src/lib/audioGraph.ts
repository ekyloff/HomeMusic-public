import { IOS } from './listenState';
import { computeLoudnessGain, getPlaybackSettings } from './playbackSettings';

declare global {
  interface Window {
    webkitAudioContext?: typeof AudioContext;
  }
}

/** Standard 10-band ISO graphic equalizer center frequencies (Hz). */
export const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;

interface DeckNodes {
  source: MediaElementAudioSourceNode;
  gain: GainNode;
}

interface EqParams {
  enabled: boolean;
  gainsDb: number[];
  preampDb: number;
}

let ctx: AudioContext | null = null;
let eqInput: GainNode | null = null;
let preampNode: GainNode | null = null;
let filters: BiquadFilterNode[] = [];
let limiter: DynamicsCompressorNode | null = null;
const decks = new WeakMap<HTMLAudioElement, DeckNodes>();
const deckTargets = new WeakMap<HTMLAudioElement, { lufs: number | null; peak: number | null }>();
const fallbackMultipliers = new WeakMap<HTMLAudioElement, number>();

let eqParams: EqParams = {
  enabled: false,
  gainsDb: EQ_FREQUENCIES.map(() => 0),
  preampDb: 0,
};
let suspendTimer: number | undefined;

function clearSuspendTimer() {
  if (suspendTimer !== undefined && typeof window !== 'undefined') {
    window.clearTimeout(suspendTimer);
    suspendTimer = undefined;
  }
}

function canUseWebAudio(): boolean {
  if (IOS || typeof window === 'undefined') return false;
  return typeof (window.AudioContext || window.webkitAudioContext) === 'function';
}

function isGraphNeeded(): boolean {
  return eqParams.enabled || getPlaybackSettings().normalizeLoudness;
}

function ensureContext(): AudioContext | null {
  if (ctx) return ctx;
  if (!canUseWebAudio()) return null;
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return null;
  try {
    const ac = new Ctor();
    const input = ac.createGain();
    const preamp = ac.createGain();
    const bands = EQ_FREQUENCIES.map((freq, idx) => {
      const f = ac.createBiquadFilter();
      f.type = idx === 0 ? 'lowshelf' : idx === EQ_FREQUENCIES.length - 1 ? 'highshelf' : 'peaking';
      f.frequency.value = freq;
      f.Q.value = 1.41;
      f.gain.value = 0;
      return f;
    });
    const comp = ac.createDynamicsCompressor();
    comp.threshold.value = -1.0;
    comp.knee.value = 6.0;
    comp.ratio.value = 12.0;
    comp.attack.value = 0.002;
    comp.release.value = 0.08;

    input.connect(preamp);
    let prev: AudioNode = preamp;
    for (const band of bands) {
      prev.connect(band);
      prev = band;
    }
    prev.connect(comp);
    comp.connect(ac.destination);

    ctx = ac;
    eqInput = input;
    preampNode = preamp;
    filters = bands;
    limiter = comp;
    applyEqNodes();
    return ac;
  } catch {
    return null;
  }
}

function applyEqNodes() {
  if (!ctx || !preampNode || !filters.length) return;
  const now = ctx.currentTime;
  const preampGain = eqParams.enabled ? Math.pow(10, Math.max(-12, Math.min(12, eqParams.preampDb)) / 20) : 1;
  preampNode.gain.setTargetAtTime(preampGain, now, 0.02);
  for (let i = 0; i < filters.length; i++) {
    const db = eqParams.enabled ? Math.max(-12, Math.min(12, eqParams.gainsDb[i] ?? 0)) : 0;
    filters[i].gain.setTargetAtTime(db, now, 0.02);
  }
}

function attachDeck(audio: HTMLAudioElement): DeckNodes | null {
  const existing = decks.get(audio);
  if (existing) return existing;
  const ac = ensureContext();
  if (!ac || !eqInput) return null;
  try {
    const source = ac.createMediaElementSource(audio);
    const gain = ac.createGain();
    source.connect(gain);
    gain.connect(eqInput);
    const nodes = { source, gain };
    decks.set(audio, nodes);
    return nodes;
  } catch {
    return null;
  }
}

export function isAudioGraphAttached(audio: HTMLAudioElement | null | undefined): boolean {
  return !!audio && decks.has(audio);
}

/** Volume multiplier used by `applyVolume()` when Web Audio is not attached (e.g. iOS attenuation fallback). */
export function loudnessFallbackMultiplier(audio: HTMLAudioElement | null | undefined): number {
  if (!audio || decks.has(audio)) return 1;
  return fallbackMultipliers.get(audio) ?? 1;
}

/** Ensure Web Audio graph is resumed on user play gestures when active. */
export function resumeAudioGraph(audio?: HTMLAudioElement | null): void {
  clearSuspendTimer();
  if (!isGraphNeeded()) return;
  if (audio) attachDeck(audio);
  if (ctx && ctx.state === 'suspended') {
    void ctx.resume().catch(() => { /* wait for gesture */ });
  }
}

/** Suspend the 10-band EQ + compressor Web Audio thread ~2s after playback pauses to save mobile battery. */
export function suspendAudioGraphSoon(isPlaying: () => boolean): void {
  clearSuspendTimer();
  if (!ctx || typeof window === 'undefined') return;
  suspendTimer = window.setTimeout(() => {
    suspendTimer = undefined;
    if (ctx && ctx.state === 'running' && !isPlaying()) {
      void ctx.suspend().catch(() => { /* ignore */ });
    }
  }, 2000);
}

/** Update per-deck EBU R128 loudness gain (lazily attaching Web Audio only when needed). */
export function applyDeckLoudness(
  audio: HTMLAudioElement | null | undefined,
  loudnessLufs: number | null | undefined,
  samplePeak: number | null | undefined,
): void {
  if (!audio) return;
  deckTargets.set(audio, { lufs: loudnessLufs ?? null, peak: samplePeak ?? null });
  const enabled = getPlaybackSettings().normalizeLoudness;
  const gain = enabled ? computeLoudnessGain(loudnessLufs, samplePeak) : 1;

  if (!isGraphNeeded()) {
    fallbackMultipliers.set(audio, 1);
    const nodes = decks.get(audio);
    if (nodes && ctx) nodes.gain.gain.setTargetAtTime(1, ctx.currentTime, 0.02);
    return;
  }

  const nodes = attachDeck(audio);
  if (nodes && ctx) {
    fallbackMultipliers.set(audio, 1);
    nodes.gain.gain.setTargetAtTime(gain, ctx.currentTime, 0.025);
  } else {
    // Fallback when Web Audio is unavailable (e.g. iOS): attenuate loud tracks cleanly without exceeding 1.0
    fallbackMultipliers.set(audio, Math.min(1, gain));
  }
}

/** Re-apply loudness & EQ state to the active audio decks (called when settings or EQ change). */
export function refreshAudioGraph(activeDecks: readonly (HTMLAudioElement | null | undefined)[]): void {
  if (isGraphNeeded()) {
    clearSuspendTimer();
    for (const d of activeDecks) {
      if (!d) continue;
      attachDeck(d);
    }
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => { /* wait for gesture */ });
    }
  }
  applyEqNodes();
  for (const d of activeDecks) {
    if (!d) continue;
    const t = deckTargets.get(d);
    applyDeckLoudness(d, t?.lufs ?? null, t?.peak ?? null);
  }
}

/** Update 10-band graphic EQ state (used by Phase 3 equalizer store). */
export function setEqGraphParams(
  enabled: boolean,
  gainsDb: readonly number[],
  preampDb: number,
  activeDecks: readonly (HTMLAudioElement | null | undefined)[] = [],
): void {
  eqParams = {
    enabled,
    gainsDb: EQ_FREQUENCIES.map((_, i) => gainsDb[i] ?? 0),
    preampDb,
  };
  refreshAudioGraph(activeDecks);
}

/** Estimated Web Audio processing + output latency (ms) when a deck is routed through the active EQ/loudness graph. */
export function audioGraphLatencyMs(audio: HTMLAudioElement | null | undefined): number {
  if (!ctx || !audio || !decks.has(audio) || ctx.state !== 'running') return 0;
  const out = typeof ctx.outputLatency === 'number' && Number.isFinite(ctx.outputLatency) ? ctx.outputLatency : 0;
  const base = typeof ctx.baseLatency === 'number' && Number.isFinite(ctx.baseLatency) ? ctx.baseLatency : 0;
  return Math.max(0, Math.min(400, (out + base) * 1000));
}

/** Expose limiter ref check for diagnostics/tests. */
export function getAudioGraphStatus() {
  return {
    active: ctx !== null,
    state: ctx?.state ?? 'uninitialized',
    eqEnabled: eqParams.enabled,
    hasLimiter: limiter !== null,
  };
}
