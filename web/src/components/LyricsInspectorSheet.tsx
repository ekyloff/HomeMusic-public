import { useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { api } from '../api/client';
import {
  KIND_LABEL,
  setLyricsLook,
  setTranslatePrefs,
  sourcesCountLabel,
  type LyricsLook,
  type LyricsOut,
  type LyricsReading,
  type LyricsTranslation,
  type LyricsTranslators,
  type TranslatePrefs,
} from '../lib/lyrics';
import { useHubQuery } from '../lib/query';
import { qk } from '../lib/queryKeys';
import { navigate } from '../lib/router';
import { useSession } from '../lib/session';
import { attempt, confirmDialog, toast } from '../lib/ui';
import { Icon } from './Icon';
import { LyricsPassportPanel } from './LyricsPassportPanel';
import { LyricsDiagnosticsPanel } from './LyricsVariants';
import { ServiceIcon } from './ServiceBadge';
import { Badge, Button, Sheet, Spinner, cx } from './ui';

export type LyricsSheetTab = 'view' | 'history' | 'edit';

const TABS: readonly { id: LyricsSheetTab; label: string }[] = [
  { id: 'view', label: 'Вид и перевод' },
  { id: 'history', label: 'О тексте' },
  { id: 'edit', label: 'Правка' },
];

const LANG_FALLBACK = [
  { code: 'ru', title: 'Русский' },
  { code: 'en', title: 'English' },
];

const READING_NAME: Record<string, string> = { ja: 'японском', zh: 'китайском', ko: 'корейском' };

/** Quiet left-hand footer pill showing overlapping icons of all consensus text providers + karaoke tier. */
export function LyricsConsensusBadge({
  data,
  onClick,
}: {
  data: LyricsOut;
  onClick: () => void;
}) {
  const sources = data.text_sources?.length
    ? data.text_sources
    : data.source
      ? [{ id: data.source, title: data.source_title ?? data.source }]
      : [];
  const visible = sources.slice(0, 4);
  const multi = sources.length >= 2;
  const label = multi
    ? `${sourcesCountLabel(sources.length)} · ${KIND_LABEL[data.kind]}`
    : `${sources[0]?.title ?? data.source_title ?? 'Текст'} · ${KIND_LABEL[data.kind]}`;
  const tooltip = multi
    ? `Слова совпали: ${sources.map((s) => s.title).join(', ')}`
    : label;

  return (
    <button
      type="button"
      onClick={onClick}
      title={tooltip}
      className="inline-flex min-h-9 max-w-full items-center gap-2 rounded-full px-3 py-1.5 text-xs text-muted transition-colors hover:bg-fg/10 hover:text-fg"
    >
      {visible.length > 0 && (
        <span className="flex shrink-0 items-center -space-x-1.5" aria-hidden="true">
          {visible.map((s) => (
            <span
              key={s.id}
              className="flex h-5 w-5 items-center justify-center rounded-full bg-raised ring-2 ring-bg"
            >
              <ServiceIcon service={s.id} size={12} />
            </span>
          ))}
        </span>
      )}
      <span className="truncate font-medium">{label}</span>
    </button>
  );
}

function SwitchControl({
  checked,
  label,
  disabled,
  onChange,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50',
        checked ? 'bg-accent' : 'bg-fg/20',
      )}
    >
      <span
        className={cx(
          'absolute top-0.5 h-5 w-5 rounded-full bg-bg transition-[left]',
          checked ? 'left-[22px]' : 'left-0.5',
        )}
      />
    </button>
  );
}

/** Unified 3-tab Lyrics Inspector («Вид и перевод» | «О тексте» | «Правка») replacing 3 separate modals. */
export function LyricsInspectorSheet({
  tab,
  onTabChange,
  onClose,
  data,
  onLyricsChanged,
  canEditLyrics,
  onReportWrongLyrics,
  look,
  reading,
  timed,
  offsetMs,
  onShiftOffset,
  prefs,
  tr,
  trBusy,
  trError,
  onForceTranslate,
  onTranslationChanged,
  initialManualText,
}: {
  tab: LyricsSheetTab;
  onTabChange: (next: LyricsSheetTab) => void;
  onClose: () => void;
  data: LyricsOut;
  onLyricsChanged: (next: LyricsOut) => void;
  canEditLyrics: boolean;
  onReportWrongLyrics: () => void;
  look: LyricsLook;
  reading: LyricsReading | null;
  timed: boolean;
  offsetMs: number;
  onShiftOffset: (deltaMs: number) => void;
  prefs: TranslatePrefs;
  tr: LyricsTranslation | null;
  trBusy: boolean;
  trError: string | null;
  onForceTranslate: () => void;
  onTranslationChanged: (next: LyricsTranslation) => void;
  initialManualText: string;
}) {
  const { me } = useSession();
  const isAdmin = Boolean(me.is_admin || me.role === 'admin');
  const trackId = data.track_id!;
  const baseId = useId();
  const langSelectId = `${baseId}-lang`;
  const manualInputId = `${baseId}-manual`;
  const tabRefs = useRef<Record<LyricsSheetTab, HTMLButtonElement | null>>({
    view: null,
    history: null,
    edit: null,
  });

  const { data: translators } = useHubQuery<LyricsTranslators>({
    queryKey: qk.system.lyricsTranslators(),
    queryFn: () => api.lyricsTranslators(),
    staleTime: 60_000,
  });
  const [redoingTr, setRedoingTr] = useState(false);
  const [skipOpen, setSkipOpen] = useState(false);
  const [manualText, setManualText] = useState('');
  const [editBusy, setEditBusy] = useState<'manual' | 'reset' | 'none' | null>(null);
  const [diagOpen, setDiagOpen] = useState(false);

  const passportVer = `${trackId}:${data.variant_id ?? ''}:${data.offset_ms}:${prefs.lang}:${tr?.edited.length ?? 0}`;
  const langs = translators?.langs ?? LANG_FALLBACK;
  const langName = (code?: string | null) => langs.find((l) => l.code === code)?.title ?? code ?? '';

  const onTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const idx = TABS.findIndex((t) => t.id === tab);
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? TABS.length - 1
          : (idx + (e.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length;
    const nextTab = TABS[nextIdx].id;
    onTabChange(nextTab);
    tabRefs.current[nextTab]?.focus();
  };

  const redoTranslation = async () => {
    setRedoingTr(true);
    const r = await attempt(() => api.lyricsRetranslate(trackId, prefs.lang, 'llm', data.variant_id));
    setRedoingTr(false);
    if (r) {
      onTranslationChanged(r);
      toast('Перевод обновлён', 'success');
    }
  };

  const saveManual = async () => {
    const cleanText = manualText.trim();
    if (!cleanText) return;
    setEditBusy('manual');
    const r = await attempt(() => api.lyricsManual(trackId, cleanText));
    setEditBusy(null);
    if (r) {
      toast('Текст сохранён — караоке и перевод обновятся в фоне', 'success');
      onLyricsChanged(r);
      onClose();
    }
  };

  const resetAuto = async () => {
    setEditBusy('reset');
    const r = await attempt(() => api.lyricsReset(trackId));
    setEditBusy(null);
    if (r) {
      if (r.kind === 'none') {
        toast('Источники пока не отдали текст', 'info');
      } else if (r.kind === 'word') {
        toast('Автоэталон пересобран — караоке по вокалу перепроверится в фоне', 'success');
      } else {
        toast('Эталон пересобран — пословное караоке по вокалу досчитается в фоне', 'success');
      }
      onLyricsChanged(r);
    }
  };

  const markNoLyrics = async () => {
    const ok = await confirmDialog({
      title: 'У этого трека нет слов?',
      body: 'Текст перестанет показываться у всех слушателей. Вернуть его можно будет на этой же вкладке.',
      okLabel: 'Скрыть текст',
      danger: true,
    });
    if (!ok) return;
    setEditBusy('none');
    const r = await attempt(() => api.lyricsChoose(trackId, null));
    setEditBusy(null);
    if (r) {
      onLyricsChanged(r);
      onClose();
    }
  };

  const skipNames = prefs.skip.filter((c) => c !== prefs.lang).map((c) => langName(c));
  const skipSummary = skipNames.length
    ? `${skipNames.slice(0, 2).join(', ')}${skipNames.length > 2 ? ` +${skipNames.length - 2}` : ''}`
    : 'Не выбраны';

  const showFuriganaRow = reading?.lang === 'ja' || look.furigana;
  const showReadingRow = reading !== null || look.reading;

  return (
    <Sheet open onClose={onClose} title="Текст и перевод">
      <div className="space-y-4">
        {/* Single-row accessible tablist with non-color underline indicator (Forced Colors & WCAG 1.4.1 safe) */}
        <div
          role="tablist"
          aria-label="Разделы настроек текста"
          onKeyDown={onTabKeyDown}
          className="no-scrollbar -mx-4 -mt-3 flex overflow-x-auto border-b border-line px-4"
        >
          {TABS.map((t) => {
            const selected = tab === t.id;
            return (
              <button
                key={t.id}
                ref={(el) => {
                  tabRefs.current[t.id] = el;
                }}
                id={`${baseId}-tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => onTabChange(t.id)}
                className={cx(
                  'relative min-h-11 shrink-0 px-3.5 text-sm font-semibold transition-colors',
                  selected
                    ? 'text-fg after:absolute after:inset-x-2 after:bottom-0 after:border-b-2 after:border-accent'
                    : 'text-muted hover:text-fg',
                )}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        {/* TAB 1: VIEW & TRANSLATION */}
        {tab === 'view' && (
          <div role="tabpanel" aria-labelledby={`${baseId}-tab-view`} className="space-y-4">
            <div className="space-y-1.5">
              <h3 className="px-1 text-xs font-semibold uppercase tracking-wider text-muted">Перевод песен</h3>
              <div className="divide-y divide-line/60 overflow-hidden rounded-xl border border-line/70 bg-raised/35">
                <div className="flex items-center justify-between gap-3 px-3.5 py-3">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold">Переводить иностранные тексты</div>
                    <div className="text-xs text-muted">
                      {!prefs.on
                        ? 'Построчный перевод нейросетью Хаба'
                        : trBusy
                          ? 'Перевожу — локальной модели нужно до пары минут…'
                          : trError
                            ? trError
                            : tr?.status === 'ready'
                              ? `${tr.model || tr.provider_title || 'ИИ Хаба'}${tr.detected ? ` · с языка: ${langName(tr.detected)}` : ''}${tr.edited.length ? ` · правок: ${tr.edited.length}` : ''}`
                              : tr?.status === 'same'
                                ? `Песня уже на выбранном языке (${langName(tr.detected)})`
                                : tr?.status === 'skipped'
                                  ? `Язык ${langName(tr.detected)} добавлен в список знакомых`
                                  : 'Общий кэш переводов для всех слушателей'}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {prefs.on && trBusy && <Spinner size={15} />}
                    <SwitchControl
                      checked={prefs.on}
                      label="Переводить иностранные тексты"
                      onChange={(on) => setTranslatePrefs({ on })}
                    />
                  </div>
                </div>

                {prefs.on && (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-sm">
                      <label htmlFor={langSelectId} className="text-muted">
                        Язык перевода
                      </label>
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          id={langSelectId}
                          className="input !h-9 !w-36 !py-1 text-sm"
                          value={prefs.lang}
                          onChange={(e) =>
                            setTranslatePrefs({
                              lang: e.target.value,
                              skip: prefs.skip.filter((x) => x !== e.target.value),
                            })
                          }
                        >
                          {langs.map((l) => (
                            <option key={l.code} value={l.code}>
                              {l.title}
                            </option>
                          ))}
                        </select>
                        {canEditLyrics && translators?.llm && tr?.status === 'ready' && (
                          <Button small icon="refresh" busy={redoingTr} disabled={redoingTr} onClick={() => void redoTranslation()}>
                            Заново
                          </Button>
                        )}
                        {(tr?.status === 'same' || tr?.status === 'skipped') && (
                          <Button small onClick={onForceTranslate}>
                            Перевести всё равно
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-sm">
                      <span className="text-muted">Подача в плеере</span>
                      <div className="inline-flex rounded-full bg-fg/10 p-0.5 text-xs">
                        {(['below', 'replace'] as const).map((m) => (
                          <button
                            key={m}
                            type="button"
                            aria-pressed={prefs.mode === m}
                            onClick={() => setTranslatePrefs({ mode: m })}
                            className={cx(
                              'min-h-8 rounded-full px-3 py-1 transition-colors',
                              prefs.mode === m ? 'bg-fg font-semibold text-bg' : 'text-muted hover:text-fg',
                            )}
                          >
                            {m === 'below' ? 'Под строкой' : 'Вместо оригинала'}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <button
                        type="button"
                        aria-expanded={skipOpen}
                        onClick={() => setSkipOpen((v) => !v)}
                        className="flex min-h-11 w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-sm transition-colors hover:bg-fg/5"
                      >
                        <span className="text-muted">Не переводить знакомые языки</span>
                        <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold text-fg">
                          <span>{skipSummary}</span>
                          <Icon name="chevron" size={14} className={cx('text-muted transition-transform', skipOpen && 'rotate-90')} />
                        </span>
                      </button>
                      {skipOpen && (
                        <div className="space-y-2 px-3.5 pb-3 pt-1">
                          <div className="flex flex-wrap gap-1.5">
                            {langs
                              .filter((l) => l.code !== prefs.lang)
                              .map((l) => {
                                const on = prefs.skip.includes(l.code);
                                return (
                                  <button
                                    key={l.code}
                                    type="button"
                                    aria-pressed={on}
                                    onClick={() =>
                                      setTranslatePrefs({
                                        skip: on ? prefs.skip.filter((x) => x !== l.code) : [...prefs.skip, l.code],
                                      })
                                    }
                                    className={cx(
                                      'min-h-8 rounded-full px-3 py-1 text-xs transition-colors',
                                      on ? 'bg-accent font-semibold text-on-accent' : 'bg-fg/10 text-muted hover:text-fg',
                                    )}
                                  >
                                    {l.title}
                                  </button>
                                );
                              })}
                          </div>
                          <p className="text-[11px] text-dim">
                            Песни на отмеченных языках остаются без автоперевода.
                          </p>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
              {prefs.on && canEditLyrics && data.kind !== 'none' && (
                <p className="px-1 text-xs text-dim">
                  Чтобы поправить перевод отдельной строчки, удерживайте её (или нажмите правой кнопкой) прямо в тексте песни.
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <h3 className="px-1 text-xs font-semibold uppercase tracking-wider text-muted">Отображение</h3>
              <div className="divide-y divide-line/60 overflow-hidden rounded-xl border border-line/70 bg-raised/35">
                <div className="flex items-center justify-between gap-3 px-3.5 py-3">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold">Размытие соседних строк</div>
                    <div className="text-xs text-muted">
                      {timed ? 'Фокус на текущей поющейся строке, при прокрутке — резко' : 'Включается в текстах с таймингами'}
                    </div>
                  </div>
                  <SwitchControl
                    checked={look.blur}
                    label="Размытие соседних строк"
                    onChange={(blur) => setLyricsLook({ blur })}
                  />
                </div>

                {showFuriganaRow && (
                  <div className="flex items-center justify-between gap-3 px-3.5 py-3">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold">Фуригана над иероглифами</div>
                      <div className="text-xs text-muted">Чтение каной над кандзи в японских песнях</div>
                    </div>
                    <SwitchControl
                      checked={look.furigana}
                      label="Фуригана над иероглифами"
                      onChange={(furigana) => setLyricsLook({ furigana })}
                    />
                  </div>
                )}

                {showReadingRow && (
                  <div className="flex items-center justify-between gap-3 px-3.5 py-3">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold">Произношение латиницей</div>
                      <div className="text-xs text-muted">
                        {reading
                          ? `Транскрипция под строками (текст на ${READING_NAME[reading.lang] ?? reading.lang})`
                          : 'Для японских, корейских и китайских песен'}
                      </div>
                    </div>
                    <SwitchControl
                      checked={look.reading}
                      label="Произношение латиницей"
                      onChange={(nextReading) => setLyricsLook({ reading: nextReading })}
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: PROVENANCE PASSPORT & 5-STAGE PROCESSING TIMELINE */}
        {tab === 'history' && (
          <div role="tabpanel" aria-labelledby={`${baseId}-tab-history`}>
            <LyricsPassportPanel trackId={trackId} lang={prefs.lang} versionKey={passportVer} />
          </div>
        )}

        {/* TAB 3: EDIT, AUTO-REFERENCE, FINE OFFSET & ADMIN DIAGNOSTICS */}
        {tab === 'edit' && (
          <div role="tabpanel" aria-labelledby={`${baseId}-tab-edit`} className="space-y-4">
            {!canEditLyrics ? (
              <div className="space-y-3 rounded-xl border border-line/70 bg-raised/35 p-4 text-sm">
                <p className="text-muted">
                  Если в песне чужой текст, сбилось караоке или остались рекламные вставки — отправьте отметку администратору.
                </p>
                <Button small variant="primary" onClick={() => { onClose(); onReportWrongLyrics(); }}>
                  Сообщить об ошибке в тексте
                </Button>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-3 rounded-xl border border-line/70 bg-raised/35 p-3.5">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold">Автоэталон и синхронизация</div>
                    <div className="text-xs text-muted">
                      Опросить источники заново, сбросить старую разметку и пересчитать караоке по вокалу
                    </div>
                  </div>
                  <Button
                    small
                    icon="refresh"
                    busy={editBusy === 'reset'}
                    disabled={editBusy !== null}
                    onClick={() => void resetAuto()}
                  >
                    Пересобрать
                  </Button>
                </div>

                <div className="space-y-2.5 rounded-xl border border-line/70 bg-raised/35 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor={manualInputId} className="text-sm font-semibold">
                      Свой текст песни
                    </label>
                    {initialManualText && !manualText.trim() && (
                      <button
                        type="button"
                        onClick={() => setManualText(initialManualText)}
                        className="text-xs font-semibold text-accent hover:underline"
                      >
                        Подставить текущий
                      </button>
                    )}
                  </div>
                  <textarea
                    id={manualInputId}
                    rows={6}
                    value={manualText}
                    disabled={editBusy !== null}
                    onChange={(e) => setManualText(e.target.value)}
                    placeholder="Вставьте обычный текст или строки LRC с метками [00:12.34]…"
                    className="input min-h-36 w-full resize-y font-sans text-sm leading-relaxed"
                  />
                  <p className="text-xs text-muted">
                    Нейросеть автоматически расставит пословное караоке по вокалу и обновит перевод в фоне.
                  </p>
                  <div className="pt-0.5">
                    <Button
                      small
                      variant="primary"
                      busy={editBusy === 'manual'}
                      disabled={editBusy !== null || !manualText.trim()}
                      onClick={() => void saveManual()}
                    >
                      Сохранить свой текст
                    </Button>
                  </div>
                </div>

                <div className="divide-y divide-line/60 overflow-hidden rounded-xl border border-line/70 bg-raised/35">
                  {timed && (
                    <div className="flex items-center justify-between gap-3 px-3.5 py-3">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold">Тонкая подстройка сдвига</div>
                        <div className="text-xs text-muted">Если редкая версия с интро спешит или отстаёт</div>
                      </div>
                      <div className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line/70 bg-bg/60 px-1.5 py-0.5 text-xs tabular-nums">
                        <button
                          type="button"
                          aria-label="Текст раньше на четверть секунды"
                          onClick={() => onShiftOffset(-250)}
                          className="flex h-8 w-8 items-center justify-center rounded-full text-sm font-bold text-muted hover:bg-fg/10 hover:text-fg"
                        >
                          −
                        </button>
                        <button
                          type="button"
                          onClick={() => onShiftOffset(0)}
                          title="Сбросить сдвиг в 0"
                          className="min-w-14 px-1 text-center font-semibold text-fg hover:text-accent"
                        >
                          {offsetMs ? `${offsetMs > 0 ? '+' : '−'}${(Math.abs(offsetMs) / 1000).toFixed(2)} с` : '0,00 с'}
                        </button>
                        <button
                          type="button"
                          aria-label="Текст позже на четверть секунды"
                          onClick={() => onShiftOffset(250)}
                          className="flex h-8 w-8 items-center justify-center rounded-full text-sm font-bold text-muted hover:bg-fg/10 hover:text-fg"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  )}

                  {data.kind !== 'none' ? (
                    <div className="flex items-center justify-between gap-3 px-3.5 py-3">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold">Инструментал (без слов)</div>
                        <div className="text-xs text-muted">Скрыть ошибочный текст для всех слушателей</div>
                      </div>
                      <Button
                        small
                        variant="danger"
                        busy={editBusy === 'none'}
                        disabled={editBusy !== null}
                        onClick={() => void markNoLyrics()}
                      >
                        Нет слов
                      </Button>
                    </div>
                  ) : data.pinned ? (
                    <div className="flex items-center justify-between gap-3 px-3.5 py-3">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold">Текст скрыт вручную</div>
                        <div className="text-xs text-muted">Снять пометку «без слов» и найти текст заново</div>
                      </div>
                      <Button
                        small
                        variant="primary"
                        busy={editBusy === 'reset'}
                        disabled={editBusy !== null}
                        onClick={() => void resetAuto()}
                      >
                        Вернуть текст
                      </Button>
                    </div>
                  ) : null}

                  {isAdmin && (
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 text-sm font-semibold">
                            <span>Диагностика 14 источников</span>
                            <Badge tone="muted">Админ</Badge>
                          </div>
                          <div className="text-xs text-muted">Прямой опрос всех провайдеров и стенд сравнения</div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button
                            small
                            variant="ghost"
                            onClick={() => {
                              onClose();
                              navigate('/lyrics-lab');
                            }}
                          >
                            Стенд
                          </Button>
                          <Button
                            small
                            aria-expanded={diagOpen}
                            onClick={() => setDiagOpen((v) => !v)}
                          >
                            {diagOpen ? 'Скрыть' : 'Источники'}
                          </Button>
                        </div>
                      </div>
                      {diagOpen && (
                        <div className="px-3.5 pb-3.5">
                          <LyricsDiagnosticsPanel
                            trackId={trackId}
                            current={data.variant_id}
                            onPicked={(r) => onLyricsChanged(r)}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
}
