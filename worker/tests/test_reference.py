"""Tests for reference clip preparation. Synthetic audio only; nothing is written to voices/."""

import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from anagnostes.audio import reference as ref

SR = 22050
REPO = Path(__file__).resolve().parents[2]


def make_speech(seconds, f0=120.0, seed=0, pause_noise=1e-4, sr=SR):
    """Harmonic tones with syllable-rate AM in phrases separated by pauses."""
    rng = np.random.default_rng(seed)
    n = int(seconds * sr)
    y = rng.standard_normal(n).astype(np.float32) * pause_noise
    t_pos = 0.5
    while t_pos < seconds - 1.0:
        dur = min(rng.uniform(2.0, 4.0), seconds - t_pos - 0.3)
        t = np.arange(int(dur * sr)) / sr
        f = f0 * (1 + 0.08 * np.sin(2 * np.pi * 0.7 * t + rng.uniform(0, 6)))
        phase = 2 * np.pi * np.cumsum(f) / sr
        sig = sum(np.sin(k * phase) / k**0.8 for k in range(1, int(9000 / f0)))
        env = 0.55 + 0.45 * np.sin(2 * np.pi * 3.5 * t) ** 2
        fade = np.minimum(1, np.minimum(t, dur - t) / 0.03)
        sig = (sig * env * fade).astype(np.float32)
        i = int(t_pos * sr)
        y[i : i + len(sig)] += sig
        t_pos += dur + rng.uniform(0.6, 1.0)
    return (0.5 * y / np.abs(y).max()).astype(np.float32)


def write(tmp_path, y, name="clip.wav", sr=SR):
    p = tmp_path / name
    sf.write(str(p), y, sr)
    return p


def prep(tmp_path, y, name="clip"):
    src = write(tmp_path, y, f"{name}.wav")
    return ref.prepare_reference(src, tmp_path / "out", target_sr=SR, transcribe=False)


def codes(report, sev=None):
    return {f.code for f in report.findings if sev is None or f.severity == sev}


def test_clean_clip(tmp_path):
    r = prep(tmp_path, make_speech(45))
    assert r.ok
    assert 10 <= r.chosen_seconds <= 30
    assert not codes(r, "warn") - {"little_speech"}
    y, sr = sf.read(str(r.wav))
    assert sr == SR and y.ndim == 1
    assert sf.info(str(r.wav)).subtype == "PCM_16"
    # the chosen window is mostly speech and starts/ends in quiet
    assert np.abs(y[: int(0.05 * sr)]).max() < 0.05 * np.abs(y).max()
    data = json.loads((tmp_path / "out" / "clip.qc.json").read_text(encoding="utf-8"))
    assert data["ok"] and data["name"] == "clip"


def test_name_sanitized(tmp_path):
    src = write(tmp_path, make_speech(20), "my voice (1).wav")
    r = ref.prepare_reference(src, tmp_path / "out", target_sr=SR, transcribe=False)
    assert r.name == "my_voice__1_"


def test_clipping_flagged(tmp_path):
    y = np.clip(make_speech(45) * 4.0, -1, 1)
    r = prep(tmp_path, y)
    assert "clipping" in codes(r, "warn") | codes(r, "fail")


def test_noise_flagged(tmp_path):
    y = make_speech(45)
    y = y + np.random.default_rng(1).standard_normal(len(y)).astype(np.float32) * 0.08
    r = prep(tmp_path, y)
    assert "noise" in codes(r, "warn") | codes(r, "fail")
    clean = prep(tmp_path, make_speech(45), "clean")
    assert "noise" not in codes(clean, "warn") | codes(clean, "fail")


def test_background_chord_flagged(tmp_path):
    y = make_speech(45)
    t = np.arange(len(y)) / SR
    chord = sum(np.sin(2 * np.pi * f * t) for f in (261.6, 329.6, 392.0)) * 0.004
    r = prep(tmp_path, y + chord.astype(np.float32))
    assert "background_sound" in codes(r, "warn")


def _music_bed(n, level, sr=SR):
    """Four-note chord with vibrato and harmonics: a crude but realistic sustained music bed."""
    t = np.arange(n) / sr
    out = 0
    for f in (261.6, 329.6, 392.0, 523.2):
        ph = 2 * np.pi * f * t + 0.012 * f * np.sin(2 * np.pi * 5 * t)
        out = out + sum(np.sin(k * ph) / k for k in range(1, 6))
    return (out / np.abs(out).max() * level).astype(np.float32)


def test_music_under_noise_flagged(tmp_path):
    # Music bed buried in broadband noise of the same level, ~30 dB under the speech peaks.
    y = make_speech(45)
    rng = np.random.default_rng(3)
    lvl = 0.5 * 10 ** (-33 / 20)
    y = y + _music_bed(len(y), lvl) + (rng.standard_normal(len(y)) * lvl).astype(np.float32)
    assert "background_sound" in codes(prep(tmp_path, y), "warn")


def test_plain_noise_not_called_music(tmp_path):
    y = make_speech(45)
    rng = np.random.default_rng(4)
    y = y + (rng.standard_normal(len(y)) * 0.5 * 10 ** (-30 / 20)).astype(np.float32)
    assert "background_sound" not in codes(prep(tmp_path, y))


def test_denoise_lowers_noise_floor(tmp_path):
    rng = np.random.default_rng(5)
    y = make_speech(45)
    y = y + (rng.standard_normal(len(y)) * 0.5 * 10 ** (-28 / 20)).astype(np.float32)
    src = write(tmp_path, y, "noisy.wav")

    def pause_floor(path):
        x, sr = sf.read(str(path), dtype="float32")
        an = ref._analyse(x, sr)
        pw = 10 ** (an.db / 10)
        return 10 * np.log10(pw[ref._pause_mask(an.speech)].mean() / pw[an.speech].mean())

    plain = ref.prepare_reference(src, tmp_path / "a", target_sr=SR, transcribe=False,
                                  denoise=0.0)
    clean = ref.prepare_reference(src, tmp_path / "b", target_sr=SR, transcribe=False,
                                  denoise=0.75)
    assert "denoised" in codes(clean, "info") and "denoised" not in codes(plain)
    # Default (auto) cleans this noisy clip at the strong setting...
    auto = ref.prepare_reference(src, tmp_path / "c", target_sr=SR, transcribe=False)
    assert any(f.code == "denoised" and "0.90" in f.message for f in auto.findings)
    # ...but leaves a clean clip alone.
    quiet = prep(tmp_path, make_speech(45), name="quiet")
    assert "denoised" not in codes(quiet)
    # Pause frames include speech tails, so the measured drop is smaller than the real one
    # (5.7 dB here; 9 dB on a real outdoor recording at the same strength).
    assert pause_floor(clean.wav) < pause_floor(plain.wav) - 4


def test_two_speakers_flagged(tmp_path):
    a = make_speech(30, f0=110, seed=1)
    b = make_speech(30, f0=210, seed=2)
    r = prep(tmp_path, np.concatenate([a, b, a, b]))
    assert "multiple_speakers" in codes(r, "warn")


def test_too_little_speech_fails(tmp_path):
    r = prep(tmp_path, make_speech(6))
    assert not r.ok
    assert "too_little_speech" in codes(r, "fail")


def test_mp3_and_m4a_roundtrip(tmp_path):
    wav = write(tmp_path, make_speech(40), "src.wav")
    ff = ref._ffmpeg()
    for ext, args in (("mp3", ["-b:a", "128k"]), ("m4a", ["-c:a", "aac", "-b:a", "128k"])):
        enc = tmp_path / f"enc.{ext}"
        subprocess.run([ff, "-v", "error", "-y", "-i", str(wav), *args, str(enc)], check=True)
        r = ref.prepare_reference(enc, tmp_path / "out", target_sr=SR, transcribe=False)
        assert r.wav and r.wav.exists(), r.findings
        assert abs(r.source_seconds - 40) < 0.5
        assert 10 <= r.chosen_seconds <= 30


def test_loudness_and_peak(tmp_path):
    import pyloudnorm as pyln

    r = prep(tmp_path, make_speech(45) * 0.05)  # quiet source must be brought up
    y, sr = sf.read(str(r.wav))
    assert np.abs(y).max() <= 10 ** (-1 / 20) + 1e-3
    loud = pyln.Meter(sr).integrated_loudness(y)
    assert abs(loud - ref.TARGET_LUFS) < 1.5 or "loudness_limited" in codes(r)


def test_unreadable_file_reports_failure(tmp_path):
    bad = tmp_path / "bad.mp3"
    bad.write_bytes(b"not audio")
    r = ref.prepare_reference(bad, tmp_path / "out", target_sr=SR, transcribe=False)
    assert not r.ok and r.wav is None


@pytest.mark.gpu
def test_transcribe_standin(tmp_path):
    prepared = REPO / "voices" / "prepared"
    shutil.copy(prepared / "_standin.wav", tmp_path / "_standin.wav")
    expected = (prepared / "_standin.txt").read_text(encoding="utf-8")
    r = ref.prepare_reference(tmp_path / "_standin.wav", tmp_path / "out", target_sr=24000)
    ref.release_asr()
    assert r.language == "en"
    got = r.transcript.read_text(encoding="utf-8")

    def words(s):
        import re

        return set(re.findall(r"[a-z]+", s.lower()))

    w1, w2 = words(expected), words(got)
    assert len(w1 & w2) / len(w1) > 0.6, got


# ---- robustness -------------------------------------------------------------------------------
def test_silence_only_fails(tmp_path):
    r = prep(tmp_path, np.zeros(SR * 30, dtype=np.float32))
    assert not r.ok and r.wav is None
    assert "too_little_speech" in codes(r, "fail")
    assert (tmp_path / "out" / "clip.qc.json").exists()


def test_stereo_input(tmp_path):
    y = make_speech(45)
    st = np.stack([y, 0.5 * y], axis=1)
    p = tmp_path / "stereo.wav"
    sf.write(str(p), st, SR)
    r = ref.prepare_reference(p, tmp_path / "out", target_sr=SR, transcribe=False)
    assert r.ok, r.findings
    assert sf.info(str(r.wav)).channels == 1


@pytest.mark.parametrize("sr", [22050, 48000])
def test_output_sample_rate(tmp_path, sr):
    src = write(tmp_path, make_speech(40), "src.wav")
    r = ref.prepare_reference(src, tmp_path / "out", target_sr=sr, transcribe=False)
    assert r.ok and sf.info(str(r.wav)).samplerate == sr
    assert 10 <= r.chosen_seconds <= 30


def test_odd_source_sample_rate(tmp_path):
    p = write(tmp_path, make_speech(40, sr=11025), "odd.wav", sr=11025)
    r = ref.prepare_reference(p, tmp_path / "out", target_sr=SR, transcribe=False)
    assert r.wav and abs(r.source_seconds - 40) < 0.5


def test_empty_file_fails_and_writes_report(tmp_path):
    p = tmp_path / "empty.mp3"
    p.write_bytes(b"")
    r = ref.prepare_reference(p, tmp_path / "out", target_sr=SR, transcribe=False)
    assert not r.ok and "decode_failed" in codes(r, "fail")
    data = json.loads((tmp_path / "out" / "empty.qc.json").read_text(encoding="utf-8"))
    assert data["ok"] is False and data["wav"] is None


def test_stale_artefacts_removed(tmp_path):
    out = tmp_path / "out"
    out.mkdir()
    for ext in (".wav", ".txt", ".qc.json"):
        (out / f"clip{ext}").write_text("old", encoding="utf-8")
    r = prep(tmp_path, make_speech(6))  # fails: nothing new is published
    assert not r.ok
    assert not (out / "clip.wav").exists() and not (out / "clip.txt").exists()
    assert json.loads((out / "clip.qc.json").read_text(encoding="utf-8"))["ok"] is False
    assert not list(out.glob(".*.tmp"))


def test_scattered_speech_window_fails(tmp_path):
    gap = np.zeros(int(30 * SR), dtype=np.float32)
    y = np.concatenate([np.concatenate([make_speech(4, seed=i), gap]) for i in range(5)])
    r = prep(tmp_path, y)
    assert not r.ok and "too_little_speech" in codes(r, "fail")


def test_clipping_only_elsewhere_is_warn(tmp_path):
    y = make_speech(120)
    y[: 20 * SR] = np.clip(y[: 20 * SR] * 8, -1, 1)  # heavy clipping in the first 20 s only
    r = prep(tmp_path, y)
    assert r.ok, r.findings
    assert "clipping" in codes(r, "warn")


def test_long_source_truncated(tmp_path, monkeypatch):
    monkeypatch.setattr(ref, "MAX_ANALYSIS_S", 25.0)
    r = prep(tmp_path, make_speech(60))
    assert "analysis_truncated" in codes(r, "info")
    assert r.source_seconds <= 25.01


def test_cli_exit_codes_and_media_filter(tmp_path, monkeypatch):
    root = tmp_path / "repo"
    refdir = root / "voices" / "reference"
    refdir.mkdir(parents=True)
    write(refdir, make_speech(40), "good.wav")
    (refdir / ".gitkeep").write_text("", encoding="utf-8")
    (refdir / "README.md").write_text("notes", encoding="utf-8")
    monkeypatch.setattr(ref, "_repo_root", lambda: root)
    assert ref.main(["--no-transcribe"]) == 0
    prepared = root / "voices" / "prepared"
    assert sorted(p.name for p in prepared.iterdir()) == ["good.qc.json", "good.wav"]
    write(refdir, make_speech(6), "short.wav")
    assert ref.main(["--no-transcribe"]) == 1
    assert not (prepared / "short.wav").exists() and (prepared / "short.qc.json").exists()


def test_cli_name_collision(tmp_path, monkeypatch):
    root = tmp_path / "repo"
    refdir = root / "voices" / "reference"
    refdir.mkdir(parents=True)
    write(refdir, make_speech(40), "a b.wav")
    write(refdir, make_speech(40, seed=3), "a_b.wav")
    monkeypatch.setattr(ref, "_repo_root", lambda: root)
    assert ref.main(["--no-transcribe"]) == 0
    prepared = root / "voices" / "prepared"
    assert (prepared / "a_b.wav").exists() and (prepared / "a_b_2.wav").exists()
    notes = json.loads((prepared / "a_b_2.qc.json").read_text(encoding="utf-8"))["findings"]
    assert any(f["code"] == "name_collision" for f in notes)


def test_transcription_failure_is_fail(tmp_path, monkeypatch):
    def boom(x, sr):
        raise RuntimeError("no model")

    monkeypatch.setattr(ref, "transcribe_audio", boom)
    src = write(tmp_path, make_speech(40), "t.wav")
    r = ref.prepare_reference(src, tmp_path / "out", target_sr=SR, transcribe=True)
    assert not r.ok and "transcription_failed" in codes(r, "fail")
    assert r.wav is None and not (tmp_path / "out" / "t.wav").exists()
