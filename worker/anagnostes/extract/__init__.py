"""Extractors: input file -> Document."""

from __future__ import annotations

import logging
from pathlib import Path

from anagnostes.inputs import detect_input
from anagnostes.models import Document

log = logging.getLogger(__name__)


class ExtractError(Exception):
    """A readable reason why an input could not be turned into a Document."""


def extract(path: Path, title_hint: str | None = None) -> Document:
    path = Path(path)
    try:
        kind = detect_input(path)
    except ValueError as e:
        raise ExtractError(str(e)) from e
    if kind not in ("txt", "md"):
        raise ExtractError(f"{kind} input is not supported yet")
    try:
        from anagnostes.extract.text import extract_text

        return extract_text(path, title_hint=title_hint)
    except ExtractError:
        raise
    except Exception as e:  # one bad file must not crash the worker
        log.exception("extractor failed for %s", path.name)
        raise ExtractError(f"could not read {path.name}: {type(e).__name__}: {e}") from e
