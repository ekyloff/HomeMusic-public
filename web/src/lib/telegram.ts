import { titleWithVersion } from './versionLabels';
import { useSyncExternalStore } from 'react';
import { api, apiSessionSignal, errorMessage } from '../api/client';
import { tracksWord } from './format';
import { attempt, toast } from './ui';

export interface TelegramStatus {
  configured: boolean;
  ready: boolean;
  bot_username?: string | null;
  chat_name?: string | null;
  /** «Отправить в Telegram» sends the track's text with it */
  with_lyrics?: boolean;
  /** Per-user quota (5..100) for tracks attached to a shared playlist or album */
  max_tracks?: number;
}

/** A chat the bot can send to. */
export interface TelegramChat {
  id: number;
  kind: string; // private / group / supergroup / channel
  title: string;
  /** the key of its picture (`/api/telegram/chats/{id}/photo`); none — no picture */
  photo?: string | null;
}

export interface ShareTrack {
  title: string;
  artist?: string | null;
  nd_song_id?: string | null;
  ref?: string | null;
}

interface DeliveryOptions {
  withLyrics?: boolean | null;
  anonymous?: boolean;
  chat?: TelegramChat | null;
}

interface SetupState {
  open: boolean;
  /** the tracks to send once the bot is ready */
  pending: ShareTrack[];
  options: Omit<DeliveryOptions, 'chat'>;
}

let state: SetupState = { open: false, pending: [], options: {} };
const subs = new Set<() => void>();
const set = (next: SetupState) => {
  state = next;
  subs.forEach((f) => f());
};
const subscribe = (cb: () => void) => {
  subs.add(cb);
  return () => void subs.delete(cb);
};

export const useTelegramSetup = (): SetupState => useSyncExternalStore(subscribe, () => state, () => state);
export const openTelegramSetup = (pending: ShareTrack[] = [], options: SetupState['options'] = {}) => set({ open: true, pending, options });
export const closeTelegramSetup = () => set({ open: false, pending: [], options: {} });

let sending = false;

/** Sends the files (the bot is ready): one by one, so a big selection neither times out nor trips Telegram's limits.
 * `chat`: one of the bot's chats; none — the private chat with the user. */
export async function deliverToTelegram(tracks: readonly ShareTrack[], { withLyrics = null, anonymous = false, chat = null }: DeliveryOptions = {}): Promise<void> {
  if (!tracks.length) return;
  const session = apiSessionSignal();
  const to = chat && chat.kind !== 'private' ? `в «${chat.title}»` : 'в Telegram';
  const chatId = chat?.kind === 'private' ? null : chat?.id ?? null;
  if (sending) return void toast('Предыдущая отправка в Telegram ещё идёт', 'info', undefined, true);
  const settings = { with_lyrics: withLyrics, chat: chatId, anonymous };
  const send = (track: ShareTrack) => api.telegramSend({ nd_song_id: track.nd_song_id ?? null, ref: track.ref ?? null, ...settings });
  sending = true;
  try {
    if (tracks.length === 1) {
      toast(`Отправляю ${to}: «${titleWithVersion(tracks[0].title, tracks[0])}»…`, 'info', undefined, true);
      const r = await attempt(() => send(tracks[0]));
      if (r && !session.aborted) toast(`Отправлено ${to}: «${titleWithVersion(r.title, tracks[0], r.version_label ?? undefined)}»${r.lyrics ? ' с текстом' : withLyrics ? ' (текста у трека нет)' : ''}${r.light ? ' — сжатая копия: файл больше 50 МБ' : ''}`, 'success', undefined, true);
      return;
    }
    toast(`Отправляю ${to} ${tracksWord(tracks.length)} — это займёт время…`, 'info', undefined, true);
    let ok = 0;
    let firstError = '';
    for (const t of tracks) {
      if (session.aborted) return;
      try {
        await send(t);
        ok++;
      } catch (e) {
        firstError ||= `«${titleWithVersion(t.title, t)}»: ${errorMessage(e)}`;
      }
    }
    if (session.aborted) return;
    if (ok === tracks.length) toast(`Отправлено ${to}: ${tracksWord(ok)}`, 'success', undefined, true);
    else toast(`Отправлено ${ok} из ${tracks.length}. ${firstError}`, ok ? 'info' : 'error');
  } finally {
    sending = false;
  }
}

/** Sends a Hub playlist to Telegram: cover + buttons (0 tracks), single audio + buttons (1 track),
 * or batched audio media groups (`<= 10` tracks per group, up to the user's `5..100` quota). */
export async function deliverPlaylistToTelegram(
  playlistId: string,
  name: string,
  trackIds: readonly number[],
  { anonymous = false, chat = null }: Omit<DeliveryOptions, 'withLyrics'> = {},
): Promise<void> {
  const session = apiSessionSignal();
  const to = chat && chat.kind !== 'private' ? `в «${chat.title}»` : 'в Telegram';
  const chatId = chat?.kind === 'private' ? null : chat?.id ?? null;
  if (sending) return void toast('Предыдущая отправка в Telegram ещё идёт', 'info', undefined, true);
  sending = true;
  try {
    const suffix = trackIds.length ? ` (${tracksWord(trackIds.length)})` : '';
    toast(`Отправляю ${to}: плейлист «${name}»${suffix}…`, 'info', undefined, true);
    const r = await attempt(() => api.telegramSendPlaylist({
      playlist_id: playlistId,
      track_ids: [...trackIds],
      chat: chatId,
      anonymous,
    }));
    if (r && !session.aborted) {
      const sentNote = r.tracks_sent > 0 ? ` · ${tracksWord(r.tracks_sent)}` : '';
      const lightNote = r.light ? ' (часть сжата до лимита 50 МБ)' : '';
      toast(`Отправлено ${to}: «${r.name}»${sentNote}${lightNote}`, 'success', undefined, true);
    }
  } finally {
    sending = false;
  }
}

/** Sends an album (catalog release or library album) to Telegram with 0..max_tracks selected tracks. */
export async function deliverAlbumToTelegram(
  target: { albumRef?: string | null; ndAlbumId?: string | null },
  name: string,
  trackIds: readonly number[],
  { anonymous = false, chat = null }: Omit<DeliveryOptions, 'withLyrics'> = {},
): Promise<void> {
  const session = apiSessionSignal();
  const to = chat && chat.kind !== 'private' ? `в «${chat.title}»` : 'в Telegram';
  const chatId = chat?.kind === 'private' ? null : chat?.id ?? null;
  if (sending) return void toast('Предыдущая отправка в Telegram ещё идёт', 'info', undefined, true);
  sending = true;
  try {
    const suffix = trackIds.length ? ` (${tracksWord(trackIds.length)})` : '';
    toast(`Отправляю ${to}: альбом «${name}»${suffix}…`, 'info', undefined, true);
    const r = await attempt(() => api.telegramSendAlbum({
      album_ref: target.albumRef ?? null,
      nd_album_id: target.ndAlbumId ?? null,
      track_ids: [...trackIds],
      chat: chatId,
      anonymous,
    }));
    if (r && !session.aborted) {
      const sentNote = r.tracks_sent > 0 ? ` · ${tracksWord(r.tracks_sent)}` : '';
      const lightNote = r.light ? ' (часть сжата до лимита 50 МБ)' : '';
      toast(`Отправлено ${to}: «${r.name}»${sentNote}${lightNote}`, 'success', undefined, true);
    }
  } finally {
    sending = false;
  }
}

