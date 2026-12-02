"""MP3 encoding through ffmpeg (PCM piped on stdin, atomic output)."""

from __future__ import annotations

import logging
import os
import subprocess
from pathlib import Path

import numpy as np

from anagnostes.audio.reference import _ffmpeg

log = logging.getLogger(__name__)


class EncodeError(RuntimeError):
    """ffmpeg failed to encode."""


def encode_mp3(
    pcm: np.ndarray,
    sr: int,
    out: Path,
    bitrate: str = "64k",
    title: str | None = None,
    artist: str | None = None,
) -> float:
    """Encode mono float PCM to `out` atomically. Returns the duration from sample count."""
    out = Path(out)
    x = np.asarray(pcm, dtype=np.float32).reshape(-1)
    if x.size == 0:
        raise ValueError("cannot encode empty audio")
    if not np.isfinite(x).all():
        raise ValueError("audio has non-finite samples (NaN or inf)")
    data = np.round(np.clip(x, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    duration = len(x) / sr
    tmp = out.with_name(f".{out.name}.tmp")
    try:
        ffmpeg = _ffmpeg()
    except RuntimeError as e:
        raise EncodeError(f"ffmpeg not available: {e}") from e
    cmd = [ffmpeg, "-v", "error", "-nostdin", "-y",
           "-f", "s16le", "-ar", str(sr), "-ac", "1", "-i", "-",
           "-c:a", "libmp3lame", "-b:a", bitrate, "-ac", "1", "-ar", str(sr)]  # fmt: skip
    if title:
        cmd += ["-metadata", f"title={title}"]
    if artist:
        cmd += ["-metadata", f"artist={artist}"]
    cmd += ["-f", "mp3", str(tmp)]
    timeout = 120 + duration / 4  # encoding runs far faster than real time
    try:
        try:
            out.parent.mkdir(parents=True, exist_ok=True)
        except OSError as e:
            raise EncodeError(f"cannot create {out.parent}: {e}") from e
        try:
            proc = subprocess.run(cmd, input=data, capture_output=True, timeout=timeout,
                                  check=False)  # fmt: skip
        except subprocess.TimeoutExpired as e:
            raise EncodeError("ffmpeg timed out") from e
        except OSError as e:
            raise EncodeError(f"could not run ffmpeg: {e}") from e
        if proc.returncode != 0:
            lines = proc.stderr.decode("utf-8", "replace").strip().splitlines()
            raise EncodeError(lines[-1] if lines else f"ffmpeg exited with {proc.returncode}")
        try:
            os.replace(tmp, out)
        except OSError as e:
            raise EncodeError(f"could not write {out.name}: {e}") from e
    finally:
        tmp.unlink(missing_ok=True)
    return duration
