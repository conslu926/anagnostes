"""SideWorker: one background thread for Drive work that must not hold up synthesis."""

import threading
import time

import pytest

from anagnostes.background import SideWorker, Task


class Recorder:
    def __init__(self) -> None:
        self.ran: list[str] = []
        self.dropped: list[str] = []

    def task(self, name: str, gate: threading.Event | None = None, exc=None) -> Task:
        def run(drive):
            assert drive == "drive"
            if gate is not None:
                assert gate.wait(5)
            if exc is not None:
                raise exc
            self.ran.append(name)

        return Task(run, lambda: self.dropped.append(name))


def busy(worker: SideWorker, rec: Recorder, key="a"):
    """Occupy the thread with a task that runs until the returned gate is set."""
    gate, started = threading.Event(), threading.Event()
    t = rec.task(key, gate)
    inner = t.run
    t.run = lambda d: (started.set(), inner(d))  # type: ignore[method-assign]
    worker.submit(key, t)
    assert started.wait(5)
    return gate


@pytest.fixture
def worker():
    w = SideWorker("test", lambda: "drive")
    yield w
    w.close(timeout=5)


def test_a_waiting_task_is_replaced_by_a_newer_one_for_the_same_key(worker):
    rec = Recorder()
    gate = busy(worker, rec)
    worker.submit("b", rec.task("b1"))
    worker.submit("b", rec.task("b2"))
    worker.submit("c", rec.task("c1"))
    assert rec.dropped == ["b1"]
    gate.set()
    assert worker.wait_idle(timeout=5)
    assert rec.ran == ["a", "b2", "c1"]  # in submission order, b1 never ran


def test_discard_drops_a_waiting_task(worker):
    rec = Recorder()
    gate = busy(worker, rec)
    worker.submit("b", rec.task("b1"))
    worker.discard("b")
    worker.discard("nothing")
    gate.set()
    assert worker.wait_idle(timeout=5)
    assert rec.ran == ["a"] and rec.dropped == ["b1"]


def test_wait_idle_per_key_and_for_all(worker):
    rec = Recorder()
    gate = busy(worker, rec, key="a")
    worker.submit("b", rec.task("b1"))
    assert worker.wait_idle("other", timeout=0.1) is True
    assert worker.wait_idle("a", timeout=0.1) is False  # running
    assert worker.wait_idle("b", timeout=0.1) is False  # waiting
    assert worker.wait_idle(timeout=0.1) is False
    gate.set()
    assert worker.wait_idle("a", timeout=5) and worker.wait_idle(timeout=5)


def test_close_drops_waiting_tasks_and_refuses_new_ones():
    rec = Recorder()
    w = SideWorker("test", lambda: "drive")
    gate = busy(w, rec)
    w.submit("b", rec.task("b1"))
    closer = threading.Thread(target=w.close, kwargs={"timeout": 5})
    closer.start()
    time.sleep(0.05)
    w.submit("c", rec.task("c1"))
    gate.set()  # the running task may finish
    closer.join(5)
    assert rec.ran == ["a"] and sorted(rec.dropped) == ["b1", "c1"]


def test_a_dead_thread_never_hangs_wait_idle(worker, monkeypatch):
    class Die(BaseException):
        pass

    monkeypatch.setattr(threading, "excepthook", lambda args: None)  # keep the output quiet
    rec = Recorder()
    gate = threading.Event()
    worker.submit("a", rec.task("a", gate, exc=Die()))
    worker.submit("b", rec.task("b1"))
    gate.set()
    t0 = time.monotonic()
    assert worker.wait_idle() is False  # b1 can never run: the thread died
    assert time.monotonic() - t0 < 5
    worker.submit("c", rec.task("c1"))  # a new thread takes over
    assert worker.wait_idle(timeout=5)
    assert "c1" in rec.ran


def test_failed_task_is_logged_and_the_connection_made_again():
    connects = []
    w = SideWorker("test", lambda: connects.append(1) or "drive")
    rec = Recorder()
    w.submit("a", rec.task("a", exc=OSError("broken pipe")))
    w.submit("b", rec.task("b1"))
    assert w.wait_idle(timeout=5)
    w.close()
    assert rec.ran == ["b1"] and len(connects) == 2


def test_unthreaded_runs_inline_on_the_shared_connection():
    rec = Recorder()
    w = SideWorker("test", lambda: pytest.fail("no own connection"), threaded=False,
                   shared=lambda: "drive")  # fmt: skip
    w.submit("a", rec.task("a"))
    assert rec.ran == ["a"] and w.wait_idle("a", timeout=0)
    none = SideWorker("test", lambda: "x", threaded=False, shared=lambda: None)
    none.submit("b", rec.task("b"))
    assert rec.dropped == ["b"]  # no connection yet: dropped, the next part retries
