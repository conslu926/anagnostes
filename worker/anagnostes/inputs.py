"""Input detection and filename tags (ARCHITECTURE.md §2.3)."""

from __future__ import annotations

import re
from pathlib import Path

from anagnostes.models import ItemHints, SourceType

_TAG = re.compile(r"^\s*\[([^\]]*)\]\s*")
_URL = re.compile(r"^https?://\S+$", re.IGNORECASE)
_EXT: dict[str, SourceType] = {
    ".epub": "epub",
    ".pdf": "pdf",
    ".html": "html",
    ".htm": "html",
    ".txt": "txt",
    ".md": "md",
    ".markdown": "md",
    ".url": "url",
}
_MAX_URL_FILE = 4096


def parse_hints(filename: str) -> tuple[ItemHints, str]:
    """Strip leading `[tag]`s (case-insensitive); unknown tags stay in the name."""
    hints = ItemHints()
    rest = filename
    while (m := _TAG.match(rest)) is not None:
        raw = m.group(1).strip()
        tag = raw.lower()
        if tag in ("fr", "en"):
            hints.language = tag  # type: ignore[assignment]
        elif tag in ("simple", "expressive"):
            hints.engine = tag  # type: ignore[assignment]
        elif tag.startswith("expressive:"):
            hints.engine = "expressive"
            voice = raw.split(":", 1)[1].strip()
            hints.voice = voice or None
        elif tag == "nodialogue":
            hints.dialogue = False
        else:
            break
        rest = rest[m.end() :]
    return hints, rest.strip()


def _read_head(path: Path) -> str:
    with Path(path).open("rb") as f:
        data = f.read(_MAX_URL_FILE + 1)
    return data[:_MAX_URL_FILE].decode("utf-8-sig", errors="replace") if len(data) else ""


def _url_only(text: str) -> str | None:
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if len(lines) == 1 and _URL.match(lines[0]):
        return lines[0]
    return None


def detect_input(path: Path) -> SourceType:
    path = Path(path)
    kind = _EXT.get(path.suffix.lower())
    if kind is None:
        raise ValueError(f"unsupported input type: {path.suffix or path.name!r}")
    if kind == "txt":
        with path.open("rb") as f:
            big = len(f.read(_MAX_URL_FILE + 1)) > _MAX_URL_FILE
        if not big and _url_only(_read_head(path)) is not None:
            return "url"
    return kind


def read_url_file(path: Path) -> str:
    """The URL from a `.url` shortcut or a URL-only `.txt`."""
    text = _read_head(Path(path))
    for line in text.splitlines():
        m = re.match(r"^\s*URL\s*=\s*(\S+)", line, re.IGNORECASE)
        if m and _URL.match(m.group(1)):
            return m.group(1)
    url = _url_only(text)
    if url is None:
        raise ValueError(f"no URL found in {Path(path).name}")
    return url
