"""Stable item ids: `<slug>-<8 hex of the source sha256>`."""

from __future__ import annotations

import hashlib
import re
import unicodedata
from pathlib import Path

_MAX_SLUG = 40


def make_id(title: str, source_sha256: str) -> str:
    folded = unicodedata.normalize("NFKD", title).encode("ascii", "ignore").decode("ascii")
    slug = re.sub(r"[^a-z0-9]+", "-", folded.lower()).strip("-")
    if len(slug) > _MAX_SLUG:
        cut = slug[:_MAX_SLUG]
        if slug[_MAX_SLUG] != "-" and "-" in cut:
            cut = cut.rsplit("-", 1)[0]
        slug = cut.strip("-")
    return f"{slug or 'item'}-{source_sha256[:8].lower()}"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()
