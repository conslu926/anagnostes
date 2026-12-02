"""Split long segments into synthesis-sized chunks."""

from __future__ import annotations

import re

from anagnostes.models import Segment


def _split_text(text: str, max_chars: int) -> list[str]:
    if len(text) <= max_chars:
        return [text]
    clauses = [c for c in re.split(r"(?<=[,;:—–])\s+", text) if c]
    pieces: list[str] = []
    for c in clauses:
        while len(c) > max_chars:  # a clause too long on its own: cut at the last space
            cut = c.rfind(" ", 0, max_chars)
            cut = cut if cut > 0 else max_chars
            pieces.append(c[:cut])
            c = c[cut:].lstrip()
        if c:
            pieces.append(c)
    chunks: list[str] = []
    for p in pieces:
        if chunks and len(chunks[-1]) + 1 + len(p) <= max_chars:
            chunks[-1] += " " + p
        else:
            chunks.append(p)
    return chunks


def chunk_for_synthesis(seg: Segment, max_chars: int) -> list[Segment]:
    """Autoregressive TTS time grows with the longest item in a batch, so long segments are
    cut at clause punctuation (then word boundaries) into chunks of at most ~max_chars."""
    return [Segment(t, seg.role) for t in _split_text(seg.text, max_chars)]
