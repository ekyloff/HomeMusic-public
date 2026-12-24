import { describe, expect, it } from 'vitest';
import type { CatalogArtist, ListenOut } from '../api/types';
import {
  barsToSeconds,
  camelotDistance,
  effectiveBpmGap,
  mixEnvelopeGains,
  resolveActiveMixTransition,
  resolveAutoPreset,
  sortTracksHarmonically,
  syncPlaylistMixState,
  toCamelot,
} from '../lib/playlistMix';
import {
  artistIdentityKey,
  dedupeOnboardingArtists,
  findPickedArtistRef,
  isPlaceholderArtistName,
} from '../lib/onboardingArtists';

const makeCatalogArtist = (ref: string, name: string): CatalogArtist => ({
  ref,
  source: 'dz',
  id: ref.split(':')[1] ?? ref,
  name,
  hub_artist_id: null,
  picture_url: null,
  picture_small_url: null,
  nb_albums: null,
  nb_fans: null,
  monthly_listeners: null,
  banner_url: null,
});

describe('Playlist Mix Camelot wheel, bar durations, envelopes, and harmonic sort', () => {
  it('maps 24 sharp/flat keys to Camelot codes and computes wheel distance', () => {
    expect(toCamelot('Am')).toBe('8A');
    expect(toCamelot('C')).toBe('8B');
    expect(toCamelot('F#m')).toBe('11A');
    expect(toCamelot('Eb')).toBe('5B');
    expect(toCamelot('G#m')).toBe('1A');
    expect(toCamelot('C#m')).toBe('12A');
    expect(toCamelot('10A')).toBe('10A');
    expect(toCamelot('')).toBeNull();

    expect(camelotDistance('Am', 'Am')).toBe(0);
    expect(camelotDistance('Am', 'C')).toBe(1);
    expect(camelotDistance('Am', 'Em')).toBe(1);
    expect(camelotDistance('G#m', 'C#m')).toBe(1); // 1A <-> 12A wraparound
    expect(camelotDistance('Am', 'F#m')).toBe(3);
  });

  it('computes bar-synced durations and half/double-time BPM compatibility', () => {
    expect(barsToSeconds(120, 4)).toBe(8);
    expect(barsToSeconds(120, 2)).toBe(4);
    expect(barsToSeconds(120, 8)).toBe(16);
    expect(barsToSeconds(128, 4)).toBe(7.5);
    expect(effectiveBpmGap(70, 140)).toBe(0);
    expect(resolveAutoPreset(124, 'Am', 126, 'Em')).toBe('beat');
    expect(resolveAutoPreset(90, 'Am', 128, 'F#m')).toBe('fade');
  });

  it('produces valid boundary gains across all 4 transition envelope presets', () => {
    for (const preset of ['auto', 'fade', 'rise', 'beat'] as const) {
      const start = mixEnvelopeGains(0, preset);
      const mid = mixEnvelopeGains(0.5, preset);
      const end = mixEnvelopeGains(1, preset);
      expect(start.out).toBeCloseTo(1, 5);
      expect(start.in).toBeCloseTo(0, 5);
      expect(mid.out).toBeGreaterThan(0.15);
      expect(mid.in).toBeGreaterThan(0.3);
      expect(end.out).toBeCloseTo(0, 4);
      expect(end.in).toBeCloseTo(1, 5);
    }
  });

  it('sorts playlist tracks harmonically by BPM and Camelot wheel and keeps unanalyzed tracks at the end', () => {
    const tracks = [
      { id: 'untagged', file: null },
      { id: 'fast-far', file: { bpm: 138, musical_key: 'F#m' } }, // 11A
      { id: 'start', file: { bpm: 120, musical_key: 'Am' } }, // 8A
      { id: 'neighbor', file: { bpm: 122, musical_key: 'Em' } }, // 9A
    ];
    const sorted = sortTracksHarmonically(tracks);
    expect(sorted.map((t) => t.id)).toEqual(['start', 'neighbor', 'fast-far', 'untagged']);
  });

  it('resolves active playlist mix transition config from synced playlist state', () => {
    syncPlaylistMixState('playlist:42', true, {
      '101': { preset: 'rise', bars: 8 },
    });
    const plan = resolveActiveMixTransition(
      'playlist:42:filtered',
      false,
      {
        ref: 'lib:101',
        library_track_id: 101,
        title: 'A',
        artist: 'X',
        file: {
          source: 'upload', codec: 'mp3', bitrate_kbps: 320, sounds_like_kbps: null, uid: 'u1',
          loudness_lufs: null, sample_peak: null, music_start_ms: null, music_end_ms: null,
          bpm: 120, musical_key: 'Am',
        },
      },
      null,
      {
        ref: 'lib:102',
        library_track_id: 102,
        title: 'B',
        artist: 'Y',
        file: {
          source: 'upload', codec: 'mp3', bitrate_kbps: 320, sounds_like_kbps: null, uid: 'u2',
          loudness_lufs: null, sample_peak: null, music_start_ms: null, music_end_ms: null,
          bpm: 122, musical_key: 'Em',
        },
      },
      null as ListenOut | null,
    );
    expect(plan).toEqual({ durationSec: 16, preset: 'rise', bars: 8 });
  });
});

describe('Onboarding («Кого вы слушаете?») deduplication & cross-catalog selection', () => {
  it('matches already-picked artists across library and external catalog refs and normalizes «ё»', () => {
    const picked = new Map<string, string>([
      ['artist:17', 'Алёна Швец'],
      ['artist:25', 'Пошлая Молли'],
    ]);
    expect(artistIdentityKey('  Алена   Швец ')).toBe('алена швец');
    expect(findPickedArtistRef(picked, { ref: 'dz:9999', name: 'Алена Швец' })).toBe('artist:17');
    expect(findPickedArtistRef(picked, { ref: 'ym:555', name: 'ПОШЛАЯ МОЛЛИ' })).toBe('artist:25');
    expect(findPickedArtistRef(picked, { ref: 'dz:111', name: 'ЛСП' })).toBeUndefined();
  });

  it('filters out placeholder pseudo-artists and deduplicates across all rows and server suggestions', () => {
    expect(isPlaceholderArtistName('и ещё 1 исполнитель')).toBe(true);
    expect(isPlaceholderArtistName('еще 2 исполнителя')).toBe(true);
    expect(isPlaceholderArtistName('Various Artists')).toBe(true);
    expect(isPlaceholderArtistName('НЕБОТОШНИТ')).toBe(false);

    const alike = [
      {
        ref: 'artist:1',
        name: 'Три дня дождя',
        artists: [
          makeCatalogArtist('dz:10', 'ЛСП'),
          makeCatalogArtist('dz:11', 'и ещё 1 исполнитель'),
          makeCatalogArtist('dz:12', 'Пошлая Молли'),
        ],
      },
      {
        ref: 'artist:2',
        name: 'Мукка',
        artists: [
          makeCatalogArtist('ym:777', 'Пошлая Молли'), // duplicate across rows under different ref
          makeCatalogArtist('dz:13', 'НЕБОТОШНИТ'),
        ],
      },
    ];
    const suggestions = [
      makeCatalogArtist('artist:99', 'ЛСП'), // already shown in row 1
      makeCatalogArtist('artist:88', 'и ещё 1 исполнитель'), // garbage placeholder
      makeCatalogArtist('artist:50', 'MORGENSHTERN'),
    ];

    const result = dedupeOnboardingArtists(alike, suggestions);
    expect(result.rows.map((r) => r.artists.map((a) => a.name))).toEqual([
      ['ЛСП', 'Пошлая Молли'],
      ['НЕБОТОШНИТ'],
    ]);
    expect(result.suggestions.map((a) => a.name)).toEqual(['MORGENSHTERN']);
  });
});
