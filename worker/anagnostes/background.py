"""Drive work that must not hold up synthesis (ARCHITECTURE.md §3.5 "Partial uploads").

A `SideWorker` runs Drive tasks one at a time on a daemon thread with its own Drive connection
(httplib2 connections are not thread-safe, so the main loop's one is never shared). Tasks are
keyed: a task submitted while an earlier one with the same key is still waiting replaces it,
because only the newest state of an item matters. With `threaded=False` (tests) every task runs
at once on the caller's thread with the caller's connection.
"""

from __future__ import annotations

import logging
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

log = logging.getLogger(__name__)
_SLICE_S = 1.0  # wait_idle re-checks that the thread is alive this often


@dataclass
class Task:
    run: Callable[[Any], None]  # called with a Drive connection
    drop: Callable[[], None] = lambda: None  # called instead when the task never runs


class Connection:
    """A lazily made Drive connection that is thrown away after a failure (so a refused
    token or a broken socket is not reused)."""

    def __init__(self, connect: Callable[[], Any]) -> None:
        self._connect = connect
        self._drive: Any = None

    def get(self) -> Any:
        if self._drive is None:
            self._drive = self._connect()
        return self._drive

    def reset(self) -> None:
        self._drive = None


class SideWorker:
    def __init__(self, name: str, connect: Callable[[], Any], *, threaded: bool = True,
                 shared: Callable[[], Any] | None = None) -> None:  # fmt: skip
        """`connect` makes this worker's own connection (threaded); `shared` returns the
        caller's connection, or None when it has none (unthreaded)."""
        self.name = name
        self._threaded = threaded
        self._conn = Connection(connect)
        self._shared = shared
        self._pending: OrderedDict[str, Task] = OrderedDict()
        self._running: str | None = None
        self._cond = threading.Condition()
        self._thread: threading.Thread | None = None
        self._closed = False

    def submit(self, key: str, task: Task) -> None:
        if not self._threaded:
            self._run(key, task)
            return
        dropped: list[Task] = []
        with self._cond:
            if self._closed:
                dropped.append(task)
            else:
                old = self._pending.pop(key, None)
                if old is not None:  # only the newest state of an item matters
                    dropped.append(old)
                self._pending[key] = task
                if self._thread is None or not self._thread.is_alive():  # first use, or died
                    self._thread = threading.Thread(target=self._loop, name=self.name,
                                                    daemon=True)  # fmt: skip
                    self._thread.start()
                self._cond.notify_all()
        for t in dropped:
            t.drop()

    def alive(self) -> bool:
        """True while a thread runs tasks (so a submitted task waits behind them)."""
        return self._threaded and self._thread is not None and self._thread.is_alive()

    def discard(self, key: str) -> None:
        """Forget a task for `key` that has not started."""
        with self._cond:
            old = self._pending.pop(key, None)
        if old is not None:
            old.drop()

    def wait_idle(self, key: str | None = None, timeout: float | None = None) -> bool:
        """Wait until nothing (for `key`, or at all) is waiting or running. False on timeout,
        or when the thread has died with work left (it would never finish it)."""

        def idle() -> bool:
            if key is None:
                return not self._pending and self._running is None
            return key not in self._pending and self._running != key

        deadline = None if timeout is None else time.monotonic() + timeout
        with self._cond:
            while not idle():
                if self._thread is None or not self._thread.is_alive():
                    return False  # never started (nothing to wait for) or died
                left = _SLICE_S if deadline is None else min(_SLICE_S, deadline - time.monotonic())
                if left <= 0:
                    return False
                self._cond.wait(left)
            return True

    def close(self, timeout: float | None = None) -> None:
        """Stop: waiting tasks are dropped, the running one may finish within `timeout`."""
        with self._cond:
            self._closed = True
            dropped = list(self._pending.values())
            self._pending.clear()
            self._cond.notify_all()
        for task in dropped:
            task.drop()
        if self._thread is not None:
            self._thread.join(timeout)

    def _drive(self) -> Any:
        if not self._threaded and self._shared is not None:
            return self._shared()
        return self._conn.get()

    def _run(self, key: str, task: Task) -> None:
        try:
            drive = self._drive()
        except Exception as e:  # noqa: BLE001 - e.g. offline or signed out
            log.debug("%s: no Drive connection for %s: %s", self.name, key, e)
            self._conn.reset()
            task.drop()  # it never runs; its drop does what it can without Drive
            return
        if drive is None:
            task.drop()
            return
        try:
            task.run(drive)
        except Exception as e:  # noqa: BLE001 - the task logs what it knows; never die
            log.debug("%s: task %s failed: %s: %s", self.name, key, type(e).__name__, e)
            self._conn.reset()

    def _loop(self) -> None:
        while True:
            with self._cond:
                self._cond.wait_for(lambda: self._pending or self._closed)
                if not self._pending:
                    return  # closed and drained
                key, task = self._pending.popitem(last=False)
                self._running = key
            try:
                self._run(key, task)
            finally:
                with self._cond:
                    self._running = None
                    self._cond.notify_all()
