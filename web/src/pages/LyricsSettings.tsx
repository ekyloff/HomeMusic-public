import { useState } from 'react';
import { api } from '../api/client';
import { Button, ErrorState, IconButton, Loading, PageHeader, cx, Badge } from '../components/ui';
import { useInterval } from '../lib/hooks';
import { useHubQuery } from '../lib/query';
import { qk } from '../lib/queryKeys';
import type { LyricsSettings } from '../lib/lyrics';
import { Link } from '../lib/router';
import { attempt, toast } from '../lib/ui';
import { ServiceBadge } from '../components/ServiceBadge';

/** The admin's «Тексты песен»: which sources the Hub asks for lyrics and in what order (the first that has a text
 * wins), how many of the library's tracks have a text in the database, when a miss is looked for again, and the
 * search for the whole library. The sources are the server's: every user gets the texts they find. */

const HINTS: Record<string, { text: string; tag: string; warn?: boolean }> = {
  spicylyrics: { text: 'Послоговые тексты с дуэтами и бэк-вокалом (SPICY_LYRICS_API_KEY в .env)', tag: 'Developer API' },
  lrcred: { text: 'Apple Music TTML по ISRC: слоги, дуэты (лево/право) и бэк-вокал', tag: 'по слогам' },
  lyricsplus: { text: 'Послоговые тексты, дуэты и бэк-вокал из открытого зеркала YouLy+', tag: 'по слогам' },
  karalyr: { text: 'Открытая караоке-база (LRCLIB-совместимая, только пословные тексты)', tag: 'открытая база' },
  yandex: { text: 'Построчные тексты Яндекс Музыки (база Musixmatch) через подключённый Плюс', tag: 'аккаунт Яндекса' },
  spotify: { text: 'Официальные построчные тексты через подключённый аккаунт Spotify', tag: 'аккаунт Spotify' },
  lrclib: { text: 'Построчные и частично пословные тексты, без ключа', tag: 'открытая база' },
  kugou: { text: 'Пословные «караоке»-тексты (KRC), огромная база мировых и азиатских хитов', tag: 'по словам', warn: true },
  netease: { text: 'Сильная база азиатской и мировой музыки, есть пословные «караоке» (YRC)', tag: 'по словам', warn: true },
  qqmusic: { text: 'Построчные тексты QQ Music, без ключа', tag: 'неофициальный API', warn: true },
  musixmatch: { text: 'Пословные и построчные тексты (авто-токен или MUSIXMATCH_TOKEN в .env)', tag: 'неофициальный API', warn: true },
  genius: { text: 'Обычный текст без таймингов — лучший для русского, андерграунда и нецензурных версий; GPU подтянет караоке', tag: 'без таймингов' },
  ovh: { text: 'Только обычный текст без таймингов — последний запасной', tag: 'открытый' },
};

export function LyricsSettingsPage() {
  const res = useHubQuery({ queryKey: qk.system.lyricsSettings(), queryFn: (s) => api.lyricsSettings(s) });
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const v = res.data;
  // while the search runs the counters move
  useInterval(() => res.reload(true), scanning ? 4000 : null);
  if (scanning && v && v.stats.unchecked === 0) setScanning(false);

  const save = async (next: LyricsSettings) => {
    res.setData(next);
    setBusy(true);
    const r = await attempt(() => api.lyricsSaveSettings({ sources: next.sources.map(({ id, on }) => ({ id, on })), retry_days: next.retry_days, on_add: next.on_add }));
    setBusy(false);
    if (r) res.setData(r);
    else res.reload(true);
  };
  const move = (i: number, by: number) => {
    if (!v) return;
    const sources = [...v.sources];
    const j = i + by;
    if (j < 0 || j >= sources.length) return;
    [sources[i], sources[j]] = [sources[j], sources[i]];
    void save({ ...v, sources });
  };
  const scan = async () => {
    const r = await attempt(() => api.lyricsScan());
    if (r) {
      res.setData(r);
      setScanning(r.stats.unchecked > 0);
      toast(r.stats.unchecked ? `Ищу тексты для ${r.stats.unchecked} треков в фоне` : 'Все треки уже проверены', 'success');
    }
  };

  return (
    <div className="mx-auto max-w-3xl pb-8">
      <PageHeader title="Тексты и перевод" back="/more?section=settings" />
      {res.loading ? (
        <Loading />
      ) : res.error || !v ? (
        <ErrorState text={res.error ?? 'Не удалось загрузить'} onRetry={() => res.reload()} />
      ) : (
        <>
          <div className="px-4 pb-4">
            <div className="card flex flex-wrap items-center justify-between gap-3 border border-accent/35 bg-accent/[0.07] p-3.5">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-bold">Стенд проверки текстов и караоке (Было ↔ Стало)</span>
                  <Badge tone={v.auto_v2 ? 'accent' : 'muted'}>
                    {v.auto_v2 ? 'Автоэталон v2 включён' : 'Теневой режим'}
                  </Badge>
                </div>
                <p className="text-xs text-muted">
                  Живое сравнение по голосу: разделение слов и таймингов, срезка краевой рекламы и доразметка построчных треков до пословного караоке MMS_FA.
                </p>
              </div>
              <Link to="/lyrics-lab" className="inline-flex min-h-9 shrink-0 items-center justify-center rounded-full bg-accent px-4 text-sm font-semibold text-on-accent hover:brightness-105">
                Открыть стенд
              </Link>
            </div>
          </div>

          <p className="px-4 pb-3 text-sm text-muted">
            {v.auto_v2
              ? 'Хаб собирает текст сразу из нескольких источников сверху вниз, убирает рекламу и звёздочки цензуры, сверяет слова и тайминги с вокалом в записи и оставляет лучший слой караоке.'
              : 'Хаб спрашивает источники сверху вниз и берёт первый найденный текст с таймингами. Найденное хранится в Хабе и открывается сразу, без интернета.'}
          </p>
          <ul className="space-y-2 px-4" aria-label="Источники текстов">
            {v.sources.map((s, i) => {
              const h = HINTS[s.id];
              return (
                <li key={s.id} className={cx('card flex items-center gap-3 p-3', !s.on && 'opacity-55')}>
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-raised text-xs text-muted">{i + 1}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 font-semibold">
                      <ServiceBadge service={s.id} label={s.title} />
                      {s.unavailable ? (
                        <Badge tone="warn">{s.unavailable}</Badge>
                      ) : (
                        h && <span className={cx('rounded-full px-2 py-0.5 text-[11px] font-normal', h.warn ? 'bg-warn/15 text-warn' : 'bg-accent/15 text-accent')}>{h.tag}</span>
                      )}
                    </div>
                    {h && <div className="text-xs text-muted">{h.text}</div>}
                  </div>
                  <IconButton icon="back" size={18} label={`Выше: ${s.title}`} disabled={busy || i === 0} onClick={() => move(i, -1)} className="!h-9 !w-9 rotate-90 text-muted" />
                  <IconButton icon="back" size={18} label={`Ниже: ${s.title}`} disabled={busy || i === v.sources.length - 1} onClick={() => move(i, 1)} className="!h-9 !w-9 -rotate-90 text-muted" />
                  <Toggle on={s.on} label={`Источник ${s.title}`} disabled={busy} onChange={(on) => void save({ ...v, sources: v.sources.map((x) => (x.id === s.id ? { ...x, on } : x)) })} />
                </li>
              );
            })}
          </ul>

          <div className="grid gap-2 px-4 pt-4 md:grid-cols-3">
            <div className="card p-3">
              <div className="text-xs text-muted">В базе Хаба</div>
              <div className="text-xl font-bold">
                {v.stats.word + v.stats.synced + v.stats.plain} из {v.stats.total}
              </div>
              <div className="text-xs text-dim">
                по словам {v.stats.word} · по строкам {v.stats.synced} · без таймингов {v.stats.plain}
                <br />
                не найдено {v.stats.none} · не проверено {v.stats.unchecked}
              </div>
            </div>
            <div className="card p-3">
              <div className="text-xs text-muted">Повторять поиск ненайденных</div>
              <select className="input mt-2" value={v.retry_days} disabled={busy} onChange={(e) => void save({ ...v, retry_days: Number(e.target.value) })} aria-label="Как часто повторять поиск">
                <option value={7}>раз в неделю</option>
                <option value={30}>раз в месяц</option>
                <option value={0}>никогда</option>
              </select>
            </div>
            <div className="card flex items-center justify-between gap-3 p-3">
              <div>
                <div className="text-xs text-muted">Искать при добавлении трека</div>
                <div className="text-sm">{v.on_add ? 'включено' : 'выключено'}</div>
              </div>
              <Toggle on={v.on_add} label="Искать текст при добавлении трека" disabled={busy} onChange={(on_add) => void save({ ...v, on_add })} />
            </div>
          </div>

          <Translators />

          <div className="px-4 pt-4">
            <Button block icon="refresh" busy={scanning} disabled={!v.stats.unchecked && !scanning} onClick={scan}>
              {v.stats.unchecked ? `Найти тексты для непроверенных треков (${v.stats.unchecked})` : 'Все треки проверены'}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function formatEta(minutes: number | null | undefined): string | null {
  if (!minutes || minutes <= 0) return null;
  if (minutes < 60) return `≈ ${minutes} мин`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h >= 24) {
    const d = Math.floor(h / 24);
    const rh = h % 24;
    return rh ? `≈ ${d} д ${rh} ч` : `≈ ${d} д`;
  }
  return m ? `≈ ${h} ч ${m} мин` : `≈ ${h} ч`;
}

const BG_STATE_META: Record<string, { label: string; tone: 'accent' | 'warn' | 'muted' }> = {
  working: { label: 'Идёт перевод', tone: 'accent' },
  waiting_embedder: { label: 'Ждёт анализа аудио', tone: 'muted' },
  paused_gpu: { label: 'GPU занят', tone: 'warn' },
  waiting_model: { label: 'Ожидает модель', tone: 'warn' },
  paused_user: { label: 'На паузе', tone: 'muted' },
  done: { label: 'Всё переведено', tone: 'accent' },
  idle: { label: 'В ожидании', tone: 'muted' },
  off: { label: 'Не настроен', tone: 'warn' },
};

/** Lyrics translation status and gradual background replacement / translation progress. */
function Translators() {
  const res = useHubQuery({ queryKey: qk.system.lyricsTranslateBg(), queryFn: (s) => api.lyricsTranslateBg(s) });
  const [toggling, setToggling] = useState(false);
  const v = res.data;
  const activePoll = v && v.configured && v.enabled && v.state !== 'done' && v.state !== 'off';
  useInterval(() => res.reload(true), activePoll ? 5000 : null);
  if (!v) return null;

  const pct = v.total > 0 ? Math.min(100, Math.round((v.fresh / v.total) * 100)) : 0;
  const eta = formatEta(v.eta_minutes);
  const meta = BG_STATE_META[v.state] ?? BG_STATE_META.idle;

  const onToggle = async (next: boolean) => {
    setToggling(true);
    const r = await attempt(() => api.lyricsTranslateBgToggle(next));
    setToggling(false);
    if (r) {
      res.setData(r);
      toast(next ? 'Фоновый перевод включён' : 'Фоновый перевод поставлен на паузу', 'success');
    }
  };

  return (
    <>
      <h3 className="px-4 pb-1 pt-6 text-base font-bold">Перевод текстов</h3>
      <p className="px-4 pb-3 text-sm text-muted">
        Тексты переводит ИИ Хаба; старые переводы остаются доступны до замены, а ручные правки строк сохраняются.
      </p>
      <div className="px-4">
        <div className="card space-y-3 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 font-semibold">
              <ServiceBadge service="llm" label="ИИ Хаба" />
              {v.configured ? (
                <>
                  <Badge tone="accent">{v.model || 'настроен'}</Badge>
                  <Badge tone="muted">{v.is_local ? 'локально · GPU' : 'облако'}</Badge>
                </>
              ) : (
                <Badge tone="warn">ИИ не настроен</Badge>
              )}
            </div>
            <div className="flex items-center gap-2.5">
              <Badge tone={meta.tone}>{meta.label}</Badge>
              {v.configured && (
                <Toggle on={v.enabled} label="Фоновый перевод текстов" disabled={toggling} onChange={(on) => void onToggle(on)} />
              )}
            </div>
          </div>

          {v.state === 'working' && v.current_artist && v.current_title && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-accent/10 px-3 py-2 text-xs">
              <span className="truncate text-fg">
                Переводит: <span className="font-semibold">{v.current_artist} — {v.current_title}</span>
              </span>
              {v.rate_per_hour != null && <span className="shrink-0 font-medium text-accent">~{Math.round(v.rate_per_hour)} тр/ч</span>}
            </div>
          )}

          {v.note && v.state !== 'working' && (
            <div className="rounded-xl bg-fg/5 px-3 py-2 text-xs text-muted">{v.note}</div>
          )}

          {v.configured && v.total > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                <span className="font-medium text-fg">Актуальных переводов ({v.target.toUpperCase()})</span>
                <span className="text-muted">
                  {v.fresh.toLocaleString('ru-RU')} из {v.total.toLocaleString('ru-RU')} · {pct}%
                  {eta ? ` · осталось ${eta}` : ''}
                </span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-fg/10">
                <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${pct}%` }} />
              </div>
              <div className="flex flex-wrap gap-1.5 text-[11px]">
                <span className="rounded-full bg-accent/15 px-2.5 py-0.5 text-accent">Новой моделью: {v.fresh.toLocaleString('ru-RU')}</span>
                {v.outdated > 0 && (
                  <span className="rounded-full bg-warn/15 px-2.5 py-0.5 text-warn">Старых к замене: {v.outdated.toLocaleString('ru-RU')}</span>
                )}
                {v.untranslated > 0 && (
                  <span className="rounded-full bg-fg/10 px-2.5 py-0.5 text-muted">Без перевода: {v.untranslated.toLocaleString('ru-RU')}</span>
                )}
              </div>
            </div>
          )}

          <div className="text-[11px] text-dim">
            {v.is_local
              ? 'Настройки LYRICS_LLM_* в .env · при запуске игры или анализа аудио GPU освобождается автоматически'
              : 'Настройки LYRICS_LLM_* / LLM_* в .env · фоновый перевод включается вручную'}
          </div>
        </div>
      </div>
    </>
  );
}

function Toggle({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={cx('relative h-6 w-10 shrink-0 rounded-full transition-colors disabled:opacity-60', on ? 'bg-accent' : 'bg-fg/20')}
    >
      <span className={cx('absolute top-0.5 h-5 w-5 rounded-full bg-bg transition-[left]', on ? 'left-[18px]' : 'left-0.5')} />
    </button>
  );
}
