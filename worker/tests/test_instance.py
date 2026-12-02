import dataclasses
import logging
import subprocess
import sys
import textwrap

import pytest

from anagnostes import __main__ as cli
from anagnostes import service
from anagnostes.config import load_config
from anagnostes.instance import LOCK_FILE, AlreadyRunning, InstanceLock


def test_second_holder_is_refused_until_released(tmp_path):
    path = tmp_path / "logs" / LOCK_FILE
    first = InstanceLock(path)
    first.acquire()
    assert path.read_text(encoding="ascii").strip().isdigit()  # pid, readable while held
    with pytest.raises(AlreadyRunning):
        InstanceLock(path).acquire()
    first.release()
    with InstanceLock(path):  # free again, and the stale file does not block
        pass


def test_lock_held_by_another_process(tmp_path):
    path = tmp_path / LOCK_FILE
    holder = textwrap.dedent(
        f"""
        import sys
        from anagnostes.instance import InstanceLock
        lock = InstanceLock(r"{path}")
        lock.acquire()
        print("held", flush=True)
        sys.stdin.readline()
        """
    )
    p = subprocess.Popen(
        [sys.executable, "-c", holder],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert p.stdout.readline().strip() == "held"
        with pytest.raises(AlreadyRunning):
            InstanceLock(path).acquire()
    finally:
        p.communicate("\n", timeout=30)
    # the process is gone: the OS dropped its lock, even though the file remains
    assert path.exists()
    with InstanceLock(path):
        pass


@pytest.fixture
def cfg(tmp_path, monkeypatch):
    cfg = dataclasses.replace(load_config(), work_dir=tmp_path / "work", log_dir=tmp_path / "logs")
    monkeypatch.setattr(cli, "load_config", lambda: cfg)
    monkeypatch.setattr(cli, "_setup_logging", lambda cfg: None)
    return cfg


def test_run_exits_zero_when_already_running(cfg, monkeypatch, caplog, capsys):
    def no_service(*a, **k):
        raise AssertionError("a second worker must not start")

    monkeypatch.setattr(service, "Service", no_service)
    with InstanceLock(cfg.log_dir / LOCK_FILE), caplog.at_level(logging.INFO):
        assert cli.main(["run"]) == 0
    assert any("already running" in r.getMessage() for r in caplog.records)
    assert "already running" in capsys.readouterr().out


def test_run_holds_lock_while_serving_and_releases_after(cfg, monkeypatch):
    seen = []

    class FakeService:
        def __init__(self, c):
            pass

        def run_forever(self):
            with pytest.raises(AlreadyRunning):
                InstanceLock(cfg.log_dir / LOCK_FILE).acquire()
            seen.append(True)
            return 0

    monkeypatch.setattr(service, "Service", FakeService)
    assert cli.main(["run"]) == 0 and seen == [True]
    with InstanceLock(cfg.log_dir / LOCK_FILE):
        pass


def test_missing_streams_get_a_sink_under_pythonw(tmp_path, monkeypatch):
    cfg = dataclasses.replace(load_config(), log_dir=tmp_path / "logs")
    monkeypatch.setattr(sys, "stdout", None)
    monkeypatch.setattr(sys, "stderr", None)
    root = logging.getLogger()
    before = list(root.handlers)
    try:
        cli._setup_logging(cfg)
        added = [h for h in root.handlers if h not in before]
        # only the file handler: no console handler pointing at the sink
        assert [type(h).__name__ for h in added] == ["RotatingFileHandler"]
        assert sys.stdout is not None and sys.stderr is not None
        sys.stderr.write("progress bar output goes nowhere\n")
        print("and so does print")
    finally:
        for h in root.handlers[:]:
            if h not in before:
                root.removeHandler(h)
                h.close()
        for s in (sys.stdout, sys.stderr):
            if s is not None:
                s.close()
