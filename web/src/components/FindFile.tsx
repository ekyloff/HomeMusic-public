import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ApiError, api, isAbort, withQuery } from '../api/client';
import type { AnalyzedCandidateOut, Candidate, FileAnalyzeOut, PickOut, ProviderSearchOut, SourceStatus } from '../api/types';
import { useBackDismiss } from '../lib/backDismiss';
import { useDesktop } from '../lib/desktop';
import { closeFindFile, filePickerTarget, mergeStableCandidates, openFindFile, useFindFile, type FileSought } from '../lib/findFile';
import { fmtDuration } from '../lib/format';
import { fileTaken, pause, useListen } from '../lib/listen';
import { isUpload } from '../lib/listenTrack';
import { useHubQuery } from '../lib/query';
import { invalidateTrackEdited, queryClient } from '../lib/queryClient';
import { qk } from '../lib/queryKeys';
import { attempt, confirmDialog, toast, toastError } from '../lib/ui';
import { fileRef } from './candidate';
import { CandidateAiBadges } from './CandidateAiBadges';
import { FileInfo, fileWords } from './FileInfo';
import { FindFileDeck, type Interval, type PreviewState } from './FindFileDeck';
import { Icon } from './Icon';
import { AudioServiceList, ServiceBadge } from './ServiceBadge';
import { SourceStatuses } from './SourceStatuses';
import { TrackTitle } from './TrackTitle';
import { Button, Cover, ErrorState, IconButton, ProgressBar, Sheet, Spinner, cx } from './ui';

const CURRENT = 'current';
type Group = 'sources' | 'reuploads';

interface FileRow {
  ref: string;
  title: string;
  artist: string;
  source?: string | null;
  cover_url?: string | null;
  page_url?: string | null;
  codec?: string | null;
  bitrate_kbps?: number | null;
  duration_s?: number | null;
}

export function FindFile() {
  const track = useFindFile();
  return track ? <PickerTarget key={track.library_track_id ?? track.ref} track={track} /> : null;
}

export function ChoosePlaybackFile({ compact = false }: { compact?: boolean }) {
  const track = useListen((state) => state.track);
  const info = useListen((state) => state.info);
  const failed = useListen((state) => state.phase === 'error');
  if (!failed || !track || isUpload(track) || track.nd_song_id || info?.kind === 'library') return null;
  const target = filePickerTarget({ ...track, library_track_id: info?.track_id ?? track.library_track_id });
  if (!target) return null;
  const choose = () => openFindFile(target);
  return compact
    ? <IconButton icon="search" size={18} label="Выбрать файл" onClick={choose} className="shrink-0 text-muted" />
    : <Button small icon="search" onClick={choose}>Выбрать файл</Button>;
}

function PickerTarget({ track }: { track: FileSought }) {
  const ref = track.ref ?? '';
  const target = useHubQuery({
    queryKey: qk.catalog.findFile(`resolve:${ref}`),
    queryFn: (signal) => api.resolveFilePickerTrack(ref, signal),
    enabled: track.library_track_id == null,
  });
  const id = track.library_track_id ?? target.data?.track_id;
  if (id != null) return <FilePicker track={{ ...track, library_track_id: id }} />;
  return (
    <Sheet open onClose={closeFindFile} title="Выбрать файл">
      {target.error ? <ErrorState text={target.error} onRetry={() => target.reload()} /> :
        <div role="status" aria-label="Открываем трек" className="flex justify-center py-4"><Spinner /></div>}
    </Sheet>
  );
}

function candidateRow(c: Candidate): FileRow {
  const audio = c.extra?.acodec;
  const codec = c.provider === 'hitmoz' || c.provider === 'hitmos_fm' ? 'mp3'
    : typeof audio === 'string' && audio !== 'none' ? audio.startsWith('mp4a.') ? 'aac' : audio : null;
  return { ...c, ref: fileRef(c), source: c.provider, codec };
}

function preparedRow(pick: PickOut): FileRow {
  return { ...pick, source: pick.provider };
}

function usePreview() {
  const [volume, setVolume] = useState(0.7);
  const audio = useRef<HTMLAudioElement | null>(null);
  const active = useRef<PreviewState | null>(null);
  const [on, setOn] = useState<PreviewState | null>(null);
  const reset = useCallback(() => {
    active.current = null;
    const previous = audio.current;
    audio.current = null;
    if (previous) {
      previous.pause();
      previous.onloadedmetadata = previous.ondurationchange = previous.ontimeupdate = previous.onended = previous.onerror = null;
      previous.removeAttribute('src');
      previous.load();
    }
  }, []);
  useEffect(() => reset, [reset]);
  const stop = useCallback(() => {
    reset();
    setOn(null);
  }, [reset]);

  const seek = useCallback((seconds: number) => {
    const element = audio.current;
    const cur = active.current;
    if (!element || !cur || cur.excerpt) return;
    const total = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : cur.duration;
    const clamped = Math.max(0, total ? Math.min(seconds, total) : seconds);
    element.currentTime = clamped;
    const updated: PreviewState = { ...cur, at: clamped, duration: total ?? null };
    active.current = updated;
    setOn(updated);
  }, []);

  const play = (ref: string, url: string, seconds?: number, excerpt?: Interval, fallbackDuration?: number | null) => {
    if (active.current?.url === url && !excerpt && !active.current.excerpt) {
      if (seconds == null) return stop();
      seek(seconds);
      return;
    }
    if (active.current?.url === url && seconds == null) return stop();
    reset();
    pause();
    const next: PreviewState = {
      ref,
      url,
      at: excerpt?.[0] ?? seconds ?? 0,
      duration: fallbackDuration ?? null,
      excerpt,
    };
    const element = new Audio(url);
    element.volume = volume;
    audio.current = element;
    active.current = next;
    setOn(next);
    const syncDuration = () => {
      if (audio.current !== element) return;
      if (Number.isFinite(element.duration) && element.duration > 0) {
        next.duration = element.duration;
        setOn((prev) => (prev?.url === url ? { ...prev, duration: element.duration } : prev));
      }
    };
    element.onloadedmetadata = () => {
      syncDuration();
      if (seconds != null && !excerpt) element.currentTime = Math.min(seconds, element.duration || seconds);
    };
    element.ondurationchange = syncDuration;
    element.ontimeupdate = () => {
      if (audio.current !== element) return;
      const at = (excerpt?.[0] ?? 0) + element.currentTime;
      const updated: PreviewState = { ...next, at };
      active.current = updated;
      setOn(updated);
    };
    element.onended = stop;
    const fail = () => {
      if (audio.current !== element) return;
      stop();
      toast('Не удалось воспроизвести файл', 'error');
    };
    element.onerror = fail;
    void element.play().catch(fail);
  };
  const change = (v: number) => {
    setVolume(v);
    if (audio.current) audio.current.volume = v;
  };
  return { on, play, seek, stop, volume, change };
}

function FilePicker({ track }: { track: FileSought & { library_track_id: number } }) {
  const id = track.library_track_id;
  const headingId = useId();
  const desktop = useDesktop();
  const player = usePreview();
  const mine = useHubQuery({
    queryKey: qk.catalog.findFile(`mine:${id}`),
    queryFn: (signal) => api.trackFile(id, signal),
  });
  const sought = track.doubt ?? track;
  const query = [(sought.artist.split(',')[0] || sought.artist).trim(), sought.title].filter(Boolean).join(' - ');
  // the services asked, each as it answers (shown on top, always in sight), and the files found so far (append-only
  // so slower sources never push a candidate the user is downloading down the list)
  const [asked, setAsked] = useState<Record<Group, SourceStatus[]>>({ sources: [], reuploads: [] });
  const [streamed, setStreamed] = useState<Candidate[]>(() => [
    ...(queryClient.getQueryData<ProviderSearchOut>(qk.search.providers(query, 'sources'))?.candidates ?? []),
    ...(queryClient.getQueryData<ProviderSearchOut>(qk.search.providers(query, 'reuploads'))?.candidates ?? []),
  ]);
  const search = (group: Group) => (signal: AbortSignal) => {
    setAsked((was) => ({ ...was, [group]: [] }));
    return api.searchProvidersLive(query, group, signal,
      (states) => { if (!signal.aborted) setAsked((was) => ({ ...was, [group]: states })); },
      (partial) => { if (!signal.aborted) setStreamed((was) => mergeStableCandidates(was, partial.candidates)); })
      .then((res) => {
        if (!signal.aborted) setStreamed((was) => mergeStableCandidates(was, res.candidates));
        return res;
      });
  };
  const sources = useHubQuery({
    queryKey: qk.search.providers(query, 'sources'),
    queryFn: search('sources'),
    staleTime: 60_000,
  });
  const reuploads = useHubQuery({
    queryKey: qk.search.providers(query, 'reuploads'),
    queryFn: search('reuploads'),
    staleTime: 60_000,
  });
  const statuses = [...asked.sources, ...asked.reuploads];
  const [prepared, setPrepared] = useState<Record<string, PickOut>>({});
  const [analysis, setAnalysis] = useState<FileAnalyzeOut | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [extra, setExtra] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [comparisonRef, setComparisonRef] = useState<string | null>(null);
  const [showLink, setShowLink] = useState(false);
  const [url, setUrl] = useState('');
  const [pending, setPending] = useState<string[]>([]);
  const [progress, setProgress] = useState(0);
  const [saving, setSaving] = useState(false);
  const requests = useRef(new Map<string, { controller: AbortController; result: Promise<PickOut | undefined> }>());
  const latestAction = useRef(0);
  const saveLock = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  const current = mine.data?.file_uid != null ? { ...mine.data, ref: CURRENT } : null;
  const rows = new Map<string, FileRow>();
  if (current) rows.set(CURRENT, current);
  for (const ref of extra) {
    if (prepared[ref]) rows.set(ref, preparedRow(prepared[ref]));
  }
  for (const c of [...streamed, ...(sources.data?.candidates ?? []), ...(reuploads.data?.candidates ?? [])]) {
    const row = candidateRow(c);
    if (!rows.has(row.ref)) rows.set(row.ref, prepared[row.ref] ? { ...row, ...preparedRow(prepared[row.ref]) } : row);
  }
  for (const file of Object.values(prepared)) {
    if (!rows.has(file.ref)) rows.set(file.ref, preparedRow(file));
  }
  const main = rows.get(selected ?? CURRENT);
  const other = comparisonRef ? rows.get(comparisonRef) : undefined;
  const reversed = other?.ref === CURRENT;
  const left = reversed ? other : main;
  const right = reversed ? main : other;
  const pairKey = left && right ? JSON.stringify([left.ref, right.ref, mine.data?.file_uid]) : '';
  const comparison = useHubQuery({
    queryKey: qk.catalog.fileCompare(id, pairKey),
    queryFn: async (signal) => {
      if (!left || !right) throw new Error('Выберите два файла');
      try {
        const result = await api.fileCompare(id, {
          ref: right.ref,
          baseline_ref: left.ref === CURRENT ? undefined : left.ref,
          expected_file_uid: left.ref === CURRENT ? mine.data?.file_uid ?? undefined : undefined,
        }, signal);
        return { pairKey, result };
      } catch (error) {
        if (!signal.aborted && error instanceof ApiError && error.status === 410) {
          discardPrepared([left.ref, right.ref]);
          toastError(error);
        }
        throw error;
      }
    },
    enabled: !!pairKey,
  });
  const result = comparison.data?.pairKey === pairKey && !comparison.loading ? comparison.data.result : null;
  const ready = (ref: string) => ref === CURRENT || !!prepared[ref];

  const close = useCallback(() => {
    if (saveLock.current) return;
    latestAction.current++;
    closeFindFile();
  }, []);
  useBackDismiss(true, close);
  useEffect(() => {
    const reqs = requests.current;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    const opener = document.activeElement;
    closeButton.current?.focus();
    return () => {
      for (const { controller } of reqs.values()) controller.abort();
      reqs.clear();
      window.removeEventListener('keydown', onKey);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [close]);

  function audioUrl(ref: string, excerpt?: Interval) {
    const interval = { start: excerpt?.[0], end: excerpt?.[1] };
    const trackUrl = '/api/quality/track/' + id;
    return ref === CURRENT
      ? withQuery(trackUrl + '/audio', { file_uid: mine.data?.file_uid ?? undefined, ...interval })
      : withQuery(trackUrl + '/picked/audio', { ref, ...interval });
  }

  function discardPrepared(refs: string[]) {
    player.stop();
    setPrepared((previous) => Object.fromEntries(Object.entries(previous).filter(([ref]) => !refs.includes(ref))));
    setSelected((ref) => ref && refs.includes(ref) ? null : ref);
    setComparisonRef(null);
  }

  function prepare(key: string, get: (signal: AbortSignal) => Promise<PickOut>, add = false) {
    const existing = requests.current.get(key);
    if (existing) return existing.result;
    const controller = new AbortController();
    setPending((previous) => [...previous, key]);
    const result = get(controller.signal).then((file) => {
      if (controller.signal.aborted) return undefined;
      setPrepared((previous) => ({ ...previous, [file.ref]: file }));
      if (add) setExtra((previous) => [file.ref, ...previous.filter((ref) => ref !== file.ref)]);
      return file;
    }).catch((error: unknown) => {
      if (controller.signal.aborted || isAbort(error)) return undefined;
      throw error;
    }).finally(() => {
      if (controller.signal.aborted) return;
      requests.current.delete(key);
      setPending((previous) => previous.filter((ref) => ref !== key));
    });
    requests.current.set(key, { controller, result });
    return result;
  }

  async function analyzeTop() {
    if (analyzing || saving) return;
    // Pick up to 5 diverse candidates (spread across providers + reuploads) for consensus comparison.
    const allCands = [...rows.values()].filter((r) => r.ref !== CURRENT && !r.ref.startsWith('upload:'));
    const chosenRefs: string[] = [];
    const seenProviders = new Set<string>();
    for (const r of allCands) {
      if (chosenRefs.length >= 5) break;
      const prov = r.source ?? '';
      if (!seenProviders.has(prov)) {
        seenProviders.add(prov);
        chosenRefs.push(r.ref);
      }
    }
    for (const r of allCands) {
      if (chosenRefs.length >= 5) break;
      if (!chosenRefs.includes(r.ref)) chosenRefs.push(r.ref);
    }
    if (!chosenRefs.length) return;
    setAnalyzing(true);
    try {
      const res = await attempt(() => api.fileAnalyze(id, chosenRefs));
      if (!res) return;
      setAnalysis(res);
      setPrepared((prev) => {
        const next = { ...prev };
        for (const item of Object.values(res.items)) next[item.ref] = item.prepared;
        return next;
      });
      if (res.recommended_ref && !selected) {
        setSelected(res.recommended_ref);
        if (current) setComparisonRef(CURRENT);
      }
    } finally {
      setAnalyzing(false);
    }
  }

  async function download(row: FileRow, play = false) {
    const intent = ++latestAction.current;
    try {
      const file = await prepare(row.ref, (signal) => api.filePrepare(id, { ref: row.ref }, signal));
      // An earlier download can still be used later, but cannot take over the comparison or playback.
      if (!file || latestAction.current !== intent) return;
      if (main && file.ref !== main.ref) setComparisonRef(file.ref);
      if (play) player.play(file.ref, audioUrl(file.ref), undefined, undefined, file.duration_s);
    } catch (error) {
      if (!play || latestAction.current === intent) toastError(error);
    }
  }

  function hear(row: FileRow) {
    if (saveLock.current) return;
    if (!ready(row.ref)) {
      player.stop();
      void download(row, true);
      return;
    }
    latestAction.current++;
    if (player.on?.ref === row.ref) {
      player.stop();
      return;
    }
    if (main && main.ref !== row.ref) setComparisonRef(row.ref);
    player.play(row.ref, audioUrl(row.ref), undefined, undefined, row.duration_s);
  }

  function choose(row: FileRow) {
    latestAction.current++;
    player.stop();
    setSelected(row.ref);
    setComparisonRef(main?.ref ?? null);
  }

  async function addLink() {
    const link = url.trim();
    if (!link || requests.current.size) return;
    const intent = ++latestAction.current;
    const file = await attempt(() => prepare('link', (signal) => api.filePrepare(id, { url: link }, signal), true));
    if (!file) return;
    setShowLink(false);
    setUrl('');
    if (latestAction.current === intent && main && main.ref !== file.ref) setComparisonRef(file.ref);
  }

  async function upload(file: File | undefined) {
    if (!file || requests.current.size) return;
    const intent = ++latestAction.current;
    setProgress(0);
    const picked = await attempt(() => prepare('upload', (signal) => api.fileUpload(id, file, setProgress, signal), true));
    if (picked && main && latestAction.current === intent) setComparisonRef(picked.ref);
  }

  async function commit() {
    if (saveLock.current || !mine.data || !selected || selected === CURRENT || !ready(selected)) return;
    saveLock.current = true;
    latestAction.current++;
    setSaving(true);
    player.stop();
    const existing = mine.data.file_uid;
    try {
      if (existing != null && !(other?.ref === CURRENT && result?.verdict === 'same' && !result.gaps.length)) {
        const confirmed = await confirmDialog({
          title: 'Заменить файл трека?',
          body: 'Выбранный файл будет воспроизводиться вместо текущего. Прежний можно вернуть в разделе «Качество звука».',
          okLabel: 'Заменить',
        });
        if (!confirmed) return;
      }
      try {
        await api.fileTake(id, { ref: selected, expected_file_uid: existing, sure: existing != null, import_review_id: track.doubt?.id });
      } catch (error) {
        toastError(error);
        if (error instanceof ApiError && error.status === 410) discardPrepared([selected]);
        return;
      }
      invalidateTrackEdited();
      fileTaken(id, { ref: track.ref, autoplay: true });
      closeFindFile();
      if (existing == null) toast('Файл привязан к треку', 'success');
      else toast('Файл заменён. Прежний хранится 30 дней', 'success', { label: 'Сравнить', to: '/quality' });
    } finally {
      saveLock.current = false;
      setSaving(false);
    }
  }

  const title = (mine.data ? current != null : track.has_file) ? 'Найти другой файл' : 'Выбрать файл';
  const grid: CSSProperties = { gridTemplateColumns: desktop
    ? '1.75rem minmax(0,1fr) minmax(7rem,.5fr) 3rem 8rem'
    : '1rem minmax(0,1fr) auto' };
  const searching = sources.loading || reuploads.loading;
  const analyzableCount = [...rows.values()].filter((r) => r.ref !== CURRENT && !r.ref.startsWith('upload:')).length;
  const clusterHasCensored = (cluster: string) =>
    analysis != null && Object.values(analysis.items).some((it) => it.cluster === cluster && it.censored_gaps > 0);

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center" role="dialog" aria-modal="true" aria-labelledby={headingId}>
      <button type="button" aria-label="Закрыть окно" tabIndex={-1} className="absolute inset-0 bg-black/70" onClick={close} />
      <div className="anim-up pb-safe relative flex max-h-[94dvh] w-full max-w-4xl flex-col rounded-t-2xl bg-surface sm:max-h-[90dvh] sm:rounded-2xl">
        <header className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-2">
          <div className="min-w-0 flex-1">
            <h2 id={headingId} className="text-base font-bold">{title}</h2>
            <p className="truncate text-xs text-muted"><TrackTitle title={track.title} track={track} /> · {track.artist}</p>
          </div>
          <IconButton icon="refresh" label="Искать заново" onClick={() => { setStreamed([]); sources.reload(); reuploads.reload(); }} />
          <button ref={closeButton} type="button" aria-label="Закрыть" disabled={saving} onClick={close}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full hover:bg-fg/10"><Icon name="x" size={20} /></button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="flex flex-wrap items-center gap-1 border-b border-line px-3 py-1">
            {statuses.length > 0 && <SourceStatuses sources={statuses} label="Источники поиска файла" />}
            <span className="flex-1" />
            {analyzableCount > 0 && (
              <Button variant="secondary" small icon="sparkle" busy={analyzing} disabled={pending.length > 0 || saving}
                title="Скачать до 5 лучших вариантов, сравнить их с эталоном каталога и между собой"
                onClick={() => void analyzeTop()}>
                {analysis ? 'Проверить ещё раз' : 'Проверить варианты'}
              </Button>
            )}
            <Button variant="ghost" small icon="link" aria-expanded={showLink} onClick={() => setShowLink(!showLink)}>Скачать по ссылке</Button>
            <Button variant="ghost" small icon="upload" disabled={pending.length > 0} onClick={() => input.current?.click()}>Загрузить файл</Button>
            <input ref={input} type="file" accept="audio/*,.flac,.opus,.ogg,.oga,.m4a,.mp3,.wav,.aac,.aiff,.aif" hidden
              onChange={(e) => { void upload(e.target.files?.[0]); e.target.value = ''; }} />
          </div>
          {pending.includes('upload') && <div className="border-b border-line px-4 py-2" aria-label="Загрузка файла"><ProgressBar value={progress} /></div>}
          {showLink && (
            <form className="space-y-1.5 border-b border-line px-4 py-2" onSubmit={(e) => { e.preventDefault(); void addLink(); }}>
              <div className="flex items-center gap-2">
                <input className="input min-w-0 flex-1" type="url" autoFocus required value={url} aria-label="Ссылка на страницу трека"
                  placeholder="https://…" onChange={(e) => setUrl(e.target.value)} />
                <Button type="submit" small busy={pending.includes('link')} disabled={pending.length > 0 || !url.trim()}>Скачать</Button>
              </div>
              <div className="text-xs text-muted"><AudioServiceList /></div>
            </form>
          )}

          {!mine.data && mine.error && <p role="alert" className="px-4 py-4 text-sm text-danger">{mine.error}</p>}
          {analysis && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-accent/5 px-4 py-2 text-xs">
              <span className="text-muted">
                {analysis.recommended_ref
                  ? <>Проверено вариантов: {Object.keys(analysis.items).length}. <strong className="text-fg">Хаб рекомендует лучший вариант</strong>{analysis.items[analysis.recommended_ref]?.note ? ` (${analysis.items[analysis.recommended_ref].note})` : ''}.</>
                  : <>Проверено вариантов: {Object.keys(analysis.items).length}. Ни один не совпал с эталоном каталога — проверьте на слух.</>}
              </span>
              {analysis.recommended_ref && selected !== analysis.recommended_ref && rows.has(analysis.recommended_ref) && (
                <Button variant="secondary" small onClick={() => {
                  const rec = rows.get(analysis.recommended_ref!);
                  if (rec) choose(rec);
                }}>Выбрать рекомендацию</Button>
              )}
            </div>
          )}
          {desktop && !!rows.size && (
            <div aria-hidden="true" className="grid items-center gap-3 border-b border-line px-4 py-2 text-xs text-dim" style={grid}>
              <span className="text-center">#</span><span>Название</span><span>Файл</span><span className="text-right">Время</span>
            </div>
          )}
          <ul aria-label="Файлы для трека" className="px-2 py-1">
            {[...rows.values()].map((row, index) => {
              const isMain = main?.ref === row.ref;
              const isOther = other?.ref === row.ref;
              const playing = player.on?.ref === row.ref;
              const wait = pending.includes(row.ref);
              return (
                <li key={row.ref} style={grid} className={cx('grid min-h-14 items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-fg/5 lg:gap-3', isOther && 'bg-fg/[0.07]')}>
                  {isMain || isOther ? (
                    <span role="img" aria-label={isMain ? 'Основной файл' : 'Файл для сравнения'}
                      className={cx('flex justify-center', isMain ? 'text-warn' : 'text-muted')}>
                      <Icon name={isMain ? 'star' : 'search'} filled={isMain} size={17} />
                    </span>
                  ) : <span className="text-center text-xs tabular-nums text-dim">{index + 1}</span>}
                  <div className="flex min-w-0 items-center gap-2.5">
                    <button type="button" disabled={saving}
                      aria-label={(playing ? 'Пауза · ' : 'Слушать · ') + row.title}
                      className="group/cover relative h-10 w-10 shrink-0 rounded-md" aria-busy={wait || undefined}
                      onClick={() => hear(row)}>
                      <Cover src={row.cover_url || track.cover_url || mine.data?.cover_url} size={40} />
                      <span className={cx('absolute inset-0 flex items-center justify-center rounded-md bg-black/60 text-white',
                        desktop && !playing && !wait && 'opacity-0 group-hover/cover:opacity-100 group-focus-visible/cover:opacity-100')}>
                        {wait ? <Spinner size={16} /> : <Icon name={playing ? 'pause' : 'play'} size={16} filled />}
                      </span>
                    </button>
                    <div className="min-w-0">
                      <div className={cx('truncate text-[15px]', playing && 'text-accent')}>
                        <TrackTitle title={row.title} track={row.ref === CURRENT ? track : row} />
                      </div>
                      <div className="truncate text-[13px] text-muted">{row.artist}</div>
                      {analysis?.items[row.ref] && (
                        <CandidateAnalysisBadges info={analysis.items[row.ref]} peerCensored={clusterHasCensored(analysis.items[row.ref].cluster)} />
                      )}
                      {row.ref !== CURRENT && <CandidateAiBadges check={mine.data?.checked?.[row.ref]} />}
                      {!desktop && <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
                        <FileCell row={row} />{row.duration_s ? <span>{fmtDuration(row.duration_s)}</span> : null}
                      </div>}
                    </div>
                  </div>
                  {desktop && <div className="min-w-0 truncate text-xs text-muted"><FileCell row={row} /></div>}
                  {desktop && <span className="text-right text-xs tabular-nums text-dim">{fmtDuration(row.duration_s)}</span>}
                  <div className="justify-self-end">
                    {isMain ? null : !ready(row.ref) ? (
                      <Button variant="secondary" small busy={wait} disabled={pending.length > 0 || saving}
                        onClick={() => void download(row)}>Скачать</Button>
                    ) : !main || isOther ? (
                      <Button variant="secondary" small disabled={!mine.data || saving} onClick={() => choose(row)}>
                        <Icon name="star" size={15} filled className="text-warn" />Выбрать
                      </Button>
                    ) : (
                      <Button variant="secondary" small icon="search" onClick={() => {
                        latestAction.current++;
                        player.stop();
                        setComparisonRef(row.ref);
                      }}>Сравнить</Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {!searching && rows.size === (current ? 1 : 0) && (
            <p className="px-4 py-4 text-sm text-muted">Варианты не найдены.</p>
          )}
          {mine.data && !main && Object.keys(prepared).length > 0 && (
            <p className="px-4 pb-3 text-xs text-muted">Выберите основной файл, чтобы сравнить его с другим.</p>
          )}
        </div>

        <FindFileDeck
          desktop={desktop}
          main={main}
          other={other}
          reversed={reversed}
          comparing={Boolean(main && other && pairKey)}
          result={result}
          comparisonError={comparison.error}
          comparisonLoading={comparison.loading}
          onRetryComparison={() => comparison.reload()}
          preview={player.on}
          previewRow={player.on ? rows.get(player.on.ref) : undefined}
          volume={player.volume}
          onVolume={player.change}
          onStop={player.stop}
          onPlayAt={(ref, at) => {
            latestAction.current++;
            const targetRow = rows.get(ref);
            player.play(ref, audioUrl(ref), at, undefined, targetRow?.duration_s);
          }}
          onExcerpt={(ref, part) => {
            latestAction.current++;
            const targetRow = rows.get(ref);
            player.play(ref, audioUrl(ref, part), undefined, part, targetRow?.duration_s);
          }}
          onSeekActive={(at) => {
            latestAction.current++;
            player.seek(at);
          }}
        />

        <footer className="flex shrink-0 justify-end gap-2 border-t border-line px-4 py-2">
          <Button variant="ghost" disabled={saving} onClick={close}>Отмена</Button>
          <Button variant="primary" busy={saving} disabled={!mine.data || !selected || selected === CURRENT || !ready(selected)}
            onClick={() => void commit()}>Готово</Button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

function FileCell({ row }: { row: FileRow }) {
  return row.source === 'upload'
    ? <span className="inline-flex flex-wrap items-center gap-x-1.5"><ServiceBadge service="upload" label="Свой файл" />{fileWords(row, true)}</span>
    : <FileInfo info={row} />;
}

function CandidateAnalysisBadges({ info, peerCensored }: { info: AnalyzedCandidateOut; peerCensored: boolean }) {
  const pill = 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium';
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1">
      {info.recommended && (
        <span className={cx(pill, 'bg-accent/15 text-accent')}>
          <Icon name="sparkle" size={11} />Выбор Хаба
        </span>
      )}
      {info.cluster_size >= 2 && (
        <span className={cx(pill, 'bg-fg/10 text-muted')}>
          Группа {info.cluster} · {info.cluster_size}
        </span>
      )}
      {info.preview_sim != null && (
        <span className={cx(
          pill,
          info.matches_preview ? 'bg-accent/10 text-accent' : info.preview_sim >= 0.72 ? 'bg-warn/15 text-warn' : 'bg-danger/15 text-danger',
        )}>
          {info.matches_preview ? `Каталог ${Math.round(info.preview_sim * 100)}%` : info.preview_sim >= 0.72 ? `Похожа (${Math.round(info.preview_sim * 100)}%)` : `Не та запись (${Math.round(info.preview_sim * 100)}%)`}
        </span>
      )}
      {info.censored_gaps > 0 ? (
        <span className={cx(pill, 'bg-danger/15 text-danger')}>Вырезано: {info.censored_gaps}</span>
      ) : peerCensored && info.cluster_size >= 2 ? (
        <span className={cx(pill, 'bg-accent/10 text-accent')}>Без вырезок</span>
      ) : null}
    </div>
  );
}
