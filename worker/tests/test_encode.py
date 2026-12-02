import subprocess

import numpy as np
import pytest

from anagnostes.audio.encode import EncodeError, encode_mp3
from anagnostes.audio.reference import _ffmpeg, decode_audio

SR = 24000


def test_encode_roundtrip(tmp_path):
    t = np.arange(3 * SR) / SR
    pcm = (0.5 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
    out = tmp_path / "a.mp3"
    dur = encode_mp3(pcm, SR, out, "64k", title="T", artist="A")
    assert dur == 3.0
    assert out.stat().st_size > 1000
    assert [p.name for p in tmp_path.iterdir()] == ["a.mp3"]
    y = decode_audio(out, SR)
    assert abs(len(y) / SR - 3.0) < 0.15
    info = subprocess.run([_ffmpeg(), "-i", str(out)], check=False, capture_output=True, text=True)
    assert "mono" in info.stderr and "title" in info.stderr.lower()


def test_encode_failure_leaves_nothing(tmp_path):
    out = tmp_path / "b.mp3"
    with pytest.raises(EncodeError):
        encode_mp3(np.zeros(SR, dtype=np.float32), SR, out, "bogus")
    assert list(tmp_path.iterdir()) == []


def test_bad_input_and_replace_failure(tmp_path, monkeypatch):
    import os

    with pytest.raises(ValueError):
        encode_mp3(np.zeros(0, dtype=np.float32), SR, tmp_path / "c.mp3")
    with pytest.raises(ValueError):
        encode_mp3(np.array([np.inf], dtype=np.float32), SR, tmp_path / "c.mp3")

    def boom(*a, **k):
        raise PermissionError("locked")

    monkeypatch.setattr(os, "replace", boom)
    with pytest.raises(EncodeError, match="locked"):
        encode_mp3(np.zeros(SR, dtype=np.float32), SR, tmp_path / "d.mp3")
    assert list(tmp_path.iterdir()) == []


def test_missing_ffmpeg(tmp_path, monkeypatch):
    import anagnostes.audio.encode as enc

    def none():
        raise RuntimeError("ffmpeg not found on PATH")

    monkeypatch.setattr(enc, "_ffmpeg", none)
    with pytest.raises(EncodeError, match="ffmpeg"):
        enc.encode_mp3(np.zeros(SR, dtype=np.float32), SR, tmp_path / "e.mp3")
