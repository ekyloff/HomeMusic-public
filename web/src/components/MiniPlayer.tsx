import { NoticeLine } from './Notices';
import { PlayingArtists, PlayingMarks, PlayingTitle } from './NowPlaying';
import { menuPressProps } from './ContextMenu';
import { menuTrackOf } from './TrackMenu';
import { openTrackMenu } from '../lib/trackMenu';
import { PlayLine } from './FileInfo';
import { useLayoutEffect, useRef, type Touch, type TouchEvent } from 'react';
import { useLasting } from '../lib/hooks';
import { next, prev, hasNext, toggle, useListen } from '../lib/listen';
import { isUpload } from '../lib/listenTrack';
import { Link, navigate } from '../lib/router';
import { Icon } from './Icon';
import { LikeButton } from './LikeButton';
import { ConnectStatusBar } from './PlaybackDevices';
import { tracksWord } from '../lib/format';
import { Cover, cx, iconButtonClass } from './ui';

export function MiniPlayer() {
  const track = useListen((s) => s.track);
  const pending = useListen((s) => s.pending);
  const manualCount = useListen((s) => s.manualQueue.length);
  const phase = useListen((s) => s.phase);
  const info = useListen((s) => s.info);
  const local = useListen((s) => s.local);
  const error = useListen((s) => s.error);
  const onWave = useListen((s) => s.context.startsWith('wave:'));
  const start = useRef<Touch | null>(null);
  const canNext = useListen((s) => hasNext(s) || (s.repeat === 'all' && !s.context.startsWith('wave:')));
  const box = useRef<HTMLDivElement>(null);
  const shown = !!track || manualCount > 0;

  useLayoutEffect(() => {
    const el = box.current;
    const root = document.documentElement;
    if (!shown || !el) return;
    // told by the observer (it reports right after layout, before the frame is painted): reading the height here
    // would lay out the whole page at once, a list of thousands of rows included
    let last = -1;
    const ro = new ResizeObserver(([entry]) => {
      const h = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? el.offsetHeight);
      if (h === last) return;
      last = h;
      root.style.setProperty('--player-h', `${h}px`);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--player-h');
    };
  }, [shown]);

  const shownWaiting = useLasting(phase === 'resolving' || phase === 'loading'); // a wait one notices
  const bar = 'fixed inset-x-0 bottom-[calc(var(--tabbar-h)+env(safe-area-inset-bottom))] z-40 mx-auto max-w-(--app-w) px-2 pb-1';
  if (!track) return manualCount > 0 ? (
    <div ref={box} className={bar}>
      <Link to="/player" overlay className="flex min-h-12 items-center gap-3 rounded-xl bg-raised px-3 ">
        <Icon name="queue" size={20} />
        <span>Ручная очередь · {tracksWord(manualCount)}</span>
      </Link>
    </div>
  ) : null;

  const waiting = phase === 'resolving' || phase === 'loading';
  const playing = phase === 'playing' || waiting;
  const head = (
    <>
      <Cover src={track.cover_small_url || track.cover_url} size={40} alt="" />
      <div className="min-w-0 flex-1">
        {/* the whole bar is a link already: the name and the artists are not */}
        <PlayingTitle track={track} info={info} link={false} className="block truncate text-[15px] font-medium leading-tight" />
        {phase === 'error' ? (
          // a narrow bar has two lines: what went wrong takes the artists' while it is so
          <PlayLine phase={phase} info={info} error={error} className="block truncate text-[13px] leading-tight" />
        ) : (
          <NoticeLine place="mini" className="text-[13px] leading-tight">
            {pending ? (
              <span className="block truncate text-accent" role="status" title={`Загрузка: «${pending.track.title}»`}>
                <span className="hm-spin mr-1.5 inline-block h-2.5 w-2.5 rounded-full border-[1.5px] border-accent/30 border-t-accent align-[-0.1em]" />
                Загрузка: «{pending.track.title}»…
              </span>
            ) : (
              <div className="flex items-center gap-1.5 text-muted">
                {shownWaiting && <PlayLine phase={phase} info={info} local={local} className="shrink-0" />}
                <PlayingMarks track={track} onWave={onWave} />
                <span className="truncate"><PlayingArtists track={track} link={false} /></span>
              </div>
            )}
          </NoticeLine>
        )}
      </div>
    </>
  );

  const swipe = {
    onTouchStart(e: TouchEvent) {
      start.current = e.touches.length === 1 ? e.touches[0] : null;
    },
    onTouchCancel() { start.current = null; },
    onTouchEnd(e: TouchEvent) {
      const first = start.current;
      start.current = null;
      if (!first || !e.changedTouches.length) return;
      const dx = e.changedTouches[0].clientX - first.clientX;
      const dy = e.changedTouches[0].clientY - first.clientY;
      if (dy < -48 && -dy > Math.abs(dx) * 1.5) navigate('/player', { overlay: true });
      else if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        if (dx > 0) prev();
        else if (canNext) next();
      }
    },
  };

  return (
    <div ref={box} className={bar} role="region" aria-label="Прослушивание">
      <div {...swipe} {...(isUpload(track) ? {} : menuPressProps((at) => openTrackMenu({ track: menuTrackOf(track, info), inPlayer: true, at })))} className="touch-none anim-up relative overflow-hidden rounded-xl bg-raised  select-none [-webkit-touch-callout:none]">
        <ConnectStatusBar compact />
        <div className="flex items-center gap-1 py-1.5 pl-2 pr-1">
          <Link to="/player" overlay className="flex min-w-0 flex-1 items-center gap-3" title="Открыть плеер">
            {head}
          </Link>
          {!isUpload(track) && (
            <LikeButton
              trackId={info?.track_id ?? track.library_track_id}
              songId={info?.nd_song_id ?? track.nd_song_id}
              refId={track.ref}
              title={track.title}
              data={{ ...track }}
              size={20}
            />
          )}
          <button
            type="button"
            onClick={toggle}
            aria-label={phase === 'error' ? 'Повторить' : playing ? 'Пауза' : 'Слушать'}
            className={iconButtonClass()}
          >
            {phase === 'error' ? (
              <Icon name="refresh" size={24} stroke={2.4} />
            ) : playing ? (
              <Icon name="pause" size={24} stroke={3} />
            ) : (
              <Icon name="play" size={24} filled />
            )}
          </button>
          <button
            type="button"
            className={iconButtonClass(cx(pending?.dir === 'next' ? '!text-accent' : 'text-fg'))}
            aria-label="Следующий трек"
            disabled={!canNext}
            onClick={() => next()}
          >
            <Icon name="next" size={21} filled />
          </button>
        </div>
        {/* how far the track is: a line along the bottom (it is sought through in the full player) */}
        <div aria-hidden="true" className="absolute inset-x-2 bottom-0 h-0.5 overflow-hidden rounded-full bg-fg/15">
          <MiniProgress />
        </div>
      </div>
    </div>
  );
}

/** Keeps the end of the page above the player. */
export function PlayerSpacer() {
  const shown = useListen((s) => !!s.track || s.manualQueue.length > 0);
  return shown ? <div aria-hidden="true" style={{ height: 'var(--player-h, 0px)' }} /> : null;
}

function MiniProgress() {
  const ratio = useListen((s) => s.duration ? Math.min(1, s.position / s.duration) : 0);
  return <div className="h-full origin-left bg-accent" style={{ transform: `scaleX(${ratio})` }} />;
}
