"""An artist as the pages show them: a catalog's artists under their names here, and the card of an artist's
page — names, records, projects, who looks like the same artist."""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.catalog import release_matches
from app.catalog.artist_page import artist_profile_url
from app.catalog.models import CATALOG_SERVICES
from app.catalog.schemas import ArtistSourceOut
from app.library import artists, looks
from app.library.artists import addresses, holder, key, linked_ids, profiles, reader, suggestions
from app.library.looks import profile_card
from app.library.schemas import ArtistFindOut
from app.models.artists import Artist, ArtistLook, ArtistName, ArtistRef, TrackArtist
from app.models.catalog import CatalogCache
from app.models.plays import PlayEvent
from app.models.tidy import TidyProposal

_PLACEHOLDER_ARTIST_RE = re.compile(
    r"^(?:(?:и\s+)?ещ[её]\s+\d+\s+исполнител\w*|various\s+artists?|unknown\s+artist|неизвестный\s+исполнитель)$",
    re.IGNORECASE,
)


def is_real_artist_name(name: str | None) -> bool:
    cleaned = (name or "").strip()
    return bool(cleaned) and not _PLACEHOLDER_ARTIST_RE.match(cleaned)


async def shown(s: AsyncSession, found_: list[Any], *, exact: bool = False) -> list[Any]:
    """A catalog's artists (each with a `ref` and a `name`) as they are here: under their names, and once each —
    the several records a catalog keeps of one artist are one card, that of the record with the most followers,
    at the artist's one address (`addresses`): the same artist is the same `ref` wherever they are shown."""
    if not found_:
        return found_
    at_ = await addresses(s, [a.ref for a in found_])
    r = await reader(s, [a.name for a in found_], [a.ref for a in found_])

    hits = [r.tied.get(a.ref) if exact else r.artist(a.name, a.ref) for a in found_]
    # only a photo someone chose is shown here, and only an artist with a look has one: both read at once
    looked = {x.artist_id: x for x in await s.scalars(select(ArtistLook).where(
        ArtistLook.artist_id.in_({hit[0] for hit in hits if hit is not None}), ArtistLook.photo_choice.is_not(None)))}
    photos: dict[int, tuple[str, str] | None] = {
        who_.id: await looks.photo(s, who_, looked[who_.id], chosen_only=True)
        for who_ in await s.scalars(select(Artist).where(Artist.id.in_(looked)))}
    out: list[Any] = []
    at: dict[int, int] = {}
    for a, hit in zip(found_, hits, strict=True):
        if hit is None:
            out.append(a)
            continue
        card_ = a.model_copy(update={"name": hit[1], "hub_artist_id": hit[0]})
        if (addr := at_.get(a.ref, a.ref)) != a.ref:
            card_ = card_.model_copy(update={"ref": addr, **({"id": addr.partition(":")[2]} if hasattr(a, "id") else {})})
        if photo_ := photos.get(hit[0]):
            card_ = card_.model_copy(update={"picture_url": photo_[0], "picture_small_url": photo_[1]})
        if hit[0] not in at:
            at[hit[0]] = len(out)
            out.append(card_)
        elif (getattr(a, "nb_fans", None) or 0) > (getattr(out[at[hit[0]]], "nb_fans", None) or 0):
            out[at[hit[0]]] = card_
    return out


async def _catalog(ref: str | None) -> Any | None:
    """The catalog's own card of a record (kept by the catalog's client); None: no such record, or the catalog is away."""

    return await profile_card(ref)


async def _picture(s: AsyncSession, artist: Artist, ref: str | None) -> str | None:
    """A small picture of the artist: the one chosen for them (app/library/looks.py), else the catalog's, else the
    cover of an album of theirs here."""

    chosen = await looks.photo(s, artist, chosen_only=True)
    if chosen:
        return chosen[1]
    a = await _catalog(ref)
    if a is not None and (a.picture_small_url or a.picture_url):
        return a.picture_small_url or a.picture_url
    result = await looks.photo(s, artist)
    return result[1] if result else None


async def _brief(s: AsyncSession, a: Artist) -> dict[str, Any]:
    refs = await profiles(s, a.id)
    cat = await _catalog(refs[0]) if refs else None
    return {"id": a.id, "name": a.name, "ref": refs[0] if refs else None, "nb_fans": getattr(cat, "nb_fans", None),
            "picture_url": await _picture(s, a, refs[0] if refs else None)}


async def card(s: AsyncSession, artist: Artist) -> dict[str, Any]:
    """What an artist's page says of who they are: the name and the spellings, the catalog's records, the other
    projects, and who looks like the same artist."""
    rows = (await s.execute(select(ArtistName).where(ArtistName.artist_id == artist.id).order_by(ArtistName.id))).scalars().all()
    main = key(artist.name)
    names_ = [{"id": r.id, "name": r.name, "source": r.source, "main": r.key == main} for r in sorted(rows, key=lambda r: r.key != main)]
    held_by = None
    if not any(n["main"] for n in names_):  # a namesake of whoever holds the spelling: the name is theirs all the same
        other = await holder(s, artist.name)
        held_by = other.name if other is not None else None
        names_.insert(0, {"id": None, "name": artist.name, "source": "catalog", "main": True})
    projects = list((await s.execute(select(Artist).where(Artist.id.in_(await linked_ids(s, artist.id))).order_by(Artist.name))).scalars())
    also: dict[int, list[str]] = {}
    for artist_id, name in await s.execute(select(ArtistName.artist_id, ArtistName.name)
                                           .where(ArtistName.artist_id.in_([p.id for p in projects])).order_by(ArtistName.id)):
        also.setdefault(artist_id, []).append(name)
    out_projects = [{**await _brief(s, p), "also": [n for n in also.get(p.id, []) if key(n) != key(p.name)]} for p in projects]
    return {
        "id": artist.id, "name": artist.name, "names": names_, "held_by": held_by,
        "profiles": await profiles(s, artist.id), "projects": out_projects,
        "suggestions": [await _brief(s, a) for a in await suggestions(s, artist)],
        "proposed_name": await proposed_name(s, artist.id),
    }


async def proposed_name(s: AsyncSession, artist_id: int) -> dict[str, Any] | None:
    """The name «Наведение порядка» proposes for the artist and nobody has answered yet («PERMSKY KRAY» →
    «ПЕРМСКИЙ КРАЙ»): the page shows it where the names are, to be taken or turned down there."""

    p = (await s.execute(select(TidyProposal).where(
        TidyProposal.kind == "cyrillic", TidyProposal.subject_type == "artist", TidyProposal.subject_id == artist_id,
        TidyProposal.state == "open", TidyProposal.user_id.is_(None)).order_by(TidyProposal.id.desc()).limit(1))).scalar_one_or_none()
    if p is None or not (name := str(p.to_json.get("name") or "")):
        return None
    return {"proposal_id": p.id, "name": name, "why": p.why or "", "by": p.by}


def _album_counts(albums: list[dict], matches: dict) -> tuple[int | None, bool]:
    sizes = []
    for album in albums:
        count = album.get("nb_tracks")
        if count is None and isinstance(album.get("tracks"), list):
            count = len(album["tracks"])
        if count is None:
            group = matches.get(album.get("ref"), [])
            count = next((a.nb_tracks for a in group if a.nb_tracks is not None), None)
        if count is not None:
            sizes.append(count)
    return (sum(sizes) if sizes else None, len(sizes) < len(albums))


async def found(s: AsyncSession, q: str) -> list[ArtistFindOut]:
    """The library's artists a search by spelling finds, each described by the catalog data already saved: its
    records, its tracks here, its discography's size."""
    hits = await artists.find(s, q)
    if not hits:
        return []
    ids = [hit["id"] for hit in hits]
    found = {a.id: a for a in await s.scalars(select(Artist).where(Artist.id.in_(ids)))}
    counts = dict((await s.execute(
        select(TrackArtist.artist_id, func.count(TrackArtist.track_id.distinct()))
        .where(TrackArtist.artist_id.in_(ids)).group_by(TrackArtist.artist_id))).all())
    records = defaultdict(dict)
    for row in await s.scalars(select(ArtistRef).where(ArtistRef.artist_id.in_(ids)).order_by(ArtistRef.tied_at, ArtistRef.ref)):
        records[row.artist_id][row.ref] = row.page_json or {}
    keys = {f"artistpage:{id_}": id_ for id_ in ids}
    pages = {keys[key]: data for key, data in (await s.execute(
        select(CatalogCache.key, CatalogCache.payload_json["page"]).where(CatalogCache.key.in_(keys)))).all()
        if data and set(data.get("profile_refs") or ()) == records[keys[key]].keys()}
    releases = {
        id_: pages[id_].get("albums") or [] if id_ in pages else
        max((profile.get("albums") or [] for profile in records[id_].values()), key=len, default=[])
        for id_ in ids
    }
    matches = await release_matches.groups_for(s, {
        a["ref"] for albums in releases.values() for a in albums if a.get("ref") and a.get("nb_tracks") is None
    })
    out = []
    for hit in hits:
        id_ = hit["id"]
        if (who := found.get(id_)) is None:
            continue
        page = pages.get(id_, {})
        saved_sources = {source.get("ref"): source for source in page.get("sources") or ()}
        cards = {}
        sources = []
        for ref, record in records[id_].items():
            saved = saved_sources.get(ref, {})
            if (card := looks.kept_card(record.get("artist"))) is not None:
                cards[ref] = card
            url = artist_profile_url(ref)
            if url:
                src = ref.partition(":")[0]
                sources.append(ArtistSourceOut(service=CATALOG_SERVICES[src], ref=ref, url=url,
                    name=saved.get("name") or (card.name if card else who.name),
                    picture_url=saved.get("picture_url") or (card.picture_small_url or card.picture_url if card else None)))
        raw = page.get("artist") or {}
        if raw.get("ref") in records[id_] and raw.get("ref") not in cards and (card := looks.kept_card(raw)) is not None:
            cards[raw["ref"]] = card
        photo = await looks.photo(s, who, cached_profiles=cards)
        albums = releases[id_]
        discography, partial = _album_counts(albums, matches)
        out.append(ArtistFindOut(**hit, picture_url=photo[1] if photo else None, sources=sources,
                                 library_tracks=counts.get(id_, 0), discography_releases=len(albums),
                                 discography_tracks=discography, discography_partial=partial or id_ not in pages))
    return out


async def heard_and_kept(s: AsyncSession, limit: int) -> list[int]:
    """The server's artists: the most listened to first (everyone's finished listens), then those the library has
    most tracks of — `limit` of each, once."""
    heard = (await s.execute(select(TrackArtist.artist_id).join(PlayEvent, PlayEvent.track_id == TrackArtist.track_id)
                             .where(PlayEvent.kind == "finish").group_by(TrackArtist.artist_id)
                             .order_by(func.count(PlayEvent.id).desc()).limit(limit))).scalars().all()
    kept = (await s.execute(select(TrackArtist.artist_id).group_by(TrackArtist.artist_id)
                            .order_by(func.count().desc()).limit(limit))).scalars().all()
    return list(dict.fromkeys([*heard, *kept]))
