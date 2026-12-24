import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { useBackDismiss } from '../lib/backDismiss';
import { fmtDuration } from '../lib/format';
import { Icon, type IconName } from './Icon';
import { Button, cx } from './ui';

export interface LyricLineRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface LyricFocusAction {
  icon: IconName;
  label: string;
  onSelect: () => void;
}

export type LyricFocusEntry = LyricFocusAction | 'sep' | null | false | undefined | '' | 0;

export interface LyricFocusState {
  index: number;
  rect: LyricLineRect;
}

const PRESS_PREVIEW_MS = 90;
const HOLD_TRIGGER_MS = 400;
const MOVE_CANCEL_PX = 10;

function readRect(el: Element): LyricLineRect {
  const r = el.getBoundingClientRect();
  return { top: r.top, left: r.left, width: r.width, height: r.height };
}

/**
 * Long-press (touch/pen) and right-click (mouse) controller for lyric lines.
 * Provides early tactile press feedback, cancels cleanly on scroll/swipe, fires haptic feedback,
 * and suppresses the trailing synthetic click so releasing a long-press never seeks the track.
 */
function clearSelection() {
  try {
    window.getSelection()?.removeAllRanges();
  } catch (e) {
    console.debug('selection clear failed', e);
  }
}

export function useLyricLinePress(onOpen: (state: LyricFocusState) => void) {
  const [pressing, setPressing] = useState<number | null>(null);
  const previewTimer = useRef<number | undefined>(undefined);
  const triggerTimer = useRef<number | undefined>(undefined);
  const start = useRef<{ x: number; y: number } | null>(null);
  const isTouch = useRef(false);
  const suppressClick = useRef(false);
  const onOpenRef = useRef(onOpen);
  useEffect(() => {
    onOpenRef.current = onOpen;
  }, [onOpen]);

  const clearTimers = () => {
    window.clearTimeout(previewTimer.current);
    window.clearTimeout(triggerTimer.current);
    previewTimer.current = undefined;
    triggerTimer.current = undefined;
    start.current = null;
    setPressing(null);
  };

  useEffect(() => clearTimers, []);

  const pressProps = (index: number) => ({
    onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      // On touch devices, the hold timer itself triggers the spotlight menu.
      if (isTouch.current && (e.nativeEvent as PointerEvent).pointerType !== 'mouse') return;
      clearTimers();
      onOpenRef.current({ index, rect: readRect(e.currentTarget) });
    },
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      clearTimers();
      suppressClick.current = false;
      isTouch.current = e.pointerType !== 'mouse';
      if (!isTouch.current || !e.isPrimary || e.button !== 0) return;
      clearSelection();
      const el = e.currentTarget;
      start.current = { x: e.clientX, y: e.clientY };
      previewTimer.current = window.setTimeout(() => {
        if (!el.isConnected || !start.current) return;
        setPressing(index);
      }, PRESS_PREVIEW_MS);
      triggerTimer.current = window.setTimeout(() => {
        if (!el.isConnected || !start.current) return;
        suppressClick.current = true;
        start.current = null;
        setPressing(null);
        clearSelection();
        navigator.vibrate?.(18);
        onOpenRef.current({ index, rect: readRect(el) });
      }, HOLD_TRIGGER_MS);
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      const s = start.current;
      if (!s) return;
      if (Math.hypot(e.clientX - s.x, e.clientY - s.y) > MOVE_CANCEL_PX) {
        clearTimers();
      }
    },
    onPointerUp: clearTimers,
    onPointerCancel: clearTimers,
    onClickCapture: (e: ReactMouseEvent<HTMLElement>) => {
      if (!suppressClick.current) return;
      suppressClick.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
  });

  return { pressing, pressProps };
}

/**
 * Apple Music / iOS-style spotlight overlay for a long-pressed lyric line:
 * blurs and dims the entire background, pops the chosen line (+ reading/translation) into sharp focus,
 * and presents floating frosted-glass actions right below it.
 */
export function LyricLineFocusMenu({
  rect,
  line,
  reading,
  translation,
  rawTranslation,
  timeMs,
  entries,
  onSaveTranslation,
  onClose,
}: {
  rect: LyricLineRect;
  line: string;
  reading?: string;
  translation?: string;
  rawTranslation?: string;
  timeMs?: number | null;
  entries: readonly LyricFocusEntry[];
  onSaveTranslation?: (nextText: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const stackRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const trInputId = useId();
  const [editingTr, setEditingTr] = useState(false);
  const [draftTr, setDraftTr] = useState(() => rawTranslation ?? translation ?? '');
  const [savingTr, setSavingTr] = useState(false);
  const [topPx, setTopPx] = useState<number>(() => Math.max(24, Math.min(rect.top - 12, (typeof window !== 'undefined' ? window.innerHeight : 720) * 0.34)));

  useBackDismiss(true, onClose);

  const normalized = entries.filter((item): item is LyricFocusAction | 'sep' => Boolean(item));
  // Trim leading/trailing or duplicate separators.
  const rows: (LyricFocusAction | 'sep')[] = [];
  for (const item of normalized) {
    if (item === 'sep') {
      if (rows.length > 0 && rows[rows.length - 1] !== 'sep') rows.push(item);
    } else {
      rows.push(item);
    }
  }
  if (rows[rows.length - 1] === 'sep') rows.pop();

  useLayoutEffect(() => {
    const stack = stackRef.current;
    if (!stack) return;
    const vh = window.visualViewport?.height ?? window.innerHeight;
    const padTop = 28;
    const padBottom = 28;
    const stackH = stack.getBoundingClientRect().height;
    const ideal = rect.top - 14;
    const maxTop = Math.max(padTop, vh - padBottom - stackH);
    const clamped = Math.max(padTop, Math.min(ideal, maxTop));
    setTopPx(Math.round(clamped));
  }, [rect.top, line, translation, reading, rows.length, editingTr]);

  useEffect(() => {
    if (editingTr) {
      inputRef.current?.focus({ preventScroll: true });
      inputRef.current?.select();
      return;
    }
    const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]');
    first?.focus({ preventScroll: true });
  }, [editingTr]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (editingTr) {
          setEditingTr(false);
        } else {
          onClose();
        }
        return;
      }
      if (editingTr) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const buttons = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
        if (!buttons.length) return;
        const cur = buttons.indexOf(document.activeElement as HTMLElement);
        const next = cur < 0 ? (e.key === 'ArrowDown' ? 0 : buttons.length - 1) : (cur + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editingTr, onClose]);

  const submitTr = async () => {
    if (!onSaveTranslation || savingTr) return;
    setSavingTr(true);
    const ok = await onSaveTranslation(draftTr.trim());
    setSavingTr(false);
    if (ok) {
      setEditingTr(false);
      onClose();
    }
  };

  const timeLabel = timeMs != null && timeMs >= 0 ? fmtDuration(timeMs / 1000) : null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Действия со строкой"
      data-scroll-lock
      className="fixed inset-0 z-[60] overflow-hidden overscroll-contain"
    >
      <button
        type="button"
        aria-label="Закрыть"
        onClick={onClose}
        className="hm-lyric-focus-backdrop absolute inset-0 h-full w-full cursor-default bg-black/58 backdrop-blur-xl"
      />
      <div
        ref={stackRef}
        className="pointer-events-none fixed inset-x-0 flex flex-col items-center gap-3 px-4"
        style={{ top: `${topPx}px` }}
      >
        <div
          className="hm-lyric-focus-card pointer-events-auto w-full max-w-[min(calc(100vw-2rem),30rem)] rounded-2xl border border-white/15 bg-white/[0.11] px-5 py-4 text-left shadow-[0_24px_64px_rgba(0,0,0,0.65)] backdrop-blur-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          {timeLabel && (
            <div className="mb-1 text-[11px] font-semibold tabular-nums tracking-wide text-white/50">
              {timeLabel}
            </div>
          )}
          <div className="max-h-[34dvh] overflow-y-auto no-scrollbar">
            <p className="text-[22px] font-bold leading-snug text-white sm:text-2xl">
              {line || 'Текст песни'}
            </p>
            {reading && (
              <p className="mt-1 text-sm font-medium leading-snug tracking-wide text-white/65">
                {reading}
              </p>
            )}
            {editingTr ? (
              <form
                className="mt-2.5 space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitTr();
                }}
              >
                <label htmlFor={trInputId} className="block text-xs font-medium text-white/70">
                  Перевод этой строки
                </label>
                <input
                  ref={inputRef}
                  id={trInputId}
                  type="text"
                  value={draftTr}
                  disabled={savingTr}
                  onChange={(e) => setDraftTr(e.target.value)}
                  className="input w-full border-white/25 bg-black/45 text-sm text-white placeholder:text-white/40"
                  placeholder="Введите перевод строки…"
                />
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <Button type="submit" small variant="primary" busy={savingTr}>
                    Сохранить
                  </Button>
                  <Button type="button" small variant="ghost" disabled={savingTr} onClick={() => setEditingTr(false)}>
                    Отмена
                  </Button>
                </div>
              </form>
            ) : (
              translation && translation !== line && (
                <p className="mt-1.5 text-[15px] font-semibold leading-snug text-white/80">
                  {translation}
                </p>
              )
            )}
          </div>
        </div>

        {!editingTr && (rows.length > 0 || onSaveTranslation) && (
          <div
            ref={menuRef}
            role="menu"
            aria-label="Варианты действий"
            className="hm-lyric-focus-menu pointer-events-auto w-full max-w-[min(calc(100vw-2rem),21rem)] overflow-hidden rounded-2xl border border-white/12 bg-raised/92 py-1 shadow-[0_20px_56px_rgba(0,0,0,0.62)] backdrop-blur-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            {rows.map((item, idx) =>
              item === 'sep' ? (
                <div key={`sep-${idx}`} role="separator" className="my-1 h-px bg-white/10" />
              ) : (
                <button
                  key={item.label}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onClose();
                    item.onSelect();
                  }}
                  className={cx(
                    'flex min-h-12 w-full items-center gap-3.5 px-4 text-left text-[15px] font-medium text-fg outline-none transition-colors duration-150',
                    'hover:bg-white/10 focus-visible:bg-white/12 active:bg-white/16',
                  )}
                >
                  <Icon name={item.icon} size={19} className="shrink-0 text-white/70" />
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                </button>
              ),
            )}
            {onSaveTranslation && (
              <>
                {rows.length > 0 && <div role="separator" className="my-1 h-px bg-white/10" />}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setDraftTr(rawTranslation ?? translation ?? '');
                    setEditingTr(true);
                  }}
                  className={cx(
                    'flex min-h-12 w-full items-center gap-3.5 px-4 text-left text-[15px] font-medium text-fg outline-none transition-colors duration-150',
                    'hover:bg-white/10 focus-visible:bg-white/12 active:bg-white/16',
                  )}
                >
                  <Icon name="edit" size={19} className="shrink-0 text-accent" />
                  <span className="min-w-0 flex-1 truncate">Исправить перевод строки</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
