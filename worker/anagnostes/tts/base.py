"""TTS engine protocol and shared helpers (ARCHITECTURE.md §3.3)."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

import numpy as np

from anagnostes.models import EngineName, Lang


class TTSError(Exception):
    """Unknown voice/language, or synthesis that failed after a retry."""


@runtime_checkable
class TTSEngine(Protocol):
    name: EngineName
    model_id: str
    sample_rate: int

    def load(self) -> None: ...

    def unload(self) -> None: ...

    def voices(self, lang: Lang) -> list[str]: ...

    def synthesize(self, text: str, voice: str, lang: Lang, speed: float = 1.0) -> np.ndarray: ...

    def synthesize_batch(
        self, texts: list[str], voice: str, lang: Lang, speed: float = 1.0
    ) -> list[np.ndarray]: ...


def trim_silence(
    x: np.ndarray, sr: int, keep_s: float = 0.05, threshold_db: float = -50.0
) -> np.ndarray:
    """Trim leading/trailing samples quieter than threshold_db, keeping keep_s on each side."""
    x = np.asarray(x, dtype=np.float32).reshape(-1)
    if x.size == 0:
        return x
    thr = 10.0 ** (threshold_db / 20.0)
    loud = np.flatnonzero(np.abs(x) > thr)
    if loud.size == 0:
        return x[:0]
    keep = round(keep_s * sr)
    start = max(0, int(loud[0]) - keep)
    end = min(x.size, int(loud[-1]) + 1 + keep)
    return x[start:end]


def plan_batches(texts: list[str], max_batch: int, char_budget: int) -> list[list[int]]:
    """Length-aware batches of indices into texts.

    Sort by length descending, then fill a batch while (longest chars) * (size) <= char_budget
    and size <= max_batch, so long texts run alone and short ones are batched together. A
    batch's first (longest) member is always accepted even if it alone exceeds the budget.
    """
    order = sorted(range(len(texts)), key=lambda i: len(texts[i]), reverse=True)
    batches: list[list[int]] = []
    cur: list[int] = []
    for i in order:
        if cur and (len(cur) + 1 > max_batch or len(texts[cur[0]]) * (len(cur) + 1) > char_budget):
            batches.append(cur)
            cur = []
        cur.append(i)
    if cur:
        batches.append(cur)
    return batches


def check_text(text: str) -> None:
    if not text or not text.strip():
        raise ValueError("empty text")


def finalize(x: np.ndarray, sr: int) -> np.ndarray:
    """Shared output path: 1-D float32 in [-1, 1], edge silence trimmed. May return empty."""
    x = np.nan_to_num(np.asarray(x, dtype=np.float32).reshape(-1))
    return np.clip(trim_silence(x, sr), -1.0, 1.0).astype(np.float32, copy=False)
