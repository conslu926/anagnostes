"""Service loop tests: an in-memory Drive and a fake converter; no network, no GPU."""

import dataclasses
import hashlib
import itertools
import json
import os
import shutil
from pathlib import Path

import httplib2
import pytest
from googleapiclient.errors import HttpError

from anagnostes import ids
from anagnostes.config import load_config
from anagnostes.drive.auth import AuthError
from anagnostes.drive.client import DriveFile
from anagnostes.drive.inbox import InboxScanner
from anagnostes.extract import ExtractError
from anagnostes.pipeline import ConvertResult
from anagnostes.service import Service
from anagnostes.status import read_status


# ---- fakes ---------------------------------------------------------------------------------------
@dataclasses.dataclass
class FFile:
    id: str
    folder: str  # "Inbox", "Library/<id>", "Library/<id>/source", "Failed/<name>"
    name: str
    data: bytes


class FakeDrive:
    """Implements the public methods of drive.client.Drive over a dict."""

    def __init__(self) -> None:
        self.files: dict[str, FFile] = {}
        self._ids = itertools.count(1)
        self.errors: dict[str, list[BaseException]] = {}
        self.calls: list[str] = []

    # helpers for tests
    def add(self, folder: str, name: str, data: bytes) -> str:
        fid = f"f{next(self._ids)}"
        self.files[fid] = FFile(fid, folder, name, data)
        return fid

    def in_folder(self, folder: str) -> dict[str, bytes]:
        return {f.name: f.data for f in self.files.values() if f.folder == folder}

    def fail(self, method: str, exc: BaseException, times: int = 1) -> None:
        self.errors.setdefault(method, []).extend([exc] * times)

    def _call(self, method: str) -> None:
        self.calls.append(method)
        if self.errors.get(method):
            raise self.errors[method].pop(0)

    # Drive API
    def refresh(self) -> None:
        self._call("refresh")

    def ensure_layout(self):
        self._call("ensure_layout")

    def list_inbox(self) -> list[DriveFile]:
        self._call("list_inbox")
        return [
            DriveFile(f.id, f.name, len(f.data)) for f in self.files.values() if f.folder == "Inbox"
        ]

    def download(self, file_id: str, dest: Path) -> Path:
        self._call("download")
        f = self.files.get(file_id)
        if f is None:
            raise http_error(404)
        Path(dest).parent.mkdir(parents=True, exist_ok=True)
        Path(dest).write_bytes(f.data)
        return Path(dest)

    def delete(self, file_id: str) -> None:
        self._call("delete")
        self.files.pop(file_id, None)

    def _replace(self, folder: str, path: Path) -> None:
        for fid, f in list(self.files.items()):
            if f.folder == folder and f.name == path.name:
                del self.files[fid]
        self.add(folder, path.name, path.read_bytes())

    def upload_item(self, item_dir: Path, item_id: str, source_dir: Path | None = None) -> None:
        self._call("upload_item")
        folder = f"Library/{item_id}"
        assert (Path(item_dir) / "manifest.json").is_file()
        for p in sorted(Path(item_dir).iterdir()):
            if p.name != "manifest.json":
                self._replace(folder, p)
        if source_dir:
            for p in Path(source_dir).iterdir():
                self._replace(f"{folder}/source", p)
        self._replace(folder, Path(item_dir) / "manifest.json")

    def upload_failed(self, name: str, source_path: Path | None, error_text: str) -> None:
        self._call("upload_failed")
        folder = f"Failed/{name}"
        if source_path is not None:
            self._replace(folder, Path(source_path))
        for fid, f in list(self.files.items()):
            if f.folder == folder and f.name == "error.txt":
                del self.files[fid]
        self.add(folder, "error.txt", error_text.encode("utf-8"))

    def item_files(self, item_id: str, subfolder: str | None = None) -> list[DriveFile]:
        self._call("item_files")
        folder = f"Library/{item_id}" + (f"/{subfolder}" if subfolder else "")
        return [
            DriveFile(f.id, f.name, len(f.data)) for f in self.files.values() if f.folder == folder
        ]


def http_error(status: int, reason: str | None = None) -> HttpError:
    body = {"error": {"code": status, "errors": [{"reason": reason}] if reason else []}}
    return HttpError(httplib2.Response({"status": status}), json.dumps(body).encode(), uri="x")


def fake_item_id(source: Path, title: str | None) -> str:
    return ids.make_id(title or source.stem, ids.sha256_file(source))


class FakeConvert:
    """Stands in for pipeline.convert_item: writes a tiny item (bytes for the MP3, generated
    here), one part per call unless `parts` says otherwise, and honours should_yield between
    parts the way the pipeline does."""

    def __init__(self, cfg) -> None:
        self.cfg = cfg
        self.calls: list[dict] = []
        self.errors: dict[str, BaseException] = {}
        self.after_part = None  # callback(source_name, part_index)

    def parts_for(self, source: Path) -> int:
        return 3 if source.suffix == ".epub" else 1

    def __call__(self, source, hints, cfg, out_root, *, should_yield, progress, title_hint):
        source = Path(source)
        item_id = fake_item_id(source, title_hint)
        out = Path(out_root) / item_id
        self.calls.append({
            "name": source.name, "path": source, "hints": dataclasses.replace(hints),
            "title": title_hint,
            "id": item_id, "had_manifest": (out / "manifest.json").is_file(), "made": [],
        })  # fmt: skip
        if source.name in self.errors:
            raise self.errors[source.name]
        src_dir = cfg.work_dir / item_id / "source"
        src_dir.mkdir(parents=True, exist_ok=True)
        if not (src_dir / source.name).exists():
            shutil.copy2(source, src_dir / source.name)
        staging = cfg.work_dir / item_id / "staging"
        staging.mkdir(parents=True, exist_ok=True)
        total = self.parts_for(source)
        done = 0
        for i in range(1, total + 1):
            if (staging / f"part-{i:03d}.json").exists():
                continue
            if done and should_yield():
                return ConvertResult("yielded", item_id, out, None, 0.0, 0.0)
            progress(f"part {i}/{total}: 1/1 sentences")
            (staging / f"part-{i:03d}.mp3").write_bytes(b"ID3" + bytes([i]) * 16)
            (staging / f"part-{i:03d}.json").write_text('{"blocks": []}', encoding="utf-8")
            self.calls[-1]["made"].append(i)
            done += 1
            if self.after_part:
                self.after_part(source.name, i)
        out.mkdir(parents=True, exist_ok=True)
        for p in staging.iterdir():
            shutil.copy2(p, out / p.name)
        shutil.rmtree(staging)
        manifest = {"id": item_id, "engine": hints.engine or "simple", "voice": hints.voice}
        (out / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        return ConvertResult("done", item_id, out, out / "manifest.json", 1.0, 1.0)


class Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


@pytest.fixture
def env(tmp_path):
    local = tmp_path / "mirror" / "Inbox"
    local.mkdir(parents=True)
    cfg = dataclasses.replace(
        load_config(),
        work_dir=tmp_path / "work",
        log_dir=tmp_path / "logs",
        local_inbox=local,
        poll_interval_s=30.0,
        gpu_unload_idle_s=600.0,
    )
    drive = FakeDrive()
    clock = Clock()
    conv = FakeConvert(cfg)
    unloads: list[int] = []

    def make(connect=None) -> Service:
        return Service(
            cfg,
            connect or (lambda: drive),
            convert=conv,
            scanner=InboxScanner(
                local,
                detect=lambda: None,
                clock=clock,
                recent_file=cfg.work_dir / "inbox" / "recent.json",
                wall=clock,
            ),
            clock=clock,
            wall=clock,
            sleep=lambda s: None,
            page_count=lambda p: 5,
            unload=lambda: unloads.append(1),
        )

    return dataclasses.make_dataclass(
        "Env", ["cfg", "drive", "clock", "conv", "local", "make", "unloads", "tmp"]
    )(cfg, drive, clock, conv, local, make, unloads, tmp_path)


def status(env) -> dict:
    return read_status(env.cfg.log_dir / "status.json")


# ---- tests ---------------------------------------------------------------------------------------
def test_api_job_happy_path(env):
    env.drive.add("Inbox", "[simple] Note.txt", b"Some text.\n")
    svc = env.make()
    svc.poll_once()

    (call,) = env.conv.calls
    assert call["hints"].engine == "simple" and call["title"] == "Note"
    lib = env.drive.in_folder(f"Library/{call['id']}")
    assert set(lib) == {"part-001.mp3", "part-001.json", "manifest.json"}
    assert env.drive.in_folder(f"Library/{call['id']}/source") == {
        "[simple] Note.txt": b"Some text.\n"
    }
    assert env.drive.in_folder("Inbox") == {}
    assert not (env.cfg.work_dir / "out" / call["id"]).exists()
    assert not [d for d in (env.cfg.work_dir / "inbox").iterdir() if d.is_dir()]
    assert (env.cfg.work_dir / call["id"] / "source").is_dir()  # kept for reconversion
    assert status(env)["state"] == "idle"

    svc.poll_once()  # nothing left: no second conversion
    assert len(env.conv.calls) == 1


def test_local_job_waits_for_two_stable_polls(env):
    f = env.local / "Essay.md"
    f.write_text("# Essay\n\nPart one", encoding="utf-8")
    svc = env.make()
    svc.poll_once()
    assert env.conv.calls == []  # first sighting
    f.write_text("# Essay\n\nPart one and two.\n", encoding="utf-8")  # still being written
    svc.poll_once()
    assert env.conv.calls == []
    svc.poll_once()  # unchanged since the last poll: ready
    (call,) = env.conv.calls
    assert call["name"] == "Essay.md"
    assert not f.exists()  # the original is removed from the mirror
    assert "manifest.json" in env.drive.in_folder(f"Library/{call['id']}")


def test_temp_and_hidden_local_files_are_ignored(env):
    for name in ("~$draft.docx", "x.tmp", "big.pdf.part", "desktop.ini", ".hidden.txt"):
        (env.local / name).write_bytes(b"x")
    svc = env.make()
    for _ in range(3):
        svc.poll_once()
    assert env.conv.calls == []


def test_local_echo_of_an_api_file_is_not_converted_twice(env):
    data = b"An article.\n"
    env.drive.add("Inbox", "Article.txt", data)
    (env.local / "Article.txt").write_bytes(data)  # Drive for Desktop shows the same file
    svc = env.make()
    svc.poll_once()
    svc.poll_once()
    assert [c["name"] for c in env.conv.calls] == ["Article.txt"]
    # The API copy is gone; the mirror still shows it until Drive for Desktop syncs.
    assert (env.local / "Article.txt").exists()
    for _ in range(3):
        svc.poll_once()
    assert len(env.conv.calls) == 1


def test_conversion_error_goes_to_failed_and_loop_continues(env):
    env.drive.add("Inbox", "Broken.pdf", b"%PDF-not really")
    env.drive.add("Inbox", "Good.txt", b"Fine text.\n")
    env.conv.errors["Broken.pdf"] = ExtractError("could not read Broken.pdf: damaged")
    svc = env.make()
    svc.poll_once()
    failed = env.drive.in_folder("Failed/Broken.pdf")
    assert failed["Broken.pdf"] == b"%PDF-not really"
    text = failed["error.txt"].decode("utf-8")
    assert "Stage: extracting the text" in text and "damaged" in text and "Hint:" in text
    assert "Broken.pdf" not in env.drive.in_folder("Inbox")
    svc.poll_once()
    assert env.drive.in_folder("Inbox") == {}
    assert any(n.startswith("Library/") for n in {f.folder for f in env.drive.files.values()})


def test_network_error_keeps_the_job_and_does_not_reconvert(env):
    env.drive.add("Inbox", "Note.txt", b"Text.\n")
    env.drive.fail("upload_item", http_error(503))
    svc = env.make()
    svc.poll_once()
    assert len(env.conv.calls) == 1
    assert "Note.txt" in env.drive.in_folder("Inbox")  # kept
    assert not any(f.folder.startswith("Failed") for f in env.drive.files.values())
    assert svc.backoff >= env.cfg.poll_interval_s
    assert status(env)["state"] == "error"

    svc2 = env.make()  # even after a restart, the finished conversion is only uploaded
    svc2.poll_once()
    assert len(env.conv.calls) == 1
    assert env.drive.in_folder("Inbox") == {}
    assert svc2.backoff == 0
    assert status(env)["state"] == "idle"


def test_transport_error_while_listing_backs_off(env):
    from google.auth.exceptions import TransportError

    env.drive.add("Inbox", "Note.txt", b"Text.\n")
    env.drive.fail("list_inbox", TransportError("offline"), times=3)
    svc = env.make()
    backoffs = []
    for _ in range(3):
        svc.poll_once()
        backoffs.append(svc.backoff)
    assert backoffs == [30.0, 60.0, 120.0]
    assert env.conv.calls == []
    svc.poll_once()
    assert len(env.conv.calls) == 1 and svc.backoff == 0


def test_missing_token_sets_error_status_and_keeps_polling(env):
    attempts = []

    def connect():
        attempts.append(1)
        if len(attempts) < 3:
            raise AuthError("no Drive token; run `python -m anagnostes auth`")
        return env.drive

    env.drive.add("Inbox", "Note.txt", b"Text.\n")
    svc = env.make(connect)
    svc.poll_once()
    st = status(env)
    assert st["state"] == "error" and "python -m anagnostes auth" in st["message"]
    svc.poll_once()
    assert len(attempts) == 2 and env.conv.calls == []
    svc.poll_once()
    assert len(env.conv.calls) == 1
    assert status(env)["state"] == "idle"


def test_revoked_token_during_refresh_reconnects(env):
    env.drive.fail("refresh", AuthError("refused; run `python -m anagnostes auth`"))
    svc = env.make()
    svc.poll_once()
    assert status(env)["state"] == "error" and svc.drive is None
    svc.poll_once()
    assert status(env)["state"] == "idle"


def test_refused_grant_during_a_call_is_an_auth_problem_not_an_outage(env):
    # A web sign-out that revoked the grant: the next API call's token refresh fails with
    # invalid_grant. That needs `anagnostes auth`, not "Drive unreachable; will retry".
    from google.auth.exceptions import RefreshError

    env.drive.fail("list_inbox", RefreshError("invalid_grant: Token has been expired or revoked."))
    svc = env.make()
    svc.poll_once()
    st = status(env)
    assert st["state"] == "error"
    assert "python -m anagnostes auth" in st["message"]
    assert "unreachable" not in st["message"]
    assert svc.drive is None


def test_article_preempts_a_book_which_then_resumes(env):
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")

    def after_part(name, i):
        if name == "Big Book.epub" and i == 1:
            env.drive.add("Inbox", "Short.txt", b"Short article.\n")
            env.clock.t += 31  # a poll interval passes while part 1 converts

    env.conv.after_part = after_part
    svc = env.make()
    assert svc.poll_once() is True  # yielded; more work waiting
    svc.poll_once()
    svc.poll_once()
    assert [c["name"] for c in env.conv.calls] == ["Big Book.epub", "Short.txt", "Big Book.epub"]
    assert env.conv.calls[0]["made"] == [1]
    assert env.conv.calls[2]["made"] == [2, 3]  # resumed, part 1 not redone
    book = env.conv.calls[0]["id"]
    assert {"part-001.mp3", "part-003.json", "manifest.json"} <= set(
        env.drive.in_folder(f"Library/{book}")
    )
    assert env.drive.in_folder("Inbox") == {}


def test_books_do_not_preempt_each_other(env):
    env.drive.add("Inbox", "One.epub", b"one")

    def after_part(name, i):
        if name == "One.epub" and i == 1:
            env.drive.add("Inbox", "Two.epub", b"two")
            env.clock.t += 31

    env.conv.after_part = after_part
    svc = env.make()
    svc.poll_once()
    svc.poll_once()
    assert [c["name"] for c in env.conv.calls] == ["One.epub", "Two.epub"]
    assert env.conv.calls[0]["made"] == [1, 2, 3]


def _library_item(env, name: str, data: bytes) -> str:
    src = env.tmp / name
    src.write_bytes(data)
    item_id = fake_item_id(src, Path(name.split("] ")[-1]).stem)
    env.drive.add(f"Library/{item_id}", "manifest.json", b'{"created": "2026-01-01T00:00:00Z"}')
    env.drive.add(f"Library/{item_id}", "part-001.mp3", b"old")
    env.drive.add(f"Library/{item_id}/source", name, data)
    return item_id


def test_reconvert_request_from_library_source(env):
    item_id = _library_item(env, "[simple] Note.txt", b"Note body.\n")
    req = {"action": "reconvert", "id": item_id, "engine": "expressive", "voice": "me"}
    env.drive.add("Inbox", f"{item_id}.reconvert.json", json.dumps(req).encode())
    svc = env.make()
    svc.poll_once()
    (call,) = env.conv.calls
    assert call["name"] == "[simple] Note.txt"
    assert call["hints"].engine == "expressive" and call["hints"].voice == "me"
    assert call["id"] == item_id and call["had_manifest"]  # created is preserved
    lib = env.drive.in_folder(f"Library/{item_id}")
    assert json.loads(lib["manifest.json"])["voice"] == "me"
    assert lib["part-001.mp3"] != b"old"  # replaced in place
    assert env.drive.in_folder("Inbox") == {}


def test_reconvert_prefers_the_local_source_copy(env):
    item_id = _library_item(env, "Note.txt", b"Body.\n")
    cached = env.cfg.work_dir / item_id / "source"
    cached.mkdir(parents=True)
    (cached / "Note.txt").write_bytes(b"Body.\n")
    req = {"action": "reconvert", "id": item_id, "engine": "simple"}
    env.drive.add("Inbox", f"{item_id}.reconvert.json", json.dumps(req).encode())
    svc = env.make()
    svc.poll_once()
    (call,) = env.conv.calls
    assert call["hints"].engine == "simple" and call["id"] == item_id
    assert env.drive.calls.count("download") == 2  # the request and the old manifest only


def test_bad_reconvert_request_goes_to_failed(env):
    env.drive.add("Inbox", "nothing-12345678.reconvert.json", b"{not json")
    env.drive.add(
        "Inbox", "gone-12345678.reconvert.json", b'{"action":"reconvert","engine":"simple"}'
    )
    svc = env.make()
    svc.poll_once()
    svc.poll_once()
    assert env.conv.calls == []
    err1 = env.drive.in_folder("Failed/nothing-12345678.reconvert.json")["error.txt"].decode()
    err2 = env.drive.in_folder("Failed/gone-12345678.reconvert.json")["error.txt"].decode()
    assert "not valid JSON" in err1 and "no saved source" in err2
    assert env.drive.in_folder("Inbox") == {}


def test_gpu_unloads_after_idle(env):
    env.drive.add("Inbox", "Note.txt", b"x\n")
    svc = env.make()
    svc.poll_once()
    svc.poll_once()
    assert env.unloads == []
    env.clock.t += 601
    svc.poll_once()
    svc.poll_once()
    assert env.unloads == [1]


def test_job_removed_from_inbox_is_dropped_from_queue(env):
    env.drive.add("Inbox", "Big.epub", b"book")
    fid = env.drive.add("Inbox", "Other.epub", b"other")

    def after_part(name, i):
        if name == "Big.epub" and i == 3:
            env.drive.files.pop(fid)
            env.clock.t += 31

    env.conv.after_part = after_part
    svc = env.make()
    svc.poll_once()
    svc.poll_once()
    assert [c["name"] for c in env.conv.calls] == ["Big.epub"]
    assert len(svc.scheduler) == 0


def test_unexpected_error_never_stops_the_loop(env, monkeypatch):
    env.drive.add("Inbox", "Note.txt", b"x\n")
    svc = env.make()
    monkeypatch.setattr(svc.scanner, "scan", lambda api: 1 / 0)
    assert svc.poll_once() is False
    assert status(env)["state"] == "error"


def test_run_forever_exits_cleanly_on_ctrl_c(env):
    svc = env.make()
    n = []

    def sleep(s):
        n.append(s)
        if len(n) == 2:
            raise KeyboardInterrupt

    svc._sleep = sleep
    assert svc.run_forever() == 0
    assert n == [30.0, 30.0]
    assert status(env)["message"] == "stopped"


def test_status_command_prints_the_file(env, monkeypatch, capsys):
    from anagnostes import __main__ as cli

    monkeypatch.setattr(cli, "load_config", lambda: env.cfg)
    assert cli.main(["status"]) == 0
    assert "not run" in capsys.readouterr().out
    env.make().poll_once()
    assert cli.main(["status"]) == 0
    assert "state:    idle" in capsys.readouterr().out


def test_failed_job_dir_names_are_stable(env):
    # A job's work folder must not depend on anything but its identity.
    from anagnostes.drive.inbox import InboxJob

    a = InboxJob("local:x.txt", "x.txt", "local", 3, path=env.local / "x.txt")
    b = InboxJob("local:x.txt", "x.txt", "local", 3, path=env.local / "x.txt")
    assert a.slug == b.slug == "local-" + hashlib.sha1(b"x.txt").hexdigest()[:12]


# ---- fix round: restarts, stalls, unsafe names, retries ------------------------------------------
def test_restart_after_upload_with_a_failed_delete_only_deletes(env):
    env.drive.add("Inbox", "Note.txt", b"Text.\n")
    env.drive.fail("delete", http_error(503))
    env.make().poll_once()
    assert "Note.txt" in env.drive.in_folder("Inbox")
    assert env.drive.calls.count("upload_item") == 1

    svc2 = env.make()
    svc2.poll_once()
    assert env.drive.in_folder("Inbox") == {}
    assert len(env.conv.calls) == 1 and env.drive.calls.count("upload_item") == 1


def test_restart_in_stage_failed_after_failed_upload_only_reports(env):
    env.drive.add("Inbox", "Bad.txt", b"bad\n")
    env.conv.errors["Bad.txt"] = ExtractError("unreadable")
    env.drive.fail("upload_failed", http_error(503))
    env.make().poll_once()
    assert "Bad.txt" in env.drive.in_folder("Inbox")
    assert not any(f.folder.startswith("Failed") for f in env.drive.files.values())

    env.make().poll_once()
    assert len(env.conv.calls) == 1  # not converted again
    assert "unreadable" in env.drive.in_folder("Failed/Bad.txt")["error.txt"].decode()
    assert env.drive.in_folder("Inbox") == {}


def test_failing_download_does_not_stall_the_queue(env):
    env.drive.add("Inbox", "A.txt", b"a\n")
    env.drive.add("Inbox", "B.txt", b"b\n")
    env.drive.fail("download", http_error(503))
    svc = env.make()
    assert svc.poll_once() is True  # A failed and is deferred; B can run now
    svc.poll_once()
    assert [c["name"] for c in env.conv.calls] == ["B.txt"]
    assert svc.backoff == 0  # a job succeeded
    svc.poll_once()
    assert len(env.conv.calls) == 1  # A is still waiting out its retry delay
    env.clock.t += 31
    svc.poll_once()
    assert [c["name"] for c in env.conv.calls] == ["B.txt", "A.txt"]


def test_forbidden_download_is_the_items_fault(env):
    env.drive.add("Inbox", "A.txt", b"a\n")
    env.drive.add("Inbox", "B.txt", b"b\n")
    env.drive.fail("download", http_error(403, "cannotDownloadFile"))
    svc = env.make()
    svc.poll_once()
    svc.poll_once()
    err = env.drive.in_folder("Failed/A.txt")["error.txt"].decode()
    assert "Stage: downloading A.txt" in err and "HttpError" in err
    assert [c["name"] for c in env.conv.calls] == ["B.txt"]
    assert env.drive.in_folder("Inbox") == {}


def test_rate_limited_download_is_temporary(env):
    env.drive.add("Inbox", "A.txt", b"a\n")
    env.drive.fail("download", http_error(403, "userRateLimitExceeded"))
    svc = env.make()
    svc.poll_once()
    assert not any(f.folder.startswith("Failed") for f in env.drive.files.values())
    env.clock.t += 31
    svc.poll_once()
    assert len(env.conv.calls) == 1


def test_backoff_grows_while_a_job_keeps_failing(env):
    env.drive.add("Inbox", "A.txt", b"a\n")
    env.drive.fail("upload_item", http_error(500), times=2)
    svc = env.make()
    svc.poll_once()
    assert svc.backoff == 30
    env.clock.t += 31
    svc.poll_once()  # the scan works, the job fails again: no reset
    assert svc.backoff == 60
    env.clock.t += 61
    svc.poll_once()
    assert svc.backoff == 0 and env.drive.in_folder("Inbox") == {}


def test_unsafe_inbox_names_stay_inside_the_work_folder(env):
    names = [r"x\..\..\evil.txt", "a/b:c?.md", "CON.txt", "[fr] " + "x" * 300 + ".txt"]
    for n in names:
        env.drive.add("Inbox", n, b"text\n")
    svc = env.make()
    for _ in names:
        svc.poll_once()
    inbox_root = (env.cfg.work_dir / "inbox").resolve()
    for call in env.conv.calls:
        assert call["path"].resolve().parent.parent == inbox_root
        assert len(call["path"].name) <= 100
    assert env.conv.calls[3]["hints"].language == "fr"
    assert env.conv.calls[2]["title"] == "CON"  # titles still come from the Inbox name
    assert env.drive.in_folder("Inbox") == {}


def test_reconvert_request_with_a_bad_id_fails(env):
    env.drive.add("Inbox", "Not An Id.reconvert.json", b'{"engine": "simple"}')
    env.drive.add("Inbox", "bad_id-12345678.reconvert.json", b'{"engine": "simple"}')
    svc = env.make()
    svc.poll_once()
    svc.poll_once()
    assert env.conv.calls == []
    assert "is not an item id" in env.drive.in_folder(
        "Failed/Not An Id.reconvert.json")["error.txt"].decode()  # fmt: skip
    assert "Failed/bad_id-12345678.reconvert.json" in {f.folder for f in env.drive.files.values()}
    assert env.drive.calls.count("item_files") == 0


def test_recent_api_files_survive_a_restart(env):
    data = b"An article.\n"
    env.drive.add("Inbox", "Article.txt", data)
    env.make().poll_once()
    (env.local / "Article.txt").write_bytes(data)  # the mirror has not synced the deletion yet
    assert (env.cfg.work_dir / "inbox" / "recent.json").is_file()
    svc2 = env.make()  # restart: a fresh scanner reads recent.json
    for _ in range(3):
        svc2.poll_once()
    assert len(env.conv.calls) == 1


def test_fetch_errors_are_retried_then_failed(env):
    from anagnostes.extract import FetchError

    env.drive.add("Inbox", "Page.url", b"[InternetShortcut]\nURL=https://example.org/a\n")
    env.conv.errors["Page.url"] = FetchError("Could not download https://example.org/a")
    svc = env.make()
    for i in range(4):
        svc.poll_once()
        assert len(env.conv.calls) == i + 1
        assert not any(f.folder.startswith("Failed") for f in env.drive.files.values())
        assert svc.backoff == 0  # not a Drive problem
        svc.poll_once()
        assert len(env.conv.calls) == i + 1  # deferred, not hammered
        env.clock.t += 2400
    svc.poll_once()
    err = env.drive.in_folder("Failed/Page.url")["error.txt"].decode()
    assert "Stage: downloading the source" in err
    assert env.drive.in_folder("Inbox") == {}


def test_fetch_error_recovers(env):
    from anagnostes.extract import FetchError

    env.drive.add("Inbox", "Page.url", b"[InternetShortcut]\nURL=https://example.org/a\n")
    env.conv.errors["Page.url"] = FetchError("offline")
    svc = env.make()
    svc.poll_once()
    del env.conv.errors["Page.url"]
    env.clock.t += 301
    svc.poll_once()
    assert len(env.conv.calls) == 2 and env.drive.in_folder("Inbox") == {}


def test_orphan_work_folders_are_cleaned_at_startup(env):
    work_inbox = env.cfg.work_dir / "inbox"
    out = env.cfg.work_dir / "out"
    old = work_inbox / "api-gone"
    old.mkdir(parents=True)
    (old / "job.json").write_text('{"stage": "converted", "item_id": "old-12345678"}', "utf-8")
    (out / "old-12345678").mkdir(parents=True)
    (out / "stray-87654321").mkdir(parents=True)
    # A live job that finished converting before the restart: its folders must survive.
    fid = env.drive.add("Inbox", "Live.txt", b"live\n")
    live = work_inbox / f"api-{fid}"
    live.mkdir()
    state = {"name": "Live.txt", "size": 5, "mtime_ns": None, "stage": "converted",
             "item_id": "live-11111111"}  # fmt: skip
    (live / "job.json").write_text(json.dumps(state), "utf-8")
    (out / "live-11111111").mkdir()
    (out / "live-11111111" / "manifest.json").write_text("{}", "utf-8")
    (out / "live-11111111" / "part-001.mp3").write_bytes(b"ID3x")
    env.make().poll_once()
    assert not old.exists() and not (out / "old-12345678").exists()
    assert not (out / "stray-87654321").exists()
    assert env.conv.calls == []  # uploaded from the kept output, not converted again
    assert "part-001.mp3" in env.drive.in_folder("Library/live-11111111")


def test_changed_local_file_is_converted_again(env):
    f = env.local / "Note.txt"
    f.write_bytes(b"version one\n")
    env.drive.fail("upload_item", http_error(503))
    svc = env.make()
    svc.poll_once()
    svc.poll_once()  # stable: converted, upload fails (state "converted")
    assert len(env.conv.calls) == 1
    f.write_bytes(b"version TWO\n")  # same size, new content and mtime
    st = f.stat()
    os.utime(f, ns=(st.st_atime_ns, st.st_mtime_ns + 5_000_000_000))
    env.clock.t += 31
    svc.poll_once()  # changed: dropped from the queue
    svc.poll_once()  # stable again: queued and converted afresh
    assert len(env.conv.calls) == 2
    assert env.drive.in_folder("Inbox") == {} and not f.exists()
