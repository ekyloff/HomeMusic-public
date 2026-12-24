import { useSeekAim } from '../lib/seek';
import { knownLyrics, knownTranslation, loadLyrics, putLyrics, putTranslation, useRememberedLyrics } from '../lib/trackLyrics';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, errorMessage } from '../api/client';
import { hubEvents } from '../lib/events';
import { queryClient } from '../lib/queryClient';
import { getListenState, seek, useListen } from '../lib/listen';
import { useDesktop } from '../lib/desktop';
import { useDocumentVisible } from '../lib/visibility';
import { translationKey } from '../lib/offline';
import { activeLine, breakAt, isAfterLastLine, meaningfulTranslation, useLyricsLook, useTranslatePrefs, type LyricsLine, type LyricsOut, type LyricsTranslation } from '../lib/lyrics';
import { livePlaybackMs } from '../lib/karaokeClock';
import { attempt, toast } from '../lib/ui';
import { copyText } from '../lib/share';
import { navigate } from '../lib/router';
import { hasPerm } from '../lib/permissions';
import { openReportTrack } from '../lib/reportTrack';
import { useSession } from '../lib/session';
import { useTrackTags } from '../lib/tags';
import { dropMark, tidyPath, useTidyMarks } from '../lib/tidyMarks';
import { fixesOf, type Fix } from '../lib/lyricsFixes';
import { LyricLineFocusMenu, useLyricLinePress, type LyricFocusEntry, type LyricFocusState } from './LyricLineMenu';
import { TidyMarkButton } from './TidyMark';
import { Icon, type IconName } from './Icon';
import { BackgroundVocals, InterludeDots, KaraokeWords } from './LyricsKaraoke';
import { AimedLine } from './SeekLine';
import { LyricsConsensusBadge, LyricsInspectorSheet, type LyricsSheetTab } from './LyricsInspectorSheet';
import { Button, Spinner, cx } from './ui';

const HOLD_MS = 4000; // after the user scrolls the text themselves it stays where they left it this long

function ActiveWords({ line, ms, playing, visible, clock, offset }: {
  line: LyricsLine;
  ms: number;
  playing: boolean;
  visible: boolean;
  clock: { current: { pos: number; at: number } };
  offset: number;
}) {
  const desktop = useDesktop();
  const [frame, setFrame] = useState(ms);
  useEffect(() => {
    if (!playing || !visible) return;
    let raf = 0, last = 0;
    const step = desktop ? 0 : 33;
    const tick = (now: number) => {
      if (now - last >= step) { last = now; setFrame(livePlaybackMs(clock.current, now) - offset); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [clock, desktop, offset, playing, visible]);
  return <KaraokeWords line={line} ms={playing && visible && Math.abs(frame - ms) < 600 ? frame : ms} />;
}

export function Lyrics({ refId, songId, showControls = true }: { refId: string; songId?: string | null; showControls?: boolean }) {
  const { me } = useSession();
  const canEditLyrics = hasPerm(me, 'edit_lyrics');
  const playingTrack = useListen((s) => s.track);
  const [shown, setShown] = useState<LyricsOut | null>(() => knownLyrics(refId, songId) ?? null);
  const [lyricsKey, setLyricsKey] = useState(`${refId}|${songId ?? ''}`);
  const currentLyricsKey = `${refId}|${songId ?? ''}`;
  // a text kept on the device is shown at once; the Hub's answer, when it comes, takes its place
  const remembered = useRememberedLyrics(refId, songId);
  const data = shown ?? remembered ?? null;
  // the text as it is now is the one every other place shows too (the line over the seek bar)
  const setData = (r: LyricsOut) => {
    setShown(r);
    putLyrics(refId, songId, r);
  };
  const seekAim = useSeekAim(); // mouse hover or dragging along the seek bar previews the target line in green
  const aiming = seekAim !== null;
  const [loading, setLoading] = useState(() => !knownLyrics(refId, songId));
  if (lyricsKey !== currentLyricsKey) {
    setLyricsKey(currentLyricsKey);
    const have = knownLyrics(refId, songId) ?? null;
    setShown(have);
    setLoading(!have);
  }
  const [sheetTab, setSheetTab] = useState<LyricsSheetTab | null>(null);
  const [lineMenu, setLineMenu] = useState<LyricFocusState | null>(null);
  const { pressing, pressProps } = useLyricLinePress(setLineMenu);
  // the translation: asked for when it is on, for this text, in the listener's language (lib/lyrics.ts)
  const prefs = useTranslatePrefs();
  const [tr, setTr] = useState<LyricsTranslation | null>(null);
  const [trBusy, setTrBusy] = useState(false);
  const [trError, setTrError] = useState<string | null>(null);
  const [forced, setForced] = useState<number | null>(null); // «translate anyway» of this track
  const look = useLyricsLook();
  const [holding, setHolding] = useState(false); // the listener is scrolling the text themselves
  const position = useListen((s) => s.position);
  const playing = useListen((s) => s.phase === 'playing');
  const visible = useDocumentVisible();
  // where the song is from the first frame: a text opened again (the player hidden and shown) is not drawn at its
  // start first
  const [ms, setMs] = useState(() => getListenState().position * 1000);
  const clock = useRef({ pos: 0, at: 0 });
  const box = useRef<HTMLDivElement>(null);
  const held = useRef(0);
  const holdTimer = useRef<number | undefined>(undefined);
  const saver = useRef<number | undefined>(undefined);
  // the text stays where the listener scrolled it for a while, sharp (no blur), then follows the song again
  const hold = () => {
    held.current = performance.now() + HOLD_MS;
    setHolding(true);
    window.clearTimeout(holdTimer.current);
    holdTimer.current = window.setTimeout(() => setHolding(false), HOLD_MS);
  };
  useEffect(() => () => window.clearTimeout(holdTimer.current), []);

  const [prevPosition, setPrevPosition] = useState(position);
  if (prevPosition !== position) {
    setPrevPosition(position);
    setMs(position * 1000);
  }

  useEffect(() => {
    let alive = true;
    void loadLyrics(refId, songId).then((r) => {
      if (!alive) return;
      setShown(r);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [refId, songId]);

  const activeTrackId = data?.track_id ?? null;
  useEffect(() => {
    if (activeTrackId === null) return;
    return hubEvents.on('audio_intel', (ev) => {
      if (!ev.lyrics_updated || ev.track_id !== activeTrackId) return;
      void api.lyrics({ nd_song_id: songId ?? null, ref: refId }).then((fresh) => {
        setShown(fresh);
        putLyrics(refId, songId, fresh);
        void queryClient.invalidateQueries({ queryKey: ['system', 'lyrics-passport', activeTrackId] });
      }).catch((e) => console.debug('live lyrics refresh failed', e));
    });
  }, [activeTrackId, refId, songId]);

  // the player reports the position a few times a second: between the reports the clock runs on its own
  useEffect(() => {
    clock.current = { pos: position, at: performance.now() };
  }, [position, playing]);
  const timed = !!data?.lines?.length;
  const wordy = data?.kind === 'word';
  useEffect(() => {
    if (!playing || !timed || !visible) return;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      // Only the active words animate every frame.
      if (now - last >= (wordy ? 60 : 120)) {
        last = now;
        setMs(livePlaybackMs(clock.current, now));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, timed, visible, wordy]);

  const lines = useMemo<LyricsLine[]>(() => data?.lines ?? [], [data]);
  // what «Наведение порядка» offers for the text: each line it is about, by its place (while it still reads so)
  const proposals = useTidyMarks(data?.track_id ? { track: data.track_id } : null, true);
  const fixes = useMemo(
    () => fixesOf(data?.lines?.length ? data.lines.map((x) => x.text) : (data?.plain ?? '').split('\n'), proposals),
    [proposals, data]);
  const [preview, setPreview] = useState(false); // «Как будет»: the text as it would be, put right
  const shownPreview = preview && fixes.size > 0;
  const fixedBy = [...new Map([...fixes.values()].map((f) => [f.p.id, f.p])).values()];
  const [accepting, setAccepting] = useState(false);
  const acceptAll = async () => {
    setAccepting(true);
    let ok = 0;
    for (const p of fixedBy) {
      const r = await attempt(() => api.tidyDecide(p.id, 'accept'));
      if (r) {
        ok++;
        dropMark(p.id);
      }
    }
    if (ok) {
      const fresh = await attempt(() => api.lyrics({ nd_song_id: songId ?? null, ref: refId }));
      if (fresh) setData(fresh as LyricsOut);
      toast('Текст исправлен — откатить можно в «Журнале» наведения порядка', 'success');
    }
    setPreview(false);
    setAccepting(false);
  };
  const offset = data?.offset_ms ?? 0;
  const now = aiming ? seekAim * 1000 : ms;
  const at = timed ? activeLine(lines, now - offset) : -1;
  const pause = timed ? breakAt(lines, at, now - offset) : null;
  const outro = timed && isAfterLastLine(lines, at, now - offset);
  const reading = data?.reading ?? null;
  const latin = look.reading ? reading?.lines : undefined;
  const ruby = look.furigana ? reading?.ruby : undefined;

  // the text is put at its line at once, before it is drawn, the first time it is shown (an opening of the player,
  // another text); from then on it follows the song smoothly
  const placed = useRef<readonly LyricsLine[] | null>(null);
  useLayoutEffect(() => {
    if (at < 0 || lineMenu || (!aiming && performance.now() < held.current)) return;
    // only the text's own box is scrolled: `scrollIntoView` would move the whole page too, once the last lines cannot
    // be centred inside the box
    const el = box.current?.querySelector<HTMLElement>(`[data-line="${at}"]`);
    if (!box.current || !el) return;
    const frame = box.current.getBoundingClientRect();
    const line = el.getBoundingClientRect();
    const first = placed.current !== lines;
    placed.current = lines;
    box.current.scrollTo({ top: box.current.scrollTop + line.top - frame.top - (frame.height - line.height) * 0.42,
      behavior: !aiming && !first ? 'smooth' : 'auto' });
  }, [at, lines, aiming, lineMenu]);

  const shift = (by: number) => {
    if (!data?.track_id) return;
    const next = Math.max(-15000, Math.min(15000, by === 0 ? 0 : offset + by));
    setData({ ...data, offset_ms: next });
    window.clearTimeout(saver.current);
    const id = data.track_id;
    saver.current = window.setTimeout(() => void api.lyricsOffset(id, next).catch((e) => console.warn('lyrics offset save failed', e)), 600);
  };
  const [restoring, setRestoring] = useState(false);
  const restore = async () => {
    if (!data?.track_id) return;
    setRestoring(true);
    const r = await attempt(() => api.lyricsReset(data.track_id as number));
    setRestoring(false);
    if (r) {
      setData(r);
      if (r.kind === 'none') toast('Источники сейчас не дали текст — попробуйте позже', 'info');
    }
  };

  const trackId = data?.track_id ?? null;
  const { noWords } = useTrackTags(trackId);
  const isInstrumental = data?.source === 'instrumental' || noWords;
  const variantId = data?.variant_id;
  const textKey = data ? `${data.kind}:${variantId ?? data.source ?? ''}` : '';
  const skipKey = prefs.skip.join(',');
  const trReqKey = `${prefs.on ? '1' : '0'}|${prefs.lang}|${skipKey}|${trackId ?? ''}|${textKey}|${variantId ?? ''}|${forced ?? ''}`;
  const [prevTrReqKey, setPrevTrReqKey] = useState(trReqKey);
  if (prevTrReqKey !== trReqKey) {
    setPrevTrReqKey(trReqKey);
    setTr(null);
    setTrError(null);
    setTrBusy(false);
  }
  useEffect(() => {
    if (!prefs.on || trackId === null || !textKey || textKey.startsWith('none')) return;
    let alive = true;
    const skipList = skipKey ? skipKey.split(',') : [];
    const cacheKey = translationKey(trackId, prefs.lang, skipList, variantId);
    // kept in memory or on the device with the track: shown at once, asked of the Hub all the same
    const kept = forced === trackId ? undefined : knownTranslation(trackId, cacheKey);
    queueMicrotask(() => {
      if (!alive) return;
      if (kept) setTr(kept);
      else setTrBusy(true);
    });
    api.lyricsTranslation(trackId, prefs.lang, skipList, forced === trackId, variantId)
      .then((r) => {
        putTranslation(cacheKey, r);
        if (alive) setTr(r);
      })
      .catch((e) => alive && !kept && setTrError(errorMessage(e))) // offline: the kept one stays
      .finally(() => alive && setTrBusy(false));
    return () => {
      alive = false;
    };
  }, [prefs.on, prefs.lang, skipKey, trackId, textKey, variantId, forced]);
  const tl = tr?.status === 'ready' ? tr.lines : null;
  const replace = prefs.mode === 'replace';
  const plainLines = useMemo(() => (data?.plain ?? '').split('\n'), [data?.plain]);
  const sourceLines = useMemo(() => (timed ? lines.map((x) => x.text) : plainLines), [timed, lines, plainLines]);

  const copyLyrics = async (text: string, okMsg: string) => {
    if (await copyText(text)) toast(okMsg, 'success');
    else toast('Не удалось скопировать', 'error');
  };

  const reportWrongLyrics = () => {
    if (data?.track_id == null) return;
    openReportTrack({
      track_id: data.track_id,
      title: playingTrack?.title ?? 'Трек',
      artist: playingTrack?.artist,
      defaultReason: 'wrong_lyrics',
    });
  };

  const saveTranslatedLine = async (index: number, nextText: string): Promise<boolean> => {
    if (!data?.track_id || !tr || tr.status !== 'ready') return false;
    if (nextText === (tr.lines[index] ?? '').trim()) return true;
    const updated = await attempt(() =>
      api.lyricsTranslationLine(data.track_id!, prefs.lang, index, nextText, variantId),
    );
    if (!updated) return false;
    setTrError(null);
    setTr(updated);
    putTranslation(translationKey(data.track_id, prefs.lang, prefs.skip, variantId), updated);
    toast('Перевод строки сохранён', 'success');
    return true;
  };

  const buildMenuEntries = (index: number): LyricFocusEntry[] => {
    const orig = (sourceLines[index] ?? '').trim();
    const trans = meaningfulTranslation(orig, tl?.[index]);
    const hasLineTrans = Boolean(orig && trans);
    const hasAnyTrans = Boolean(sourceLines.some((s, i) => meaningfulTranslation(s, tl?.[i])));
    const fullOrig = sourceLines.join('\n').trim();
    const fullWithTrans = () => {
      const blocks: string[] = [];
      for (let i = 0; i < sourceLines.length; i++) {
        const o = (sourceLines[i] ?? '').trim();
        const t = meaningfulTranslation(o, tl?.[i]);
        if (!o && !t) continue;
        blocks.push(o && t ? `${o}\n${t}` : o || t || '');
      }
      return blocks.join('\n\n');
    };
    return [
      orig && {
        icon: 'copy',
        label: 'Скопировать строку',
        onSelect: () => void copyLyrics(orig, 'Строка скопирована'),
      },
      hasLineTrans && {
        icon: 'copy',
        label: 'Скопировать строку с переводом',
        onSelect: () => void copyLyrics(`${orig}\n${trans}`, 'Строка с переводом скопирована'),
      },
      'sep',
      fullOrig && {
        icon: 'copy',
        label: 'Скопировать весь текст',
        onSelect: () => void copyLyrics(fullOrig, 'Весь текст скопирован'),
      },
      hasAnyTrans && {
        icon: 'copy',
        label: 'Скопировать весь текст с переводом',
        onSelect: () => void copyLyrics(fullWithTrans(), 'Текст с переводом скопирован'),
      },
    ];
  };

  if (loading)
    return (
      <div role="status" className="flex h-full items-center justify-center text-sm text-muted">
        Ищу текст…
      </div>
    );
  if (!data || data.track_id === null)
    return <div className="grid h-full place-items-center text-center text-sm text-muted">Текст пока недоступен</div>;

  const footer = (
    <div className="flex shrink-0 items-center justify-between gap-2 pt-2 text-xs text-muted lg:px-2">
      {data.kind !== 'none' ? (
        <LyricsConsensusBadge data={data} onClick={() => setSheetTab('history')} />
      ) : (
        <span />
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {fixes.size > 0 && (
          <button
            type="button"
            aria-pressed={shownPreview}
            onClick={() => setPreview((x) => !x)}
            title="Показать текст таким, каким он станет после исправления"
            className={cx('flex min-h-9 items-center gap-1.5 rounded-full px-3 py-1.5 font-semibold', shownPreview ? 'bg-ai text-bg' : 'bg-ai/15 text-ai hover:bg-ai/25')}
          >
            <Icon name="sparkle" size={13} filled stroke={0} />
            Как будет
          </button>
        )}
        <button
          type="button"
          onClick={() => setSheetTab('view')}
          aria-label="Настройки текста и перевода"
          title={trError ? `Перевод не удался: ${trError}` : trBusy ? 'Перевожу текст…' : 'Текст и перевод'}
          className={cx(
            'inline-flex min-h-9 min-w-9 items-center justify-center gap-1.5 rounded-full px-2.5 py-1.5 transition-colors hover:bg-fg/10 hover:text-fg',
            trError ? 'text-warn' : 'text-muted',
          )}
        >
          {trBusy && <Spinner size={13} />}
          <Icon name="sliders" size={16} />
        </button>
      </div>
    </div>
  );
  const blurStep = (i: number) =>
    look.blur && !holding && !lineMenu && !shownPreview && !outro && at >= 0 && i !== at ? Math.min(3, Math.abs(i - at)) : undefined;

  return (
    <div className="flex h-full flex-col">
      {data.kind === 'none' ? (
        <Blank
          icon={isInstrumental && !data.pinned ? null : 'lyrics'}
          title={data.pinned ? 'Текст скрыт' : isInstrumental ? 'Похоже, в этой композиции нет слов' : 'Текста пока нет'}
          text={data.pinned ? 'Вы отметили, что у этого трека нет текста' : isInstrumental ? undefined : 'Не нашёлся ни в одном источнике'}
        >
          {canEditLyrics ? (
            <div className="flex flex-col items-center gap-2 pt-1">
              {data.pinned ? (
                <button
                  type="button"
                  disabled={restoring}
                  onClick={() => void restore()}
                  className="inline-flex min-h-10 items-center justify-center gap-2 rounded-full bg-fg/12 px-5 text-sm font-semibold text-fg/95 backdrop-blur-md transition hover:bg-fg/18 active:scale-[0.98] disabled:opacity-50"
                >
                  {restoring && <Spinner size={14} />}
                  Вернуть текст
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setSheetTab('edit')}
                  className="inline-flex min-h-10 items-center justify-center gap-2 rounded-full bg-fg/12 px-5 text-sm font-semibold text-fg/95 backdrop-blur-md transition hover:bg-fg/18 active:scale-[0.98]"
                >
                  <Icon name="edit" size={15} />
                  Добавить текст
                </button>
              )}
              <button
                type="button"
                disabled={!data.pinned && restoring}
                onClick={() => (data.pinned ? setSheetTab('edit') : void restore())}
                className="inline-flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-fg/55 transition hover:text-fg/90 disabled:opacity-50"
              >
                {!data.pinned && restoring && <Spinner size={12} />}
                {data.pinned ? 'или вставить свой текст' : 'Поискать в источниках заново'}
              </button>
            </div>
          ) : data.track_id !== null ? (
            <button
              type="button"
              onClick={reportWrongLyrics}
              className="mt-1 rounded-full bg-fg/10 px-4 py-2 text-xs font-medium text-fg/75 transition hover:bg-fg/15 hover:text-fg"
            >
              Сообщить, что текст есть
            </button>
          ) : null}
        </Blank>
      ) : (
        <div className="min-h-0 flex-1 [mask-image:linear-gradient(transparent,black_16%,black_84%,transparent)]">
          <div
            ref={box}
            data-pull-ignore
            onWheel={hold}
            onTouchMove={hold}
            className={cx(
              'no-scrollbar h-full overflow-y-auto px-1',
              showControls ? 'py-[24%]' : 'py-[20%]',
            )}
          >
            {timed ? (
            <>
              {pause && at < 0 && <InterludeDots left={pause.left} total={pause.total} opposite={lines[0]?.opposite} />}
              {lines.map((ln, i) => {
                const opp = Boolean(ln.opposite);
                const isActive = i === at && !pause && !outro;
                const trans = meaningfulTranslation(ln.text, tl?.[i]);
                const isPressing = pressing === i;
                const isFocused = lineMenu?.index === i;
                return (
                  <div key={i} className={fixes.has(i) ? 'flex items-center gap-1' : undefined}>
                    <button
                      type="button"
                      data-line={i}
                      data-lyric-blur={blurStep(i)}
                      {...pressProps(i)}
                      onClick={() => {
                        held.current = 0;
                        setHolding(false);
                        seek(Math.max(0, (ln.t + offset) / 1000));
                      }}
                      className={cx(
                        'hm-lyric-line block min-w-0 select-none rounded-lg px-3 py-1.5 text-2xl font-bold leading-snug transition-[color,text-shadow,opacity,transform,background-color] duration-300 hover:bg-fg/5 [-webkit-touch-callout:none] lg:py-2 lg:text-[clamp(1.625rem,2.1vw,2.125rem)] lg:leading-[1.32]',
                        opp ? 'ml-auto w-[92%] origin-right text-right' : 'w-full origin-left text-left',
                        isActive ? (aiming ? 'scale-100 text-accent' : 'scale-100 text-fg') : 'scale-[0.97] text-fg/40 hover:text-fg/70',
                        isPressing && '!scale-[0.985] bg-fg/[0.09] !text-fg',
                        isFocused && 'opacity-0',
                      )}
                    >
                      {fixes.has(i) && !(replace && trans) ? (
                        <FixedLine text={ln.text} fix={fixes.get(i)!} preview={shownPreview} />
                      ) : replace && trans ? (
                        trans
                      ) : isActive && ln.words ? (
                        aiming ? (
                          <AimedLine line={ln} ms={now - offset} dim="text-accent/45" bright="text-accent" />
                        ) : (
                          <ActiveWords line={ln} ms={now - offset} playing={playing} visible={visible} clock={clock} offset={offset} />
                        )
                      ) : ruby?.[i]?.length ? (
                        <Ruby pieces={ruby[i]} />
                      ) : (
                        ln.text || '♪'
                      )}
                      {ln.bg && ln.bg.length > 0 && !(replace && trans) && (
                        <BackgroundVocals items={ln.bg} ms={now - offset} active={isActive} opposite={opp} />
                      )}
                      {latin?.[i] && <span className="hm-lyric-sub mt-0.5 block text-sm font-medium leading-snug tracking-wide text-fg/55">{latin[i]}</span>}
                      {!replace && trans && <span className="hm-lyric-sub mt-0.5 block text-base font-semibold leading-snug text-fg/60">{trans}</span>}
                    </button>
                    {fixes.has(i) && !shownPreview && <TidyMarkButton proposals={[fixes.get(i)!.p]} size="md" className="mr-2" />}
                    {pause && i === at && <InterludeDots left={pause.left} total={pause.total} opposite={lines[i + 1]?.opposite} />}
                  </div>
                );
              })}
            </>
          ) : (
            <div className="px-3 text-lg leading-relaxed text-fg/85 lg:text-[clamp(1.125rem,1.4vw,1.375rem)] lg:leading-[1.6]">
              {plainLines.map((line, i) => {
                const hasFix = fixes.has(i);
                const trans = meaningfulTranslation(line, tl?.[i]);
                const body = hasFix && !(replace && trans) ? (
                  <FixedLine text={line} fix={fixes.get(i)!} preview={shownPreview} />
                ) : replace && trans ? (
                  trans
                ) : ruby?.[i]?.length ? (
                  <Ruby pieces={ruby[i]} />
                ) : (
                  line
                );
                const isPressing = pressing === i;
                const isFocused = lineMenu?.index === i;
                return (
                  <p
                    key={i}
                    {...pressProps(i)}
                    className={cx(
                      'hm-lyric-line min-h-[1.2em] select-none rounded-lg px-2 py-0.5 transition-[opacity,transform,background-color] duration-200 hover:bg-fg/5 [-webkit-touch-callout:none]',
                      hasFix && 'flex items-center gap-2',
                      isPressing && 'scale-[0.985] bg-fg/[0.09]',
                      isFocused && 'opacity-0',
                    )}
                  >
                    <span className={hasFix ? 'min-w-0 flex-1' : 'block'}>
                      {body}
                      {latin?.[i] && <span className="block text-sm leading-snug tracking-wide text-muted">{latin[i]}</span>}
                      {!replace && trans && <span className="block text-base leading-snug text-muted">{trans}</span>}
                    </span>
                    {hasFix && !shownPreview && <TidyMarkButton proposals={[fixes.get(i)!.p]} />}
                  </p>
                );
              })}
            </div>
          )}
          </div>
        </div>
      )}
      {shownPreview && (
        <div className="mx-1 mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl bg-raised px-4 py-3">
          <span className="min-w-0 flex-1 basis-52 text-[13px] leading-snug">
            <span className="block font-semibold">Так текст будет выглядеть после исправления</span>
            {fixedBy.some((p) => p.by === 'ai' && !p.sure) && <span className="block text-warn">Часть слов ИИ прочитал по маске — он не уверен</span>}
          </span>
          <span className="flex gap-2 max-sm:w-full">
            <Button small variant="outline" onClick={() => navigate(tidyPath(fixedBy[0]))} className="max-sm:flex-1">Подробнее</Button>
            <Button small variant="primary" busy={accepting} onClick={() => void acceptAll()} className="max-sm:flex-1">Принять всё</Button>
          </span>
        </div>
      )}
      {showControls && footer}
      {sheetTab !== null && data.track_id !== null && (
        <LyricsInspectorSheet
          tab={sheetTab}
          onTabChange={setSheetTab}
          onClose={() => setSheetTab(null)}
          data={data}
          onLyricsChanged={setData}
          canEditLyrics={canEditLyrics}
          onReportWrongLyrics={reportWrongLyrics}
          look={look}
          reading={reading}
          timed={timed}
          offsetMs={offset}
          onShiftOffset={shift}
          prefs={prefs}
          tr={tr}
          trBusy={trBusy}
          trError={trError}
          onForceTranslate={() => setForced(data.track_id)}
          onTranslationChanged={(r) => {
            setTrError(null);
            setTr(r);
            if (data.track_id !== null) {
              putTranslation(translationKey(data.track_id, prefs.lang, prefs.skip, variantId), r);
            }
          }}
          initialManualText={sourceLines.join('\n').trim()}
        />
      )}
      {lineMenu && (
        <LyricLineFocusMenu
          rect={lineMenu.rect}
          line={(sourceLines[lineMenu.index] ?? '').trim()}
          reading={latin?.[lineMenu.index]?.trim() || undefined}
          translation={meaningfulTranslation(sourceLines[lineMenu.index], tl?.[lineMenu.index]) ?? undefined}
          rawTranslation={tl?.[lineMenu.index]}
          timeMs={timed && lines[lineMenu.index] ? Math.max(0, lines[lineMenu.index].t + offset) : null}
          entries={buildMenuEntries(lineMenu.index)}
          onSaveTranslation={
            canEditLyrics && tl && (sourceLines[lineMenu.index] ?? '').trim()
              ? (nextText) => saveTranslatedLine(lineMenu.index, nextText)
              : undefined
          }
          onClose={() => setLineMenu(null)}
        />
      )}
    </div>
  );
}

/** That line: as it is, the hidden words underlined; «Как будет» — as it would be, the words put back lit (a line that
 * goes, said so and struck through). */
export function FixedLine({ text, fix, preview }: { text: string; fix: Fix; preview: boolean }) {
  if (fix.to === null)
    return preview ? (
      <span className="flex items-center gap-2 text-base font-medium text-fg/60">
        <Icon name="minus" size={16} className="shrink-0" />
        <span className="min-w-0">уберётся: <s className="decoration-danger/70">{text}</s></span>
      </span>
    ) : <>{text}</>;
  const was = text.split(' ');
  const to = fix.to.split(' ');
  const same = was.length === to.length;
  return (
    <>
      {(preview ? to : was).map((w, i) => (
        <Fragment key={i}>
          {i > 0 && ' '}
          {!same || was[i] !== to[i] ? (
            <span className={preview ? 'rounded-md bg-ai/25 px-1 text-ai' : 'underline decoration-ai decoration-dotted decoration-2 underline-offset-4'}>{w}</span>
          ) : w}
        </Fragment>
      ))}
    </>
  );
}

function Blank({ icon = 'lyrics', title, text, children }: { icon?: IconName | null; title?: string; text?: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
      {icon && (
        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-fg/10 text-fg/75 backdrop-blur-sm">
          <Icon name={icon} size={24} />
        </span>
      )}
      <div className="max-w-sm space-y-1 text-balance">
        {title && <p className="text-lg font-semibold leading-snug text-fg/90">{title}</p>}
        {text && <p className="text-sm leading-relaxed text-fg/55">{text}</p>}
      </div>
      {children}
    </div>
  );
}

/** A Japanese line with the kana over its kanji. */
function Ruby({ pieces }: { pieces: [string, string | null][] }) {
  return (
    <>
      {pieces.map(([text, kana], i) =>
        kana ? (
          <ruby key={i}>
            {text}
            <rt className="text-[0.45em] font-medium tracking-tight opacity-80">{kana}</rt>
          </ruby>
        ) : (
          <span key={i}>{text}</span>
        ),
      )}
    </>
  );
}
