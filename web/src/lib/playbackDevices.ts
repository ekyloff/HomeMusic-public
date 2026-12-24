import { useSyncExternalStore } from 'react';
import { request } from '../api/client';
import { hubEvents } from './events';
import {
  finishOutgoingPlayback, getListenState, listenAudio, next, prev, seek, setVolume,
  snapshotForTransfer, startTransferredPlayback, stopListening, subscribeListening, toggle,
} from './listen';
import { pause, resume } from './listenControls';
import { refreshManualQueue } from './manualQueue';
import { newEventId } from './plays';
import { toast, toastError } from './ui';
import { restorePlayerWave } from './wave';
import { onHubBack } from './reach';
import { isDocumentHidden } from './visibility';
import type { Answer, RemoteAction, RemotePlaybackState, Schemas } from '../api/types';

export type OnlineDevice = Omit<Schemas['Presence-Output'], 'playback'> & {
  playback?: RemotePlaybackState | null;
};

type Transfer = Schemas['TransferOut'];

type Arrival = Transfer & { snapshot: NonNullable<Transfer['snapshot']>; receivedAt: number };

const base = '/api/playback/devices';
const agent = typeof navigator !== 'undefined' ? navigator.userAgent : '';
const mobile = /Android|iPhone|iPad|Mobile/.test(agent) || (/Macintosh/.test(agent) && (typeof navigator !== 'undefined' ? navigator.maxTouchPoints > 1 : false));
const platform = /iPhone/.test(agent) ? 'iPhone' : /iPad/.test(agent) || (mobile && /Macintosh/.test(agent)) ? 'iPad'
  : /Android/.test(agent) ? 'Android' : /Windows/.test(agent) ? 'Windows' : /Macintosh/.test(agent) ? 'Mac' : 'Linux';
const browser = /Edg/.test(agent) ? 'Edge' : /Firefox|FxiOS/.test(agent) ? 'Firefox' : /Chrome|CriOS/.test(agent) ? 'Chrome'
  : /Safari/.test(agent) ? 'Safari' : 'Браузер';
const device = { id: newEventId(), mobile, name: `${browser} · ${platform}` };

export function localDeviceId(): string {
  return device.id;
}

export function localDeviceName(): string {
  return device.name;
}

const initial = {
  devices: [] as OnlineDevice[],
  incoming: null as Arrival | null,
  sending: false,
  receiving: false,
  connected: false,
  /** Device ID currently remote-controlled via Connect (without moving audio here). */
  remoteTarget: null as string | null,
};
let data = initial;
const subscribers = new Set<() => void>();
let session: ReturnType<typeof connect> | null = null;

function update(patch: Partial<typeof initial>) {
  data = { ...data, ...patch };
  subscribers.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  subscribers.add(fn);
  return () => { subscribers.delete(fn); };
}

export function usePlaybackDevices() {
  return useSyncExternalStore(subscribe, () => data);
}

export function watchPlaybackDevices() {
  const current = connect();
  session = current;
  return () => {
    session = null;
    current.close();
    update(initial);
  };
}

export function transferPlayback(target: string) {
  return session?.send(target);
}

export function answerPlaybackTransfer(accept: boolean) {
  session?.answer(accept);
}

export function selectRemoteDevice(targetId: string | null) {
  if (targetId && !data.devices.some((d) => d.id === targetId)) {
    update({ remoteTarget: null });
    return;
  }
  update({ remoteTarget: targetId });
}

export async function sendRemoteCommand(action: RemoteAction, value?: number, explicitTarget?: string) {
  const target = explicitTarget ?? data.remoteTarget;
  if (!target) return;
  try {
    await request<void>('POST', `${base}/command`, {
      json: { source: device.id, target, action, value: value ?? null },
    });
  } catch (e) {
    toastError(e);
  }
}

function buildLocalPlaybackState(): RemotePlaybackState {
  const s = getListenState();
  return {
    playing: s.phase === 'playing',
    title: s.track?.title ?? null,
    artist: s.track?.artist ?? null,
    cover_url: s.track?.cover_small_url ?? s.track?.cover_url ?? null,
    ref: s.track?.ref ?? null,
    position_s: Math.max(0, Number.isFinite(s.position) ? s.position : 0),
    duration_s: Math.max(0, Number.isFinite(s.duration) ? s.duration : 0),
    volume: s.volume,
    updated_at_ms: Date.now(),
  };
}

function connect() {
  const controller = new AbortController();
  const { signal } = controller;
  let refreshing = false;
  let refreshAgain = false;
  let outgoing: { id: string; isCurrent: () => boolean; sent: boolean; until: number } | null = null;
  let receiving: { id: string; cancel: () => void } | null = null;
  let answered: string | null = null;
  let lastStatePush = 0;
  let lastStateSig = '';
  let statePushTimer: number | undefined;

  const answer = (id: string, status: 'completed' | 'cancelled') =>
    request<void>('POST', `${base}/transfers/${id}`, { signal, json: { device: device.id, status } });

  const releaseOutgoing = () => {
    const offer = outgoing;
    if (!offer) return;
    outgoing = null;
    update({ sending: false });
    if (offer.sent) void answer(offer.id, 'cancelled').catch((e) => console.debug('playback offer cancel failed', e));
  };

  function pushLocalState(force = false) {
    if (signal.aborted || !data.devices.length) return;
    const pb = buildLocalPlaybackState();
    const sig = `${pb.playing}|${pb.ref ?? ''}|${Math.round(pb.volume * 20)}`;
    const now = performance.now();
    const elapsed = now - lastStatePush;
    const minInterval = isDocumentHidden() ? 60_000 : 3500;
    if (!force && sig === lastStateSig && elapsed < minInterval) return;
    if (!force && elapsed < 600) {
      if (statePushTimer === undefined) {
        statePushTimer = window.setTimeout(() => {
          statePushTimer = undefined;
          pushLocalState(true);
        }, 650);
      }
      return;
    }
    lastStatePush = now;
    lastStateSig = sig;
    void request<void>('POST', `${base}/state`, {
      signal,
      json: { device: device.id, playback: pb },
    }).catch(() => { /* best effort */ });
  }

  async function refresh() {
    if (signal.aborted) return;
    if (refreshing) { refreshAgain = true; return; }
    refreshing = true;
    try {
      const result = await request<Answer<'/api/playback/devices/presence', 'post'>>('POST', `${base}/presence`, {
        signal,
        json: { ...device, playback: buildLocalPlaybackState() },
      });
      if (signal.aborted) return;
      const sent = result.transfers.find((row) => row.id === outgoing?.id);
      if (outgoing && (sent?.status === 'completed' || sent?.status === 'cancelled' || performance.now() >= outgoing.until)) {
        const transfer = outgoing;
        outgoing = null;
        if (sent?.status === 'completed' && transfer.isCurrent()) {
          finishOutgoingPlayback();
          toast('Воспроизведение передано', 'success');
        } else {
          toast('Передача не состоялась. Плеер остался здесь', 'info');
        }
      }
      const incoming = result.transfers.find((row) => row.incoming && row.status === 'offered' && row.id !== answered);
      if (receiving) {
        const own = result.transfers.find((row) => row.id === receiving?.id);
        if (!own || own.status === 'cancelled') receiving.cancel();
      }
      const nextDevices = result.devices as OnlineDevice[];
      const remoteStillOnline = data.remoteTarget && nextDevices.some((d) => d.id === data.remoteTarget);
      update({
        devices: nextDevices,
        sending: !!outgoing,
        connected: true,
        remoteTarget: remoteStillOnline ? data.remoteTarget : null,
        incoming: incoming?.snapshot ? { ...incoming, snapshot: incoming.snapshot, receivedAt: performance.now() } : null,
      });
    } catch {
      if (!signal.aborted) update({ connected: false });
    } finally {
      refreshing = false;
      if (refreshAgain) {
        refreshAgain = false;
        void refresh();
      }
    }
  }

  const offEvents = hubEvents.on('playback_devices', () => void refresh());
  const offReconnect = hubEvents.on('reconnect', () => void refresh());

  // Live state updates from other devices
  const offState = hubEvents.on('playback_state', ({ device: senderId, playback }) => {
    if (senderId === device.id) return;
    const idx = data.devices.findIndex((d) => d.id === senderId);
    if (idx < 0) return;
    const nextDevices = [...data.devices];
    nextDevices[idx] = { ...nextDevices[idx], playback };
    update({ devices: nextDevices });
  });

  // Incoming Connect remote-control commands targeted at THIS device
  const offCommand = hubEvents.on('playback_command', ({ source, target, action, value }) => {
    if (target !== device.id) return;
    switch (action) {
      case 'toggle':
        toggle();
        break;
      case 'play':
        resume();
        break;
      case 'pause':
        pause();
        break;
      case 'next':
        next('remote-next');
        break;
      case 'prev':
        prev();
        break;
      case 'seek':
        if (typeof value === 'number' && Number.isFinite(value)) seek(value);
        break;
      case 'volume':
        if (typeof value === 'number' && Number.isFinite(value)) setVolume(value);
        break;
      case 'transfer_here':
        void apiSendTransfer(source);
        break;
    }
    pushLocalState(true);
  });

  const offListen = subscribeListening(() => {
    if (outgoing && !outgoing.isCurrent()) releaseOutgoing();
    pushLocalState(false);
  });
  const wake = () => { if (!document.hidden) void refresh(); };
  document.addEventListener('visibilitychange', wake);
  const offBack = onHubBack(wake);
  let hiddenPresenceTick = 0;
  const heartbeat = window.setInterval(() => {
    if (isDocumentHidden() && !outgoing && !receiving) {
      if (getListenState().phase !== 'playing') return;
      hiddenPresenceTick = (hiddenPresenceTick + 1) % 3;
      if (hiddenPresenceTick !== 0) return;
    } else {
      hiddenPresenceTick = 0;
    }
    void refresh();
  }, 12000);
  void refresh();

  async function apiSendTransfer(target: string) {
    if (outgoing) return;
    const current = snapshotForTransfer();
    if (!current) {
      toast('Дождитесь начала воспроизведения', 'info');
      return;
    }
    const offer = { id: newEventId(), isCurrent: current.isCurrent, sent: false, until: performance.now() + 90000 };
    outgoing = offer;
    update({ sending: true });
    try {
      await request<void>('POST', `${base}/transfers`, {
        signal, json: { id: offer.id, source: device.id, target, snapshot: current.snapshot },
      });
      offer.sent = true;
      if (outgoing !== offer) {
        await answer(offer.id, 'cancelled').catch((e) => console.debug('playback offer cancel failed', e));
        return;
      }
      toast('Подтвердите передачу на другом устройстве', 'info');
    } catch (e) {
      if (outgoing === offer) releaseOutgoing();
      if (!signal.aborted) toastError(e);
    }
  }

  return {
    send: apiSendTransfer,

    answer(accept: boolean) {
      const incoming = data.incoming;
      if (receiving) {
        if (!accept) receiving.cancel();
        return;
      }
      if (!incoming) return;
      const { id, snapshot, receivedAt } = incoming;
      answered = id;
      update({ incoming: null });
      if (!accept) {
        void answer(id, 'cancelled').catch((e) => console.debug('playback offer reject failed', e));
        return;
      }

      const remaining = incoming.expiresIn * 1000 - (performance.now() - receivedAt);
      if (remaining <= 0) { toast('Передача больше недоступна', 'info'); return; }
      const track = snapshot.queue[snapshot.index];
      const position = () => snapshot.position + (snapshot.autoplay ? incoming.age + (performance.now() - receivedAt) / 1000 : 0);
      // Run within the receiving device's tap to keep Safari's media activation.
      startTransferredPlayback(snapshot, position);
      restorePlayerWave();
      void refreshManualQueue();
      const audio = listenAudio()!;
      let settling = false;
      const finish = async (success: boolean) => {
        if (settling || receiving?.id !== id) return;
        settling = true;
        audio.removeEventListener('seeked', check);
        audio.removeEventListener('canplay', check);
        audio.removeEventListener('playing', check);
        off();
        window.clearTimeout(timeout);
        try {
          if (!signal.aborted) await answer(id, success ? 'completed' : 'cancelled');
        } catch {
          success = false;
        } finally {
          receiving = null;
          if (!signal.aborted) {
            if (!success && getListenState().track === track) stopListening();
            update({ receiving: false });
            toast(success ? 'Воспроизведение передано' : 'Не удалось принять воспроизведение', success ? 'success' : 'info');
          }
        }
      };
      const check = () => {
        const state = getListenState();
        if (state.track !== track || state.phase === 'error' || (snapshot.autoplay && state.phase === 'paused')) {
          void finish(false);
          return;
        }
        if (audio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !audio.seeking
          && (!snapshot.autoplay || (state.phase === 'playing' && !audio.paused))) void finish(true);
      };
      const off = subscribeListening(check);
      const timeout = window.setTimeout(() => void finish(false), remaining);
      audio.addEventListener('seeked', check);
      audio.addEventListener('canplay', check);
      audio.addEventListener('playing', check);
      receiving = { id, cancel: () => void finish(false) };
      update({ receiving: true });
      check();
    },

    close() {
      controller.abort();
      receiving?.cancel();
      window.clearTimeout(statePushTimer);
      offEvents();
      offReconnect();
      offState();
      offCommand();
      offListen();
      window.clearInterval(heartbeat);
      document.removeEventListener('visibilitychange', wake);
      offBack();
    },
  };
}
