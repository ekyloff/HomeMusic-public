import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { imageUrl } from '../lib/img';
import { useKeptImage } from '../lib/deviceFiles';
import { hubReachable, useHubReachEpoch } from '../lib/reach';
import { goBack } from '../lib/router';
import { downloadStatusLabel, percent } from '../lib/format';
import { useBackDismiss } from '../lib/backDismiss';
import { useSheetSwipeDismiss } from '../lib/topPull';
import { Icon, type IconName } from './Icon';
import { ServiceText } from './ServiceBadge';

const cx = (...xs: Array<string | false | null | undefined>) => xs.filter(Boolean).join(' ');
export { cx };

// --- buttons --------------------------------------------------------------------------------------

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-solid' | 'outline';

const VARIANTS: Record<Variant, string> = {
  primary: 'bg-accent text-on-accent hover:brightness-[1.08] font-semibold disabled:bg-raised disabled:text-dim disabled:opacity-100',
  secondary: 'bg-raised text-fg hover:bg-[#2d2d31]',
  ghost: 'text-fg hover:bg-fg/[0.08]',
  danger: 'bg-danger/15 text-danger border border-danger/30 hover:bg-danger/25 hover:border-danger/50',
  'danger-solid': 'bg-[#c5342f] text-white hover:bg-[#d63d37] font-semibold',
  // the light buttons of a page's head (an artist's «Подписаться», «Все треки»)
  outline: 'border border-fg/35 text-fg font-semibold hover:border-fg/75 hover:bg-fg/[0.06]',
};

/** A link drawn as a `Button`: the same look (`variant`, `small`), for what leads somewhere rather than does. */
export function buttonClass(variant: Variant = 'secondary', small = false, className?: string): string {
  return cx(
    'inline-flex select-none items-center justify-center gap-2 rounded-full transition-[background-color,border-color,color,transform,opacity,filter] duration-150 active:scale-[0.975]',
    small ? 'min-h-9 px-3.5 text-sm' : 'min-h-12 px-5 text-[15px]',
    VARIANTS[variant],
    className,
  );
}

/** Shared interactive look for frameless icon controls (IconButton, icon Links, custom icon toggles):
 * no circular hover backdrop — clean brighten + 1.08× scale on hover, tactile 0.92× press. */
export function iconButtonClass(className?: string): string {
  return cx(
    'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-fg transition-[color,transform,opacity,filter] duration-150 hover:scale-[1.08] hover:brightness-110 focus-visible:bg-fg/10 active:scale-[0.92] disabled:pointer-events-none disabled:opacity-40',
    className,
  );
}

/** Shared interactive look for circular primary Play/Pause CTAs (`accent` green or `solid` white in player). */
export function playButtonClass(tone: 'accent' | 'solid' = 'accent', className?: string): string {
  return cx(
    'inline-flex shrink-0 items-center justify-center rounded-full transition-[transform,background-color,filter,opacity] duration-150 hover:scale-105 active:scale-95 disabled:pointer-events-none disabled:opacity-40',
    tone === 'accent' ? 'bg-accent text-on-accent hover:brightness-[1.08]' : 'bg-fg text-bg hover:bg-white',
    className,
  );
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  icon?: IconName;
  busy?: boolean;
  small?: boolean;
  block?: boolean;
};

export function Button({ variant = 'secondary', icon, busy, small, block, className, children, disabled, ...rest }: BtnProps) {
  return (
    <button
      type="button"
      className={buttonClass(variant, small, cx('disabled:opacity-50 disabled:pointer-events-none', block && 'w-full', className))}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...rest}
    >
      {busy ? <Spinner size={small ? 16 : 18} /> : icon ? <Icon name={icon} size={small ? 18 : 20} /> : null}
      {children}
    </button>
  );
}

type IconBtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string; busy?: boolean; size?: number; filled?: boolean };

export function IconButton({ icon, label, busy, size = 22, filled, className, disabled, ...rest }: IconBtnProps) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={iconButtonClass(className)}
      disabled={disabled || busy}
      {...rest}
    >
      {busy ? <Spinner size={18} /> : <Icon name={icon} size={size} filled={filled} />}
    </button>
  );
}

export function Spinner({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={cx('animate-spin', className)} aria-hidden="true">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

// --- states ---------------------------------------------------------------------------------------

export function Loading({ text = 'Загрузка…' }: { text?: ReactNode }) {
  return (
    <div className="flex items-center justify-center gap-3 py-16 text-muted" role="status">
      <Spinner />
      <span>{text}</span>
    </div>
  );
}

const OFFLINE_TEXT_RE = /нет связи|офлайн|интернет|ошибка сети|не отвечает|Failed to fetch|NetworkError|Load failed/i;

export function ErrorState({ text, onRetry }: { text: string; onRetry?: () => void }) {
  useHubReachEpoch();
  const offline = (typeof navigator !== 'undefined' && navigator.onLine === false) || !hubReachable() || OFFLINE_TEXT_RE.test(text);
  const currentHash = typeof window !== 'undefined' ? (window.location.hash.replace(/^#/, '').split('?')[0] || '/home') : '/home';
  const canGoBack = currentHash !== '/home' && currentHash !== '/';
  return (
    <div className="flex flex-col items-center gap-3.5 px-6 py-14 text-center" role={offline ? 'status' : 'alert'}>
      {offline ? (
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-surface text-muted">
          <Icon name="radio" size={26} />
        </div>
      ) : (
        <Icon name="alert" size={36} className="text-danger" />
      )}
      {offline && <p className="font-semibold text-fg">Нет связи с сервером</p>}
      <p className="max-w-sm text-sm text-muted [overflow-wrap:anywhere]">
        {offline && /Failed to fetch|NetworkError|Load failed/i.test(text)
          ? 'Эта страница ещё не сохранена на устройстве — она откроется, когда появится интернет.'
          : <ServiceText text={text} />}
      </p>
      {(canGoBack || onRetry) && (
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          {canGoBack && (
            <Button small variant={offline ? 'primary' : 'secondary'} icon="back" onClick={() => goBack('/home')}>
              Вернуться назад
            </Button>
          )}
          {onRetry && (
            <Button small icon="refresh" onClick={onRetry}>
              Повторить
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function Empty({ icon = 'note', title, text, children }: { icon?: IconName; title: string; text?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-14 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-full bg-surface text-dim">
        <Icon name={icon} size={30} />
      </div>
      <p className="max-w-full font-semibold [overflow-wrap:anywhere]">{title}</p>
      {text && <p className="max-w-xs text-sm text-muted [overflow-wrap:anywhere]">{text}</p>}
      {children}
    </div>
  );
}

export function SkeletonRows({ n = 6 }: { n?: number }) {
  return (
    <div className="space-y-3 px-4 py-2" aria-hidden="true">
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="flex items-center gap-3">
          <div className="skeleton h-12 w-12 rounded-md" />
          <div className="flex-1 space-y-2">
            <div className="skeleton h-3.5 w-3/5 rounded" />
            <div className="skeleton h-3 w-2/5 rounded" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function HeroSkeleton({ round, rows = 8 }: { round?: boolean; rows?: number }) {
  return (
    <div aria-hidden className="@container">
      {round ? (
        <div className="hm-artist-placeholder skeleton" />
      ) : (
        <div className="hm-record">
          <div className="hm-record-art skeleton" />
          <div className="hm-record-copy space-y-3">
            <div className="skeleton h-4 w-1/4 rounded" />
            <div className="hm-record-name skeleton h-[1em] w-3/4 rounded" />
            <div className="skeleton h-4 w-1/2 rounded" />
          </div>
          <div className="hm-record-actions"><div className="skeleton size-12 rounded-full" /></div>
        </div>
      )}
      <div className="lg:px-2">
        <SkeletonRows n={rows} />
      </div>
    </div>
  );
}

// --- layout -----------------------------------------------------------------------------------

/** The page's top controls sit before the space stretched by a mobile pull. */
export function PageBar({ ref, className, children, toolbar }: { ref?: Ref<HTMLElement>; className?: string; children: ReactNode; toolbar?: ReactNode }) {
  return (
    <>
      <header ref={ref} className={className}>{children}</header>
      {toolbar}
      <div aria-hidden="true" className="hm-page-pull-space" />
    </>
  );
}

/** `hero`: the page has its own big head below (a cover in its own light, the name in large letters): the bar is
 * only «back» and its buttons over that light — the name is not said twice, and the bar leaves with the page. */
export function PageHeader({ title, back, right, sub, hero, toolbar }: { title: ReactNode; back?: string; right?: ReactNode; sub?: ReactNode; hero?: boolean; toolbar?: ReactNode }) {
  return (
    <PageBar className={cx('pt-safe z-20', hero ? 'relative' : 'sticky top-(--page-top) bg-bg')} toolbar={toolbar}>
      <div className="flex min-h-14 items-center gap-1 px-2">
        {back !== undefined ? (
          <IconButton icon="back" label="Назад" onClick={() => goBack(back)} className={hero ? 'ml-1 bg-bg/40' : undefined} />
        ) : (
          <span className="w-2" />
        )}
        <div className="min-w-0 flex-1">
          {!hero && <h1 className="truncate text-lg font-bold">{title}</h1>}
          {!hero && sub && <div className="truncate text-xs text-muted">{sub}</div>}
        </div>
        {right}
      </div>
    </PageBar>
  );
}

/** The heading of a section of a page. `note`: a small word after it (how many, where from); `right`: a control at
 * the other end; `page`: the page's own side margins (wider on a computer), for a page whose content has them. */
export function SectionTitle({ children, right, note, page, id }: { children: ReactNode; right?: ReactNode; note?: ReactNode; page?: boolean; id?: string }) {
  return (
    <div className={cx('flex items-center justify-between gap-3 px-4 pb-2 pt-5', page && 'lg:px-6')}>
      <h2 id={id} className="flex min-w-0 items-baseline gap-2 text-lg font-bold">
        {children}
        {note && <span className="text-xs font-normal text-dim">{note}</span>}
      </h2>
      {right}
    </div>
  );
}

// --- badges -----------------------------------------------------------------------------------

/** The mark of the track that is playing now: three bars that move while it plays and stand while it is paused. */
export function PlayingBars({ on, className }: { on: boolean; className?: string }) {
  return (
    <span aria-hidden="true" className={cx('hm-bars shrink-0 text-accent', on && 'on', className)}>
      <i />
      <i />
      <i />
    </span>
  );
}

/** A small word or count in a pill: «новый», «в библиотеке», «ИИ не настроен», the counter of a menu's line. `tone`:
 * accent (good, new), warn (wants a look), danger, muted; `solid`: filled with it (what calls to be looked at, a
 * count), else a tint; `size`: `sm` beside a name, `md` a menu's counter. */
export function Badge({ children, tone = 'accent', solid = false, size = 'sm', icon, className }: {
  children: ReactNode; tone?: 'accent' | 'warn' | 'danger' | 'muted'; solid?: boolean; size?: 'sm' | 'md'; icon?: IconName; className?: string;
}) {
  const look = solid
    ? { accent: 'bg-accent text-on-accent', warn: 'bg-warn text-bg', danger: 'bg-danger text-white', muted: 'bg-fg/20 text-fg' }[tone]
    : { accent: 'bg-accent/15 text-accent', warn: 'bg-warn/15 text-warn', danger: 'bg-danger/15 text-danger', muted: 'bg-fg/10 text-muted' }[tone];
  return (
    <span className={cx('inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full',
      size === 'md' ? 'h-6 min-w-6 px-2 text-[13px] font-bold' : cx('px-2 py-0.5 text-[11px]', solid ? 'font-bold' : 'font-medium'), look, className)}>
      {icon && <Icon name={icon} size={12} stroke={3} />}
      {children}
    </span>
  );
}

const CHIP: Record<string, string> = {
  queued: 'bg-fg/8 text-muted',
  searching: 'bg-info/15 text-info',
  downloading: 'bg-info/15 text-info',
  tagging: 'bg-info/15 text-info',
  importing: 'bg-info/15 text-info',
  done: 'bg-accent/15 text-accent',
  failed: 'bg-danger/15 text-danger',
  needs_review: 'bg-warn/15 text-warn',
  cancelled: 'bg-fg/5 text-dim',
};

export function StatusChip({ status, progress = 0 }: { status: string; progress?: number }) {
  return (
    <span className={cx('inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium', CHIP[status] ?? 'bg-fg/8 text-muted')}>
      {['searching', 'downloading', 'tagging', 'importing'].includes(status) && <Spinner size={10} />}
      {downloadStatusLabel(status, progress)}
    </span>
  );
}

export function ProgressBar({ value, className, label }: { value: number; className?: string; label?: string }) {
  return (
    <div className={cx('h-1 w-full overflow-hidden rounded-full bg-fg/10', className)} role="progressbar" aria-label={label} aria-valuenow={percent(value)} aria-valuemin={0} aria-valuemax={100}>
      <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${percent(value)}%` }} />
    </div>
  );
}

// --- cover image ---------------------------------------------------------------------------------

export function Cover({
  src,
  alt = '',
  size,
  round,
  className,
  icon = 'note',
}: {
  src?: string | null;
  alt?: string;
  size?: number;
  round?: boolean;
  className?: string;
  icon?: IconName;
}) {
  const epoch = useHubReachEpoch();
  const kept = useKeptImage(src); // a cover kept on the device shows from its file, with the network and without
  src = kept === src ? imageUrl(src) : kept;
  const [failedAt, setFailedAt] = useState<{ src: string; epoch: number } | null>(null);
  const failed = !!src && failedAt?.src === src && failedAt.epoch === epoch;
  const style = size ? { width: size, height: size } : undefined;
  const shape = round ? 'rounded-full' : 'rounded-md';
  if (!src || failed) {
    return (
      <div className={cx('flex shrink-0 items-center justify-center bg-raised text-dim', shape, className)} style={style} role="img" aria-label={alt || undefined}>
        <Icon name={icon} size={size ? Math.max(16, Math.round(size * 0.4)) : 28} />
      </div>
    );
  }
  return (
    <img
      key={src}
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy={src.startsWith('http') ? 'no-referrer' : undefined}
      onError={() => setFailedAt({ src, epoch })}
      className={cx('shrink-0 bg-raised object-cover', shape, className)}
      style={style}
    />
  );
}

// --- forms ---------------------------------------------------------------------------------------

export function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={cx('block', className)}>
      <span className="label">{label}</span>
      {children}
    </label>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  after,
}: {
  value: T;
  /** `count`: a number after the name; `urgent`: what needs doing at once, in red */
  options: Array<{ value: T; label: string; count?: number | null; urgent?: boolean }>;
  /** called with the tapped choice, the chosen one too (a filter that a second tap takes off) */
  onChange: (v: T) => void;
  label: string;
  /** one more thing in the row, after the choices (it scrolls with them) */
  after?: ReactNode;
}) {
  return (
    <div role="tablist" aria-label={label} className="no-scrollbar flex min-w-0 max-w-full gap-2 overflow-x-auto overscroll-x-contain">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={value === o.value}
          onClick={() => onChange(o.value)}
          className={cx(
            'min-h-9 shrink-0 rounded-full px-4 text-sm transition-[background-color,color,transform,filter] duration-150 active:scale-[0.97]',
            value === o.value
              ? o.urgent ? 'bg-danger font-semibold text-white hover:brightness-[1.08]' : 'bg-accent font-semibold text-on-accent hover:brightness-[1.08]'
              : o.urgent ? 'bg-danger/15 text-danger hover:bg-danger/25' : 'bg-raised text-fg hover:bg-[#2d2d31]',
          )}
        >
          {o.label}
          {o.count != null && <span className={cx('pl-1.5 tabular-nums', value === o.value || o.urgent ? 'opacity-75' : 'text-dim')}>{o.count}</span>}
        </button>
      ))}
      {after}
    </div>
  );
}

export function Checkbox({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="flex h-11 w-11 shrink-0 items-center justify-center disabled:opacity-40"
    >
      <span
        className={cx(
          'flex h-5.5 w-5.5 items-center justify-center rounded-md border-2 transition',
          checked ? 'border-accent bg-accent text-on-accent' : 'border-dim',
        )}
      >
        {checked && <Icon name="check" size={14} stroke={3.5} />}
      </span>
    </button>
  );
}

export function Radio({ checked }: { checked: boolean }) {
  return (
    <span className={cx('flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2', checked ? 'border-accent' : 'border-dim')} aria-hidden="true">
      {checked && <span className="h-2.5 w-2.5 rounded-full bg-accent" />}
    </span>
  );
}

// --- sheet (bottom modal) -------------------------------------------------------------------------

export function Sheet({ open, onClose, title, children, footer, wide }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const headingId = useId();
  const sheetRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLButtonElement>(null);
  useBackDismiss(open, onClose);
  useSheetSwipeDismiss({ enabled: open, sheetRef, scrollRef, backdropRef, onClose });
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);
  if (!open) return null;
  // Drawn at the end of the document, not where it is asked for: a window over everything must not be inside what
  // makes a layer of its own (a sticky bar, a column of the player, a row that moves) — there it is over that layer
  // only, and whatever is drawn above the layer shows through it (the seek bar's hint over «Перевод текста», a sheet
  // under the tab bar).
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center overflow-hidden overscroll-contain sm:items-center" role="dialog" aria-modal="true" aria-labelledby={headingId}>
      <button ref={backdropRef} type="button" aria-label="Закрыть" className="absolute inset-0 touch-none overflow-hidden overscroll-contain bg-black/70" onClick={onClose} />
      <div ref={sheetRef} className={cx('anim-up pb-safe relative flex max-h-[88dvh] w-full flex-col overflow-hidden overscroll-contain rounded-t-2xl bg-surface sm:rounded-2xl', wide ? 'max-w-2xl' : 'max-w-lg')}>
        <div className="touch-none">
          <div className="flex justify-center pt-2 sm:hidden" aria-hidden="true">
            <span className="h-1 w-9 rounded-full bg-line" />
          </div>
          <div className="flex items-center gap-2 border-b border-line px-4 py-2">
            <h2 id={headingId} className="min-w-0 flex-1 truncate text-base font-bold">{title}</h2>
            <IconButton icon="x" label="Закрыть" onClick={onClose} />
          </div>
        </div>
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">{children}</div>
        {footer && <div className="border-t border-line px-4 py-3">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function Notice({ kind = 'warn', children }: { kind?: 'warn' | 'error' | 'info'; children: ReactNode }) {
  const color = kind === 'error' ? 'text-danger bg-danger/10' : kind === 'info' ? 'text-info bg-info/10' : 'text-warn bg-warn/10';
  return (
    <div className={cx('flex items-start gap-2 rounded-lg px-3 py-2 text-sm', color)}>
      <Icon name="alert" size={18} className="mt-0.5 shrink-0" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** A line that may be too long for its place: cut with «…» as ever, and under the mouse it runs slowly to its end and
 * back, so it can be read whole (25px a second, resting at both ends). A line that fits stays still. */
export function Marquee({ children, className }: { children: ReactNode; className?: string }) {
  const inner = useRef<HTMLSpanElement>(null);
  const [shift, setShift] = useState(0);
  return (
    <span
      className={cx('block min-w-0 overflow-hidden', className)}
      onMouseEnter={() => {
        const el = inner.current;
        if (el) setShift(Math.max(0, el.scrollWidth - el.clientWidth));
      }}
      onMouseLeave={() => setShift(0)}
    >
      <span
        ref={inner}
        className={shift ? 'marquee-run inline-block whitespace-nowrap' : 'block truncate'}
        style={shift ? ({ '--shift': `-${shift}px`, '--dur': `${Math.max(2.5, shift / 25)}s` } as CSSProperties) : undefined}
      >
        {children}
      </span>
    </span>
  );
}
