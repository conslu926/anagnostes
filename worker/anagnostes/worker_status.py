"""`state/worker-status.json` on Drive: what the worker is doing, for the app (ARCHITECTURE.md
§2.6, §3.8).

The service hands every new status to `WorkerStatus.update`; the file is written:
- at once when the state, message, current item or queue changes;
- at most every MIN_INTERVAL_S when only the progress (part, progress, ETA) moved;
- not at all when nothing changed, except that while converting an unchanged status is
  rewritten every HEARTBEAT_S, because the app reads a `converting` file older than 3 minutes
  as "PC not responding" and one block of slow synthesis can take longer than that.
Writes happen on a daemon thread with its own Drive connection, so a slow or offline Drive
never holds up conversion; a failed write is logged quietly and retried after RETRY_S.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

from anagnostes.background import Connection

log = logging.getLogger(__name__)

FILE_NAME = "worker-status.json"
VERSION = 1
MIN_INTERVAL_S = 20.0
HEARTBEAT_S = 60.0
RETRY_S = 20.0
_TICK_S = 1.0
_KEY_CURRENT = ("inbox", "item", "title", "partsTotal")  # a change here is a state change


def _now_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _significant(body: dict) -> Any:
    cur = body.get("current")
    key_cur = None if cur is None else tuple(cur.get(k) for k in _KEY_CURRENT)
    return (body.get("state"), body.get("message"), key_cur, json.dumps(body.get("queue")))


def document(body: dict, updated: str) -> dict:
    """The file's content in the §2.6 key order."""
    return {
        "version": VERSION,
        "state": body.get("state", "idle"),
        "message": body.get("message") or "",
        "updated": updated,
        "current": body.get("current"),
        "queue": body.get("queue") or [],
    }


class WorkerStatus:
    def __init__(self, connect: Callable[[], Any], *, threaded: bool = True,
                 shared: Callable[[], Any] | None = None,
                 clock: Callable[[], float] = time.monotonic,
                 now_iso: Callable[[], str] = _now_iso) -> None:  # fmt: skip
        self._threaded = threaded
        self._conn = Connection(connect)
        self._shared = shared
        self._clock = clock
        self._now_iso = now_iso
        self._cond = threading.Condition()
        self._want: dict | None = None
        self._seq = 0  # bumped by every update
        self._sent_seq = 0  # the update the file now holds
        self._force = False
        self._sent: dict | None = None
        self._sent_at = float("-inf")
        self._retry_at = float("-inf")
        self._failing = False
        self._thread: threading.Thread | None = None
        self._closed = False
        self.writes = 0  # successful writes (for tests and logs)

    # ---- called by the service -----------------------------------------------------------------
    def update(self, body: dict) -> None:
        """Record the newest status; it is written when due. Never blocks on Drive (threaded)."""
        with self._cond:
            self._want = body
            self._seq += 1
            if self._threaded:
                if self._thread is None:
                    self._thread = threading.Thread(target=self._loop, name="worker-status",
                                                    daemon=True)  # fmt: skip
                    self._thread.start()
                self._cond.notify_all()
                return
        self._step()

    def tick(self) -> None:
        """Write a status that became due with time (unthreaded; the thread ticks itself)."""
        if not self._threaded:
            self._step()

    def flush(self, timeout: float = 5.0) -> bool:
        """Write the newest status now, unthrottled (used when the worker stops). True once
        the file holds that very update (not just some earlier one)."""
        with self._cond:
            target = self._seq
            self._force = True
            self._retry_at = float("-inf")
        if not self._threaded:
            self._step()
            return self._sent_seq >= target
        with self._cond:
            self._cond.notify_all()
            return self._cond.wait_for(lambda: self._sent_seq >= target or self._closed, timeout)

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()

    # ---- internals -----------------------------------------------------------------------------
    def _due(self, now: float) -> bool:
        want = self._want
        if want is None or now < self._retry_at:
            return False
        if self._force or self._sent is None or _significant(want) != _significant(self._sent):
            return True
        if want != self._sent:
            return now - self._sent_at >= MIN_INTERVAL_S
        return want.get("state") == "converting" and now - self._sent_at >= HEARTBEAT_S

    def _drive(self) -> Any:
        if not self._threaded and self._shared is not None:
            return self._shared()
        return self._conn.get()

    def _step(self) -> None:
        with self._cond:
            now = self._clock()
            if not self._due(now):
                return
            want, seq = self._want, self._seq
            assert want is not None
        data = json.dumps(document(want, self._now_iso()), ensure_ascii=False, indent=1) + "\n"
        try:
            drive = self._drive()
            if drive is None:  # no connection yet (unthreaded): try at the next update
                return
            drive.put_state_file(FILE_NAME, data.encode("utf-8"))
        except Exception as e:  # noqa: BLE001 - status is decoration; never break conversion
            (log.debug if self._failing else log.info)(
                "Could not write state/%s (%s: %s); will retry", FILE_NAME, type(e).__name__, e
            )
            self._failing = True
            self._conn.reset()
            with self._cond:
                self._retry_at = now + RETRY_S
            return
        with self._cond:
            self._failing = False
            self._sent, self._sent_at = want, now
            self._sent_seq = max(self._sent_seq, seq)
            if self._sent_seq == self._seq:
                self._force = False
            self.writes += 1
            self._cond.notify_all()

    def _loop(self) -> None:
        while True:
            with self._cond:
                if self._closed:
                    return
                self._cond.wait(_TICK_S)
                if self._closed:
                    return
            self._step()


class RateEstimator:
    """Seconds left for the current item, from the progress made so far in this run.

    Progress that arrives almost at once (blocks restored from checkpoints after a restart) is
    not counted as speed. No estimate until MIN_SPAN_S of real work has been seen."""

    MIN_SPAN_S = 60.0
    _INSTANT_S = 1.0

    def __init__(self) -> None:
        self._last: tuple[float, float] | None = None
        self._span = 0.0
        self._gained = 0.0

    def observe(self, t: float, fraction: float) -> None:
        if self._last is not None:
            dt, df = t - self._last[0], fraction - self._last[1]
            if dt >= self._INSTANT_S and df >= 0:
                self._span += dt
                self._gained += df
        self._last = (t, fraction)

    def rebase(self, t: float, fraction: float) -> None:
        """Progress that was not work (a part reused from the earlier conversion, however long
        its download took): move the baseline without counting it as speed."""
        self._last = (t, fraction)

    def eta(self) -> int | None:
        if self._last is None or self._span < self.MIN_SPAN_S or self._gained <= 0:
            return None
        left = max(0.0, 1.0 - self._last[1])
        return round(left * self._span / self._gained)
