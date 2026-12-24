# How the Hub is put together

A map for whoever changes the code: the ideas the code is built on, the ways the main flows go, and why they go so.
Not a list of tables or modules — those are in the code (`hub/app/models/`, the docstrings of each module). A
change to something described here changes this file in the same commit.

## The parts

- **Hub** (`hub/`, FastAPI + PostgreSQL) — everything the user does: the library, playlists, search, listening,
  downloads, transfers, mixes, the admin's pages. It also answers as a Subsonic server (`/rest`).
- **Web app** (`web/`, React PWA) — built into the Hub's image and served by it.
- **Navidrome** — only a player of files: it scans the library folder and streams. It owns nothing the Hub cares
  about; the Hub mirrors to it what third-party Subsonic apps should see (playlists, ♥ as stars).
- **Caddy** (`gateway/direct/`) — HTTPS on the home's public address, and the audio itself (below).
- **Embedder** — the sound embeddings mixes are built of.

## A track is not a file

| | What it is |
|---|---|
| **Catalog** | External artist profiles and releases. Discovered discographies, source metadata and ordered tracklists are stored in the Hub database. |
| **Track** | A song the Hub knows: names, length, ISRC, its catalog ref. Exists without any file. |
| **File** | A file on disk that plays a track (`track_files`). A track may have several files. The one marked `main` plays. |

A catalog track becomes a Track the moment it matters to someone: put into a playlist (a ♥ too: «Любимое» is a
playlist), tagged, downloaded, listened to for a counted listen. A search result nobody touched stays a catalog
object. So a playlist, a tag, a ♥, lyrics hold songs with no file yet; «downloaded» is only «the track has a file».

The web names a track by the Hub's `id` where the Hub knows it, else by its catalog `ref` (`dz:…`, `sp:…`, `ym:…`);
every action takes either and makes the Track first. Navidrome's ids stay on the server. An artist is the Hub's
`artists.id` with several records in the catalogs (`artist_refs`); a discovered release has a `catalog_releases.id`.

The discography comes from `artist_catalog_releases` and the source snapshots in `catalog_release_refs`. Once
populated, the page reads the saved catalog and schedules an update when due. Incomplete responses preserve what
was known, including tracklists. The request cache in `catalog_cache` limits calls to providers. The Hub reconciles
confirmed copies of an edition, including copies from the same provider, before suggesting related editions in
«Наведение порядка». A decision and a manual merge go through the same operation. The combined album pairs
tracks in order, at most once per edition. Additional recordings remain in the combined tracklist and each
edition retains its own catalog records and tracklist.

Tidy can attach a single or EP automatically when the release planner identifies its album and every source
track has a distinct album position backed by the same catalog recording or ISRC. The apply transaction checks
the destination and recording links again. These attachments use the same journal, undo and trust controls as
other Tidy decisions. Related editions and attachments involving another recording version remain reviewable.

A background job fills missing Spotify recording codes for attachments that could be confirmed by ISRC. It
reuses the exact Spotify record from local catalog metadata and import snapshots, then requests remaining
IDs in bounded batches through an account shared for catalog queries. The ISRC is stored as catalog evidence
and overlaid onto the saved tracklist for matching. Each affected release is checked again using that evidence.

Saving a discography queues a background check in the same transaction when release evidence changes.
Pending changes for an artist are combined, including the previous titles and recording keys. The worker
checks possible copies, editions and related singles against the saved catalog. New changes during a run
remain queued for that artist. The scheduled scan still checks the full catalog.

An edition keeps its date and the first release separately. For disputed metadata the background worker reads
MusicBrainz and iTunes, aligns the tracklists, and stores supported corrections with their evidence in
`catalog_corrections`. The catalog snapshots are retained. The API overlays the corrections and playback uses
the verified catalog recording when one was identified.

Import, catalog tracklist matching, duplicate review and file matching use the recording evidence in
`app/identity/recordings.py`. Each caller decides what evidence is sufficient for its action. Similar
lengths can align positions in a verified edition, while library duplicate decisions use direct
evidence from the pair and recheck the current files before merging. Conflicting metadata can require
review even when the audio fingerprints are similar.

The Tidy pass applies eligible name and recording decisions before checking lyrics. A pending
recording version or file comparison postpones lyrics on both tracks. A lyric proposal is tied to
the current recording metadata, main file UID and original text. Disagreeing lyric sources go to review.

Main file changes and newly drawn fingerprints enqueue a check for that track in the same transaction.
The worker also rechecks after decisions on recording proposals. It compares current files near the
changed file's duration and checks known recording codes and versions. Matching audio with conflicting
recording evidence goes to review, including when both records already belong to one song.

A file whose release is unknown is given a track without an album. Its original album tag is kept
in the file acquisition journal. Its artwork is kept as track artwork. Changing membership by hand
requires ownership and a track without a confirmed catalog record. This check also applies to admins
and to batch moves. Cover matches rank album suggestions and leave the final choice to the listener.

The mirror to Navidrome reads back before it writes: a song added or removed in another app is merged into the
Hub's playlist, then the Hub's order is written. The Hub wins a conflict, but nothing done elsewhere is lost.

The file binding and the rules for keeping favorites are documented in [ADR 0001](docs/adr/0001-track-file-and-navidrome-identity.md) and [ADR 0002](docs/adr/0002-favorites-state-and-navidrome-reconciliation.md).

## Two processes

`docker-compose.yml` runs one image twice (`HUB_ROLE`): **hub** («api») answers — the API, the event stream, the
audio; **hub-worker** («worker») does the background — the job queue (downloads, ffmpeg, fpcalc, yt-dlp), mixes,
the scheduled loops, the warming of artist pages. Busy as the worker is, an answer never waits for it. Between them
— PostgreSQL's LISTEN/NOTIFY (`app/relay.py`): events published by the worker reach the apps through the api; a job
queued by the api wakes the worker; «somebody is listening» makes the worker's background give way; the proxies
changed. Development and tests run one process doing both (`HUB_ROLE=all`): the relay is then not used at all.

Why: a transfer of thousands of tracks once took the Hub from its listeners — a track did not start, the apps lost
the connection. Also against that: the job queue gives a user's own requests priority over background jobs, the
next job is of whoever has the fewest running, background subprocesses run `nice`d (`probe.yielding`), and only
two background slots work while somebody listens (`app/activity.py`). A loop held up for a second or more is logged
with its stack (`app/watchdog.py`): the first thing to look at when the Hub «freezes».

## Listening

`GET /api/listen?ref=` picks what plays (`app/listen/`): the library's file; else a file of the sources, found as
a download would find it and streamed through the Hub while it is fetched; the pick is remembered, and the file is
kept on the server 30 days / 30 GB (`stream.json` next to it, so the other process and a restart find it). The
audio is sent by **Caddy**, not by Python: the Hub checks who asks and answers with the file's place only
(`X-Accel-Redirect`, `accel_path`); Caddy reads it from the folders mounted under `/srv/_files` with the ranges a
seek asks for. A browser that does not play a file's format gets a copy (`light.py`): Safari gets Opus put into MP4
as it is (iOS 17+), else AAC — Safari is never trusted with Ogg.

On the device, all offline audio and covers live in the site's own file system (OPFS, `lib/deviceFiles.ts`, written in a
worker, `public/file-writer.js`) in compact `q=mobile` (`~160 kbps Opus`, or MP4-wrapped Opus / AAC on Safari; also used
for live mobile/weak-network streaming) — never in iOS Cache Storage (`caches`), which failed with thousands of tracks:
- **Downloaded lists (`audio/`, `web/src/lib/offline.ts`):** «Любимое» and pinned playlists kept up to date as
  subscriptions, with covers and lazy IndexedDB lyrics (`lyrics` store).
- **Heard cache (`heard/`, `web/src/lib/heard.ts`, `heardStore.ts`):** hot 1–2 track lookahead (`committed: false`) plus
  permanent promotion (`committed: true`, with cover and lazy IndexedDB lyrics) once listened `>= 70%` of real time
  (capped at `180 s`), finished, or ♥ liked. Uncommitted tracks skipped before `70%` enter a 5-minute undoable deletion
  window (`⏮` cancels); already-committed tracks are never deleted by casual skips.
- **Revolving Wave discoveries (`wave/`, `web/src/lib/offlineWave.ts`, `wave.ts`):** `1–500` user-configurable slots of
  genuinely uncached Wave picks (`exclude` covers `audio/` + `heard/`). Graduating a track (`>= 70%` / finish / ♥) moves
  the OPFS copy straight into `heard/` with zero network transfer and frees its `N/N` slot for quiet background refill.
  Offline «Моя волна» mixes the entire device cache (`wave/` + `heard/` + `audio/`) and hands off seamlessly both ways
  (`Online ↔ Offline`) without interrupting active `<audio>` playback.

A copy of another file than the track's now (`file_uid`), or in a format this browser does not play, is fetched anew.

The player prepares a selected track while the current one plays and switches the audio and queue together. See [ADR 0003](docs/adr/0003-prepare-playback-before-switching-tracks.md).

## Lyrics & vocal karaoke

Song words (`lyric_texts`) and karaoke timestamp layers (`lyric_timings`) are stored separately from raw provider snapshots (`lyrics_variants`, `lyrics_source_reads`) and materialized onto `lyrics` for instant player reads (`app/lyrics/judge.py`). Incoming provider and manual texts are stripped of watermarks, URLs, and non-repeated edge promos at ingest (`app/lyrics/clean.py`). Censor-masked variants (`***`) cluster with uncensored providers (`>= 92.5%` similarity), upgrading the canonical text and grafting clean words onto timed syllable spans. Every timing layer is scored on CPU against stored Whisper word timestamps (`track_audio_analyses.transcript_json`) for uniform offset and internal drift (`IQR`), while tracks lacking healthy word-level karaoke are aligned against the isolated vocal stem on GPU via `MMS_FA` (`app/vocal.py`, `aligner_ver = 2`). Manual text edits freeze words (`text_pinned`) without blocking GPU karaoke alignment, and the admin Shadow Stand (`/lyrics-lab`, `app/lyrics/lab.py`) previews «Before / After» karaoke on real library tracks before global rollout (`auto_v2`).

## Where a file comes from

The sources are asked one after another (`Services.provider_order`): **Yandex Music** first — the official file,
FLAC or MP3 320, through a connected Yandex account with Plus (`app/providers/yandex.py`; a track of Yandex by its
id, any other by its names; without such an account it finds nothing) — then the Russian order (hitmoz, hitmos.fm,
SoundCloud, re-uploads, YouTube) or the default one (hitmoz, YouTube). In every source the files are ranked by the
names and the length (`app/matching/select.py`); a file is checked after the download (its length, silences in the
middle — a censor's cut).

A track is Russian by Cyrillic in its names, its Cyrillic original on Yandex (Deezer gives Russian names
transliterated), a CIS barcode or ISRC, or its artist (`app/matching/russian.py`: two titles in Cyrillic among what
the Hub knows of them — a count, not a share: Russian artists named in Latin have from 7 % of such titles). An
explicit track of Russia — not of Ukraine, Belarus, Kazakhstan: the 2026 law is Russia's — takes first the copies
known to be uncensored: uploaded before the law, or re-uploads said «без цензуры». Yandex's and YouTube Music's own
copies never count as such: their audio is replaced in place, with the same id and date. A possibly censored copy
is taken only when there is none, and says so.

## Artist pages

Put together of what the catalogs say — seconds of their answers — so kept, the same for everyone
(`app/artist_pages.py`, `catalog_cache` key `artistpage:<artist>`); what is of a listener and the Hub's own choices
(♥, the library's copies, the photo chosen) are put on it when shown, from the database only. An opening shows the
kept page at once; one older than 6 h is put together again behind it and the apps take it quietly (`artist`
event). A first page does not wait for the search of the artist's records in the other catalogs: the warming does
that right after. The worker warms pages one artist after another, slowly — the artists of what plays now and next
first (the web player asks), then the library's — far below the catalogs' limits, longer when a catalog fails.

## Outside requests

Every request to an outside service goes through `app/outbound.py`: through the proxy of the account it is made
with, else of its service, else direct (set on the admin's page «Прокси и запросы»), and into the journal
(`outbound_requests`, 14 days): service, path with the names of the query (never the values — tokens travel there),
what it was for (the job, the API route, the loop), account or key, proxy, status or error, time. The ways out:
httpx (`app.net.make_client` — every new client goes through it, or through `RoutingTransport`; Yandex Music is the
Hub's own client on it, `app/catalog/ym.py`), `requests` (yt-dlp) and `wreq` (spotapi, the Spotify catalog — given
its proxy when its session opens) by hooks, the Spotify session (another process) and Telegram by their proxy setting.
«The requests that follow are an account's» is set when its secret is read (`integrations.credential`).
Whatever a service's client raises is one `ServiceError` (`app/errors.py`: unavailable, limited, not_found, auth,
bad_answer, refused) with words for the user; the API answers 404 / 503 / 502 by it, the job queue tries again only
what is of the moment, as long as the service asked to wait.

## The app and the Hub talking

Events go over one SSE stream (`/api/events`, `app/events.py`). Server state on the web lives in a single TanStack Query
cache (`web/src/lib/queryClient.ts`, `queryKeys.ts`, `query.ts`, ADR `docs/adr/0004-web-query-cache.md`): pages read
through `useHubQuery` with hierarchical domain keys, `api/http.ts` backs its short GET cache on the same `QueryClient`,
and mutations invalidate affected domains directly instead of broadcasting `window` events. `querySync.ts` turns SSE
bursts into coalesced domain invalidations (`coalesceInvalidate`), paused while the tab is hidden and flushed on return.
A JSON GET carries an ETag, so an unchanged list returns a bare 304. Pages that pass `keep` hydrate their last answer
from IndexedDB (`lastStore.ts`) on cold start and replace it once the Hub responds. The web app reloads itself when
the Hub serves a newer build (`lib/update.ts`).

## Versions

`VERSION` (CalVer: `2026.11.2` — the second release of November 2026) and `CHANGELOG.md` at the root; the Hub reads
both (`app/version.py`) and the app shows them («Меню» → «Что нового», the admin's «О сервере»). What a listener or
the admin would notice goes under «Не выпущено» in words for them; a push is a release: the section gets the next
number and a date, `VERSION` follows, a tag `v<version>`.

## Easy to get wrong

- A module with jobs registers its handlers when imported (`app.jobs.queue.handler`): a new one goes into
  `main.JOB_MODULES`, or its jobs wait in the queue with nobody to do them.
- The Hub's modules import each other at the top and form no cycle (`scripts/strict.py`: `py.cycle_modules`,
  `py.local_imports` are 0). A name a test stands in for is called through its module (`auth.user_navidrome(…)`),
  so the stand-in is seen.
- A new outside HTTP client made with `httpx.AsyncClient(...)` directly bypasses the proxies and the journal.
- A long computation or a blocking call on the event loop holds up every request: `asyncio.to_thread`, or the
  worker.
- `web/tsconfig.tsbuildinfo` changes with every type check: not committed.
- The server updates itself from `origin/master` (`scripts/update-server.ps1`): a push deploys.
