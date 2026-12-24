import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { KIND_LABEL, type LyricsOut, type LyricsVariant } from '../lib/lyrics';
import { attempt, toast } from '../lib/ui';
import { Icon } from './Icon';
import { MainStar } from './MainStar';
import { ServiceBadge } from './ServiceBadge';
import { Button, Loading, Spinner } from './ui';

type Probe = Awaited<ReturnType<typeof api.lyricsProbe>>;
interface Asked {
  id: string;
  title: string;
  since: number;
  answer: Probe | null;
}

const SOURCE_HINT: Record<string, string> = {
  spicylyrics: 'api.spicylyrics.org — послоговый, дуэты, бэк-вокал',
  lrclib: 'lrclib.net',
  lrcred: 'lrc.red — TTML с дуэтами и бэк-вокалом по ISRC',
  lyricsplus: 'lyricsplus — Apple Music TTML, дуэты и бэк-вокал',
  karalyr: 'karalyr.com — открытая база караоке по словам',
  fkcensor: 'FkCensorData — база текстов без цензуры',
  yandex: 'Яндекс Музыка — построчные тексты',
  spotify: 'Spotify — официальные построчные тексты',
  kugou: 'Kugou — пословное караоке (KRC)',
  netease: 'music.163.com — пословное караоке (YRC)',
  qqmusic: 'y.qq.com — построчные тексты',
  musixmatch: 'Musixmatch — пословные и построчные тексты',
  genius: 'genius.com — полный текст без цензуры',
  ovh: 'api.lyrics.ovh',
};

const secs = (n: number) => `${n.toFixed(1).replace('.', ',')} с`;

/** Admin live 14-source diagnostic probe and saved variants picker, rendered inline inside the «Правка» tab. */
export function LyricsDiagnosticsPanel({
  trackId,
  current,
  onPicked,
}: {
  trackId: number;
  current?: number | null;
  onPicked: (r: LyricsOut) => void;
}) {
  const [rows, setRows] = useState<Asked[] | null>(null);
  const [saved, setSaved] = useState<LyricsVariant[]>([]);
  const [busy, setBusy] = useState<number | null>(null);
  const [now, setNow] = useState(() => performance.now());
  const alive = useRef(true);

  const ask = useCallback((id: string, refresh = false) => {
    const started = performance.now();
    setRows((list) => list?.map((r) => (r.id === id ? { ...r, since: started, answer: null } : r)) ?? list);
    const put = (answer: Probe) => alive.current && setRows((list) => list?.map((r) => (r.id === id ? { ...r, answer } : r)) ?? list);
    api.lyricsProbe(trackId, id, refresh)
      .then(put)
      .catch(() => put({ source: id, source_title: '', status: 'error', seconds: (performance.now() - started) / 1000, kind: null, preview: null, variant_id: null, cached: false }));
  }, [trackId]);

  useEffect(() => {
    alive.current = true;
    api.lyricsVariants(trackId)
      .then((variants) => alive.current && setSaved(variants))
      .catch((e) => console.debug('lyrics variants load failed', e));
    api.lyricsSources()
      .then((list) => {
        if (!alive.current) return;
        const started = performance.now();
        setNow(started);
        setRows(list.map((x) => ({ id: x.id, title: x.title, since: started, answer: null })));
        list.forEach((x) => ask(x.id));
      })
      .catch(() => {
        if (alive.current) toast('Не удалось получить список источников', 'error');
      });
    return () => {
      alive.current = false;
    };
  }, [trackId, ask]);

  const waiting = rows?.filter((r) => !r.answer).length ?? 0;
  useEffect(() => {
    if (!waiting) return;
    const t = window.setInterval(() => setNow(performance.now()), 120);
    return () => window.clearInterval(t);
  }, [waiting]);

  const pick = async (variant: number) => {
    setBusy(variant);
    const r = await attempt(() => api.lyricsChoose(trackId, variant));
    setBusy(null);
    if (r) onPicked(r);
  };

  if (!rows) return <Loading text="Опрашиваю источники…" />;

  const found = rows.filter((r) => r.answer?.status === 'found').length;
  const listed = new Set(rows.map((row) => row.answer?.variant_id));
  const archived = saved.filter((v) => !listed.has(v.variant_id));

  return (
    <div className="overflow-hidden rounded-xl border border-line/70 bg-bg/40">
      <div className="border-b border-line/60 px-3.5 py-2 text-xs text-muted">
        {waiting
          ? `Опрашиваю одновременно · осталось ${waiting} из ${rows.length}`
          : found
            ? `Готово: текст найден в ${found} из ${rows.length}`
            : 'Готово: текста нет ни в одном источнике'}
      </div>
      <ul className="divide-y divide-line/60">
        {rows.map((r) => {
          const a = r.answer;
          return (
            <li key={r.id} className="flex items-start gap-2.5 px-3.5 py-2.5">
              <span className="flex h-6 w-5 shrink-0 items-center justify-center">
                {!a ? (
                  <Spinner size={15} />
                ) : (
                  <Icon
                    name={a.status === 'found' ? 'check' : a.status === 'none' ? 'minus' : 'alert'}
                    size={16}
                    className={a.status === 'found' ? 'text-accent' : a.status === 'none' ? 'text-dim' : 'text-warn'}
                  />
                )}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2">
                  <ServiceBadge service={r.id} label={r.title} className="text-xs font-semibold" />
                  <span className="text-[11px] tabular-nums text-muted">
                    {!a
                      ? `ищу… ${secs(Math.max(0, (now - r.since) / 1000))}`
                      : a.status === 'found'
                        ? `${a.kind ? KIND_LABEL[a.kind] : ''} · ${a.cached ? 'кэш' : secs(a.seconds)}`
                        : a.status === 'none'
                          ? `нет · ${secs(a.seconds)}`
                          : a.status === 'timeout'
                            ? `таймаут ${Math.round(a.seconds)} с`
                            : `ошибка · ${secs(a.seconds)}`}
                  </span>
                </div>
                {a?.status === 'found' && a.preview ? (
                  <p className="mt-1 line-clamp-2 whitespace-pre-line text-xs text-muted">{a.preview}</p>
                ) : (
                  !a && <p className="text-[11px] text-dim">{SOURCE_HINT[r.id] ?? ''}</p>
                )}
              </div>
              {a?.variant_id && (
                <MainStar
                  main={a.variant_id === current}
                  onMake={() => void pick(a.variant_id!)}
                  busy={busy === a.variant_id}
                  disabled={busy !== null}
                  className="-my-2"
                  label={a.variant_id === current ? `Текст сейчас: ${r.title}` : `Взять текст: ${r.title}`}
                />
              )}
              {(a?.cached || a?.status === 'timeout' || a?.status === 'error') && (
                <Button small disabled={busy !== null} onClick={() => ask(r.id, true)}>
                  {a.cached ? 'Обновить' : 'Ещё раз'}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {archived.length > 0 && (
        <div className="border-t border-line/60">
          <div className="px-3.5 pb-1 pt-2.5 text-xs font-medium text-muted">Сохранённые снимки</div>
          <ul className="divide-y divide-line/60">
            {archived.map((v) => {
              const ai = v.source === 'aligned' || v.source === 'whisper';
              const manual = v.source === 'manual';
              return (
                <li key={v.variant_id} className="flex items-start gap-2.5 px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-1.5 text-xs font-semibold">
                      {ai && <Icon name="sparkle" size={13} filled className="shrink-0 text-ai" />}
                      {manual && <Icon name="edit" size={13} className="shrink-0 text-accent" />}
                      <span>{v.source_title}</span>
                      {v.kind && <span className="font-normal text-muted">· {KIND_LABEL[v.kind]}</span>}
                    </div>
                    <p className="mt-1 line-clamp-2 whitespace-pre-line text-xs text-muted">{v.preview}</p>
                  </div>
                  <MainStar
                    main={v.variant_id === current}
                    onMake={() => void pick(v.variant_id)}
                    busy={busy === v.variant_id}
                    disabled={busy !== null}
                    label={`Выбрать: ${v.source_title}`}
                  />
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
