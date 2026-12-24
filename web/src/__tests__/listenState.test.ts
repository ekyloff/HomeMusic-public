import { describe, expect, it } from 'vitest';
import { hasNext, hasPrev } from '../lib/listenQueue';
import { getListenState, markTrackAvailability, playbackRef, rt, setState, sourceOf } from '../lib/listenState';
import type { ListenTrack } from '../lib/listenTrack';

const baseTrack: ListenTrack = {
  ref: 'dz:123',
  title: 'Test Track',
  artist: 'Test Artist',
  duration_s: 180,
};

describe('listenState playbackRef and sourceOf', () => {
  it('prefers lib:<id> for library tracks and keeps raw ref for uploads or catalog tracks', () => {
    expect(playbackRef(baseTrack)).toBe('dz:123');
    expect(playbackRef({ ...baseTrack, library_track_id: 55 })).toBe('lib:55');
    expect(playbackRef({ ...baseTrack, ref: 'up:9', library_track_id: 55 })).toBe('up:9');
    expect(playbackRef({ ...baseTrack, ref: 'file:abc', library_track_id: 55 })).toBe('file:abc');
  });

  it('builds clean network stream URLs and stamps file revision v when track carries a file uid or replacement token', () => {
    const src = sourceOf({ ...baseTrack, library_track_id: 77, verified_audio_ref: 'yt:abc' }, 'liked');
    expect(src.ref).toBe('lib:77');
    expect(src.localFile).toBeNull();
    expect(src.network).toContain('/api/listen/stream?ref=lib%3A77');
    expect(src.network).toContain('audio_ref=yt%3Aabc');
    expect(src.network).not.toContain('heard=1');
    expect(src.network).not.toContain('wave=');
    expect(src.url).toBe(src.network);

    const withFile = sourceOf({
      ...baseTrack,
      library_track_id: 88,
      file: { uid: 'file-uid-88', source: 'ym', codec: 'mp3', bitrate_kbps: 320, sounds_like_kbps: null, loudness_lufs: null, sample_peak: null, music_start_ms: null, music_end_ms: null, bpm: null, musical_key: null },
    }, 'liked');
    expect(withFile.network).toContain('v=file-uid-88');
  });
});

describe('markTrackAvailability and queue stepping helpers', () => {
  it('marks unowned tracks unavailable in queue and unshuffled order and excludes them from hasNext/hasPrev', () => {
    const a: ListenTrack = {
      ...baseTrack,
      ref: 'dz:1',
      title: 'Советская',
      file: { uid: 'u1', source: 'ym', codec: 'mp3', bitrate_kbps: 320, sounds_like_kbps: null, loudness_lufs: null, sample_peak: null, music_start_ms: null, music_end_ms: null, bpm: null, musical_key: null },
    };
    const b: ListenTrack = { ...baseTrack, ref: 'dz:2', library_track_id: 22, title: 'Синяя вечность' };
    const c: ListenTrack = { ...baseTrack, ref: 'dz:3', title: 'Листья' };
    rt.unshuffled = [a, b, c];
    setState({ track: a, queue: [a, b, c], index: 0, manualQueue: [] });

    markTrackAvailability('lib:22', true);
    expect(getListenState().queue[1].unavailable).toBe(true);
    expect(rt.unshuffled?.[1].unavailable).toBe(true);
    expect(hasNext(getListenState())).toBe(true);

    // Owned tracks with a file are never marked unavailable.
    markTrackAvailability('dz:1', true);
    expect(getListenState().queue[0].unavailable).toBeUndefined();

    // If all remaining tracks after index are unavailable, hasNext becomes false.
    markTrackAvailability('dz:3', true);
    expect(hasNext(getListenState())).toBe(false);

    // Restoring availability re-enables stepping.
    markTrackAvailability('dz:3', false);
    expect(hasNext(getListenState())).toBe(true);
    setState({ index: 2, track: getListenState().queue[2] });
    expect(hasPrev(getListenState())).toBe(true);
    rt.unshuffled = null;
  });
});

it('checks neighbors without copying a long queue on playback ticks', () => {
  const queue = Array.from({ length: 10_000 }, () => baseTrack);
  const state = { ...getListenState(), queue, index: 5000, manualQueue: [] };
  queue.slice = () => { throw new Error('queue copy'); };
  expect(hasPrev(state)).toBe(true);
  expect(hasNext(state)).toBe(true);
  expect(hasPrev({ ...state, index: 0 })).toBe(false);
  expect(hasNext({ ...state, index: queue.length - 1 })).toBe(false);
});
