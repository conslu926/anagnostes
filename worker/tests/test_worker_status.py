"""state/worker-status.json writer (ARCHITECTURE §2.6): throttling, shape, failures, threads."""

import json
import threading
import time

from anagnostes import worker_status as ws
from anagnostes.worker_status import RateEstimator, WorkerStatus


class Clock:
    def __init__(self) -> None:
        self.t = 100.0

    def __call__(self) -> float:
        return self.t


class Drive:
    def __init__(self) -> None:
        self.writes: list[dict] = []
        self.fail = 0

    def put_state_file(self, name: str, data: bytes) -> None:
        assert name == "worker-status.json"
        if self.fail:
            self.fail -= 1
            raise OSError("offline")
        self.writes.append(json.loads(data))


def converting(progress=0.1, part=1, queue=()):
    cur = {"inbox": "Dark Age.epub", "item": "dark-age-3503e678", "title": "Dark Age",
           "part": part, "partsTotal": 56, "progress": progress}  # fmt: skip
    return {"state": "converting", "message": "", "current": cur, "queue": list(queue)}


def make(drive=None, clock=None):
    drive = drive or Drive()
    clock = clock or Clock()
    st = WorkerStatus(lambda: drive, threaded=False, shared=lambda: drive, clock=clock,
                      now_iso=lambda: "2026-12-03T02:15:03Z")  # fmt: skip
    return st, drive, clock


def test_shape_matches_the_contract():
    st, drive, _ = make()
    st.update(converting(queue=[{"inbox": "Short.txt", "kind": "article"}]))
    (doc,) = drive.writes
    assert list(doc) == ["version", "state", "message", "updated", "current", "queue"]
    assert doc["version"] == 1 and doc["state"] == "converting" and doc["message"] == ""
    assert doc["updated"] == "2026-12-03T02:15:03Z"
    assert doc["current"]["item"] == "dark-age-3503e678" and doc["current"]["partsTotal"] == 56
    assert doc["queue"] == [{"inbox": "Short.txt", "kind": "article"}]
    st.update({"state": "idle", "message": None, "current": None, "queue": []})
    assert drive.writes[-1]["current"] is None and drive.writes[-1]["message"] == ""


def test_progress_is_written_at_most_every_20_s_state_changes_at_once():
    st, drive, clock = make()
    st.update(converting(0.10))
    for i in range(1, 20):  # a progress report every second
        clock.t += 1
        st.update(converting(0.10 + i / 1000))
    assert len(drive.writes) == 1
    clock.t += 1  # 20 s after the first write
    st.update(converting(0.2, part=2))
    assert len(drive.writes) == 2 and drive.writes[-1]["current"]["part"] == 2
    clock.t += 1
    st.update({"state": "idle", "message": "", "current": None, "queue": []})  # state change
    assert len(drive.writes) == 3 and drive.writes[-1]["state"] == "idle"
    clock.t += 1
    st.update({**converting(0.0), "current": {**converting()["current"], "item": "other-1"}})
    assert len(drive.writes) == 4  # a new current item is a state change too


def test_queue_change_is_written_at_once():
    st, drive, clock = make()
    st.update(converting())
    clock.t += 1
    st.update(converting(queue=[{"inbox": "Short.txt", "kind": "article"}]))
    assert len(drive.writes) == 2


def test_unchanged_status_is_skipped_but_converting_keeps_a_heartbeat():
    st, drive, clock = make()
    st.update({"state": "idle", "message": "", "current": None, "queue": []})
    for _ in range(10):
        clock.t += 30
        st.update({"state": "idle", "message": "", "current": None, "queue": []})
        st.tick()
    assert len(drive.writes) == 1  # idle and unchanged: never rewritten
    st.update(converting())
    clock.t += ws.HEARTBEAT_S - 1
    st.tick()
    assert len(drive.writes) == 2
    clock.t += 1
    st.tick()  # unchanged, but the app needs `updated` younger than 3 minutes while converting
    assert len(drive.writes) == 3
    assert ws.HEARTBEAT_S < 180


def test_a_throttled_progress_is_written_later_by_tick():
    st, drive, clock = make()
    st.update(converting(0.1))
    clock.t += 5
    st.update(converting(0.2))
    assert len(drive.writes) == 1
    clock.t += 15
    st.tick()
    assert len(drive.writes) == 2 and drive.writes[-1]["current"]["progress"] == 0.2


def test_failures_are_quiet_and_retried():
    st, drive, clock = make()
    drive.fail = 1
    st.update(converting())  # fails: logged, not raised
    assert drive.writes == []
    clock.t += 1
    st.update({"state": "idle", "message": "", "current": None, "queue": []})
    assert drive.writes == []  # waits RETRY_S before trying again
    clock.t += ws.RETRY_S
    st.tick()
    assert [w["state"] for w in drive.writes] == ["idle"]


def test_no_connection_is_not_an_error():
    st = WorkerStatus(lambda: None, threaded=False, shared=lambda: None, clock=Clock())
    st.update(converting())
    st.tick()
    assert st.writes == 0


def test_threaded_update_never_waits_for_drive():
    gate = threading.Event()

    class Slow(Drive):
        def put_state_file(self, name, data):
            gate.wait(5)
            super().put_state_file(name, data)

    drive = Slow()
    st = WorkerStatus(lambda: drive, threaded=True)
    t0 = time.perf_counter()
    for i in range(5):
        st.update(converting(i / 10))
    assert time.perf_counter() - t0 < 0.5  # Drive is stuck, yet update returned at once
    gate.set()
    st.update({"state": "idle", "message": "", "current": None, "queue": []})
    st.flush(timeout=5)
    st.close()
    assert drive.writes and drive.writes[-1]["state"] == "idle"


def test_rate_estimator():
    r = RateEstimator()
    assert r.eta() is None
    r.observe(0, 0.0)
    r.observe(0.0, 0.3)  # restored from checkpoints at once: not speed
    r.observe(30, 0.4)
    assert r.eta() is None  # under a minute of real work: no guess yet
    r.observe(60, 0.5)
    assert r.eta() == 150  # 0.2 done in 60 s of real work; 0.5 left


def test_flush_writes_its_own_body_even_right_after_a_write():
    st, drive, _ = make()
    st.update({"state": "idle", "message": "", "current": None, "queue": []})
    st.update(converting(0.2))  # a state change: written at once
    st.update(converting(0.3))  # progress only, within 20 s: held back
    assert drive.writes[-1]["current"]["progress"] == 0.2
    # An earlier body was sent, but flush is only done once *its* body is in the file.
    assert st.flush() is True
    assert drive.writes[-1]["current"]["progress"] == 0.3


def test_threaded_flush_waits_for_the_last_update():
    gate = threading.Event()

    class Slow(Drive):
        def put_state_file(self, name, data):
            gate.wait(5)
            super().put_state_file(name, data)

    drive = Slow()
    st = WorkerStatus(lambda: drive, threaded=True)
    st.update(converting(0.1))
    st.update({"state": "idle", "message": "stopped", "current": None, "queue": []})
    gate.set()
    assert st.flush(timeout=5) is True
    st.close()
    assert drive.writes[-1]["message"] == "stopped"


def test_rate_estimator_rebase_is_not_counted_as_speed():
    r = RateEstimator()
    r.observe(0.0, 0.0)
    r.rebase(100.0, 0.5)  # half the book reused from the earlier conversion in 100 s
    r.observe(160.0, 0.6)  # then 10 % synthesized in 60 s
    assert r.eta() == 240  # 40 % left at 10 % per minute; the reused half says nothing
