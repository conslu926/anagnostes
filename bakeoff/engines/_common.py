"""Shared helpers for bake-off engine runners (see CONTRACT.md).

Only depends on numpy + soundfile so it also works in the engine-specific venvs.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Self

import numpy as np

REPO = Path(__file__).resolve().parents[2]
GAP_S = 0.30
HEADING_GAP_S = 0.60


def add_worker_to_path() -> None:
    """Make `anagnostes` importable even when the venv lacks the editable install."""
    worker = str(REPO / "worker")
    if worker not in sys.path:
        sys.path.insert(0, worker)


def parse_args(argv: list[str] | None = None, *, default_batch: int = 1,
               extra: list[tuple[str, dict]] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser()
    p.add_argument("--passage", type=Path, required=True)
    p.add_argument("--lang", choices=["en", "fr"], required=True)
    p.add_argument("--voice", required=True)
    p.add_argument("--ref-wav", type=Path)
    p.add_argument("--ref-text", type=Path)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--batch", type=int, default=default_batch)
    for flag, kw in extra or []:
        p.add_argument(flag, **kw)
    return p.parse_args(argv)


def load_passage(path: Path, lang: str) -> list[str]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    return [s for s in data[lang]]


def read_ref_text(path: Path | None) -> str:
    return Path(path).read_text(encoding="utf-8").strip() if path else ""


def join_clips(clips: list[np.ndarray], sr: int) -> np.ndarray:
    """Concatenate mono float clips with 0.30 s silence (0.60 s after the heading)."""
    parts: list[np.ndarray] = []
    for i, c in enumerate(clips):
        parts.append(np.asarray(c, dtype=np.float32).reshape(-1))
        if i < len(clips) - 1:
            gap = HEADING_GAP_S if i == 0 else GAP_S
            parts.append(np.zeros(round(gap * sr), dtype=np.float32))
    return np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)


class Timer:
    def __init__(self) -> None:
        self.seconds = 0.0

    def __enter__(self) -> Self:
        self._t = time.perf_counter()
        return self

    def __exit__(self, *exc) -> None:
        self.seconds = time.perf_counter() - self._t


def write_outputs(out: Path, *, engine: str, model: str, voice: str, lang: str, sr: int,
                  batch: int, clips: list[np.ndarray], compute_s: float, load_s: float,
                  vram_gb: float, notes: str = "") -> dict:
    import soundfile as sf

    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    audio = join_clips(clips, sr)
    sf.write(str(out / "clip.wav"), np.clip(audio, -1.0, 1.0), sr, subtype="PCM_16")
    sentences = [{"i": i, "seconds": round(len(np.asarray(c).reshape(-1)) / sr, 2)}
                 for i, c in enumerate(clips)]
    audio_s = len(audio) / sr
    stats = {
        "engine": engine, "model": model, "voice": voice, "lang": lang, "sample_rate": sr,
        "batch": batch, "audio_seconds": round(audio_s, 2),
        "compute_seconds": round(compute_s, 2),
        "realtime_factor": round(audio_s / compute_s, 2) if compute_s > 0 else 0.0,
        "load_seconds": round(load_s, 2), "vram_peak_gb": round(vram_gb, 2),
        "sentences": sentences, "notes": notes,
    }
    (out / "stats.json").write_text(json.dumps(stats, indent=2), encoding="utf-8")
    return stats


def main_guard(fn) -> None:
    """Run fn(); on error print a one-line message to stderr and exit non-zero."""
    try:
        fn()
    except Exception as e:  # noqa: BLE001
        msg = f"{type(e).__name__}: {e}".splitlines()[0][:300]
        print(msg, file=sys.stderr)
        sys.exit(1)
