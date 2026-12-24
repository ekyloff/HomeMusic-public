import { useEffect, useMemo, useRef } from 'react';
import { fmtDuration } from '../lib/format';
import { KIND_LABEL, activeLine, type LabTimingOption, type LyricsKind, type LyricsLine } from '../lib/lyrics';
import { BackgroundVocals, KaraokeWords } from './LyricsKaraoke';
import { Badge, cx } from './ui';

export function fmtClockMs(ms: number): string {
  return fmtDuration(Math.max(0, Math.floor(ms / 1000)));
}

function driftTone(iqr: number | null | undefined): 'accent' | 'warn' | 'muted' {
  if (iqr == null) return 'muted';
  if (iqr <= 420) return 'accent';
  return 'warn';
}

function matchTone(val: number | null | undefined): 'accent' | 'warn' | 'muted' {
  if (val == null) return 'muted';
  if (val >= 0.45) return 'accent';
  return 'warn';
}

export function LabTimingLayersBar({
  timings,
  busy,
  onPick,
}: {
  timings: readonly LabTimingOption[];
  busy: boolean;
  onPick: (timingId: number) => void;
}) {
  if (timings.length <= 1) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      <span className="text-muted">Слои тайминга в базе:</span>
      {timings.map((tm) => {
        const badDrift = tm.drift_iqr_ms != null && tm.drift_iqr_ms > 950;
        return (
          <button
            key={tm.timing_id}
            type="button"
            disabled={busy || tm.selected}
            onClick={() => onPick(tm.timing_id)}
            className={cx(
              'inline-flex min-h-8 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium tabular-nums transition-colors',
              tm.selected
                ? 'bg-accent text-bg'
                : badDrift
                  ? 'bg-warn/15 text-warn hover:bg-warn/25'
                  : 'bg-fg/[0.07] text-fg hover:bg-fg/14',
            )}
            title={`Строк: ${tm.n_lines}${tm.offset_ms ? ` · сдвиг ${tm.offset_ms} мс` : ''}`}
          >
            <span>{tm.source_title}</span>
            <span className={cx('text-[11px]', tm.selected ? 'text-bg/80' : 'text-muted')}>
              {KIND_LABEL[tm.kind]}
            </span>
            {tm.drift_iqr_ms != null && (
              <span className={cx('text-[11px]', tm.selected ? 'text-bg/90' : badDrift ? 'text-warn' : 'text-accent')}>
                ±{tm.drift_iqr_ms} мс
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function KaraokeCompareColumn({
  title,
  accent,
  kind,
  sourceTitle,
  vocalMatch,
  driftIqrMs,
  offsetMs,
  lines,
  plain,
  liveMs,
  followLive,
  onSeekLine,
}: {
  title: string;
  accent: boolean;
  kind: LyricsKind;
  sourceTitle: string;
  vocalMatch: number | null | undefined;
  driftIqrMs: number | null | undefined;
  offsetMs: number;
  lines: readonly LyricsLine[] | null;
  plain: string | null;
  liveMs: number;
  followLive: boolean;
  onSeekLine: (ms: number) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const atMs = liveMs - offsetMs;
  const timedLines = lines && lines.length > 0 ? lines : null;
  const activeIdx = useMemo(() => (timedLines ? activeLine(timedLines, atMs) : -1), [atMs, timedLines]);

  useEffect(() => {
    if (!followLive || activeIdx < 0 || !boxRef.current) return;
    const container = boxRef.current;
    const row = container.querySelector<HTMLElement>(`[data-line-idx="${activeIdx}"]`);
    if (!row) return;
    const targetTop = row.offsetTop - container.clientHeight * 0.38 + row.clientHeight * 0.5;
    container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
  }, [activeIdx, followLive]);

  const plainLines = useMemo(() => (!timedLines && plain ? plain.split('\n') : []), [plain, timedLines]);

  return (
    <div className={cx('card flex flex-col overflow-hidden', accent && 'ring-1 ring-accent/40')}>
      <div className={cx('space-y-1.5 border-b border-line/60 px-4 py-3', accent ? 'bg-accent/[0.08]' : 'bg-raised/40')}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-bold">{title}</span>
          <Badge tone={kind === 'word' ? 'accent' : kind === 'synced' ? 'muted' : 'warn'}>
            {KIND_LABEL[kind]}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
          <span className="rounded bg-fg/10 px-2 py-0.5 text-muted">{sourceTitle}</span>
          {vocalMatch != null && (
            <Badge tone={matchTone(vocalMatch)}>Голос: {Math.round(vocalMatch * 100)}%</Badge>
          )}
          {driftIqrMs != null && (
            <Badge tone={driftTone(driftIqrMs)}>Разброс: ±{driftIqrMs} мс</Badge>
          )}
          {offsetMs !== 0 && (
            <span className="rounded bg-fg/10 px-2 py-0.5 text-muted">
              Сдвиг: {offsetMs > 0 ? `+${offsetMs}` : offsetMs} мс
            </span>
          )}
        </div>
      </div>

      <div ref={boxRef} className="relative max-h-[54dvh] min-h-[320px] overflow-y-auto px-4 py-4">
        {timedLines ? (
          <ul className="space-y-2.5">
            {timedLines.map((ln, idx) => {
              const isCurrent = idx === activeIdx;
              const isPast = activeIdx >= 0 && idx < activeIdx;
              const targetSeekMs = Math.max(0, ln.t + offsetMs);
              return (
                <li key={`${idx}:${ln.t}`} data-line-idx={idx}>
                  <button
                    type="button"
                    onClick={() => onSeekLine(targetSeekMs)}
                    className={cx(
                      'w-full rounded-xl px-2.5 py-1.5 text-left transition-colors hover:bg-fg/[0.06]',
                      ln.opposite && 'text-right',
                      isCurrent && 'bg-fg/[0.07]',
                    )}
                  >
                    <span className="mb-0.5 block text-[10px] font-normal tabular-nums text-dim">
                      {fmtClockMs(targetSeekMs)}
                    </span>
                    <span
                      className={cx(
                        'block text-[17px] font-bold leading-snug',
                        isCurrent ? 'text-fg' : isPast ? 'text-fg/55' : 'text-fg/35',
                      )}
                    >
                      {isCurrent && ln.words && ln.words.length > 0 ? (
                        <KaraokeWords line={ln} ms={atMs} />
                      ) : (
                        ln.text || '♪'
                      )}
                    </span>
                    {ln.bg && ln.bg.length > 0 && (
                      <BackgroundVocals items={ln.bg} ms={atMs} active={isCurrent} opposite={ln.opposite} />
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : plainLines.length > 0 ? (
          <div className="space-y-1.5 text-sm leading-relaxed text-fg/80">
            {plainLines.map((line, idx) => (
              <p key={idx} className={line.trim() ? undefined : 'h-3'}>
                {line}
              </p>
            ))}
          </div>
        ) : (
          <div className="flex h-56 items-center justify-center text-sm text-muted">
            Текста не было
          </div>
        )}
      </div>
    </div>
  );
}
