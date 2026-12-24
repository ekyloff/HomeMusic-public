"""Tests for decoupled lyrics clustering, edge ad stripping, vocal timing judge, and Admin Lyrics Lab stand."""

from __future__ import annotations

import uuid

import httpx
import pytest
from sqlalchemy import select

from tests.support import app_client, filed_track, offline_respx


async def _add_track(artist: str, title: str, *, song_id: str) -> int:
    from app.db import session_scope
    from app.matching.normalize import fingerprint

    async with session_scope() as s:
        t = filed_track(
            uid=str(uuid.uuid4()),
            path=f"{artist}/{song_id}.mp3",
            nd_song_id=song_id,
            chroma=b"AQAA",
            artist=artist,
            title=title,
            duration_s=210,
            fingerprint=fingerprint(artist, song_id),
        )
        s.add(t)
        await s.flush()
        return t.id


def test_clean_lyrics_strips_ads_and_preserves_repeated_chorus():
    from app.lyrics import clean

    raw_lines = [
        {"t": 0, "text": "Lyrics: Ivan Petrov"},
        {"t": 500, "text": "Подпишись на наш телеграм @muz_spam"},
        {"t": 12000, "text": "В моём сердце горит огонь"},
        {"t": 16000, "text": "Пиши мне в @night_radio каждую ночь"},
        {"t": 20000, "text": "В моём сердце горит огонь"},
        {"t": 24000, "text": "Пиши мне в @night_radio каждую ночь"},
        {"t": 60000, "text": "You might also like"},
        {"t": 61000, "text": "14 Contributors"},
        {"t": 62000, "text": "https://t.me/free_mp3_bot"},
    ]
    res = clean.clean_lyrics_payload(raw_lines, None)
    assert res.lines_text == [
        "В моём сердце горит огонь",
        "Пиши мне в @night_radio каждую ночь",
        "В моём сердце горит огонь",
        "Пиши мне в @night_radio каждую ночь",
    ]
    assert len(res.stripped_ads) == 5
    assert "Lyrics: Ivan Petrov" in res.stripped_ads
    assert "Подпишись на наш телеграм @muz_spam" in res.stripped_ads
    assert "https://t.me/free_mp3_bot" in res.stripped_ads


def test_censor_clustering_and_uncensored_word_grafting():
    from app.lyrics import judge

    censored_timed = [
        {
            "t": 10000,
            "end": 13000,
            "text": "Ты такой б*** смелый сегодня",
            "opposite": True,
            "words": [
                {"t": 10000, "end": 10500, "text": "Ты "},
                {"t": 10500, "end": 11100, "text": "такой "},
                {"t": 11100, "end": 11600, "text": "б*** "},
                {"t": 11600, "end": 12300, "text": "смелый "},
                {"t": 12300, "end": 13000, "text": "сегодня"},
            ],
        },
        {
            "t": 14000,
            "end": 17000,
            "text": "What the f*** is going on",
            "words": [
                {"t": 14000, "end": 14400, "text": "What "},
                {"t": 14400, "end": 14800, "text": "the "},
                {"t": 14800, "end": 15300, "text": "f*** "},
                {"t": 15300, "end": 15700, "text": "is "},
                {"t": 15700, "end": 16300, "text": "going "},
                {"t": 16300, "end": 17000, "text": "on"},
            ],
        },
    ]
    clean_lines = [
        "Ты такой блин смелый сегодня",
        "What the fuck is going on",
    ]
    sim = judge.cluster_similarity([str(x["text"]) for x in censored_timed], clean_lines)
    assert sim >= 95.0

    grafted = judge.graft_clean_words_onto_timing(censored_timed, clean_lines)
    assert grafted[0]["text"] == "Ты такой блин смелый сегодня"
    assert grafted[0]["opposite"] is True
    words0 = grafted[0]["words"]
    assert isinstance(words0, list)
    assert words0[2] == {"t": 11100, "end": 11600, "text": "блин "}
    words1 = grafted[1]["words"]
    assert isinstance(words1, list)
    assert words1[2] == {"t": 14800, "end": 15300, "text": "fuck "}


def test_cross_length_uncensoring_and_section_header_stripping():
    from app.lyrics import clean, judge

    # Kugou / NetEase leading `Title - Artist` + `Lyrics by:` + `(Verse 1: Eazy-E)` structural header
    cleaned = clean.clean_lyrics_payload(
        [
            {"t": 250, "text": "Switchez (Explicit) - Eazy-E"},
            {"t": 950, "text": "Lyrics by：Eric Write"},
            {"t": 1500, "text": "（Verse 1: Eazy-E）"},
            {"t": 3100, "text": "1 2 3 and to the 4"},
            {"t": 5200, "text": "Eazy ************ E"},
        ],
        None,
    )
    assert cleaned.lines_text == ["1 2 3 and to the 4", "Eazy ************ E"]
    assert "Switchez (Explicit) - Eazy-E" in cleaned.stripped_ads
    assert "Lyrics by：Eric Write" in cleaned.stripped_ads

    # Timed layer has 4 lines while clean Genius text has 6 lines, neighbor typos (`Burry` vs `Bury`, `swithez` vs `switchez`), and `[brackets]`
    masked_timed = [
        {"t": 3098, "text": "1 2 3 and to the 4", "words": [{"t": 3098, "text": "1"}]},
        {
            "t": 5246,
            "text": "Eazy ************ E",
            "words": [
                {"t": 5246, "end": 5501, "text": "Eazy"},
                {"t": 5501, "end": 6133, "text": "************"},
                {"t": 6133, "end": 6245, "text": "E"},
            ],
        },
        {
            "t": 20000,
            "text": "Burry mutha****as in the concrete",
            "words": [
                {"t": 20000, "text": "Burry"},
                {"t": 20500, "text": "mutha****as"},
                {"t": 21200, "text": "in"},
                {"t": 21500, "text": "the"},
                {"t": 21800, "text": "concrete"},
            ],
        },
        {
            "t": 40000,
            "text": "Hit them swithez come on n***a",
            "words": [
                {"t": 40000, "text": "Hit"},
                {"t": 40400, "text": "them"},
                {"t": 40800, "text": "swithez"},
                {"t": 41400, "text": "come"},
                {"t": 41800, "text": "on"},
                {"t": 42100, "text": "n***a"},
            ],
        },
    ]
    clean_genius = [
        "1,2,3, and to the 4",
        "Eazy muthafuckin' E",
        "With the chrome to your dome",
        "Bury muthafuckas in the concrete",
        "Extra outro line",
        "Hit them switchez [come on nigga]",
    ]
    grafted = judge.graft_clean_words_onto_timing(masked_timed, clean_genius)
    assert grafted[1]["text"] == "Eazy muthafuckin' E"
    assert isinstance(grafted[1]["words"], list) and grafted[1]["words"][1]["text"] == "muthafuckin'"
    assert grafted[2]["text"] == "Burry muthafuckas in the concrete"
    assert grafted[3]["text"] == "Hit them swithez come on nigga"
    assert isinstance(grafted[3]["words"], list) and grafted[3]["words"][5]["text"] == "nigga"


def test_is_noop_lab_diff_detects_identical_ttml_and_keeps_real_changes():
    from app.lyrics import lab
    from app.models.lyrics import LyricLabItem

    same_lines = [
        {"t": 15068, "text": "Because ya body enticing", "words": [{"t": 15068, "end": 15500, "text": "Because"}]},
        {"t": 32217, "text": "So rev it up, deh, gal", "words": [{"t": 32217, "end": 32600, "text": "So"}]},
    ]
    noop_item = LyricLabItem(
        track_id=1,
        bucket="timing_conflict",
        status="ready",
        before_kind="word",
        before_source="lrcred",
        before_offset_ms=0,
        before_lines_json=same_lines,
        after_kind="word",
        after_timing_source="lrcred",
        after_offset_ms=0,
        after_lines_json=same_lines,
    )
    assert lab.is_noop_lab_diff(noop_item) is True

    # Uncensoring `****` -> `muthafuckin'` on otherwise identical timestamps is a REAL diff, NOT a no-op!
    uncensored_item = LyricLabItem(
        track_id=2,
        bucket="timing_conflict",
        status="ready",
        before_kind="word",
        before_source="lyricsplus",
        before_offset_ms=0,
        before_lines_json=[{"t": 5246, "text": "Eazy ************ E", "words": [{"t": 5246, "text": "Eazy"}]}],
        after_kind="word",
        after_timing_source="lyricsplus",
        after_offset_ms=0,
        after_lines_json=[{"t": 5246, "text": "Eazy muthafuckin' E", "words": [{"t": 5246, "text": "Eazy"}]}],
    )
    assert lab.is_noop_lab_diff(uncensored_item) is False


def test_whisper_timing_drift_iqr_distinguishes_tight_vs_drifted():
    from app.lyrics import judge

    whisper_words = [
        judge.WhisperWord(start_ms=10000 + i * 2000, end_ms=10500 + i * 2000, norm=f"слово{i}")
        for i in range(12)
    ]
    tight_lines = [
        {"t": 10000 + i * 2000, "text": f"слово{i}"}
        for i in range(12)
    ]
    drifted_lines = [
        {"t": 10000 + i * 2000 + (i * 900 if i >= 5 else 0), "text": f"слово{i}"}
        for i in range(12)
    ]
    tight_m = judge.evaluate_timing_against_whisper(tight_lines, whisper_words)
    drift_m = judge.evaluate_timing_against_whisper(drifted_lines, whisper_words)
    assert tight_m.drift_iqr_ms is not None and tight_m.drift_iqr_ms <= 50
    assert drift_m.drift_iqr_ms is not None and drift_m.drift_iqr_ms >= 2500

    # Sparse Whisper VAD on repetitive phonk/club hooks (< 40% token coverage) stays neutral instead of false-rejecting
    repetitive_lines = [{"t": i * 3000, "text": "baile funk batidao"} for i in range(16)]
    sparse_whisper = [
        judge.WhisperWord(start_ms=1000 + i * 400, end_ms=1300 + i * 400, norm=w)
        for i, w in enumerate(["baile", "funk", "batidao", "baile", "funk", "batidao"])
    ]
    sparse_m = judge.evaluate_timing_against_whisper(repetitive_lines, sparse_whisper)
    assert sparse_m.drift_iqr_ms is None


def test_line_synced_offset_ignores_interline_pauses_and_cjk_single_span():
    from app.lyrics import judge

    # Line starts at 10.0s, 15.0s, 20.0s, 25.0s (5s apart), singer sings 4 words in 1.6s with -750ms uniform offset:
    # must report ~ -750ms, NOT -1350ms from spreading words across the 5s inter-line pause!
    synced_lines = [
        {"t": 10_000 + li * 5000, "text": f"будь{li} или{li} не{li} будь{li}"}
        for li in range(6)
    ]
    whisper_words: list[judge.WhisperWord] = []
    for li in range(6):
        vocal_line_start = 10_000 + li * 5000 - 750
        for wi, prefix in enumerate(["будь", "или", "не", "будь"]):
            st = vocal_line_start + wi * 380
            whisper_words.append(judge.WhisperWord(start_ms=st, end_ms=st + 300, norm=f"{prefix}{li}"))

    metrics = judge.evaluate_timing_against_whisper(synced_lines, whisper_words)
    assert -800 <= metrics.offset_ms <= -700
    assert metrics.drift_iqr_ms == 0

    # Unspaced Japanese 1-token-per-line MMS_FA is flagged as fake word granularity
    fake_jp = [
        {"t": i * 4000, "text": "見覚えがあるコーヒーのしみ", "words": [{"t": i * 4000, "end": i * 4000 + 3500, "text": "見覚えがあるコーヒーのしみ"}]}
        for i in range(5)
    ]
    assert judge.is_unsplit_cjk_word_timing(fake_jp) is True

    # Runaway 49-second word end across rave break is clamped to <= 4500ms
    runaway = [{"t": 58_000, "end": 107_800, "text": "need nobody", "words": [
        {"t": 58_000, "end": 58_500, "text": "need "},
        {"t": 58_900, "end": 107_800, "text": "nobody"},
    ]}]
    clamped = judge.clamp_runaway_word_ends(runaway)
    clamped_words = clamped[0]["words"]
    assert isinstance(clamped_words, list)
    assert clamped_words[1]["end"] == 58_900 + judge.MAX_SINGLE_WORD_MS


def test_syllable_joining_scores_ttml_accurately_against_whisper():
    from app.lyrics import judge

    # Apple Music TTML (`lrc.red` / `lyricsplus`) splits words into `part: True` syllables ("clas"+"sic", "mot"+"ley")
    ttml_lines = [
        {
            "t": 5000 + li * 4000,
            "text": "such a classic motley melody",
            "words": [
                {"t": 5000 + li * 4000, "end": 5300 + li * 4000, "text": "such"},
                {"t": 5300 + li * 4000, "end": 5450 + li * 4000, "text": "a"},
                {"t": 5450 + li * 4000, "end": 5700 + li * 4000, "part": True, "text": "clas"},
                {"t": 5700 + li * 4000, "end": 6000 + li * 4000, "text": "sic"},
                {"t": 6000 + li * 4000, "end": 6300 + li * 4000, "part": True, "text": "mot"},
                {"t": 6300 + li * 4000, "end": 6600 + li * 4000, "text": "ley"},
                {"t": 6600 + li * 4000, "end": 7200 + li * 4000, "part": True, "text": "mel"},
                {"t": 7200 + li * 4000, "end": 7500 + li * 4000, "part": True, "text": "o"},
                {"t": 7500 + li * 4000, "end": 7900 + li * 4000, "text": "dy"},
            ],
        }
        for li in range(6)
    ]
    whisper_words: list[judge.WhisperWord] = []
    for li in range(6):
        for off, w in [(0, "such"), (310, "a"), (470, "classic"), (1020, "motley"), (1610, "melody")]:
            st = 5000 + li * 4000 + off
            whisper_words.append(judge.WhisperWord(start_ms=st, end_ms=st + 250, norm=w))

    m = judge.evaluate_timing_against_whisper(ttml_lines, whisper_words)
    assert m.drift_iqr_ms is not None and m.drift_iqr_ms <= 60
    assert m.anchored_lines == 6


async def test_tidy_edge_junk_double_space_boundary_fix(lab_env, monkeypatch):
    from app.db import session_scope
    from app.lyrics import archive
    from app.lyrics.providers import Found
    from app.models.lyrics import Lyrics
    from app.models.tidy import TidyProposal
    from app.tidy import ai, scan_lyrics

    answers: dict[str, object] = lab_env["answers"]
    tid = await _add_track("Артист", "Краевая реклама", song_id="nd-edge-fix")
    answers["genius"] = Found(
        source="genius",
        lines=None,
        plain="Первая настоящая строка куплета\nВторая настоящая строка куплета",
    )

    async def fake_ask(_s, _budget, _task, items):
        return [{"id": x["id"], "sure": True, "drop": x["suspects"], "why": "реклама на краях"} for x in items]

    monkeypatch.setattr(ai, "ask", fake_ask)

    async with session_scope() as s:
        v = await archive.keep(
            s,
            tid,
            "lrclib",
            "synced",
            [
                {"t": 500, "text": "Смотрите наш TikTok"},
                {"t": 12000, "text": "Первая настоящая строка куплета"},
                {"t": 16000, "text": "Вторая настоящая строка куплета"},
                {"t": 95000, "text": "Реклама в конце трека"},
            ],
            None,
        )
        lyr = Lyrics(track_id=tid, kind="none")
        s.add(lyr)
        archive.activate(lyr, v)
        await s.flush()

        created = await scan_lyrics.find_lyrics(s, ai.Budget(limit=5, spent=0), track_ids={tid})
        assert created == 1
        prop = (await s.scalars(select(TidyProposal).where(TidyProposal.subject_id == tid, TidyProposal.kind == "lyrics"))).one()
        assert prop.to_json == {"drop": [0, 3]}


@pytest.fixture
async def lab_env(hub_env, monkeypatch):
    from app.lyrics import providers
    from app.main import create_app

    answers: dict[str, object] = {}

    def fake(source: str):
        async def ask(_q):
            a = answers.get(source)
            if isinstance(a, Exception):
                raise a
            return a
        return ask

    monkeypatch.setattr(providers, "PROVIDERS", {s: fake(s) for s in providers.ORDER})
    app = create_app()
    async with app.router.lifespan_context(app):
        with offline_respx() as mock:
            mock.route(host="navidrome.test").mock(return_value=httpx.Response(200, json={"subsonic-response": {
                "status": "ok", "version": "1.16.1", "user": {"adminRole": True}}}))
            async with app_client(app) as client:
                yield {"client": client, "answers": answers}


async def test_decoupled_judge_and_shadow_lab_stand(lab_env):
    from app.db import session_scope
    from app.lyrics import archive, lab
    from app.lyrics.providers import Found
    from app.models.library import TrackAudioAnalysis, TrackFile
    from app.models.lyrics import Lyrics, LyricText, LyricTiming

    client: httpx.AsyncClient = lab_env["client"]
    answers: dict[str, object] = lab_env["answers"]

    tid = await _add_track("Тестовый Исполнитель", "Песня для Стенда", song_id="nd-lab-1")

    # Seed initial polluted & drifted active lyrics + Whisper vocal ground truth
    async with session_scope() as s:
        tf = (await s.scalars(select(TrackFile).where(TrackFile.track_id == tid, TrackFile.main.is_(True)))).one()
        polluted = await archive.keep(
            s,
            tid,
            "lyricsplus",
            "synced",
            [
                {"t": 200, "text": "Synced by @spam_channel"},
                {"t": 50000, "text": "Ночной вокзал встречает нас огнями"},
                {"t": 54000, "text": "И б*** ветер дует нам в лицо"},
                {"t": 58000, "text": "Мы уезжаем далеко за облаками"},
                {"t": 62000, "text": "Пока рассвет не постучал в крыльцо"},
            ],
            None,
        )
        lyr = Lyrics(track_id=tid, kind="none")
        s.add(lyr)
        archive.activate(lyr, polluted)

        whisper_transcript = [
            {
                "t": 16000,
                "text": "Ночной вокзал встречает нас огнями",
                "words": [
                    {"t": 16000, "end": 16600, "text": "Ночной "},
                    {"t": 16600, "end": 17300, "text": "вокзал "},
                    {"t": 17300, "end": 18100, "text": "встречает "},
                    {"t": 18100, "end": 18500, "text": "нас "},
                    {"t": 18500, "end": 19200, "text": "огнями"},
                ],
            },
            {
                "t": 20000,
                "text": "И блин ветер дует нам в лицо",
                "words": [
                    {"t": 20000, "end": 20200, "text": "И "},
                    {"t": 20200, "end": 20700, "text": "блин "},
                    {"t": 20700, "end": 21300, "text": "ветер "},
                    {"t": 21300, "end": 21800, "text": "дует "},
                    {"t": 21800, "end": 22200, "text": "нам "},
                    {"t": 22200, "end": 22400, "text": "в "},
                    {"t": 22400, "end": 23000, "text": "лицо"},
                ],
            },
            {
                "t": 24000,
                "text": "Мы уезжаем далеко за облаками",
                "words": [
                    {"t": 24000, "end": 24400, "text": "Мы "},
                    {"t": 24400, "end": 25200, "text": "уезжаем "},
                    {"t": 25200, "end": 26000, "text": "далеко "},
                    {"t": 26000, "end": 26300, "text": "за "},
                    {"t": 26300, "end": 27200, "text": "облаками"},
                ],
            },
            {
                "t": 28000,
                "text": "Пока рассвет не постучал в крыльцо",
                "words": [
                    {"t": 28000, "end": 28500, "text": "Пока "},
                    {"t": 28500, "end": 29200, "text": "рассвет "},
                    {"t": 29200, "end": 29500, "text": "не "},
                    {"t": 29500, "end": 30300, "text": "постучал "},
                    {"t": 30300, "end": 30500, "text": "в "},
                    {"t": 30500, "end": 31200, "text": "крыльцо"},
                ],
            },
        ]
        s.add(TrackAudioAnalysis(
            file_uid=tf.uid,
            track_id=tid,
            vocal_ratio=0.62,
            language="ru",
            transcript_json=whisper_transcript,
            lyrics_match_ratio=0.88,
            aligner_ver=1,
        ))

    # Karalyr provides word-level timing (with censor mask), Genius provides uncensored plain text + watermark
    answers["karalyr"] = Found(
        source="karalyr",
        lines=[
            {
                "t": 16000,
                "end": 19200,
                "text": "Ночной вокзал встречает нас огнями",
                "words": [
                    {"t": 16000, "end": 16600, "text": "Ночной "},
                    {"t": 16600, "end": 17300, "text": "вокзал "},
                    {"t": 17300, "end": 18100, "text": "встречает "},
                    {"t": 18100, "end": 18500, "text": "нас "},
                    {"t": 18500, "end": 19200, "text": "огнями"},
                ],
            },
            {
                "t": 20000,
                "end": 23000,
                "text": "И б*** ветер дует нам в лицо",
                "words": [
                    {"t": 20000, "end": 20200, "text": "И "},
                    {"t": 20200, "end": 20700, "text": "б*** "},
                    {"t": 20700, "end": 21300, "text": "ветер "},
                    {"t": 21300, "end": 21800, "text": "дует "},
                    {"t": 21800, "end": 22200, "text": "нам "},
                    {"t": 22200, "end": 22400, "text": "в "},
                    {"t": 22400, "end": 23000, "text": "лицо"},
                ],
            },
            {
                "t": 24000,
                "end": 27200,
                "text": "Мы уезжаем далеко за облаками",
                "words": [
                    {"t": 24000, "end": 24400, "text": "Мы "},
                    {"t": 24400, "end": 25200, "text": "уезжаем "},
                    {"t": 25200, "end": 26000, "text": "далеко "},
                    {"t": 26000, "end": 26300, "text": "за "},
                    {"t": 26300, "end": 27200, "text": "облаками"},
                ],
            },
            {
                "t": 28000,
                "end": 31200,
                "text": "Пока рассвет не постучал в крыльцо",
                "words": [
                    {"t": 28000, "end": 28500, "text": "Пока "},
                    {"t": 28500, "end": 29200, "text": "рассвет "},
                    {"t": 29200, "end": 29500, "text": "не "},
                    {"t": 29500, "end": 30300, "text": "постучал "},
                    {"t": 30300, "end": 30500, "text": "в "},
                    {"t": 30500, "end": 31200, "text": "крыльцо"},
                ],
            },
        ],
        plain=None,
    )
    answers["genius"] = Found(
        source="genius",
        lines=None,
        plain=(
            "5 Contributors\n"
            "Ночной вокзал встречает нас огнями\n"
            "И блин ветер дует нам в лицо\n"
            "Мы уезжаем далеко за облаками\n"
            "Пока рассвет не постучал в крыльцо\n"
            "You might also like"
        ),
    )

    # Search track via Lab endpoint and enqueue into Shadow Stand
    sr = await client.get("/api/lyrics/lab/search-tracks", params={"q": "Песня для Стенда"})
    assert sr.status_code == 200
    assert any(h["track_id"] == tid for h in sr.json())

    async with session_scope() as s:
        await lab.enqueue_custom_track(s, tid)
    await lab.process_lab_track(tid)

    # Verify Shadow Mode: live listener endpoint STILL sees old `synced` lyrics untouched!
    live_before = await client.get("/api/lyrics", params={"nd_song_id": "nd-lab-1"})
    assert live_before.status_code == 200
    assert live_before.json()["kind"] == "synced"
    assert live_before.json()["auto_v2"] is False

    # Verify Stand Overview shows decoupled clean word karaoke with uncensored word grafted + ad stripped!
    ov = await client.get("/api/lyrics/lab")
    assert ov.status_code == 200
    body = ov.json()
    item = next(x for x in body["items"] if x["track_id"] == tid)
    assert item["status"] == "ready"
    assert item["before_kind"] == "synced"
    assert item["after_kind"] == "word"
    assert "Synced by @spam_channel" in item["stripped_ads"]
    assert set(item["after_text_sources"]) >= {"lyricsplus", "karalyr", "genius"}
    assert item["after_lines"][1]["text"] == "И блин ветер дует нам в лицо"
    assert item["after_lines"][1]["words"][1]["text"] == "блин "
    assert item["applied"] is False

    # Verify 1 canonical LyricText row in PostgreSQL linked to 2 LyricTiming rows
    async with session_scope() as s:
        texts = list((await s.scalars(select(LyricText).where(LyricText.track_id == tid))).all())
        timings = list((await s.scalars(select(LyricTiming).where(LyricTiming.track_id == tid))).all())
        assert len(texts) == 1
        assert texts[0].has_censor_masks is False
        assert len(timings) == 2

    # Test 3-way verdicts (`keep_old`, `both_bad`, `good`) and 1-click timing layer switcher
    v_both = await client.post("/api/lyrics/lab/verdict", json={"track_id": tid, "verdict": "both_bad"})
    assert v_both.status_code == 200
    assert v_both.json()["both_bad_count"] == 1
    assert v_both.json()["bad_count"] == 1

    v_keep = await client.post("/api/lyrics/lab/verdict", json={"track_id": tid, "verdict": "keep_old"})
    assert v_keep.status_code == 200
    assert v_keep.json()["keep_old_count"] == 1

    # Batch apply with include_unreviewed=True must NEVER overwrite `keep_old` or `both_bad`
    batch_skip = await client.post("/api/lyrics/lab/apply-batch", json={"include_unreviewed": True})
    assert batch_skip.status_code == 200
    skipped_item = next(x for x in batch_skip.json()["items"] if x["track_id"] == tid)
    assert skipped_item["applied"] is False
    assert len(skipped_item["timings"]) == 2

    # Switch timing layer on Stand and verify preview switches before returning back to karalyr
    alt_tm = next(t for t in skipped_item["timings"] if not t["selected"])
    win_tm = next(t for t in skipped_item["timings"] if t["selected"])
    picked_res = await client.post("/api/lyrics/lab/pick-timing", json={"track_id": tid, "timing_id": alt_tm["timing_id"]})
    assert picked_res.status_code == 200
    picked_item = next(x for x in picked_res.json()["items"] if x["track_id"] == tid)
    assert picked_item["after_timing_id"] == alt_tm["timing_id"]
    await client.post("/api/lyrics/lab/pick-timing", json={"track_id": tid, "timing_id": win_tm["timing_id"]})

    # Record `good` ear verdict & apply to live player
    vr = await client.post("/api/lyrics/lab/verdict", json={"track_id": tid, "verdict": "good"})
    assert vr.status_code == 200
    ar = await client.post("/api/lyrics/lab/apply", json={"track_id": tid})
    assert ar.status_code == 200
    applied_item = next(x for x in ar.json()["items"] if x["track_id"] == tid)
    assert applied_item["applied"] is True

    live_after = await client.get("/api/lyrics", params={"nd_song_id": "nd-lab-1"})
    assert live_after.status_code == 200
    live_json = live_after.json()
    assert live_json["kind"] == "word"
    assert len(live_json["lines"]) == 4
    assert live_json["lines"][1]["text"] == "И блин ветер дует нам в лицо"

    # Toggle global auto_v2 switch and ensure saving regular settings preserves auto_v2
    tr = await client.put("/api/lyrics/lab/auto-v2", json={"enabled": True})
    assert tr.status_code == 200 and tr.json()["auto_v2"] is True
    st = await client.get("/api/lyrics/settings")
    assert st.status_code == 200 and st.json()["auto_v2"] is True


async def test_auto_v2_conveyor_order_probes_past_empty_and_feeds_clean_uncensored_to_mms_fa(lab_env):
    from app.db import session_scope
    from app.lyrics import service
    from app.lyrics.providers import Found
    from app.models.library import Track, TrackFile
    from app.vocal import prepare_vocal_request

    answers: dict[str, object] = lab_env["answers"]
    answers.clear()

    # First 5 sources in ORDER return None; yandex (#6), lrclib (#8, censored), and genius (#13, uncensored) answer!
    answers["yandex"] = Found(
        source="yandex",
        lines=[
            {"t": 500, "text": "Synced by @spam_bot"},
            {"t": 10_000, "text": "Первая строка куплета"},
            {"t": 14_000, "text": "Вторая б*** строка"},
        ],
        plain=None,
    )
    answers["lrclib"] = Found(
        source="lrclib",
        lines=[
            {"t": 10_000, "text": "Первая строка куплета"},
            {"t": 14_000, "text": "Вторая б*** строка"},
        ],
        plain=None,
    )
    answers["genius"] = Found(
        source="genius",
        lines=None,
        plain="[Куплет 1]\nПервая строка куплета\nВторая блин строка\n12 Contributors",
    )

    tid = await _add_track("Русский Инди", "Редкий Трек", song_id="nd-conveyor-v2")
    async with session_scope() as s:
        await service.save_settings(s, {"auto_v2": True})
        track = await s.get_one(Track, tid)
        tf = (await s.scalars(select(TrackFile).where(TrackFile.track_id == tid, TrackFile.main.is_(True)))).one()
        lyr = await service.ensure(s, track, force=True)
        assert lyr.kind == "synced"
        assert "блин" in str(lyr.lines_json)
        assert "spam_bot" not in str(lyr.lines_json)

        # Stage 6 (`prepare_vocal_request`) MUST feed clean, ad-free, header-free, uncensored lines to GPU MMS_FA!
        vreq = await prepare_vocal_request(s, track, tf)
        assert vreq.lines == ["Первая строка куплета", "Вторая блин строка"]

    client: httpx.AsyncClient = lab_env["client"]
    live_res = await client.get("/api/lyrics", params={"nd_song_id": "nd-conveyor-v2"})
    assert live_res.status_code == 200
    live_body = live_res.json()
    src_ids = [item["id"] for item in live_body["text_sources"]]
    assert set(src_ids) == {"yandex", "lrclib", "genius"}

    passport_res = await client.get("/api/lyrics/passport", params={"track_id": tid, "lang": "ru"})
    assert passport_res.status_code == 200
    passport_body = passport_res.json()
    assert {item["id"] for item in passport_body["text_sources"]} == {"yandex", "lrclib", "genius"}
    steps_by_key = {step["key"]: step for step in passport_body["steps"]}
    assert set(steps_by_key) == {"sources", "clean", "uncensor", "timing", "translation"}
    assert steps_by_key["clean"]["tone"] == "changed"
    assert "Synced by @spam_bot" in steps_by_key["clean"]["removed_lines"]
    assert steps_by_key["uncensor"]["tone"] == "changed"
    assert steps_by_key["uncensor"]["diffs"] == [
        {"before": "Вторая б*** строка", "after": "Вторая блин строка"}
    ]


async def test_reset_purges_intro_skit_corrupted_mms_fa_and_queues_realign(lab_env, monkeypatch):
    from app.db import session_scope
    from app.lyrics import archive, judge, service
    from app.lyrics.providers import Found
    from app.mixes import embedder as embedder_mod
    from app.models.library import TrackAudioAnalysis
    from app.models.system import Job

    monkeypatch.setattr(embedder_mod, "configured", lambda: True)
    answers: dict[str, object] = lab_env["answers"]
    answers.clear()

    chorus_lines = [
        "Это Philippe Patek это мой турбо Benz",
        "Мы на рублёвке man курим жирный стиль",
        "Это Philippe Patek это мой турбо Benz",
        "Мы на рублёвке man курим жирный стиль",
        "Это Patek Philippe мы весь город зажгли",
        "На мне костюм на нём костюм мы не твои братаны",
        "В округе так много звёзд прыгнуть хотят в облака",
        "И слюни пускают они ведь видят сцена горит",
        "Работаю много не на заводе деньги идут",
        "Больше больше больше денег я сделал за год",
    ]
    spotify_timed = [{"t": 29_570 + i * 3800, "text": txt} for i, txt in enumerate(chorus_lines)]
    answers["spotify"] = Found(source="spotify", lines=spotify_timed, plain=None)
    answers["lrclib"] = Found(source="lrclib", lines=spotify_timed, plain=None)

    tid = await _add_track("LIL KRYSTALLL", "Патек", song_id="nd-patek-skit")
    async with session_scope() as s:
        await service.save_settings(s, {"auto_v2": True})
        from app.models.library import Track, TrackFile

        track = await s.get_one(Track, tid)
        tf = (await s.scalars(select(TrackFile).where(TrackFile.track_id == tid, TrackFile.main.is_(True)))).one()
        # Whisper heard an unscripted spoken skit at 11.2s..26.8s before real singing at 29.5s
        transcript = [
            {"t": 11_280, "text": "У меня текут руки потому что последним подарком"},
            *[
                {
                    "t": 29_500 + i * 3800,
                    "text": txt,
                    "words": [
                        {"t": 29_500 + i * 3800 + wi * 320, "end": 29_750 + i * 3800 + wi * 320, "text": w}
                        for wi, w in enumerate(txt.split())
                    ],
                }
                for i, txt in enumerate(chorus_lines)
            ],
        ]
        s.add(
            TrackAudioAnalysis(
                file_uid=tf.uid,
                track_id=tid,
                vocal_ratio=0.36,
                language="ru",
                transcript_json=transcript,
                lyrics_match_ratio=0.62,
                aligner_ver=0,
            )
        )
        await service.ensure(s, track, force=True)
        # Simulate a legacy broken `aligned` variant whose first 5 lines jumped onto the 11.9s spoken skit
        broken_mms = [
            {
                "t": (11_900 + i * 3000) if i < 5 else (29_570 + i * 3800),
                "text": txt,
                "words": [{"t": (11_900 + i * 3000) if i < 5 else (29_570 + i * 3800), "end": 12_500 + i * 3800, "text": txt}],
            }
            for i, txt in enumerate(chorus_lines)
        ]
        await archive.keep(s, tid, "aligned", "word", broken_mms, "\n".join(chorus_lines))
        # Vocal Judge must detect the 18-second 5-line section jump against verified Spotify/LRCLIB peers!
        sel = await judge.judge_track(s, tid, file_uid=tf.uid)
        assert sel.source in ("spotify", "lrclib")
        assert sel.lines_json is not None and int(sel.lines_json[0]["t"]) >= 29_000

    # Clicking «Пересобрать автоэталон» (`POST /api/lyrics/reset`) purges stale `aligned` rows & enqueues `lyrics_vocal_align`
    client: httpx.AsyncClient = lab_env["client"]
    reset_res = await client.post("/api/lyrics/reset", json={"track_id": tid})
    assert reset_res.status_code == 200
    reset_body = reset_res.json()
    assert int(reset_body["lines"][0]["t"]) >= 29_000

    async with session_scope() as s:
        job = await s.scalar(select(Job).where(Job.kind == "lyrics_vocal_align").order_by(Job.id.desc()))
        assert job is not None and (job.payload_json or {}).get("track_id") == tid
