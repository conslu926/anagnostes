"""Join synthesized pieces into sentences and sentences into a part, with exact timing."""

from __future__ import annotations

import numpy as np

from anagnostes.config import AudioCfg
from anagnostes.models import Role, SentenceUnit, Unit


def _silence(seconds: float, sr: int) -> np.ndarray:
    return np.zeros(max(0, round(seconds * sr)), dtype=np.float32)


def join_pieces(pieces: list[np.ndarray], roles: list[Role], sr: int, cfg: AudioCfg) -> np.ndarray:
    """Concatenate the pieces of one sentence; a longer gap where the role changes."""
    if len(pieces) != len(roles):
        raise ValueError(f"{len(pieces)} pieces but {len(roles)} roles")
    if not pieces:
        raise ValueError("no pieces to join")
    parts: list[np.ndarray] = []
    for i, p in enumerate(pieces):
        if i:
            gap = cfg.role_switch_gap_s if roles[i] != roles[i - 1] else cfg.piece_gap_s
            parts.append(_silence(gap, sr))
        parts.append(np.asarray(p, dtype=np.float32))
    return np.concatenate(parts)


def pause_after(units: list[Unit], cfg: AudioCfg) -> list[float]:
    """One pause per SentenceUnit (footnotes are skipped); 0 after the last sentence."""
    sentences = [u for u in units if isinstance(u, SentenceUnit)]
    out: list[float] = []
    for i, s in enumerate(sentences):
        if i == len(sentences) - 1:
            out.append(0.0)
        elif s.kind == "heading":
            out.append(cfg.heading_pause_s)
        elif sentences[i + 1].paragraph != s.paragraph:
            out.append(cfg.paragraph_pause_s)
        else:
            out.append(cfg.sentence_pause_s)
    return out


def assemble_part(
    sentences: list[np.ndarray], pauses: list[float], sr: int
) -> tuple[np.ndarray, list[tuple[float, float]]]:
    """Mono float32 PCM of the part and each sentence's (start, end) seconds from sample counts."""
    if len(sentences) != len(pauses):
        raise ValueError(f"{len(sentences)} sentences but {len(pauses)} pauses")
    chunks: list[np.ndarray] = []
    times: list[tuple[float, float]] = []
    pos = 0
    for i, (audio, pause) in enumerate(zip(sentences, pauses, strict=True)):
        a = np.asarray(audio, dtype=np.float32).reshape(-1)
        if a.size == 0:
            raise ValueError(f"sentence {i} has empty audio")
        if not np.isfinite(a).all():
            raise ValueError(f"sentence {i} has non-finite samples (NaN or inf)")
        times.append((pos / sr, (pos + a.size) / sr))
        chunks.append(a)
        pos += a.size
        gap = _silence(pause, sr)
        if gap.size:
            chunks.append(gap)
            pos += gap.size
    if not chunks:
        return np.zeros(0, dtype=np.float32), times
    return np.clip(np.concatenate(chunks), -1.0, 1.0), times
