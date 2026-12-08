"""Pronunciation fixes from the app: `state/pronunciations-<deviceId>.json` (ARCHITECTURE §2.7).

Each device owns one file; the worker reads them all at the start of a job, merges them with its
last good merge (`worker/state/pronunciations-app.json`, also used when Drive is unreachable)
and layers the result over pronunciations.toml (`Pronouncer.with_app`). The worker never writes
the device files.

Parsing is tolerant: a file or entry that does not fit the format is skipped with a log line,
never an error, because one bad file on Drive must not stop every conversion.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from anagnostes import formats
from anagnostes.models import Lang

log = logging.getLogger(__name__)

PREFIX = "pronunciations-"  # state/pronunciations-<deviceId>.json
VERSION = 1
MAX_KEY = 60
MAX_SAY = 200
_LANGS: tuple[Lang, ...] = ("en", "fr")

Entries = dict[str, dict]  # "<lang>:<written form>" -> {"say", "updated", "deleted"}


def _when(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        t = datetime.fromisoformat(value)
    except ValueError:
        return None
    return t if t.tzinfo is not None else t.replace(tzinfo=UTC)


def _entry_problem(key: Any, value: Any) -> str | None:
    """Why this entry cannot be used, or None when it is fine."""
    if not isinstance(key, str) or ":" not in key:
        return "the key is not '<lang>:<word>'"
    lang, word = key.split(":", 1)
    if lang not in _LANGS:
        return f"unknown language {lang!r}"
    if not 1 <= len(word.strip()) <= MAX_KEY:
        return f"the written form must be 1-{MAX_KEY} characters"
    if not isinstance(value, dict):
        return "the entry is not an object"
    if _when(value.get("updated")) is None:
        return "'updated' is not an ISO time"
    deleted = value.get("deleted", False)
    if deleted is not None and not isinstance(deleted, bool):
        return "'deleted' is not true or false"
    say = value.get("say")
    if not deleted and not (isinstance(say, str) and 1 <= len(say.strip()) <= MAX_SAY):
        return f"'say' must be 1-{MAX_SAY} characters"
    return None


def parse(obj: Any, where: str) -> Entries:
    """The usable entries of one file's parsed JSON (bad ones are logged and skipped)."""
    if not isinstance(obj, dict) or not isinstance(obj.get("entries"), dict):
        log.warning("%s: not a pronunciations file (no 'entries' object); skipped", where)
        return {}
    if obj.get("version", VERSION) != VERSION:
        log.warning("%s: unknown version %r; skipped", where, obj.get("version"))
        return {}
    out: Entries = {}
    for key, value in obj["entries"].items():
        problem = _entry_problem(key, value)
        if problem:
            log.warning("%s: entry %r skipped (%s)", where, key, problem)
            continue
        out[key] = dict(value)
    return out


def parse_bytes(data: bytes, where: str) -> Entries:
    try:
        obj = json.loads(data.decode("utf-8-sig"))
    except (UnicodeDecodeError, ValueError) as e:
        log.warning("%s: not valid JSON (%s); skipped", where, e)
        return {}
    return parse(obj, where)


def _canonical(value: dict) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _rank(value: dict) -> tuple[datetime, bool, str]:
    """Newest `updated` wins; on a tie a deletion, then the larger canonical JSON (§2.7)."""
    return (_when(value.get("updated")) or datetime.min.replace(tzinfo=UTC),
            value.get("deleted") is True, _canonical(value))  # fmt: skip


def merge(*sources: Entries) -> Entries:
    """Merge entry sets key by key; every device that applies these rules picks the same winner."""
    out: Entries = {}
    for entries in sources:
        for key, value in entries.items():
            old = out.get(key)
            if old is None or _rank(value) > _rank(old):
                out[key] = value
    return dict(sorted(out.items()))


def _match_key(word: str) -> str:
    # pronounce.py matches ignoring capitals and with any run of spaces between words.
    return " ".join(word.split()).lower()


def layer(entries: Entries) -> dict[Lang, dict[str, str]]:
    """The live app fixes per language: {lang: {written form: say}}.

    Keys that differ only in capitals are one entry for matching: the newest of them decides,
    so a deletion of "mustang" also takes down an older "Mustang". Deleted entries are left out
    (they only remove the app layer; pronunciations.toml shows through again)."""
    best: dict[tuple[str, str], tuple[str, dict]] = {}
    for key, value in entries.items():
        lang, word = key.split(":", 1)
        group = (lang, _match_key(word))
        old = best.get(group)
        if old is None or _rank(value) > _rank(old[1]):
            best[group] = (word, value)
    out: dict[Lang, dict[str, str]] = {lang: {} for lang in _LANGS}
    for (lang, _), (word, value) in sorted(best.items()):
        if value.get("deleted") is not True:
            out[lang][" ".join(word.split())] = value["say"].strip()  # type: ignore[index]
    return out


def document(entries: Entries) -> dict:
    return {"version": VERSION, "entries": entries}


def load_cache(path: Path | None) -> Entries:
    """The last good merge; empty when there is none (or it is unreadable)."""
    if path is None or not Path(path).is_file():
        return {}
    try:
        data = Path(path).read_bytes()
    except OSError as e:
        log.warning("Cannot read %s (%s); no app pronunciation fixes", path, e)
        return {}
    return parse_bytes(data, Path(path).name)


def save_cache(path: Path, entries: Entries) -> None:
    formats.atomic_write_json(path, document(entries))
