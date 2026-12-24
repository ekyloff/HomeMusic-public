import type { QuotaSummaryOut } from '../api/types';
import { cx } from './ui';

/**
 * Immich-inspired (`StorageSpace.svelte`) storage & collection quota meters:
 * soft hairline bar with threshold tones (`<80%` accent, `80–95%` warn, `>=95%` danger)
 * and a clean `∞` symbol when a quota is unlimited.
 */
export function QuotaMeterLine({
  label,
  used,
  limit,
  unit,
  extra,
}: {
  label: string;
  used: number;
  limit: number;
  unit: string;
  extra?: string;
}) {
  const unlimited = limit <= 0;
  const ratio = unlimited ? 0 : Math.min(1, Math.max(0, used / limit));
  const pct = Math.round(ratio * 100);
  const barTone = ratio >= 0.95 ? 'bg-danger' : ratio >= 0.8 ? 'bg-warn' : 'bg-accent';
  const valueTone = ratio >= 0.95 ? 'text-danger' : ratio >= 0.8 ? 'text-warn' : 'text-fg';

  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-muted">{label}</span>
        {unlimited ? (
          <span className="inline-flex items-center gap-1.5 tabular-nums text-muted">
            <span className="font-medium text-fg">{used.toLocaleString('ru-RU')} {unit}</span>
            {extra && <span>· {extra}</span>}
            <span className="rounded bg-fg/[0.07] px-1.5 py-0.5 text-xs font-semibold leading-none text-muted" aria-label="безлимит" title="Без ограничений">
              ∞
            </span>
          </span>
        ) : (
          <span className={cx('tabular-nums font-medium', valueTone)}>
            {used.toLocaleString('ru-RU')} <span className="font-normal text-muted">/ {limit.toLocaleString('ru-RU')} {unit}</span>
            {extra ? <span className="font-normal text-muted"> · {extra}</span> : null}
          </span>
        )}
      </div>
      {!unlimited && (
        <div
          className="h-1.5 w-full overflow-hidden rounded-full bg-fg/[0.08]"
          role="progressbar"
          aria-label={label}
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className={cx('h-full rounded-full transition-[width] duration-300', barTone)} style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}

export function QuotaMetersList({ q, compact }: { q: QuotaSummaryOut; compact?: boolean }) {
  return (
    <div className={cx(compact ? 'space-y-2.5' : 'space-y-3.5')}>
      <QuotaMeterLine label="Треки в коллекции" used={q.tracks_used} limit={q.tracks_limit} unit="тр." />
      <QuotaMeterLine label="Новые скачивания" used={q.download_gb_used} limit={q.download_gb_limit} unit="ГБ" />
      <QuotaMeterLine
        label="Свои загрузки"
        used={q.upload_gb_used}
        limit={q.upload_gb_limit}
        unit="ГБ"
        extra={`${q.upload_files_used}${q.upload_files_limit ? ` / ${q.upload_files_limit}` : ''} шт.`}
      />
      {typeof q.tg_share_tracks_limit === 'number' && (
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <span className="text-muted">Треков за раз в Telegram</span>
          <span className="tabular-nums font-medium text-fg">до {q.tg_share_tracks_limit} тр.</span>
        </div>
      )}
    </div>
  );
}
