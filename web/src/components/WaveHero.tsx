import { useState } from 'react';
import { api } from '../api/client';
import type { MixMode, WaveTagFilter } from '../api/types';
import { useHeardUsage } from '../lib/heard';
import { toggle, useListen } from '../lib/listen';
import { useKeptLists } from '../lib/offline';
import { useHubReachable } from '../lib/reach';
import { OFFLINE_WAVE, useWaveReserve } from '../lib/offlineWave';
import { useHubQuery } from '../lib/query';
import { queryClient } from '../lib/queryClient';
import { qk } from '../lib/queryKeys';
import { Link, navigate } from '../lib/router';
import { tastePath, useNewcomer } from '../lib/taste';
import { attempt, toast } from '../lib/ui';
import { hasOfflineWavePool, setWaveMode, setWaveTagFilter, startWave, useWave } from '../lib/wave';
import { Icon } from './Icon';
import { Button, Sheet, Spinner, cx, iconButtonClass } from './ui';

const WAVE_MODES: Array<{ value: MixMode; label: string; sub: string }> = [
  { value: 'normal', label: 'Обычный', sub: 'Баланс: ~20 % знакомого и новые открытия' },
  { value: 'favorites', label: 'Любимое', sub: 'Проверенные треки и любимые исполнители' },
  { value: 'discover', label: 'Незнакомое', sub: 'Только новые треки и редкие находки' },
  { value: 'popular', label: 'Популярное', sub: 'Известные хиты под ваш вкус' },
];

const QUICK_TAG_CHIPS: Array<{ key: string; label: string }> = [
  { key: 'genre:Инди', label: 'Инди' },
  { key: 'genre:Пост-панк', label: 'Пост-панк' },
  { key: 'genre:Шугейз', label: 'Шугейз' },
  { key: 'genre:Эмо', label: 'Эмо' },
  { key: 'genre:Панк', label: 'Панк' },
  { key: 'genre:Эмо-рэп', label: 'Эмо-рэп' },
  { key: 'genre:Абстрактный хип-хоп', label: 'Абстрактный рэп' },
  { key: 'genre:Гангста-рэп', label: 'Гангста-рэп' },
  { key: 'genre:Клауд-рэп', label: 'Клауд-рэп' },
  { key: 'genre:Дрилл', label: 'Дрилл' },
  { key: 'mood:Грустное', label: 'Грустное' },
  { key: 'mood:Мрачное', label: 'Мрачное' },
  { key: 'mood:Спокойное', label: 'Спокойное' },
  { key: 'mood:Энергичное', label: 'Энергичное' },
  { key: 'mood:Танцевальное', label: 'Танцевальное' },
  { key: 'genre:Поп', label: 'Поп' },
];

export function WaveHero() {
  const { personal, starting, usingReserve, mode: sessionMode, tagFilter } = useWave();
  const wave = useListen((s) => !!s.track && s.context.startsWith('wave:'));
  const localWave = useListen((s) => s.context === OFFLINE_WAVE && !!s.track);
  const phase = useListen((s) => s.phase);
  const newcomer = useNewcomer();
  const online = useHubReachable();
  const reserve = useWaveReserve();
  const heard = useHeardUsage();
  const kept = useKeptLists();
  const canPlayOffline = (reserve.ready > 0 || heard.count > 0 || kept.tracks > 0) && hasOfflineWavePool();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const settings = useHubQuery({
    queryKey: qk.forYou.mix('settings'),
    queryFn: (s) => api.mixSettingsGet(s),
    enabled: online,
    keep: 'mix-settings',
  });
  const mode: MixMode = (personal && sessionMode) || settings.data?.mode || 'normal';
  const activeMode = WAVE_MODES.find((m) => m.value === mode) ?? WAVE_MODES[0];

  const busy = starting === '';
  const own = localWave || (wave && personal);
  const on = own && phase !== 'ended';
  const playing = on && phase === 'playing';
  // wanted to play (loading the next track counts): the button then offers a pause
  const running = on && (playing || phase === 'loading' || phase === 'resolving');
  const pick = online && newcomer && !own && !busy;
  const offline = !online || usingReserve || localWave;
  const modeNote = !offline && !pick && !busy && mode !== 'normal' ? activeMode.label : '';
  const note = busy ? 'Подбираем треки…'
    : offline && on ? 'Слушаете офлайн'
    : !online && !canPlayOffline ? 'Нет скачанных треков'
    : !online ? 'Доступна офлайн'
    : running ? (modeNote ? `Сейчас играет · ${modeNote}` : 'Сейчас играет')
    : on ? (modeNote ? `На паузе · ${modeNote}` : 'На паузе')
    : pick ? 'Выберите исполнителей'
    : modeNote;
  const label = busy ? 'Моя волна: запускаем' : running ? 'Моя волна: пауза' : on ? 'Моя волна: продолжить' : pick ? 'Моя волна: выбрать исполнителей' : 'Моя волна: слушать';

  const selectMode = async (next: MixMode) => {
    if (saving || next === mode) return;
    setSaving(true);
    const live = setWaveMode(next);
    const saved = await attempt(() => api.mixSettings({ mode: next }));
    setSaving(false);
    if (!saved) return;
    void queryClient.invalidateQueries({ queryKey: qk.forYou.all });
    toast(live ? `Режим «${WAVE_MODES.find((m) => m.value === next)?.label}»: очередь обновлена` : `Режим «${WAVE_MODES.find((m) => m.value === next)?.label}» сохранён`, 'info');
  };

  const toggleTagChip = (key: string) => {
    const cur = tagFilter[key];
    const next: WaveTagFilter = { ...tagFilter };
    if (!cur) next[key] = 'yes';
    else if (cur === 'yes') next[key] = 'no';
    else delete next[key];
    setWaveTagFilter(next);
  };
  const tagCount = Object.keys(tagFilter).length;

  return (
    <section aria-label="Моя волна" className="flex items-center justify-center gap-2 pt-4 @[44rem]:pt-6">
      <button
          type="button"
          onClick={() => (on ? toggle() : pick ? navigate(tastePath('wave')) : void startWave(null, 'home_card'))}
          disabled={starting !== null || (!online && !on && !canPlayOffline)}
          aria-label={label}
          className="group inline-flex min-h-11 items-center gap-3 rounded-full disabled:opacity-60">
        <span className="grid size-11 place-items-center rounded-full bg-accent text-on-accent transition-[transform,filter] duration-150 group-hover:scale-105 group-hover:brightness-[1.08] group-active:scale-95">
          <Icon name={running ? 'pause' : 'play'} size={20} filled />
        </span>
        <span className="text-left">
          <span className="hm-section-name block">Моя волна</span>
          {note && <span className="block text-xs text-muted" role="status">{note}</span>}
        </span>
      </button>
      {online ? (
        <button
          type="button"
          title="Настройки волны"
          aria-label="Настройки волны"
          aria-expanded={open}
          onClick={() => setOpen(true)}
          className={iconButtonClass(cx(mode !== 'normal' || tagCount > 0 ? 'text-accent' : 'text-muted hover:text-fg'))}
        >
          <Icon name="sliders" size={20} />
        </button>
      ) : (
        <Link to="/offline" title="Офлайн-волна" aria-label="Офлайн-волна" className={iconButtonClass('text-muted hover:text-fg')}>
          <Icon name="sliders" size={20} />
        </Link>
      )}
      <Sheet open={open} onClose={() => setOpen(false)} title="Настройки волны">
        <div className="space-y-4">
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wide text-muted">По характеру</span>
              {saving && <Spinner size={14} />}
            </div>
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Характер волны">
              {WAVE_MODES.map((m) => {
                const selected = mode === m.value;
                return (
                  <button
                    key={m.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={saving}
                    onClick={() => void selectMode(m.value)}
                    className={cx(
                      'rounded-xl px-3.5 py-2.5 text-left transition-[background-color,color,transform] duration-150 active:scale-[0.98]',
                      selected
                        ? 'bg-accent text-on-accent font-semibold'
                        : 'bg-raised text-fg hover:bg-[#2d2d31]',
                    )}
                  >
                    <span className="block text-sm">{m.label}</span>
                  </button>
                );
              })}
            </div>
            <p className="mt-2.5 text-[13px] text-muted">
              {activeMode.sub}. Настройка общая для «Моей волны» и «Микса дня».
            </p>
          </div>
          <div className="border-t border-line pt-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wide text-muted">Теги и настроение</span>
              {tagCount > 0 && (
                <button
                  type="button"
                  onClick={() => setWaveTagFilter({})}
                  className="text-xs text-muted hover:text-fg"
                >
                  Сбросить ({tagCount})
                </button>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Быстрые фильтры тегов волны">
              {QUICK_TAG_CHIPS.map((chip) => {
                const mark = tagFilter[chip.key];
                const prefix = mark === 'yes' ? '+ ' : mark === 'no' ? '− ' : '';
                return (
                  <button
                    key={chip.key}
                    type="button"
                    aria-pressed={!!mark}
                    title={mark === 'yes' ? 'Усилить (нажмите, чтобы исключить)' : mark === 'no' ? 'Исключить (нажмите, чтобы сбросить)' : 'Нажмите, чтобы усилить'}
                    onClick={() => toggleTagChip(chip.key)}
                    className={cx(
                      'rounded-full px-2.5 py-1 text-xs transition-colors',
                      mark === 'yes'
                        ? 'bg-accent text-on-accent font-medium'
                        : mark === 'no'
                          ? 'bg-danger/20 text-danger line-through'
                          : 'bg-raised text-fg hover:bg-[#2d2d31]',
                    )}
                  >
                    {prefix}{chip.label}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex flex-col gap-2 border-t border-line pt-3">
            <Button
              icon="user"
              block
              onClick={() => {
                setOpen(false);
                navigate(tastePath());
              }}
            >
              Кого вы слушаете?
            </Button>
            {!on && (
              <Button
                variant="primary"
                icon="play"
                block
                disabled={starting !== null}
                onClick={() => {
                  setOpen(false);
                  if (pick) navigate(tastePath('wave'));
                  else void startWave(null, 'home_card');
                }}
              >
                Запустить «Мою волну»
              </Button>
            )}
          </div>
        </div>
      </Sheet>
    </section>
  );
}
