"""Single-instance guard for `python -m anagnostes run` (ARCHITECTURE.md §3.8).

Autostart at logon plus a manual start must not give two workers polling the same Inbox. The
guard is an OS byte-range lock on a lock file, held for the process lifetime: the OS drops it
when the process dies, however it dies, so a stale lock file never blocks the next start.
"""

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path
from types import TracebackType
from typing import Self

log = logging.getLogger(__name__)

LOCK_FILE = "worker.lock"


class AlreadyRunning(Exception):
    """Another process holds the lock."""


class InstanceLock:
    """`with InstanceLock(path):` raises AlreadyRunning when another process holds `path`."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._fd: int | None = None

    def acquire(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        # No O_TRUNC: truncating would touch a file another process may hold.
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o644)
        try:
            _lock(fd)
        except OSError as e:
            os.close(fd)
            raise AlreadyRunning(str(self.path)) from e
        self._fd = fd
        try:  # the pid is for humans only; the lock itself is what counts
            os.ftruncate(fd, 0)
            os.lseek(fd, 0, os.SEEK_SET)
            os.write(fd, f"{os.getpid()}\n".encode("ascii"))
        except OSError:
            pass

    def release(self) -> None:
        if self._fd is None:
            return
        fd, self._fd = self._fd, None
        try:
            _unlock(fd)
        except OSError:
            pass
        os.close(fd)

    def __enter__(self) -> Self:
        self.acquire()
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        self.release()


# Lock a single byte far past the pid text, so the holder can still rewrite the file and
# others can read it.
_LOCK_OFFSET = 1 << 20

if sys.platform == "win32":
    import msvcrt

    def _lock(fd: int) -> None:
        os.lseek(fd, _LOCK_OFFSET, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)  # non-blocking; OSError if held elsewhere

    def _unlock(fd: int) -> None:
        os.lseek(fd, _LOCK_OFFSET, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)

else:  # pragma: no cover - the worker runs on Windows; kept so tests run elsewhere
    import fcntl

    def _lock(fd: int) -> None:
        fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, _LOCK_OFFSET)

    def _unlock(fd: int) -> None:
        fcntl.lockf(fd, fcntl.LOCK_UN, 1, _LOCK_OFFSET)
