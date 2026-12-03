"""TTS engine tests: CPU-only fakes, plus opt-in GPU tests that really synthesize."""

from __future__ import annotations

import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
import soundfile as sf

from anagnostes.tts import registry
from anagnostes.tts.base import TTSError, finalize, plan_batches, trim_silence
from anagnostes.tts.kokoro_engine import KokoroEngine
from anagnostes.tts.qwen3_engine import Qwen3Engine

SR = 24000


def tone(secs: float, amp: float = 0.5) -> np.ndarray:
    t = np.arange(int(secs * SR)) / SR
    return (amp * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


# ---- base -------------------------------------------------------------------------------------
def test_trim_silence_keeps_50ms():
    x = np.concatenate([np.zeros(SR), tone(0.5), np.zeros(SR)])
    y = trim_silence(x, SR)
    assert abs(len(y) / SR - 0.6) < 0.01
    assert y.dtype == np.float32


def test_trim_silence_all_quiet_and_empty():
    assert len(trim_silence(np.zeros(1000, np.float32), SR)) == 0
    assert len(trim_silence(np.zeros(0, np.float32), SR)) == 0


def test_trim_silence_short_edges_untouched():
    x = np.concatenate([np.zeros(100), tone(0.2), np.zeros(100)])
    assert len(trim_silence(x, SR)) == len(x)


def test_plan_batches_covers_all_and_respects_limits():
    texts = ["a" * n for n in (500, 10, 20, 800, 30, 40, 5, 60, 70, 15)]
    batches = plan_batches(texts, max_batch=4, char_budget=1600)
    assert sorted(i for b in batches for i in b) == list(range(len(texts)))
    for b in batches:
        assert len(b) <= 4
        assert len(b) == 1 or len(texts[b[0]]) * len(b) <= 1600
    assert batches[0][0] == 3  # longest first


def test_plan_batches_long_runs_alone_and_empty():
    assert plan_batches(["x" * 2000, "y" * 10], 8, 1600) == [[0], [1]]
    assert plan_batches([], 8, 1600) == []


# ---- Qwen3 with a fake model ------------------------------------------------------------------
class FakeModel:
    def __init__(self, per_text):
        self.per_text = per_text  # callable(text, call_index) -> secs
        self.calls: list[list[str]] = []

    def create_voice_clone_prompt(self, ref_audio, ref_text):
        return [(ref_audio, ref_text)]

    def generate_voice_clone(self, text, language, voice_clone_prompt):
        assert len(voice_clone_prompt) == len(text) == len(language)
        self.calls.append(list(text))
        return [tone(self.per_text(t, len(self.calls))) for t in text], SR


@pytest.fixture
def voices_dir(tmp_path: Path) -> Path:
    for n in ("me", "me_dialogue", "_standin", "nolabel"):
        sf.write(tmp_path / f"{n}.wav", tone(0.3), SR)
    for n in ("me", "me_dialogue", "_standin", "orphan"):
        (tmp_path / f"{n}.txt").write_text("ref", encoding="utf-8")
    return tmp_path


def qwen(voices_dir, per_text, **kw) -> tuple[Qwen3Engine, FakeModel]:
    e = Qwen3Engine(voices_dir=voices_dir, **kw)
    e._model = FakeModel(per_text)
    return e, e._model


def test_qwen_voice_discovery(voices_dir):
    e = Qwen3Engine(voices_dir=voices_dir)
    assert e.voices("en") == ["me", "me_dialogue"]
    (voices_dir / "blank.wav").write_bytes(b"not audio")
    (voices_dir / "blank.txt").write_text("ref", encoding="utf-8")
    (voices_dir / "empty.txt").write_text("  ", encoding="utf-8")
    sf.write(voices_dir / "empty.wav", tone(0.3), SR)
    assert e.voices("en") == ["me", "me_dialogue"]
    assert e.voices("fr") == ["me", "me_dialogue"]
    assert Qwen3Engine(voices_dir=voices_dir / "missing").voices("en") == []
    assert e.name == "expressive" and e.sample_rate == 24000


def test_qwen_batch_order_preserved(voices_dir):
    texts = ["short one.", "a much longer sentence than the others here.", "mid length text"]
    e, m = qwen(voices_dir, lambda t, _: len(t) / 15.0, batch=8)
    out = e.synthesize_batch(texts, "me", "en")
    assert len(out) == 3
    for t, a in zip(texts, out):
        assert abs(len(a) / SR - len(t) / 15.0) < 0.02  # distinct lengths, in input order
    assert len(m.calls) == 1
    assert e._prompts.keys() == {"me"}
    e.synthesize_batch(texts, "me", "en")
    assert len(e._prompts) == 1


def test_qwen_retry_alone_then_ok(voices_dir):
    def secs(t, call):
        return 0.05 if (t.startswith("bad") and call == 1) else 1.0

    e, m = qwen(voices_dir, secs)
    out = e.synthesize_batch(["bad one here", "good one here"], "me", "en")
    assert all(0.9 < len(a) / SR < 1.2 for a in out)
    assert m.calls[-1] == ["bad one here"]


def test_qwen_retry_fails_raises_naming_text(voices_dir):
    e, _ = qwen(voices_dir, lambda t, _: 0.05)
    with pytest.raises(TTSError, match="doomed text"):
        e.synthesize("doomed text", "me", "en")


def test_qwen_validation(voices_dir):
    e, _ = qwen(voices_dir, lambda t, _: 1.0)
    with pytest.raises(ValueError):
        e.synthesize("  ", "me", "en")
    with pytest.raises(TTSError):
        e.synthesize("hello there", "nobody", "en")
    with pytest.raises(TTSError):
        e.synthesize("hello there", "me", "de")  # type: ignore[arg-type]


def test_qwen_speed_ignored_with_single_warning(voices_dir, caplog):
    e, _ = qwen(voices_dir, lambda t, _: 1.0)
    with caplog.at_level("WARNING"):
        e.synthesize("hello there", "me", "en", speed=1.2)
        e.synthesize("hello there", "me", "en", speed=1.2)
    assert sum("ignores speed" in r.message for r in caplog.records) == 1


def test_qwen_unusable_voice_raises(voices_dir):
    (voices_dir / "empty.txt").write_text(" ", encoding="utf-8")
    sf.write(voices_dir / "empty.wav", tone(0.3), SR)
    e, _ = qwen(voices_dir, lambda t, _: 1.0)
    with pytest.raises(TTSError, match="unusable"):
        e.synthesize("hello there", "empty", "en")


def test_qwen_oom_splits_batch(voices_dir):
    class OomModel(FakeModel):
        def generate_voice_clone(self, text, language, voice_clone_prompt):
            if len(text) > 1:
                self.calls.append(list(text))
                raise RuntimeError("HIP error: hipErrorOutOfMemory")
            return super().generate_voice_clone(text, language, voice_clone_prompt)

    e, _ = qwen(voices_dir, lambda t, _: 1.0)
    e._model = OomModel(lambda t, _: 1.0)
    out = e.synthesize_batch(["one two", "three four", "five six"], "me", "en")
    assert len(out) == 3 and all(len(a) > 0 for a in out)


def test_qwen_oom_single_item_raises(voices_dir):
    class AlwaysOom(FakeModel):
        def generate_voice_clone(self, text, language, voice_clone_prompt):
            raise RuntimeError("CUDA out of memory")

    e, _ = qwen(voices_dir, lambda t, _: 1.0)
    e._model = AlwaysOom(lambda t, _: 1.0)
    with pytest.raises(TTSError, match="alpha beta"):
        e.synthesize_batch(["alpha beta", "gamma"], "me", "en")


def test_qwen_other_error_propagates_immediately(voices_dir):
    class Broken(FakeModel):
        def generate_voice_clone(self, text, language, voice_clone_prompt):
            self.calls.append(list(text))
            raise ValueError("bug")

    e, _ = qwen(voices_dir, lambda t, _: 1.0)
    m = e._model = Broken(lambda t, _: 1.0)
    with pytest.raises(TTSError, match="bug"):
        e.synthesize_batch(["alpha beta", "gamma"], "me", "en")
    assert len(m.calls) == 1


def test_qwen_silent_output_retries_then_raises(voices_dir):
    class Silent(FakeModel):
        def generate_voice_clone(self, text, language, voice_clone_prompt):
            self.calls.append(list(text))
            return [np.zeros(SR, np.float32) for _ in text], SR

    e, _ = qwen(voices_dir, lambda t, _: 1.0)
    m = e._model = Silent(lambda t, _: 1.0)
    with pytest.raises(TTSError):
        e.synthesize("quiet words", "me", "en")
    assert len(m.calls) == 2


def test_finalize_clips_and_types():
    y = finalize(np.array([0, 3.0, -4.0, 0], dtype=np.float64), SR)
    assert y.dtype == np.float32 and y.ndim == 1 and y.max() == 1.0 and y.min() == -1.0
    assert finalize(np.zeros(100), SR).size == 0


# ---- Kokoro validation (no model) -------------------------------------------------------------
def test_kokoro_voices_and_validation():
    e = KokoroEngine()
    assert e.name == "simple" and e.sample_rate == 24000 and e.model_id == "hexgrad/Kokoro-82M"
    assert "bm_lewis" in e.voices("en") and len(e.voices("en")) == 8
    assert e.voices("fr") == ["ff_siwis"]
    with pytest.raises(TTSError):
        e.synthesize("Hello there.", "nope", "en")
    with pytest.raises(TTSError):
        e.synthesize("Bonjour.", "bm_lewis", "fr")  # voice does not match language
    with pytest.raises(ValueError):
        e.synthesize("", "bm_lewis", "en")
    for bad in (0.1, 3.0, float("nan"), float("inf")):
        with pytest.raises(TTSError, match="speed"):
            e.synthesize("Hello there.", "bm_lewis", "en", speed=bad)


# ---- registry ---------------------------------------------------------------------------------
class FakeEngine:
    def __init__(self):
        self.unloaded = 0

    def unload(self):
        self.unloaded += 1


def test_registry_caching_and_unload(monkeypatch, voices_dir):
    monkeypatch.setattr(registry, "_engines", {})
    cfg = SimpleNamespace(
        expressive=SimpleNamespace(model="Qwen/x", batch=4, char_budget=800),
        simple=SimpleNamespace(batch=3),
        voices_dir=voices_dir,
    )
    q = registry.get_engine("expressive", cfg)
    assert registry.get_engine("expressive", cfg) is q
    assert q.batch == 4 and q.char_budget == 800 and q.model_id == "Qwen/x"
    k = registry.get_engine("simple", cfg)
    assert isinstance(k, KokoroEngine) and registry.get_engine("simple", cfg) is k
    assert k.batch == 3

    a, b = FakeEngine(), FakeEngine()
    monkeypatch.setattr(registry, "_engines", {"simple": a, "expressive": b})
    registry.unload_others("simple")
    assert (a.unloaded, b.unloaded) == (0, 1)
    registry.unload_all()
    assert (a.unloaded, b.unloaded) == (1, 2)


# ---- GPU --------------------------------------------------------------------------------------
def _check_audio(a: np.ndarray, lo: float, hi: float) -> None:
    assert a.dtype == np.float32 and a.ndim == 1 and len(a) > 0
    assert lo < len(a) / SR < hi
    assert np.abs(a).max() <= 1.0
    loud = np.flatnonzero(np.abs(a) > 10 ** (-50 / 20))
    assert loud[0] <= 0.06 * SR
    assert len(a) - loud[-1] <= 0.06 * SR


@pytest.mark.gpu
def test_gpu_kokoro_en_fr():
    e = KokoroEngine()
    try:
        _check_audio(
            e.synthesize("The quick brown fox jumps over the lazy dog.", "bm_lewis", "en"), 1.5, 6
        )
        _check_audio(
            e.synthesize("Le renard brun saute par-dessus le chien paresseux.", "ff_siwis", "fr"),
            1.5,
            7,
        )
    finally:
        e.unload()


@pytest.mark.gpu
def test_gpu_qwen3_batch(capfd):
    voices = Path(__file__).resolve().parents[2] / "voices" / "prepared"
    e = Qwen3Engine(voices_dir=voices)
    texts = [
        "It was a bright cold day in April, and the clocks were striking thirteen.",
        "She closed the book and listened to the rain.",
        "Nothing moved.",
    ]
    try:
        e.load()
        e.synthesize_batch(["Warm up."], "me", "en")
        t0 = time.perf_counter()
        out = e.synthesize_batch(texts, "me", "en")
        dt = time.perf_counter() - t0
        total = sum(len(a) for a in out) / SR
        with capfd.disabled():
            print(f"\nQWEN3 batch of 3: {dt:.1f}s wall, {total:.1f}s audio, {total / dt:.2f}x RT")
        assert len(out) == 3
        _check_audio(out[0], 2.0, 9.0)
        _check_audio(out[1], 1.2, 7.0)
        _check_audio(out[2], 0.4, 4.0)
    finally:
        e.unload()
