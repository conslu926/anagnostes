"""Job queue: articles before books, otherwise first come first served (ARCHITECTURE.md §3.4).

Priority is guessed before converting, from the file alone: EPUB is a book; a PDF is a book at
>= 30 pages, else an article; everything else is an article. Between parts the pipeline asks
`should_yield()`, which is true when a job with a better (lower) priority is waiting; the book
then stays queued and resumes later from its work dir.
"""

from __future__ import annotations

import itertools
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

ARTICLE = 0
BOOK = 1
PDF_BOOK_PAGES = 30


def pdf_page_count(path: Path) -> int:
    import pymupdf

    with pymupdf.open(str(path)) as doc:
        return doc.page_count


def guess_priority(path: Path, page_count: Callable[[Path], int] = pdf_page_count) -> int:
    ext = Path(path).suffix.lower()
    if ext == ".epub":
        return BOOK
    if ext == ".pdf":
        try:
            return BOOK if page_count(path) >= PDF_BOOK_PAGES else ARTICLE
        except Exception as e:  # noqa: BLE001 - an unreadable PDF fails fast in convert
            log.info("cannot count pages of %s (%s); treating it as an article", path.name, e)
            return ARTICLE
    return ARTICLE


@dataclass(order=True)
class _Entry:
    priority: int
    seq: int
    key: str = field(compare=False)
    job: Any = field(compare=False)
    not_before: float = field(default=float("-inf"), compare=False)


class Scheduler:
    """Ordered by (priority, arrival). `current` is the key of the job being converted.

    A deferred job (`defer`) goes to the back of its priority class and is not offered by
    `head()` (nor makes others yield) until its not-before time has passed."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._entries: dict[str, _Entry] = {}
        self._seq = itertools.count()
        self.current: str | None = None
        # Called by should_yield() before it looks at the queue, so new Inbox files are seen
        # while a long book converts. Must not raise.
        self.refresh: Callable[[], None] | None = None

    def __len__(self) -> int:
        return len(self._entries)

    def __contains__(self, key: object) -> bool:
        return key in self._entries

    def queued(self) -> list[str]:
        return [e.key for e in sorted(self._entries.values())]

    def add(self, key: str, job: Any, priority: int) -> bool:
        """Queue a job; False if the key is already queued."""
        if key in self._entries:
            return False
        self._entries[key] = _Entry(priority, next(self._seq), key, job)
        return True

    def remove(self, key: str) -> None:
        self._entries.pop(key, None)
        if self.current == key:
            self.current = None

    def job(self, key: str) -> Any:
        e = self._entries.get(key)
        return e.job if e else None

    def priority(self, key: str) -> int | None:
        e = self._entries.get(key)
        return e.priority if e else None

    def defer(self, key: str, until: float) -> None:
        """Retry `key` no earlier than `until` (clock time), behind its peers."""
        e = self._entries.get(key)
        if e is not None:
            e.seq = next(self._seq)
            e.not_before = until

    def _ready(self) -> list[_Entry]:
        now = self._clock()
        return [e for e in self._entries.values() if e.not_before <= now]

    def head(self) -> tuple[str, Any] | None:
        """The next job that may run now, or None (empty, or every job is deferred)."""
        ready = self._ready()
        if not ready:
            return None
        e = min(ready)
        return e.key, e.job

    def should_yield(self) -> bool:
        if self.refresh is not None:
            self.refresh()
        cur = self._entries.get(self.current) if self.current else None
        if cur is None:
            return False
        return any(e.priority < cur.priority for e in self._ready())
