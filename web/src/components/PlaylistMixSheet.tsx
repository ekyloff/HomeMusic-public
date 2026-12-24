import { useState } from 'react';
import { api } from '../api/client';
import type { NdSongOut, TrackOut } from '../api/types';
import { listenAll, seek } from '../lib/listen';
import { IOS } from '../lib/listenState';
import { listenTrack } from '../lib/playList';
import {
  DEFAULT_MIX_TRANSITION,
  MIX_BARS_CHOICES,
  MIX_PRESET_LABELS,
  armPreviewMixTransition,
  barsToSeconds,
  barsWord,
  camelotDistance,
  camelotToneClass,
  harmonicHint,
  mixEnvelopeGains,
  normalizeMixTransition,
  resolveAutoPreset,
  sortTracksHarmonically,
  toCamelot,
  type MixBars,
  type MixPreset,
  type MixTransitionConfig,
} from '../lib/playlistMix';
import { useHubQuery } from '../lib/query';
import { qk } from '../lib/queryKeys';
import { attempt } from '../lib/ui';
import { Icon } from './Icon';
import { Button, Cover, Sheet, cx } from './ui';

/** Compact `BPM + Camelot` pill shown beneath track artist names when Playlist Mix mode is turned on. */
export function TrackMixMetaBadge({ track }: { track: TrackOut }) {
  const bpm = track.file?.bpm;
  const camelot = toCamelot(track.file?.musical_key);
  if (!bpm && !camelot) return null;
  return (
    <span className="mt-1 inline-flex items-center gap-1.5 text-[11px] font-medium tabular-nums">
      {bpm ? <span className="rounded bg-fg/[0.07] px-1.5 py-0.5 text-muted">{bpm} BPM</span> : null}
      {camelot ? (
        <span className={cx('rounded border px-1.5 py-0.5 font-semibold', camelotToneClass(camelot))}>
          {camelot}
        </span>
      ) : null}
    </span>
  );
}

/** Header toolbar strip on PlaylistPage (`!IOS` only): toggles `🎚 Микс` and offers 1-click harmonic BPM + key sort. */
export function PlaylistMixToolbar({
  tracks,
  mixEnabled,
  editable,
  filtered,
  onToggleMix,
  onHarmonicallySorted,
}: {
  tracks: readonly NdSongOut[];
  mixEnabled: boolean;
  editable: boolean;
  filtered: boolean;
  onToggleMix: (next: boolean) => Promise<void>;
  onHarmonicallySorted: (sorted: NdSongOut[]) => Promise<void>;
}) {
  const [busyMix, setBusyMix] = useState(false);
  const [busySort, setBusySort] = useState(false);
  if (IOS || tracks.length < 2) return null;
  if (!editable && !mixEnabled) return null;

  const analyzedCount = tracks.filter((t) => Boolean(t.file?.bpm || toCamelot(t.file?.musical_key))).length;
  const canSort = mixEnabled && editable && !filtered && analyzedCount >= 2 && tracks.every((t) => t.library_track_id != null);

  const handleToggle = async () => {
    if (!editable || busyMix) return;
    setBusyMix(true);
    try {
      await onToggleMix(!mixEnabled);
    } finally {
      setBusyMix(false);
    }
  };

  const handleHarmonicSort = async () => {
    if (!canSort || busySort) return;
    setBusySort(true);
    try {
      const next = sortTracksHarmonically(tracks);
      await onHarmonicallySorted(next);
    } finally {
      setBusySort(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2 px-4 pb-2.5 lg:px-6">
      <button
        type="button"
        disabled={!editable || busyMix}
        aria-pressed={mixEnabled}
        onClick={() => void handleToggle()}
        className={cx(
          'inline-flex min-h-9 items-center gap-2 rounded-full border px-3.5 text-sm font-semibold transition duration-150 active:scale-[0.97]',
          mixEnabled
            ? 'border-accent/40 bg-accent/18 text-accent hover:bg-accent/25'
            : 'border-fg/15 bg-surface text-fg hover:border-fg/30 hover:bg-raised',
          !editable && 'cursor-default opacity-90',
        )}
      >
        <Icon name="sliders" size={16} />
        <span>Микс</span>
        {mixEnabled && <span className="h-1.5 w-1.5 rounded-full bg-accent" />}
      </button>
      {canSort && (
        <button
          type="button"
          disabled={busySort}
          onClick={() => void handleHarmonicSort()}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-fg/15 bg-surface px-3.5 text-xs font-medium text-muted transition hover:border-fg/30 hover:text-fg active:scale-[0.97] disabled:opacity-50"
        >
          <Icon name="sparkle" size={14} className="text-accent" />
          <span>{busySort ? 'Выстраиваем…' : 'Выстроить по BPM и тональности'}</span>
        </button>
      )}
    </div>
  );
}

/** Inter-row transition chip (`✨ Авто · 4 такта · 7.8 с ›`) rendered between consecutive playlist tracks when Mix is active. */
export function TransitionConnectorRow({
  outTrack,
  inTrack,
  config,
  onOpen,
}: {
  outTrack: TrackOut;
  inTrack: TrackOut;
  config: MixTransitionConfig;
  onOpen: () => void;
}) {
  if (IOS) return null;
  const bpm = outTrack.file?.bpm ?? inTrack.file?.bpm ?? null;
  const seconds = barsToSeconds(bpm, config.bars);
  const dist = camelotDistance(outTrack.file?.musical_key, inTrack.file?.musical_key);
  const harmonic = dist !== null && dist <= 1;
  const label = MIX_PRESET_LABELS[config.preset];

  return (
    <div className="flex items-center gap-2.5 px-4 py-1 lg:px-6">
      <span className="h-px flex-1 bg-fg/[0.08]" aria-hidden="true" />
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Настроить переход: ${outTrack.title} → ${inTrack.title}`}
        className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-fg/12 bg-surface/90 px-3 py-1 text-xs font-medium text-muted transition hover:border-accent/40 hover:bg-raised hover:text-fg active:scale-[0.97]"
      >
        <Icon name="sparkle" size={13} className={harmonic ? 'text-accent' : 'text-dim'} />
        <span className="text-fg/90">{label}</span>
        <span className="text-dim">·</span>
        <span className="tabular-nums">{barsWord(config.bars)} ({seconds.toFixed(1)} с)</span>
        <Icon name="chevron" size={13} className="text-dim" />
      </button>
      <span className="h-px flex-1 bg-fg/[0.08]" aria-hidden="true" />
    </div>
  );
}

const FALLBACK_PEAKS = Array.from({ length: 48 }, (_, i) => Math.round(35 + 45 * Math.abs(Math.sin(i * 0.37))));

function buildCurvePath(preset: MixPreset, kind: 'out' | 'in', width: number, height: number): string {
  const steps = 28;
  const pts: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const gains = mixEnvelopeGains(t, preset);
    const gain = kind === 'out' ? gains.out : gains.in;
    const x = (t * width).toFixed(1);
    const y = (height - 6 - gain * (height - 14)).toFixed(1);
    pts.push(`${i === 0 ? 'M' : 'L'}${x},${y}`);
  }
  return pts.join(' ');
}

function DualTransitionWaveform({
  outPeaks,
  inPeaks,
  effectivePreset,
}: {
  outPeaks: readonly number[];
  inPeaks: readonly number[];
  effectivePreset: MixPreset;
}) {
  const tail = (outPeaks.length >= 24 ? outPeaks.slice(-48) : FALLBACK_PEAKS);
  const head = (inPeaks.length >= 24 ? inPeaks.slice(0, 48) : FALLBACK_PEAKS);
  const w = 360;
  const h = 96;
  const barStep = w / tail.length;
  const outPath = buildCurvePath(effectivePreset, 'out', w, h);
  const inPath = buildCurvePath(effectivePreset, 'in', w, h);

  return (
    <div className="overflow-hidden rounded-xl border border-fg/10 bg-bg/70 p-3">
      <div className="mb-2 flex items-center justify-between text-[11px] text-muted">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-fg/65" />
          Хвост текущего трека
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-accent" />
          Вступление следующего
        </span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="h-24 w-full" aria-hidden="true">
        {tail.map((peak, idx) => {
          const t = idx / Math.max(1, tail.length - 1);
          const g = mixEnvelopeGains(t, effectivePreset).out;
          const bh = Math.max(4, (peak / 100) * (h * 0.42) * (0.25 + 0.75 * g));
          const x = idx * barStep + 1;
          return (
            <rect
              key={`out-${idx}`}
              x={x}
              y={h / 2 - bh}
              width={Math.max(2, barStep - 2.2)}
              height={bh}
              rx={1}
              className="fill-fg/40"
            />
          );
        })}
        {head.map((peak, idx) => {
          const t = idx / Math.max(1, head.length - 1);
          const g = mixEnvelopeGains(t, effectivePreset).in;
          const bh = Math.max(4, (peak / 100) * (h * 0.42) * (0.25 + 0.75 * g));
          const x = idx * barStep + 1;
          return (
            <rect
              key={`in-${idx}`}
              x={x}
              y={h / 2 + 1}
              width={Math.max(2, barStep - 2.2)}
              height={bh}
              rx={1}
              className="fill-accent/65"
            />
          );
        })}
        <path d={outPath} fill="none" stroke="currentColor" strokeOpacity="0.65" strokeWidth="2" strokeDasharray="4 3" />
        <path d={inPath} fill="none" className="stroke-accent" strokeWidth="2.4" />
      </svg>
    </div>
  );
}

export function PlaylistTransitionSheet({
  playlistId,
  listId,
  outTrack,
  inTrack,
  initial,
  editable,
  onSaved,
  onClose,
}: {
  playlistId: string;
  listId: string;
  outTrack: NdSongOut;
  inTrack: NdSongOut;
  initial?: { preset?: string | null; bars?: number | null } | null;
  editable: boolean;
  onSaved: (trackId: number, next: MixTransitionConfig) => void;
  onClose: () => void;
}) {
  const normalized = normalizeMixTransition(initial ?? DEFAULT_MIX_TRANSITION);
  const [preset, setPreset] = useState<MixPreset>(normalized.preset);
  const [bars, setBars] = useState<MixBars>(normalized.bars);
  const [saving, setSaving] = useState(false);

  const outTrackId = outTrack.library_track_id ?? 0;
  const inTrackId = inTrack.library_track_id ?? 0;

  const outPeaksRes = useHubQuery({
    queryKey: qk.system.trackPeaks(outTrackId, 'mix-out'),
    queryFn: (s) => api.playlistTrackPeaks(outTrackId, s),
    enabled: outTrackId > 0,
    staleTime: 10 * 60_000,
  });
  const inPeaksRes = useHubQuery({
    queryKey: qk.system.trackPeaks(inTrackId, 'mix-in'),
    queryFn: (s) => api.playlistTrackPeaks(inTrackId, s),
    enabled: inTrackId > 0,
    staleTime: 10 * 60_000,
  });

  const outBpm = outTrack.file?.bpm ?? null;
  const inBpm = inTrack.file?.bpm ?? null;
  const outKey = outTrack.file?.musical_key ?? null;
  const inKey = inTrack.file?.musical_key ?? null;
  const outCam = toCamelot(outKey);
  const inCam = toCamelot(inKey);
  const hint = harmonicHint(outBpm, outKey, inBpm, inKey);
  const effectivePreset: MixPreset =
    preset === 'auto' ? resolveAutoPreset(outBpm, outKey, inBpm, inKey) : preset;
  const durationSec = barsToSeconds(outBpm ?? inBpm, bars);

  const save = async () => {
    if (!editable || outTrackId <= 0) return onClose();
    setSaving(true);
    const cfg: MixTransitionConfig = { preset, bars };
    const res = await attempt(
      () => api.playlistSetTransition(playlistId, outTrackId, cfg),
      'Переход сохранён',
    );
    setSaving(false);
    if (res) {
      onSaved(outTrackId, cfg);
      onClose();
    }
  };

  return (
    <Sheet open title="Переход в миксе" onClose={onClose}>
      <div className="space-y-4 px-4 pb-5">
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 rounded-xl bg-surface p-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <Cover src={outTrack.cover_small_url || outTrack.cover_url} size={40} alt="" />
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold">{outTrack.title}</div>
              <div className="truncate text-xs text-muted">{outTrack.artist}</div>
              <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] tabular-nums">
                {outBpm ? <span className="rounded bg-fg/10 px-1.5 py-0.5 text-muted">{outBpm} BPM</span> : null}
                {outCam ? <span className={cx('rounded border px-1.5 py-0.5 font-semibold', camelotToneClass(outCam))}>{outCam}</span> : null}
              </div>
            </div>
          </div>
          <Icon name="move" size={18} className="shrink-0 text-dim" />
          <div className="flex min-w-0 items-center gap-2.5">
            <Cover src={inTrack.cover_small_url || inTrack.cover_url} size={40} alt="" />
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold">{inTrack.title}</div>
              <div className="truncate text-xs text-muted">{inTrack.artist}</div>
              <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] tabular-nums">
                {inBpm ? <span className="rounded bg-fg/10 px-1.5 py-0.5 text-muted">{inBpm} BPM</span> : null}
                {inCam ? <span className={cx('rounded border px-1.5 py-0.5 font-semibold', camelotToneClass(inCam))}>{inCam}</span> : null}
              </div>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 rounded-lg bg-fg/[0.04] px-3 py-2 text-xs">
          <span className="inline-flex items-center gap-1.5 text-muted">
            <Icon name="sparkle" size={14} className={hint.compatible ? 'text-accent' : 'text-dim'} />
            <span>{hint.text}</span>
          </span>
          <span className="shrink-0 font-semibold tabular-nums text-fg">{durationSec.toFixed(1)} с</span>
        </div>

        <DualTransitionWaveform
          outPeaks={outPeaksRes.data?.peaks ?? []}
          inPeaks={inPeaksRes.data?.peaks ?? []}
          effectivePreset={effectivePreset}
        />

        <div>
          <div className="mb-2 text-xs font-semibold text-muted">Огибающая громкости</div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {(['auto', 'fade', 'rise', 'beat'] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                disabled={!editable}
                aria-pressed={preset === kind}
                onClick={() => setPreset(kind)}
                className={cx(
                  'min-h-10 rounded-xl border px-3 py-2 text-xs font-semibold transition active:scale-[0.98]',
                  preset === kind
                    ? 'border-accent bg-accent/18 text-accent'
                    : 'border-fg/12 bg-surface text-fg hover:border-fg/25',
                  !editable && 'opacity-70',
                )}
              >
                {MIX_PRESET_LABELS[kind]}
              </button>
            ))}
          </div>
        </div>

        <div>
          <div className="mb-2 text-xs font-semibold text-muted">Длина нахлёста (в тактах)</div>
          <div className="grid grid-cols-3 gap-2">
            {MIX_BARS_CHOICES.map((b) => {
              const sec = barsToSeconds(outBpm ?? inBpm, b);
              return (
                <button
                  key={b}
                  type="button"
                  disabled={!editable}
                  aria-pressed={bars === b}
                  onClick={() => setBars(b)}
                  className={cx(
                    'flex min-h-11 flex-col items-center justify-center rounded-xl border px-2 py-1.5 text-xs transition active:scale-[0.98]',
                    bars === b
                      ? 'border-accent bg-accent/18 font-semibold text-accent'
                      : 'border-fg/12 bg-surface text-fg hover:border-fg/25',
                    !editable && 'opacity-70',
                  )}
                >
                  <span>{barsWord(b)}</span>
                  <span className="text-[11px] tabular-nums opacity-75">{sec.toFixed(1)} с</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 pt-1">
          <Button
            variant="secondary"
            icon="play"
            className="flex-1"
            onClick={() => {
              const a = listenTrack(outTrack);
              const b = listenTrack(inTrack);
              const overlapSec = barsToSeconds(outBpm ?? inBpm ?? 120, bars);
              const outDur = outTrack.duration_s ?? 0;
              const startAt = outDur > overlapSec + 8 ? Math.max(3.5, outDur - overlapSec - 4) : 0;
              armPreviewMixTransition(a.ref, b.ref, { preset, bars });
              listenAll([a, b], { shuffleMode: 'off', context: 'playlist', listId });
              if (startAt > 0) seek(startAt);
            }}
          >
            Прослушать переход
          </Button>
          {editable && (
            <Button variant="primary" busy={saving} className="flex-1" onClick={() => void save()}>
              Сохранить
            </Button>
          )}
        </div>
      </div>
    </Sheet>
  );
}
