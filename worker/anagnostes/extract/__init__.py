"""Extractors: input file -> Document."""

from __future__ import annotations

import logging
from pathlib import Path

from anagnostes.inputs import detect_input
from anagnostes.models import Document

log = logging.getLogger(__name__)


class ExtractError(Exception):
    """A readable reason why an input could not be turned into a Document."""


class FetchError(ExtractError):
    """The source could not be fetched (e.g. a URL during a network outage); probably
    temporary, so the worker retries before giving up."""


def extract(path: Path, title_hint: str | None = None) -> Document:
    path = Path(path)
    try:
        kind = detect_input(path)
    except ValueError as e:
        raise ExtractError(str(e)) from e
    try:
        return _dispatch(kind, path, title_hint)
    except ExtractError:
        raise
    except Exception as e:  # one bad file must not crash the worker
        log.exception("extractor failed for %s", path.name)
        raise ExtractError(f"could not read {path.name}: {type(e).__name__}: {e}") from e


def _dispatch(kind: str, path: Path, title_hint: str | None) -> Document:
    # Imported lazily: each extractor pulls in its own library (lxml, PyMuPDF, trafilatura).
    if kind in ("txt", "md"):
        from anagnostes.extract.text import extract_text

        return extract_text(path, title_hint=title_hint)
    if kind == "epub":
        from anagnostes.extract.epub import extract_epub

        return extract_epub(path, title_hint=title_hint)
    if kind == "pdf":
        from anagnostes.extract.pdf import extract_pdf

        return extract_pdf(path, title_hint=title_hint)
    if kind == "html":
        from anagnostes.extract.html import extract_html

        return extract_html(path, title_hint=title_hint)
    if kind == "url":
        from anagnostes.extract.url import extract_url
        from anagnostes.inputs import read_url_file

        return extract_url(read_url_file(path), title_hint=None)  # the page names itself
    raise ExtractError(f"{kind} input is not supported")
