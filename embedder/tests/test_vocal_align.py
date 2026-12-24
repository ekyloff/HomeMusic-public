"""Unit tests for phoneme forced-alignment integration and MMS romanization (CPU-only, no model weights)."""

from __future__ import annotations

import numpy as np

from app.vocal import WordStamp, align_lyrics, detect_trimmed_slice, whisper_match_ratio
from app.vocal_models import mms_romanize


def test_mms_romanize_multilingual():
    assert mms_romanize("Привет") == "privet"
    assert mms_romanize("Don't!") == "don't"
    assert mms_romanize("café") == "cafe"
    assert mms_romanize("100%") == "*"
    assert mms_romanize("...") == "*"


def test_align_lyrics_prefers_forced_spans_when_match_confirmed():
    lines = ["hello, world!", "singing loud"]
    whisper = [
        WordStamp(w="hello", start_ms=100, end_ms=500),
        WordStamp(w="world", start_ms=600, end_ms=900),
        WordStamp(w="singing", start_ms=1200, end_ms=1700),
        WordStamp(w="loud", start_ms=1800, end_ms=2200),
    ]
    assert whisper_match_ratio(lines, whisper) == 1.0

    forced = [(120, 440), (460, 820), (1250, 1610), (1630, 2050)]
    out = align_lyrics(
        lines,
        whisper,
        existing_line_starts_ms=[20, 1150],
        vocal_mono=np.zeros(16000 * 3, dtype=np.float32),
        forced_spans=forced,
    )
    assert out.match_ratio == 1.0
    assert out.forced_aligned is True
    assert len(out.aligned_lines) == 2
    first_words = out.aligned_lines[0]["words"]
    assert isinstance(first_words, list)
    assert first_words[0] == {"t": 120, "end": 440, "text": "hello, "}
    assert first_words[1] == {"t": 460, "end": 820, "text": "world!"}
    assert "".join(w["text"] for w in first_words) == "hello, world!"

    # Wrong lyrics (< 0.35 match) must ignore forced spans and return empty aligned_lines.
    wrong = align_lyrics(["completely different words here"], whisper, forced_spans=[(10, 50)] * 4)
    assert wrong.match_ratio is not None and wrong.match_ratio < 0.1
    assert wrong.aligned_lines == []
    assert wrong.forced_aligned is False


def test_align_lyrics_distinguishes_constant_shift_from_non_uniform_drift():
    lines = ["line one", "line two", "line three", "line four", "line five"]
    whisper = [
        WordStamp(w=tok, start_ms=(li + 1) * 2000 + wi * 300, end_ms=(li + 1) * 2000 + wi * 300 + 250)
        for li, line in enumerate(lines)
        for wi, tok in enumerate(line.split())
    ]
    # Constant +1500ms shift (actual audio is 1.5s later than LRC timestamps).
    shifted = align_lyrics(lines, whisper, existing_line_starts_ms=[500, 2500, 4500, 6500, 8500])
    assert shifted.suggested_offset_ms == 1500
    assert shifted.offset_iqr_ms == 0

    # Non-uniform / drifting timestamps (starts early, ends far behind).
    drifting = align_lyrics(lines, whisper, existing_line_starts_ms=[2000, 3500, 4000, 4200, 4500])
    assert drifting.offset_iqr_ms is not None
    assert drifting.offset_iqr_ms >= 2000


def _synth_vocal(duration_s: int, active_ranges_s: list[tuple[int, int]], sr: int = 16000) -> np.ndarray:
    t = np.arange(duration_s * sr, dtype=np.float32) / sr
    out = np.zeros(duration_s * sr, dtype=np.float32)
    for s0, s1 in active_ranges_s:
        i0, i1 = s0 * sr, min(len(out), s1 * sr)
        out[i0:i1] = 0.25 * np.sin(2 * np.pi * 440.0 * t[i0:i1])
    return out


def test_detect_trimmed_slice_trims_cut_start_and_end_and_keeps_middle_gap():
    full_lines = [
        "We see you standing on the highway waiting for the attention you don't deserve.",
        "Paint me a gun my love.",
        "Pull the trigger on me, baby.",
        "Blow me away.",
        "Why didn't you take your photographs with you?",
        "Look at everyone else you're killing with you.",
        "She sidewalks through the rain.",
        "There's a pulse but not even a murderous photograph.",
        "Think about being the hero, think about being the legend.",
        "Another one that went and forgot to return.",
        "Dining at a table for two, forget the expenses.",
        "Pack your tears in a suitcase and run away with my heart.",
        "I don't ever want to wake up.",
        "That bottle is no good anymore.",
        "It's shattered.",
        "Forgive me.",
        "I'd like to fade away, wipe me from your diary.",
        "I bet you felt so alive.",
        "But the ghost of me, it needs to die.",
        "Well, I'm not trying to stop you sir.",
        "It's just that we need everyone here accounted for.",
    ]
    whisper = [
        WordStamp("She", 9900, 10480), WordStamp("said", 10480, 11200), WordStamp("walked", 11200, 11960),
        WordStamp("through", 11960, 12480), WordStamp("the", 12480, 13200), WordStamp("rain", 13200, 13940),
        WordStamp("There's", 23340, 23440), WordStamp("a", 23440, 24000), WordStamp("not", 25540, 26260),
        WordStamp("even", 26260, 27220), WordStamp("murderous", 28280, 30840),
        WordStamp("your", 51760, 52240), WordStamp("tears", 52240, 53060), WordStamp("in", 53060, 53600),
        WordStamp("my", 60470, 61250), WordStamp("heart", 61250, 61950),
        WordStamp("I", 78240, 78840), WordStamp("don't", 78840, 79700), WordStamp("ever", 79700, 80500),
        WordStamp("want", 80620, 82060), WordStamp("to", 82060, 82660), WordStamp("wake", 82660, 83440),
        WordStamp("up", 83440, 84220),
        WordStamp("That", 84220, 85280), WordStamp("no", 87850, 88790), WordStamp("anymore", 89350, 90930),
        WordStamp("It's", 91770, 92470), WordStamp("forgive", 93450, 94130), WordStamp("me", 94130, 95050),
        # Repeated outro word 'me' must NOT falsely anchor line 16 ("...wipe me from your diary").
        WordStamp("forgive", 97260, 100500), WordStamp("me", 100500, 101560),
    ]
    # Instrumental intro 0..9s, active vocals 9..102s, instrumental outro 102..113s.
    vocal = _synth_vocal(113, [(10, 101)])
    span = detect_trimmed_slice(full_lines, whisper, vocal_mono=vocal)
    assert span.trimmed is True
    assert span.start_idx == 6
    assert span.end_idx == 16
    assert span.trimmed_start_lines == 6
    assert span.trimmed_end_lines == 5
    assert span.kept_lines == 10
    assert span.total_lines == 21

    aligned = align_lyrics(full_lines, whisper, vocal_mono=vocal)
    assert aligned.trimmed is True
    assert len(aligned.aligned_lines) == 10
    assert aligned.aligned_lines[0]["text"] == "She sidewalks through the rain."
    assert aligned.aligned_lines[-1]["text"] == "Forgive me."


def test_detect_trimmed_slice_respects_active_vocal_energy():
    lines = [f"verse line number {i} with enough words here" for i in range(10)]
    # Whisper only understood lines 4..9 starting at 40s, but BS-RoFormer hears vocals throughout 5..39s!
    whisper = [
        WordStamp(tok, 40_000 + (li - 4) * 4000 + wi * 300, 40_000 + (li - 4) * 4000 + wi * 300 + 240)
        for li in range(4, 10)
        for wi, tok in enumerate(lines[li].split())
    ]
    vocal_present = _synth_vocal(70, [(5, 65)])
    span_full = detect_trimmed_slice(lines, whisper, vocal_mono=vocal_present)
    assert span_full.trimmed is False

    # Same lyrics, but intro 0..39s is pure instrumental (no vocal energy) -> leading lines ARE cut!
    vocal_silent_intro = _synth_vocal(70, [(40, 65)])
    span_cut = detect_trimmed_slice(lines, whisper, vocal_mono=vocal_silent_intro)
    assert span_cut.trimmed is True
    assert span_cut.trimmed_start_lines == 4
    assert span_cut.trimmed_end_lines == 0


def test_detect_trimmed_slice_blocks_when_duration_matches_expected():
    lines = [f"unique verse lyric line {i} singing through the night" for i in range(10)]
    whisper = [
        WordStamp(tok, 40_000 + (li - 4) * 4000 + wi * 300, 40_000 + (li - 4) * 4000 + wi * 300 + 240)
        for li in range(4, 10)
        for wi, tok in enumerate(lines[li].split())
    ]
    # Audio is 70s and expected catalog duration is 72s (within +-8s) -> NOT a trimmed slice!
    vocal_silent_intro = _synth_vocal(70, [(40, 65)])
    span = detect_trimmed_slice(lines, whisper, vocal_mono=vocal_silent_intro, expected_duration_ms=72_000)
    assert span.trimmed is False
    aligned = align_lyrics(lines, whisper, vocal_mono=vocal_silent_intro, expected_duration_ms=72_000)
    assert aligned.trimmed is False
    assert len(aligned.aligned_lines) == len(lines)


def test_detect_trimmed_slice_blocks_repeated_chorus_jump():
    # Repeated chorus song where Whisper skips verse 1 and matches chorus 2 -> must NOT trim!
    chorus = [
        "Hold on to the fire burning bright",
        "Dancing in the midnight neon light",
        "Never gonna let this feeling go",
        "Singing every word we used to know",
    ]
    verse = [
        "Walking down the quiet empty street",
        "Listening to the rhythm of my feet",
        "Shadows stretch across the silver floor",
        "Waiting for a knock upon the door",
    ]
    lines = chorus + verse + chorus + verse
    # Whisper misses the first 4 lines, matches chorus at 10s, then jumps 25s to later chorus at 45s.
    whisper = []
    for li in range(8, 12):
        for wi, tok in enumerate(lines[li].split()):
            t0 = 10_000 + (li - 8) * 1500 + wi * 200
            whisper.append(WordStamp(tok, t0, t0 + 180))
    for li in range(12, 16):
        for wi, tok in enumerate(lines[li].split()):
            t0 = 45_000 + (li - 12) * 1500 + wi * 200
            whisper.append(WordStamp(tok, t0, t0 + 180))
    vocal = _synth_vocal(80, [(10, 60)])
    span = detect_trimmed_slice(lines, whisper, vocal_mono=vocal)
    assert span.trimmed is False


def test_estimate_mms_window_crops_unscripted_intro_skit_and_guards_forced_jump():
    from app.vocal_align import estimate_mms_window_ms

    lyrics = [
        "Это Philippe Patek это мой турбо Benz",
        "Мы на рублёвке man курим жирный стиль",
        "Это Philippe Patek это мой турбо Benz",
        "Мы на рублёвке man курим жирный стиль",
        "Это Patek Philippe мы весь город зажгли",
        "На мне костюм на нём костюм мы не твои братаны",
        "В округе так много звёзд прыгнуть хотят в облака",
        "Работаю много не на заводе деньги идут",
    ]
    line_starts = [29_570 + i * 3600 for i in range(len(lyrics))]
    skit_words = [
        WordStamp(tok, 11_200 + i * 420, 11_500 + i * 420)
        for i, tok in enumerate(
            "У меня текут руки потому что последним подарком твоей подруги были часики стоимостью больше".split()
        )
    ]
    sung_words = [
        WordStamp(tok, line_starts[li] + wi * 320, line_starts[li] + wi * 320 + 250)
        for li, ln in enumerate(lyrics)
        for wi, tok in enumerate(ln.split())
    ]
    whisper = skit_words + sung_words

    crop_start, crop_end = estimate_mms_window_ms(
        lyrics, whisper, existing_line_starts_ms=line_starts, total_ms=198_000,
    )
    assert 27_500 <= crop_start <= 28_600
    assert crop_end <= 198_000

    # Plain-text mode (no existing_line_starts_ms) also crops the unscripted 11s..27s skit cleanly
    plain_start, _ = estimate_mms_window_ms(lyrics, whisper, existing_line_starts_ms=None, total_ms=198_000)
    assert 27_500 <= plain_start <= 28_600

    # If stale forced_spans still drifted onto 11.9s..26.8s on lines 0..4, align_lyrics rejects the drifted forced spans
    bad_forced: list[tuple[int, int]] = []
    for li, ln in enumerate(lyrics):
        base = (11_900 + li * 3000) if li < 5 else line_starts[li]
        for wi, _tok in enumerate(ln.split()):
            bad_forced.append((base + wi * 240, base + wi * 240 + 200))
    out = align_lyrics(lyrics, whisper, existing_line_starts_ms=line_starts, forced_spans=bad_forced)
    assert out.forced_aligned is False
    assert int(out.aligned_lines[0]["t"]) >= 29_000
