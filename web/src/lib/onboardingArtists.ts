import type { CatalogArtist } from '../api/types';

export interface OnboardingAlikeRow {
  ref: string;
  name: string;
  artists?: CatalogArtist[];
}

const PLACEHOLDER_ARTIST_RE =
  /^(?:(?:и\s+)?ещ[её]\s+\d+\s+исполнител\S*|various\s+artists?|unknown\s+artist|неизвестный\s+исполнитель)$/i;

export function artistIdentityKey(name: string): string {
  return name.trim().toLocaleLowerCase('ru').replace(/ё/g, 'е').replace(/\s+/g, ' ');
}

export function isPlaceholderArtistName(name: string): boolean {
  const cleaned = name.trim();
  return !cleaned || PLACEHOLDER_ARTIST_RE.test(cleaned);
}

export function findPickedArtistRef(
  picked: ReadonlyMap<string, string>,
  artist: { ref: string; name: string },
): string | undefined {
  if (picked.has(artist.ref)) return artist.ref;
  const target = artistIdentityKey(artist.name);
  if (!target) return undefined;
  for (const [ref, name] of picked) {
    if (artistIdentityKey(name) === target) return ref;
  }
  return undefined;
}

export function dedupeOnboardingArtists(
  alikeRows: readonly OnboardingAlikeRow[],
  suggestions: readonly CatalogArtist[],
  maxRows = 3,
): { rows: Array<{ ref: string; name: string; artists: CatalogArtist[] }>; suggestions: CatalogArtist[] } {
  const seenKeys = new Set<string>();
  const seenRefs = new Set<string>();
  const rows: Array<{ ref: string; name: string; artists: CatalogArtist[] }> = [];

  for (const r of alikeRows) {
    if (!r.artists?.length || rows.length >= maxRows) continue;
    const ownerKey = artistIdentityKey(r.name);
    const filtered: CatalogArtist[] = [];
    for (const a of r.artists) {
      if (isPlaceholderArtistName(a.name)) continue;
      const key = artistIdentityKey(a.name);
      if (!key || key === ownerKey || a.ref === r.ref || seenKeys.has(key) || seenRefs.has(a.ref)) continue;
      seenKeys.add(key);
      seenRefs.add(a.ref);
      filtered.push(a);
    }
    if (filtered.length > 0) {
      rows.push({ ref: r.ref, name: r.name, artists: filtered });
    }
  }

  const cleanSuggestions: CatalogArtist[] = [];
  for (const a of suggestions) {
    if (isPlaceholderArtistName(a.name)) continue;
    const key = artistIdentityKey(a.name);
    if (!key || seenKeys.has(key) || seenRefs.has(a.ref)) continue;
    seenKeys.add(key);
    seenRefs.add(a.ref);
    cleanSuggestions.push(a);
  }

  return { rows, suggestions: cleanSuggestions };
}
