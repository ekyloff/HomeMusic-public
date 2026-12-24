import { api, errorMessage } from '../api/client';
import { hubEvents } from './events';
import { initHeard } from './heard';
import {
  because,
  getListenState,
  listenBusy,
  manualPlayable,
  onDevice,
  rt,
  setState,
  type ManualClaim,
} from './listenState';
import type { ListenTrack } from './listenTrack';
import {
  onManualQueueChange,
  pendingManualQueue,
  refreshManualQueue,
  removeManualQueue,
  type ManualQueueEntry,
} from './manualQueue';
import { initOffline } from './offline';
import { flushOutbox, waits } from './outbox';
import { newEventId, newLaunch } from './plays';
import { hubReachable, onHubReach } from './reach';
import { toast } from './ui';

const QUEUE_MIGRATION_KEY = 'hm-manual-queue-migration:';

export function cancelManualOpening() {
  rt.manualTransition++;
  const wasOpening = rt.manualOpening || rt.manualOpeningKey !== null;
  rt.manualOpening = false;
  rt.manualOpeningKey = null;
  if (wasOpening && !rt.pendingPlayback && getListenState().pending) {
    setState({ pending: null });
  }
}

export function releaseUnplayedClaim(claim?: ManualClaim) {
  if (claim?.server && !claim.started) {
    void api.releaseManual(claim.server.id, claim.server.token)
      .then(refreshManualQueue, (e) => console.debug('manual queue release failed', e));
  }
}

export function releaseManualPlayback() {
  const claim = rt.activeManual;
  rt.activeManual = undefined;
  if (claim && !claim.started) {
    renderManualQueue();
    releaseUnplayedClaim(claim);
  }
}

export function renderManualQueue() {
  const entries = pendingManualQueue();
  setState({
    manualQueue: entries.filter(
      (entry) =>
        entry.key !== rt.activeManual?.key &&
        entry.key !== rt.pendingPlayback?.claim?.key &&
        (entry.id == null || !rt.queueConfirmations.has(entry.id)),
    ),
  });
  if (listenBusy()) rt.prefetchNext();
}
onManualQueueChange(renderManualQueue);

export function flushQueueConfirmations() {
  if (!hubReachable()) return;
  const account = rt.sessionAccount;
  for (const [id, token] of rt.queueConfirmations) {
    void api.confirmManual(id, token).then(
      () => {
        if (account === rt.sessionAccount) {
          void refreshManualQueue().then(() => {
            if (account === rt.sessionAccount && !pendingManualQueue().some((entry) => entry.id === id)) {
              rt.queueConfirmations.delete(id);
            }
          });
        }
      },
      (e) => console.debug('manual queue confirm failed', e),
    );
  }
}

export function confirmManualPlayback() {
  if (!rt.activeManual || rt.activeManual.started) return;
  rt.activeManual.started = true;
  const { key, server } = rt.activeManual;
  if (server) rt.queueConfirmations.set(server.id, server.token);
  else void removeManualQueue([key]);
  rt.persistListening(true);
  flushQueueConfirmations();
}

async function appendManualTracks(tracks: readonly ListenTrack[], account: number, requestId: string) {
  let count = 0;
  for (let i = 0; i < tracks.length; i += 400) {
    if (account !== rt.sessionAccount) break;
    const { count: added } = await api.appendManualQueue(tracks.slice(i, i + 400), account, `${requestId}:${i}`);
    count += added;
  }
  return count;
}

export function watchManualQueue() {
  const account = rt.sessionAccount;
  if (account === null) return;
  const fetchQueue = () => {
    flushQueueConfirmations();
    if (hubReachable()) void flushOutbox();
    void refreshManualQueue();
  };
  const onVisible = () => { if (document.visibilityState === 'visible') fetchQueue(); };
  const offChanged = hubEvents.on('playback_queue', () => void refreshManualQueue());
  const offReconnect = hubEvents.on('reconnect', fetchQueue);
  const offReach = onHubReach((reachable) => {
    renderManualQueue();
    if (reachable) fetchQueue();
  });
  document.addEventListener('visibilitychange', onVisible);
  const migration = async () => {
    try {
      const key = QUEUE_MIGRATION_KEY + account;
      const old = JSON.parse(localStorage.getItem(key) ?? 'null') as { id: string; tracks: ListenTrack[] } | null;
      if (old) {
        await appendManualTracks(old.tracks, account, old.id);
        if (rt.sessionAccount === account) localStorage.removeItem(key);
      }
    } catch { /* A saved migration can be retried next time the player is opened. */ }
    fetchQueue();
  };
  void migration();
  void Promise.all([initOffline(), initHeard()]).then(() => {
    if (rt.sessionAccount === account) renderManualQueue();
  });
  return () => {
    offChanged();
    offReconnect();
    offReach();
    document.removeEventListener('visibilitychange', onVisible);
  };
}

export function manualQueueKey(track: ListenTrack): string {
  return track.library_track_id && !track.ref.startsWith('file:') ? `lib:${track.library_track_id}` : track.ref;
}

export function queuedRefs(): Set<string> {
  return new Set(getListenState().manualQueue.map((entry) => manualQueueKey(entry.track)));
}

/** Takes these tracks out of what the user queued by hand (the list that plays keeps its own tracks). */
export function unqueue(tracks: readonly ListenTrack[]): Promise<number> {
  const drop = new Set(tracks.map(manualQueueKey));
  return removeManualQueue(getListenState().manualQueue.filter((entry) => drop.has(manualQueueKey(entry.track))).map((entry) => entry.key));
}

export async function moveManualQueue(key: string, overKey: string) {
  const rows = getListenState().manualQueue.filter((entry) => entry.id != null);
  const from = rows.findIndex((entry) => entry.key === key);
  const to = rows.findIndex((entry) => entry.key === overKey);
  if (from < 0 || to < 0 || from === to) return;
  const id = rows[from].id;
  if (id == null || !hubReachable()) return;
  const before = rows[to + (from < to ? 1 : 0)]?.id ?? null;
  try {
    await api.moveManualQueue(id, before);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    await refreshManualQueue();
  }
}

export function insertManualTrack(track: ListenTrack): [ListenTrack[], number] {
  const s = getListenState();
  const at = s.track ? s.index + 1 : 0;
  return [[...s.queue.slice(0, at), track, ...s.queue.slice(at)], at];
}

export async function openManualQueue(entries: readonly ManualQueueEntry[], auto: boolean, fallback?: () => void) {
  if (rt.manualOpening || rt.sessionAccount === null) return;
  const epoch = ++rt.manualTransition;
  rt.manualOpening = true;
  let started = false;
  try {
    const s = getListenState();
    for (const entry of entries) {
      if (!manualPlayable(entry, s.context)) continue;
      rt.manualOpeningKey = entry.key;
      // Show immediate UI feedback before claiming over the network so slow links still respond at 0ms.
      const requestedAt = performance.now();
      const transitionId = ++rt.transitionSeq;
      rt.transition = {
        id: transitionId,
        ref: entry.track.ref,
        cause: rt.cause ?? (auto ? 'auto-manual' : 'next'),
        requestedAt,
        uiRespondedAt: null,
        audioStartedAt: null,
        mode: 'manual',
      };
      setState({ pending: { track: entry.track, context: 'queue', dir: 'next' } });
      if (rt.transition?.id === transitionId) {
        rt.transition.uiRespondedAt = performance.now();
        rt.lastTransitionMetrics = {
          ref: entry.track.ref,
          cause: rt.transition.cause,
          mode: 'manual',
          uiMs: +(rt.transition.uiRespondedAt - requestedAt).toFixed(2),
          audioMs: null,
        };
      }
      const claim: ManualClaim = { key: entry.key, started: false };
      if (entry.id != null && hubReachable()) {
        const id = entry.id;
        const token = newEventId();
        try {
          const { ok } = await api.claimManual(id, token, AbortSignal.timeout(8_000));
          if (epoch !== rt.manualTransition) {
            if (ok) void api.releaseManual(id, token).catch((e) => console.debug('manual queue release failed', e));
            return;
          }
          if (!ok) continue;
          claim.server = { id, token };
        } catch (e) {
          if (epoch !== rt.manualTransition) return;
          if (!waits(e)) throw e;
          if (!onDevice(entry.track, s.context)) continue;
        }
      }
      const track = { ...entry.track, queued: true };
      const [queue, at] = insertManualTrack(track);
      if (!getListenState().track) {
        rt.listContext = 'queue';
        rt.listPage = '/player';
        rt.listLaunch = newLaunch('queue');
      }
      started = true;
      rt.manualOpening = false;
      rt.manualOpeningKey = null;
      rt.start(queue, at, { auto, claim, dir: 'next' });
      return;
    }
    if (!fallback) toast('Очередь обновилась', 'info');
  } catch (e) {
    if (epoch === rt.manualTransition && !fallback) toast(errorMessage(e), 'error');
  } finally {
    if (!started && epoch === rt.manualTransition) {
      rt.manualOpening = false;
      rt.manualOpeningKey = null;
      if (!rt.pendingPlayback && getListenState().pending) setState({ pending: null });
      void refreshManualQueue();
      fallback?.();
    }
  }
}

export function playManualQueueAt(key: string) {
  const s = getListenState();
  const entry = s.manualQueue.find((row) => row.key === key);
  if (entry) {
    if (!manualPlayable(entry, s.context)) return rt.notOnDevice();
    cancelManualOpening();
    rt.cancelPendingPlayback();
    rt.failedManualEntries.delete(key);
    rt.skippedManualKeys.clear();
    because('manual-queue-tap');
    void openManualQueue([entry], false);
  }
}
