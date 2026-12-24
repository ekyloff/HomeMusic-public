import { api } from '../api/client';
import { fmtWhen } from '../lib/format';
import { KIND_LABEL, type LyricsPassport, type PassportStep } from '../lib/lyrics';
import { useHubQuery } from '../lib/query';
import { qk } from '../lib/queryKeys';
import { ServiceBadge } from './ServiceBadge';
import { Badge, Loading, cx } from './ui';

/** «О тексте» tab body: consensus text providers, vocal stem match, 5-stage processing timeline, and audit log. */
export function LyricsPassportPanel({
  trackId,
  lang,
  versionKey,
}: {
  trackId: number;
  lang: string;
  versionKey: string;
}) {
  const { data: passport, loading, error } = useHubQuery<LyricsPassport>({
    queryKey: qk.system.lyricsPassport(trackId, versionKey),
    queryFn: (signal) => api.lyricsPassport(trackId, lang, signal),
    staleTime: 15_000,
  });

  if (loading && !passport) return <Loading text="Собираю паспорт текста…" />;
  if (error && !passport) {
    return (
      <div className="rounded-xl border border-warn/30 bg-warn/10 px-3.5 py-3 text-sm text-warn">
        {error}
      </div>
    );
  }
  if (!passport) return null;

  return (
    <div className="space-y-4">
      <div className="space-y-2.5 rounded-xl border border-line/70 bg-raised/40 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted">
            {passport.is_manual
              ? 'Источник слов'
              : passport.text_sources.length >= 2
                ? 'Слова подтвердили (консенсус)'
                : 'Источник слов'}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {passport.vocal_match != null && (
              <Badge tone={passport.vocal_match >= 0.6 ? 'accent' : 'warn'}>
                Голос {Math.round(passport.vocal_match * 100)}%
              </Badge>
            )}
            {passport.has_duet_bg && <Badge tone="muted">Дуэты · бэк-вокал</Badge>}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {passport.text_sources.length > 0 ? (
            passport.text_sources.map((s) => (
              <span
                key={s.id}
                className="inline-flex items-center rounded-full border border-line/70 bg-bg/60 px-2.5 py-1 text-xs font-semibold"
              >
                <ServiceBadge service={s.id} label={s.title} />
              </span>
            ))
          ) : (
            <span className="inline-flex items-center rounded-full border border-line/70 bg-bg/60 px-2.5 py-1 text-xs font-semibold">
              {passport.source_title}
            </span>
          )}
        </div>

        {passport.kind !== 'none' && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-2 text-xs text-muted">
            <span>
              Караоке:{' '}
              <strong className="text-fg">
                {passport.timing_source_title ?? passport.source_title} · {KIND_LABEL[passport.kind]}
              </strong>
            </span>
            <span className="tabular-nums">
              {passport.drift_iqr_ms != null ? `Разброс ±${passport.drift_iqr_ms} мс` : `${passport.line_count} стр.`}
              {passport.offset_ms !== 0 &&
                ` · Сдвиг ${passport.offset_ms > 0 ? '+' : '−'}${(Math.abs(passport.offset_ms) / 1000).toFixed(2)} с`}
            </span>
          </div>
        )}
      </div>

      <div className="space-y-2">
        <h3 className="px-1 text-xs font-semibold uppercase tracking-wider text-muted">
          Что Хаб сделал с этим текстом
        </h3>
        <ol className="space-y-2.5">
          {passport.steps.map((st, idx) => (
            <PassportStepCard key={st.key} index={idx + 1} step={st} />
          ))}
        </ol>
      </div>

      {passport.events.length > 0 && (
        <div className="space-y-1.5">
          <h3 className="px-1 text-xs font-semibold uppercase tracking-wider text-muted">Журнал изменений</h3>
          <ul className="divide-y divide-line/60 overflow-hidden rounded-xl border border-line/70 bg-raised/30 text-xs">
            {passport.events.map((ev) => (
              <li key={ev.id} className="space-y-0.5 px-3.5 py-2.5">
                <div className="flex items-center justify-between gap-2 text-[11px] text-dim">
                  <span className="font-medium text-muted">{ev.actor}</span>
                  <span className="tabular-nums">{fmtWhen(ev.at)}</span>
                </div>
                <div className="text-fg/90">{ev.reason}</div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function PassportStepCard({ index, step }: { index: number; step: PassportStep }) {
  const numClass =
    step.tone === 'changed'
      ? 'bg-accent/20 text-accent'
      : step.tone === 'warn'
        ? 'bg-warn/20 text-warn'
        : step.tone === 'clean'
          ? 'bg-fg/12 text-fg'
          : 'bg-fg/8 text-muted';

  return (
    <li className="flex gap-3 rounded-xl border border-line/70 bg-raised/35 p-3">
      <span
        className={cx(
          'flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold tabular-nums',
          numClass,
        )}
      >
        {index}
      </span>
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="text-sm font-semibold leading-snug">{step.title}</div>
        <p className="text-xs leading-relaxed text-muted">{step.detail}</p>

        {step.sources && step.sources.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {step.sources.map((s) => (
              <span
                key={s.id}
                className="inline-flex items-center rounded-full border border-line/60 bg-bg/55 px-2 py-0.5 text-[11px] font-medium"
              >
                <ServiceBadge service={s.id} label={s.title} />
              </span>
            ))}
          </div>
        )}

        {step.removed_lines && step.removed_lines.length > 0 && (
          <div className="space-y-0.5 rounded-lg border border-line/60 bg-bg/60 px-2.5 py-2 font-mono text-xs text-muted">
            {step.removed_lines.map((ln, i) => (
              <div key={i} className="truncate line-through decoration-danger/70 opacity-80">
                {ln}
              </div>
            ))}
          </div>
        )}

        {step.diffs && step.diffs.length > 0 && (
          <div className="space-y-1.5 pt-0.5">
            {step.diffs.map((d, i) => (
              <div
                key={i}
                className="space-y-0.5 rounded-lg border border-line/60 bg-bg/60 px-2.5 py-2 text-xs"
              >
                <div className="truncate text-muted line-through opacity-75">{d.before}</div>
                <div className="truncate font-semibold text-fg">{d.after}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </li>
  );
}
