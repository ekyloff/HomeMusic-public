import { readFile } from './deviceFiles';

/** Single owner of live `blob:` URLs for local OPFS audio (`audio`, `heard`, `wave`).
 *
 * Guarantees by invariant that `URL.revokeObjectURL` is NEVER called on the currently playing track's URL:
 * the player pins the active blob ID (`pinAudioBlob`), and any eviction or invalidation of a pinned entry
 * defers revocation until another track is pinned or playback stops. */

export type AudioFolder = 'audio' | 'heard' | 'wave';

const MAX_OPEN_BLOBS = 24;

export const audioBlobId = (folder: AudioFolder, key: string): string => `${folder}:${key}`;

const openUrls = new Map<string, string>(); // blobId -> blob: URL (Map insertion order = LRU)
let pinnedId: string | null = null;
let outgoingPinnedId: string | null = null; // secondary pin while crossfade tail finishes fading out
const pendingRevoke = new Map<string, string[]>(); // pinned blobId -> replaced/evicted URLs waiting for unpin

const isPinnedId = (id: string): boolean => id === pinnedId || id === outgoingPinnedId;

function flushDeferred(id: string) {
  if (isPinnedId(id)) return;
  const deferred = pendingRevoke.get(id);
  if (deferred) {
    pendingRevoke.delete(id);
    for (const url of deferred) URL.revokeObjectURL(url);
  }
}

function revokeLaterOrNow(id: string, url: string) {
  if (isPinnedId(id)) {
    const list = pendingRevoke.get(id);
    if (list) list.push(url);
    else pendingRevoke.set(id, [url]);
    return;
  }
  URL.revokeObjectURL(url);
}

function evictOverflow() {
  if (openUrls.size <= MAX_OPEN_BLOBS) return;
  for (const [id, url] of openUrls) {
    if (openUrls.size <= MAX_OPEN_BLOBS) break;
    if (isPinnedId(id)) continue;
    openUrls.delete(id);
    URL.revokeObjectURL(url);
  }
}

/** Synchronous lookup of an already-opened OPFS audio `blob:` URL. */
export function cachedAudioBlob(folder: AudioFolder, key: string): string | undefined {
  return openUrls.get(audioBlobId(folder, key));
}

/** True while the given OPFS audio blob is pinned by the active player (or fading crossfade tail). */
export function isAudioBlobPinned(folder: AudioFolder, key: string): boolean {
  return isPinnedId(audioBlobId(folder, key));
}

/** Pin the currently playing blob ID so LRU eviction or invalidation cannot revoke it mid-playback. */
export function pinAudioBlob(id: string | null) {
  if (pinnedId === id) return;
  const previous = pinnedId;
  pinnedId = id;
  if (previous) flushDeferred(previous);
  evictOverflow();
}

/** Keep an outgoing crossfading track's blob alive until its fade-out ramp completes. */
export function pinOutgoingAudioBlob(id: string | null) {
  if (outgoingPinnedId === id) return;
  const previous = outgoingPinnedId;
  outgoingPinnedId = id;
  if (previous) flushDeferred(previous);
  evictOverflow();
}

export type OpenAudioBlobResult =
  | { status: 'ok'; id: string; url: string }
  | { status: 'missing' }
  | { status: 'error'; error: unknown };

/** Open an audio file from OPFS as a `blob:` URL (with LRU caching and size check). */
export async function openAudioBlob(
  folder: AudioFolder,
  key: string,
  mimeType?: string,
  expectedSize?: number,
): Promise<OpenAudioBlobResult> {
  const id = audioBlobId(folder, key);
  const existing = openUrls.get(id);
  if (existing) {
    // Refresh LRU order.
    openUrls.delete(id);
    openUrls.set(id, existing);
    return { status: 'ok', id, url: existing };
  }
  let file: File | null;
  try {
    file = await readFile(folder, key);
  } catch (error) {
    return { status: 'error', error };
  }
  if (!file || (expectedSize != null && file.size !== expectedSize)) {
    return { status: 'missing' };
  }
  const url = URL.createObjectURL(file.slice(0, file.size, mimeType || 'audio/mpeg'));
  const raced = openUrls.get(id);
  if (raced) {
    URL.revokeObjectURL(url);
    return { status: 'ok', id, url: raced };
  }
  openUrls.set(id, url);
  evictOverflow();
  return { status: 'ok', id, url };
}

/** Drop a single cached audio `blob:` URL (revocation is deferred if currently pinned). */
export function releaseAudioBlob(folder: AudioFolder, key: string) {
  const id = audioBlobId(folder, key);
  const url = openUrls.get(id);
  if (!url) return;
  openUrls.delete(id);
  revokeLaterOrNow(id, url);
}

/** Clear all cached audio `blob:` URLs (optionally scoped to one OPFS folder). */
export function clearAudioBlobs(folder?: AudioFolder) {
  const prefix = folder ? `${folder}:` : '';
  for (const [id, url] of openUrls.entries()) {
    if (prefix && !id.startsWith(prefix)) continue;
    openUrls.delete(id);
    revokeLaterOrNow(id, url);
  }
}

/** Test-only helper to inspect currently pinned ID and open count. */
export function _audioBlobStats() {
  return { open: openUrls.size, pinnedId, pendingRevokes: pendingRevoke.size };
}
