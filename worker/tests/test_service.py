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
from anagnostes.pipeline import ConvertResult, ItemInfo, PartialItem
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
        self.uploads: list[tuple[str, str]] = []  # (folder, name) of every file actually sent
        self.status_writes: list[dict] = []  # each state/worker-status.json written
        self.on_upload = None  # callback(folder, name) before a file is sent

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
            DriveFile(f.id, f.name, len(f.data), md5=hashlib.md5(f.data).hexdigest())
            for f in self.files.values()
            if f.folder == "Inbox"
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
        self._put(folder, path.name, path.read_bytes())

    def _put(self, folder: str, name: str, data: bytes) -> None:
        same = [f for f in self.files.values() if f.folder == folder and f.name == name]
        if same and same[0].data == data:  # the md5 skip of the real client
            return
        if self.on_upload:
            self.on_upload(folder, name)
        self.uploads.append((folder, name))
        for f in same:
            del self.files[f.id]
        self.add(folder, name, data)

    def manifest(self, item_id: str) -> dict | None:
        m = self.in_folder(f"Library/{item_id}").get("manifest.json")
        return json.loads(m) if m is not None else None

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

    def upload_partial(self, item_id: str, files: list[Path], manifest: dict | None) -> bool:
        self._call("upload_partial")
        folder = f"Library/{item_id}"
        old = self.manifest(item_id)
        if old is not None and manifest is None:
            return False
        if (
            old is not None
            and old.get("status") != "converting"
            and (manifest is None or old.get("created") != manifest.get("created"))
        ):
            return False  # a finished item of another conversion is never touched
        for p in files:
            self._replace(folder, Path(p))
        if manifest is not None:
            self._put(folder, "manifest.json", json.dumps(manifest).encode())
        return True

    def retract_partial(self, item_id: str) -> bool:
        self._call("retract_partial")
        old = self.manifest(item_id)
        if old is None or old.get("status") != "converting":
            return False
        for fid, f in list(self.files.items()):
            if f.folder == f"Library/{item_id}" and f.name == "manifest.json":
                del self.files[fid]
        return True

    def put_state_file(self, name: str, data: bytes) -> None:
        self._call("put_state_file")
        same = [f for f in self.files.values() if f.folder == "state" and f.name == name]
        if same:
            same[0].data = data  # updated in place: the id stays
        else:
            self.add("state", name, data)
        self.status_writes.append(json.loads(data))

    def item_files(self, item_id: str, subfolder: str | None = None) -> list[DriveFile]:
        self._call("item_files")
        folder = f"Library/{item_id}" + (f"/{subfolder}" if subfolder else "")
        return [
            DriveFile(f.id, f.name, len(f.data), md5=hashlib.md5(f.data).hexdigest())
            for f in self.files.values()
            if f.folder == folder
        ]

    def list_state_files(self, prefix: str) -> list[DriveFile]:
        self._call("list_state_files")
        return [
            DriveFile(f.id, f.name, len(f.data))
            for f in self.files.values()
            if f.folder == "state" and f.name.startswith(prefix)
        ]

    def read_file(self, file_id: str) -> bytes:
        self._call("read_file")
        f = self.files.get(file_id)
        if f is None:
            raise http_error(404)
        return f.data


def http_error(status: int, reason: str | None = None) -> HttpError:
    body = {"error": {"code": status, "errors": [{"reason": reason}] if reason else []}}
    return HttpError(httplib2.Response({"status": status}), json.dumps(body).encode(), uri="x")


def fake_item_id(source: Path, title: str | None) -> str:
    return ids.make_id(title or source.stem, ids.sha256_file(source))


class FakeConvert:
    """Stands in for pipeline.convert_item: writes a tiny item (bytes for the MP3, generated
    here), one part per call unless `parts` says otherwise, and honours should_yield between
    parts the way the pipeline does. Like the pipeline it reports the plan (on_plan) and, for
    books, every unfinished state (on_partial: after each part, and when a run resumes)."""

    def __init__(self, cfg) -> None:
        self.cfg = cfg
        self.calls: list[dict] = []
        self.errors: dict[str, BaseException] = {}
        self.after_part = None  # callback(source_name, part_index)

    def parts_for(self, source: Path) -> int:
        return 3 if source.suffix == ".epub" else 1

    @staticmethod
    def partial(item_id: str, staging: Path, total: int) -> PartialItem:
        done = [i for i in range(1, total + 1) if (staging / f"part-{i:03d}.json").exists()]
        files = [staging / f"part-{i:03d}.{ext}" for i in done for ext in ("mp3", "json")]
        k = 0
        while k + 1 in done:
            k += 1
        parts = [{"index": i, "audio": f"part-{i:03d}.mp3", "timing": f"part-{i:03d}.json",
                  "duration": 1.0} for i in range(1, k + 1)]  # fmt: skip
        manifest = {"id": item_id, "created": "2026-01-01T00:00:00Z", "parts": parts,
                    "status": "converting", "partsTotal": total}  # fmt: skip
        return PartialItem(item_id, "c1", files, manifest if k else None, k, total)

    def __call__(self, source, hints, cfg, out_root, *, should_yield, progress, title_hint,
                 on_plan=None, on_partial=None, app_pronunciations=None,
                 old_files=None):  # fmt: skip
        source = Path(source)
        item_id = fake_item_id(source, title_hint)
        out = Path(out_root) / item_id
        self.calls.append({
            "name": source.name, "path": source, "hints": dataclasses.replace(hints),
            "title": title_hint,
            "id": item_id, "had_manifest": (out / "manifest.json").is_file(), "made": [],
            "fixes": app_pronunciations, "old_files": old_files,
            "manifest": (out / "manifest.json").read_text(encoding="utf-8")
            if (out / "manifest.json").is_file() else None,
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
        if on_plan:
            on_plan(ItemInfo(item_id, title_hint or source.stem, "book" if total > 1 else
                             "article", total, [10] * total))  # fmt: skip

        def report():
            finished = [(staging / f"part-{i:03d}.json").exists() for i in range(1, total + 1)]
            if on_partial and total > 1 and not all(finished):
                on_partial(self.partial(item_id, staging, total))

        if any(staging.glob("part-*.json")):
            report()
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
            report()
            if self.after_part:
                self.after_part(source.name, i)
        out.mkdir(parents=True, exist_ok=True)
        for p in staging.iterdir():
            shutil.copy2(p, out / p.name)
        shutil.rmtree(staging)
        manifest = {"id": item_id, "engine": hints.engine or "simple", "voice": hints.voice,
                    "created": "2026-01-01T00:00:00Z"}  # fmt: skip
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
        app_pronunciations=tmp_path / "state" / "pronunciations-app.json",
    )
    drive = FakeDrive()
    clock = Clock()
    conv = FakeConvert(cfg)
    unloads: list[int] = []

    def make(connect=None, threaded=False, convert=conv, sleep=None) -> Service:
        return Service(
            cfg,
            connect or (lambda: drive),
            convert=convert,
            scanner=InboxScanner(
                local,
                detect=lambda: None,
                clock=clock,
                recent_file=cfg.work_dir / "inbox" / "recent.json",
                wall=clock,
            ),
            clock=clock,
            wall=clock,
            sleep=sleep or (lambda s: None),
            page_count=lambda p: 5,
            unload=lambda: unloads.append(1),
            threaded=threaded,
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


# ---- listening while converting (ARCHITECTURE §2.1 "Converting items") ---------------------------
class Crash(BaseException):
    """The worker process dies (power cut, kill): nothing in the service catches it."""


def _lib(env, item_id):
    return env.drive.in_folder(f"Library/{item_id}")


def test_book_is_uploaded_part_by_part_while_converting(env):
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")
    seen = {}

    def after_part(name, i):
        item = env.conv.calls[-1]["id"]
        seen[i] = (set(_lib(env, item)), env.drive.manifest(item),
                   set(env.drive.in_folder("Inbox")))  # fmt: skip

    env.conv.after_part = after_part
    env.make().poll_once()
    item = env.conv.calls[0]["id"]
    files1, m1, inbox1 = seen[1]
    assert files1 == {"part-001.mp3", "part-001.json", "manifest.json"}  # before part 2 exists
    assert m1["status"] == "converting" and m1["partsTotal"] == 3
    assert [p["index"] for p in m1["parts"]] == [1]
    assert inbox1 == {"Big Book.epub"}  # the original stays until the book is complete
    assert [p["index"] for p in seen[2][1]["parts"]] == [1, 2] and seen[2][2] == inbox1
    assert seen[3][1]["status"] == "converting"  # the last part is sent with the complete item
    final = env.drive.manifest(item)
    assert "status" not in final and env.drive.in_folder("Inbox") == {}
    sent = [n for f, n in env.drive.uploads if f == f"Library/{item}"]
    # each file once, every manifest after the files it lists
    assert sent == ["part-001.mp3", "part-001.json", "manifest.json",
                    "part-002.mp3", "part-002.json", "manifest.json",
                    "part-003.json", "part-003.mp3", "manifest.json"]  # fmt: skip
    assert not [d for d in (env.cfg.work_dir / "inbox").iterdir() if d.is_dir()]  # job dir gone


def test_restart_mid_book_sends_only_what_is_missing_and_keeps_going(env):
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")

    def crash(name, i):
        if i == 1:
            raise Crash

    env.conv.after_part = crash
    with pytest.raises(Crash):
        env.make().poll_once()
    item = env.conv.calls[0]["id"]
    assert env.drive.manifest(item)["parts"][0]["index"] == 1
    before = len(env.drive.uploads)

    seen = {}
    env.conv.after_part = lambda name, i: seen.setdefault(i, env.drive.manifest(item))
    env.make().poll_once()  # a new process: resumes from work/
    assert env.conv.calls[1]["made"] == [2, 3]
    assert [p["index"] for p in seen[2]["parts"]] == [1, 2]  # partial manifests continue
    sent = [n for f, n in env.drive.uploads[before:] if f == f"Library/{item}"]
    assert "part-001.mp3" not in sent and "part-001.json" not in sent
    assert sent[:3] == ["part-002.mp3", "part-002.json", "manifest.json"]
    assert "status" not in env.drive.manifest(item) and env.drive.in_folder("Inbox") == {}


def test_partial_upload_failure_does_not_stop_synthesis(env):
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")
    env.drive.fail("upload_partial", http_error(503))
    seen = {}
    env.conv.after_part = lambda name, i: seen.setdefault(
        i, set(_lib(env, env.conv.calls[-1]["id"]))
    )
    svc = env.make()
    svc.poll_once()
    assert env.conv.calls[0]["made"] == [1, 2, 3]
    assert seen[1] == set()  # part 1's upload failed ...
    assert {"part-001.mp3", "part-002.mp3", "manifest.json"} <= seen[2]  # ... part 2's retried it
    assert env.drive.in_folder("Inbox") == {} and svc.backoff == 0
    assert status(env)["state"] == "idle"


def test_refused_partial_upload_waits_for_the_complete_book(env):
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")
    env.drive.fail("upload_partial", http_error(403, "insufficientFilePermissions"))
    env.make().poll_once()
    assert env.drive.calls.count("upload_partial") == 1  # not tried again for this job
    assert env.conv.calls[0]["made"] == [1, 2, 3]
    assert "status" not in env.drive.manifest(env.conv.calls[0]["id"])


def test_failed_book_takes_its_partial_manifest_down(env):
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")

    def boom(name, i):
        if i == 2:
            raise ExtractError("damaged chapter")

    env.conv.after_part = boom
    env.make().poll_once()
    item = env.conv.calls[0]["id"]
    assert "manifest.json" not in _lib(env, item)  # the app will not show a book that never ends
    assert "error.txt" in env.drive.in_folder("Failed/Big Book.epub")
    assert env.drive.in_folder("Inbox") == {}


def test_reconversion_keeps_the_old_book_until_complete(env):
    item_id = _library_item(env, "Book.epub", b"epub body")
    env.drive.add("Inbox", f"{item_id}.reconvert.json", b'{"engine": "simple"}')
    seen = []
    env.conv.after_part = lambda name, i: seen.append(_lib(env, item_id)["part-001.mp3"])
    env.make().poll_once()
    assert seen == [b"old", b"old", b"old"]  # nothing replaced while converting
    assert env.drive.calls.count("upload_partial") == 0
    assert _lib(env, item_id)["part-001.mp3"] != b"old"


def test_upload_partial_false_restores_the_old_behaviour(env):
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")
    seen = []
    env.conv.after_part = lambda name, i: seen.append(set(_lib(env, env.conv.calls[-1]["id"])))
    svc = env.make()
    svc.cfg = dataclasses.replace(svc.cfg, upload_partial=False)
    svc.poll_once()
    assert seen == [set(), set(), set()] and env.drive.calls.count("upload_partial") == 0
    assert "status" not in env.drive.manifest(env.conv.calls[0]["id"])


def test_articles_are_uploaded_only_when_complete(env):
    env.drive.add("Inbox", "Note.txt", b"Text.\n")
    env.make().poll_once()
    assert env.drive.calls.count("upload_partial") == 0


def test_slow_drive_does_not_hold_up_synthesis(env):
    import threading

    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")
    gate = threading.Event()
    order = []

    def on_upload(folder, name):
        if name == "part-001.mp3" and not gate.is_set():
            order.append("upload of part 1 starts")
            gate.wait(5)  # Drive is very slow ...
            order.append("upload of part 1 ends")

    def after_part(name, i):
        order.append(f"part {i} made")
        if i == 2:
            gate.set()

    env.drive.on_upload = on_upload
    env.conv.after_part = after_part
    svc = env.make(threaded=True)
    svc.poll_once()
    svc.remote.close()
    item = env.conv.calls[0]["id"]
    assert order.index("part 2 made") < order.index("upload of part 1 ends")
    assert "status" not in env.drive.manifest(item) and env.drive.in_folder("Inbox") == {}
    assert {"part-001.mp3", "part-003.json"} <= set(_lib(env, item))


# ---- state/worker-status.json (ARCHITECTURE §2.6) ------------------------------------------------
def test_worker_status_on_drive_follows_the_job(env):
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")
    env.drive.add("Inbox", "Short.txt", b"Short.\n")
    during = []
    env.conv.after_part = lambda name, i: during.append(env.drive.status_writes[-1])
    svc = env.make()
    svc.poll_once()  # the article first; the book waits in the queue
    doc = during[0]
    assert doc["version"] == 1 and doc["state"] == "converting" and doc["message"] == ""
    cur = doc["current"]
    assert cur["inbox"] == "Short.txt" and cur["item"] == env.conv.calls[0]["id"]
    assert cur["title"] == "Short" and cur["partsTotal"] == 1
    assert doc["queue"] == [{"inbox": "Big Book.epub", "kind": "book"}]
    svc.poll_once()
    book = [d for d in during if d["current"]["inbox"] == "Big Book.epub"]
    assert book and book[0]["current"]["item"] == env.conv.calls[1]["id"] and book[0]["queue"] == []
    last = env.drive.status_writes[-1]
    assert last["state"] == "idle" and last["current"] is None and last["queue"] == []
    assert len([f for f in env.drive.files.values() if f.folder == "state"]) == 1  # one file
    svc.poll_once()
    svc.poll_once()
    assert env.drive.status_writes[-1] is last  # idle and unchanged: not rewritten


def test_worker_status_progress_is_throttled_while_converting(env):
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")
    times = []

    def after_part(name, i):
        env.clock.t += 12  # a part every 12 s: progress may be written only every 20 s
        times.append(len(env.drive.status_writes))

    env.conv.after_part = after_part
    env.make().poll_once()
    converting = [d for d in env.drive.status_writes if d["state"] == "converting"]
    # Job start, then the plan (item/title known): both state changes, written at once.
    # Progress of part 1 (0 s after) and part 2 (12 s) is held; part 3 (24 s) goes out.
    assert [d["current"]["part"] for d in converting] == [None, None, 3]
    assert env.drive.status_writes[-1]["state"] == "idle"


def test_worker_status_failures_never_break_conversion(env):
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")
    env.drive.fail("put_state_file", http_error(503), times=50)
    svc = env.make()
    svc.poll_once()
    assert env.conv.calls[0]["made"] == [1, 2, 3]
    assert env.drive.in_folder("Inbox") == {} and status(env)["state"] == "idle"
    assert svc.backoff == 0


# ---- review round 1 ------------------------------------------------------------------------------
def test_all_jobs_deferred_means_idle_waiting_not_converting(env):
    from anagnostes.extract import FetchError

    env.drive.add("Inbox", "Page.url", b"[InternetShortcut]\nURL=https://example.org/a\n")
    env.conv.errors["Page.url"] = FetchError("offline")
    svc = env.make()
    svc.poll_once()  # fails to fetch: deferred for 5 minutes
    for st in (status(env), env.drive.status_writes[-1]):
        assert st["state"] == "idle" and st["message"] == "waiting to retry"
    remote = env.drive.status_writes[-1]
    assert remote["current"] is None and remote["queue"] == [
        {"inbox": "Page.url", "kind": "article"}
    ]
    env.clock.t += 120
    svc.poll_once()  # still deferred
    assert env.drive.status_writes[-1]["current"] is None
    env.clock.t += ws_heartbeat() + 1
    n = len(env.drive.status_writes)
    svc.poll_once()
    assert len(env.drive.status_writes) == n  # idle: no heartbeat keeps a stale job alive


def ws_heartbeat() -> float:
    from anagnostes.worker_status import HEARTBEAT_S

    return HEARTBEAT_S


def _book_yields_after_part_1(env):
    """A book converts part 1 (uploaded as a partial), then yields to an article."""
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")

    def after_part(name, i):
        if name == "Big Book.epub" and i == 1 and len(env.conv.calls) == 1:
            env.drive.add("Inbox", "Short.txt", b"Short article.\n")
            env.clock.t += 31

    env.conv.after_part = after_part
    svc = env.make()
    assert svc.poll_once() is True  # yielded
    book = env.conv.calls[0]["id"]
    assert env.drive.manifest(book)["status"] == "converting"
    return svc, book


def test_book_removed_from_the_inbox_mid_conversion_is_taken_down(env):
    svc, book = _book_yields_after_part_1(env)
    job_dirs = [d for d in (env.cfg.work_dir / "inbox").iterdir() if d.is_dir()]
    assert any((d / "partial").is_dir() for d in job_dirs)
    fid = next(f.id for f in env.drive.files.values() if f.name == "Big Book.epub")
    env.drive.files.pop(fid)  # the owner deletes it from the Inbox
    svc.poll_once()  # sees it gone, then runs the article
    assert "manifest.json" not in _lib(env, book)  # no book that never finishes
    assert "part-001.mp3" in _lib(env, book)  # part files may stay
    assert [c["name"] for c in env.conv.calls] == ["Big Book.epub", "Short.txt"]
    assert not [d for d in (env.cfg.work_dir / "inbox").iterdir() if d.is_dir()]
    assert len(svc.scheduler) == 0


def test_book_whose_original_vanished_before_resuming_is_taken_down(env):
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")

    def crash(name, i):
        raise Crash

    env.conv.after_part = crash
    with pytest.raises(Crash):
        env.make().poll_once()
    book = env.conv.calls[0]["id"]
    assert env.drive.manifest(book)["status"] == "converting"
    for f in (env.cfg.work_dir / "inbox").rglob("Big Book.epub"):
        f.unlink()  # the downloaded copy is gone too, so it must be downloaded again
    env.drive.fail("download", http_error(404))  # ... and Drive no longer has it
    svc = env.make()
    svc.poll_once()
    assert "manifest.json" not in _lib(env, book)
    assert not [d for d in (env.cfg.work_dir / "inbox").iterdir() if d.is_dir()]
    assert len(svc.scheduler) == 0 and len(env.conv.calls) == 1


def test_book_removed_while_the_worker_was_off_is_taken_down(env):
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")

    def crash(name, i):
        raise Crash

    env.conv.after_part = crash
    with pytest.raises(Crash):
        env.make().poll_once()
    book = env.conv.calls[0]["id"]
    fid = next(f.id for f in env.drive.files.values() if f.name == "Big Book.epub")
    env.drive.files.pop(fid)
    env.make().poll_once()  # startup cleanup of a job nobody owns any more
    assert "manifest.json" not in _lib(env, book)


def test_complete_upload_waits_for_a_partial_in_flight_and_wins(env):
    import threading

    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")
    gate = threading.Event()
    order: list[str] = []
    real_partial, real_item = env.drive.upload_partial, env.drive.upload_item

    def upload_partial(item_id, files, manifest):
        if manifest and len(manifest["parts"]) == 2:  # the last partial: hold it
            order.append("partial starts")
            assert gate.wait(5)
            real_partial(item_id, files, manifest)
            order.append("partial ends")
            return True
        return real_partial(item_id, files, manifest)

    def upload_item(item_dir, item_id, source_dir=None):
        order.append("complete upload")
        real_item(item_dir, item_id, source_dir)

    env.drive.upload_partial = upload_partial
    env.drive.upload_item = upload_item
    svc = env.make(threaded=True)
    real_wait = svc._uploads.wait_idle

    def wait_idle(key=None, timeout=None):
        order.append("service waits")
        gate.set()  # only now may the held partial finish
        return real_wait(key, timeout)

    svc._uploads.wait_idle = wait_idle
    svc.poll_once()
    svc.remote.close()
    item = env.conv.calls[0]["id"]
    assert order.index("partial ends") < order.index("complete upload")
    assert order.index("service waits") < order.index("partial ends")
    assert "status" not in env.drive.manifest(item)  # the complete manifest won


# ---- review round 2 ------------------------------------------------------------------------------
def test_dropped_book_is_cleaned_up_after_its_upload_in_flight(env):
    import threading

    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")
    gate, started = threading.Event(), threading.Event()
    real_partial = env.drive.upload_partial

    def held_partial(item_id, files, manifest):
        started.set()
        assert gate.wait(10)  # Drive is stuck on this upload
        return real_partial(item_id, files, manifest)

    def after_part(name, i):
        if name == "Big Book.epub" and i == 1:
            env.drive.add("Inbox", "Short.txt", b"Short article.\n")
            env.clock.t += 31

    env.drive.upload_partial = held_partial
    env.conv.after_part = after_part
    svc = env.make(threaded=True)
    try:
        assert svc.poll_once() is True  # part 1 done, its upload stuck; yields to the article
        assert started.wait(5)
        book_job = svc.scheduler.job(svc.scheduler.queued()[-1])
        fid = next(f.id for f in env.drive.files.values() if f.name == "Big Book.epub")
        env.drive.files.pop(fid)  # the owner deletes the book from the Inbox
        svc.poll_once()  # drops the book and converts the article without waiting for Drive
        assert [c["name"] for c in env.conv.calls] == ["Big Book.epub", "Short.txt"]
        assert book_job.key in svc._dropped
        cleanup = svc._uploads._pending[book_job.key]
        # A late partial for the dropped job cannot be queued after (or instead of) the cleanup.
        staging = env.cfg.work_dir / env.conv.calls[0]["id"] / "staging"
        svc._partial_ready(book_job, FakeConvert.partial(env.conv.calls[0]["id"], staging, 3))
        assert svc._uploads._pending[book_job.key] is cleanup
        gate.set()  # the stuck upload finishes and writes its "converting" manifest ...
        assert svc._uploads.wait_idle(timeout=10)
    finally:
        gate.set()
        svc.remote.close()
        svc._uploads.close(timeout=5)
    book = env.conv.calls[0]["id"]
    assert "manifest.json" not in _lib(env, book)  # ... and the cleanup then took it down
    assert not svc._job_dir(book_job).exists()
    assert book_job.key not in svc._dropped


def test_failed_book_cleanup_is_queued_not_waited_for(env):
    import threading

    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")
    gate = threading.Event()
    real_partial = env.drive.upload_partial

    def held_partial(item_id, files, manifest):
        assert gate.wait(10)
        return real_partial(item_id, files, manifest)

    def boom(name, i):
        if i == 2:
            raise ExtractError("damaged chapter")

    env.drive.upload_partial = held_partial
    env.conv.after_part = boom
    svc = env.make(threaded=True)
    try:
        svc.poll_once()  # returns although the partial upload is still stuck
        assert "error.txt" in env.drive.in_folder("Failed/Big Book.epub")
        gate.set()
        assert svc._uploads.wait_idle(timeout=10)
    finally:
        gate.set()
        svc.remote.close()
        svc._uploads.close(timeout=5)
    assert "manifest.json" not in _lib(env, env.conv.calls[0]["id"])
    assert not [d for d in (env.cfg.work_dir / "inbox").iterdir() if d.is_dir()]


def test_startup_cleanup_never_takes_down_a_book_a_live_job_owns(env):
    # A leftover folder (the book's first upload, since removed) and a live job (the same book
    # added again) share the item id: the live job's partial manifest must stay.
    work_inbox = env.cfg.work_dir / "inbox"
    old = work_inbox / "api-gone"
    old.mkdir(parents=True)
    (old / "job.json").write_text('{"partial_item": "dark-age-3503e678"}', "utf-8")
    fid = env.drive.add("Inbox", "Dark Age.epub", b"PK")
    live = work_inbox / f"api-{fid}"
    live.mkdir()
    state = {"name": "Dark Age.epub", "size": 2, "mtime_ns": None,
             "partial_item": "dark-age-3503e678"}  # fmt: skip
    (live / "job.json").write_text(json.dumps(state), "utf-8")
    manifest = {"created": "2026-01-01T00:00:00Z", "status": "converting", "parts": []}
    env.drive.add("Library/dark-age-3503e678", "manifest.json", json.dumps(manifest).encode())
    other = {"created": "2026-01-01T00:00:00Z", "status": "converting", "parts": []}
    env.drive.add("Library/other-12345678", "manifest.json", json.dumps(other).encode())
    stale = work_inbox / "api-gone2"
    stale.mkdir()
    (stale / "job.json").write_text('{"partial_item": "other-12345678"}', "utf-8")
    svc = env.make()
    svc._cleanup_orphans(svc.scanner.scan(env.drive.list_inbox()), env.drive)
    assert not old.exists() and not stale.exists() and live.exists()
    assert env.drive.manifest("dark-age-3503e678") is not None  # owned by the live job
    assert env.drive.manifest("other-12345678") is None  # nobody owns it: taken down


# ---- start-up grace (ARCHITECTURE §2.6) -----------------------------------------------------------
def test_startup_grace_hides_an_unreachable_drive_for_two_minutes(env, caplog):
    from google.auth.exceptions import TransportError

    def connect():
        raise TransportError("network is unreachable")

    svc = env.make(connect)
    with caplog.at_level("WARNING"):
        svc.poll_once()
    assert status(env)["state"] == "idle" and not status(env).get("message")
    assert any("network is unreachable" in r.getMessage() for r in caplog.records)  # logged
    env.clock.t += 119
    svc.poll_once()
    assert status(env)["state"] == "idle"
    env.clock.t += 2  # 121 s after the start: the normal rule applies
    svc.poll_once()
    st = status(env)
    assert st["state"] == "error" and "Google Drive unreachable" in st["message"]


def test_startup_grace_never_publishes_error_for_a_folder_check(env):
    from google.auth.exceptions import TransportError

    env.drive.fail("ensure_layout", TransportError("timed out"), times=2)
    svc = env.make()
    svc.poll_once()
    env.clock.t += 60
    svc.poll_once()
    assert all(d["state"] != "error" for d in env.drive.status_writes)
    assert status(env)["state"] == "idle"
    env.drive.add("Inbox", "Note.txt", b"Text.\n")
    env.clock.t += 60
    svc.poll_once()  # Drive answers: the job runs
    assert len(env.conv.calls) == 1 and status(env)["state"] == "idle"


def test_startup_grace_ends_once_drive_has_answered(env):
    from google.auth.exceptions import TransportError

    svc = env.make()
    svc.poll_once()  # Drive answered
    env.drive.fail("ensure_layout", TransportError("timed out"))
    env.clock.t += 10
    svc.poll_once()
    assert status(env)["state"] == "error"
    assert env.drive.status_writes[-1]["state"] == "error"


def test_startup_grace_does_not_hide_a_sign_in_problem(env):
    def connect():
        raise AuthError("no Drive token; run `python -m anagnostes auth`")

    env.make(connect).poll_once()
    assert status(env)["state"] == "error"


# ---- pronunciation fixes from the app (ARCHITECTURE §2.7) -----------------------------------------
def _fixes_doc(**entries) -> bytes:
    return json.dumps({"version": 1, "entries": entries}).encode("utf-8")


def _fix(say, updated, deleted=False):
    return {"say": say, "updated": updated, "deleted": deleted}


def test_app_fixes_are_merged_cached_and_passed_to_the_job(env, caplog):
    old, new = "2026-12-08T12:00:00.000Z", "2026-12-08T12:05:00.000Z"
    env.drive.add("state", "pronunciations-iphone-1a2b3c4d.json", _fixes_doc(**{
        "en:Mustang": _fix("old", old), "fr:Pléiade": _fix("play ad", old),
        "en:gone": _fix("x", new, deleted=True),
    }))  # fmt: skip
    env.drive.add("state", "pronunciations-ipad-5e6f7a8b.json",
                  _fixes_doc(**{"en:Mustang": _fix("new", new), "en:bad": "nope"}))  # fmt: skip
    env.drive.add("state", "pronunciations-pc-00000000.json", b"{not json")
    env.drive.add("state", "progress-iphone-1a2b3c4d.json", b"{}")  # not a fixes file
    before = {f.id: f.data for f in env.drive.files.values() if f.folder == "state"}
    env.drive.add("Inbox", "Note.txt", b"Text.\n")
    with caplog.at_level("WARNING"):
        env.make().poll_once()
    expect = {
        "en:Mustang": _fix("new", new),
        "en:gone": _fix("x", new, deleted=True),
        "fr:Pléiade": _fix("play ad", old),
    }
    (call,) = env.conv.calls
    assert call["fixes"] == expect
    cache = json.loads(env.cfg.app_pronunciations.read_text(encoding="utf-8"))
    assert cache == {"version": 1, "entries": expect}
    logged = " ".join(r.getMessage() for r in caplog.records)
    assert "pronunciations-pc-00000000.json" in logged and "'en:bad'" in logged
    after = {f.id: f.data for f in env.drive.files.values() if f.folder == "state"}
    assert {k: v for k, v in after.items() if k in before} == before  # never written
    assert {f.name for f in env.drive.files.values() if f.folder == "state"} - {
        f.name for f in env.drive.files.values() if f.id in before
    } == {"worker-status.json"}


def test_app_fixes_fall_back_to_the_cache_when_drive_fails(env):
    from google.auth.exceptions import TransportError

    from anagnostes.text import app_pronounce

    cached = {"en:Mustang": _fix("cached", "2026-12-08T12:00:00.000Z")}
    app_pronounce.save_cache(env.cfg.app_pronunciations, cached)
    env.drive.add("state", "pronunciations-a.json",
                  _fixes_doc(**{"en:Rome": _fix("Roam", "2026-12-08T12:00:00.000Z")}))  # fmt: skip
    env.drive.fail("list_state_files", TransportError("offline"))
    env.drive.add("Inbox", "Note.txt", b"Text.\n")
    svc = env.make()
    svc.poll_once()
    assert env.conv.calls[0]["fixes"] == cached  # the last good merge
    env.drive.add("Inbox", "Other.txt", b"More.\n")
    svc.poll_once()  # Drive answers again: merged with the cache, which is kept
    assert env.conv.calls[1]["fixes"] == {**cached, **app_pronounce.parse_bytes(
        env.drive.in_folder("state")["pronunciations-a.json"], "x")}  # fmt: skip
    assert app_pronounce.load_cache(env.cfg.app_pronunciations) == env.conv.calls[1]["fixes"]


def test_a_paused_book_keeps_the_fixes_it_started_with(env):
    t1, t2 = "2026-12-08T12:00:00.000Z", "2026-12-08T12:05:00.000Z"
    fid = env.drive.add("state", "pronunciations-a.json", _fixes_doc(**{"en:A": _fix("one", t1)}))
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")

    def after_part(name, i):
        if name == "Big Book.epub" and i == 1:
            env.drive.files[fid].data = _fixes_doc(**{"en:A": _fix("two", t2)})
            env.drive.add("Inbox", "Short.txt", b"Short article.\n")
            env.clock.t += 31

    env.conv.after_part = after_part
    svc = env.make()
    for _ in range(3):
        svc.poll_once()
    says = [(c["name"], c["fixes"]["en:A"]["say"]) for c in env.conv.calls]
    assert says == [("Big Book.epub", "one"), ("Short.txt", "two"), ("Big Book.epub", "one")]


# ---- reusing unchanged parts on a reconvert (ARCHITECTURE §2.3) ----------------------------------
def test_reconvert_offers_the_library_files_for_reuse(env):
    from anagnostes.service import LibraryParts

    item_id = _library_item(env, "Note.txt", b"Body.\n")
    env.drive.add("Inbox", f"{item_id}.reconvert.json", b'{"engine": "simple"}')
    env.drive.add("Inbox", "Fresh.txt", b"New.\n")
    env.make().poll_once()
    env.make().poll_once()
    by_name = {c["name"]: c for c in env.conv.calls}
    assert isinstance(by_name["Note.txt"]["old_files"], LibraryParts)
    assert by_name["Fresh.txt"]["old_files"] is None  # only a reconvert reuses


def test_library_parts_fetch_verifies_against_drive(env, tmp_path):
    from anagnostes.service import LibraryParts

    item_id = _library_item(env, "Note.txt", b"Body.\n")
    old = LibraryParts.load(env.drive, item_id)
    dest = tmp_path / "got.mp3"
    assert old.fetch("part-001.mp3", dest) and dest.read_bytes() == b"old"
    assert old.matches("part-001.mp3", dest)
    other = tmp_path / "other.mp3"
    other.write_bytes(b"new")  # same size, different bytes: the md5 tells them apart
    assert not old.matches("part-001.mp3", other)
    assert not old.fetch("part-009.mp3", tmp_path / "x.mp3")  # not published
    assert env.drive.calls.count("item_files") == 1  # listed once
    assert old.part(1, "0123456789abcdef") is None  # this manifest lists no hashed parts

    real = env.drive.download
    env.drive.download = lambda fid, d: Path(d).write_bytes(b"bad") or Path(d)
    assert not old.fetch("part-001.mp3", tmp_path / "bad.mp3")  # corrupt download
    assert not (tmp_path / "bad.mp3").exists()
    env.drive.download = real


def test_library_parts_give_up_after_a_drive_failure(env, tmp_path):
    from anagnostes.service import LibraryParts

    item_id = _library_item(env, "Note.txt", b"Body.\n")
    old = LibraryParts.load(env.drive, item_id)
    env.drive.fail("download", http_error(503))
    assert not old.fetch("part-001.mp3", tmp_path / "a.mp3")
    n = env.drive.calls.count("download")
    assert not old.fetch("part-001.mp3", tmp_path / "b.mp3")  # no more retries this job
    assert env.drive.calls.count("download") == n


def test_startup_grace_sleep_never_runs_past_its_end(env):
    from google.auth.exceptions import TransportError

    def connect():
        raise TransportError("network is unreachable")

    slept, states = [], []

    def sleep(s):
        slept.append(s)
        env.clock.t += s
        states.append(status(env)["state"])
        if states[-1] == "error":
            raise KeyboardInterrupt

    svc = env.make(connect, sleep=sleep)
    svc.run_forever()
    # 30 + 60 s of backoff, then only up to the end of the grace instead of a 120 s wait, so
    # the poll that shows "error" runs about 2 minutes after the start (not ~210 s).
    first_error = states.index("error")  # recorded in the sleep after that poll
    assert slept[:2] == [30.0, 60.0] and first_error == 3
    assert sum(slept[:first_error]) == pytest.approx(120.5)


# ---- review fixes: Library manifest, rewritten requests, fixes fallback ---------------------------
def test_reconvert_always_reads_the_library_manifest_again(env):
    item_id = _library_item(env, "Note.txt", b"Body.\n")
    stale = env.cfg.work_dir / "out" / item_id / "manifest.json"
    stale.parent.mkdir(parents=True)
    stale.write_text('{"created": "local, never uploaded"}', encoding="utf-8")
    env.drive.add("Inbox", f"{item_id}.reconvert.json", b'{"engine": "simple"}')
    env.make().poll_once()
    (call,) = env.conv.calls
    assert json.loads(call["manifest"])["created"] == "2026-01-01T00:00:00Z"  # the Library's


def test_request_sent_again_while_converting_is_run_again_not_deleted(env):
    item_id = _library_item(env, "Note.txt", b"Body.\n")
    fid = env.drive.add("Inbox", f"{item_id}.reconvert.json", b'{"engine": "simple"}')
    env.drive.add("state", "pronunciations-a.json", _fixes_doc(**{
        "en:A": _fix("one", "2026-12-08T12:00:00.000Z")}))  # fmt: skip

    def after_part(name, i):
        if len(env.conv.calls) == 1:  # the user taps "re-read" again: same file, new bytes
            env.drive.files[fid].data = b'{"engine": "simple", "again": 1}'
            env.drive.add("state", "pronunciations-b.json", _fixes_doc(**{
                "en:A": _fix("two", "2026-12-08T12:05:00.000Z")}))  # fmt: skip

    env.conv.after_part = after_part
    svc = env.make()
    svc.poll_once()
    assert fid in env.drive.files  # modified after it was read: never deleted
    assert len(env.conv.calls) == 1
    svc.poll_once()  # read again from the start, with the new fixes
    assert len(env.conv.calls) == 2
    assert env.conv.calls[1]["fixes"]["en:A"]["say"] == "two"
    assert fid not in env.drive.files and env.drive.in_folder("Inbox") == {}


def test_request_sent_again_while_queued_starts_over(env):
    item_id = _library_item(env, "Note.txt", b"Body.\n")
    fid = env.drive.add("Inbox", f"{item_id}.reconvert.json", b'{"engine": "simple"}')
    svc = env.make()
    # It was read once and then deferred (Drive trouble while uploading).
    env.drive.fail("upload_item", http_error(503))
    svc.poll_once()
    job_dir = next(d for d in (env.cfg.work_dir / "inbox").iterdir() if d.is_dir())
    assert json.loads((job_dir / "job.json").read_text(encoding="utf-8"))["request_version"]
    env.drive.files[fid].data = b'{"engine": "expressive", "voice": "me"}'
    env.clock.t += 600
    svc.poll_once()
    assert [c["hints"].engine for c in env.conv.calls] == ["simple", "expressive"]
    assert env.drive.in_folder("Inbox") == {}


def test_unreadable_fixes_are_not_kept_for_the_job(env):
    from google.auth.exceptions import TransportError

    env.drive.fail("list_state_files", TransportError("offline"))
    env.drive.add("Inbox", "Big Book.epub", b"PK epub bytes")
    seen = []
    env.conv.after_part = lambda name, i: seen.append(
        sorted(p.name for p in (env.cfg.work_dir / "inbox").rglob("pronunciations-app.json"))
    )
    env.make().poll_once()
    assert len(env.conv.calls) == 1 and seen and seen[0] == []  # no snapshot of the fallback


def test_reconvert_waits_when_the_fixes_cannot_be_read(env):
    from google.auth.exceptions import TransportError

    item_id = _library_item(env, "Note.txt", b"Body.\n")
    env.drive.add("Inbox", f"{item_id}.reconvert.json", b'{"engine": "simple"}')
    env.drive.fail("list_state_files", TransportError("offline"))
    svc = env.make()
    svc.poll_once()
    assert env.conv.calls == [] and len(env.drive.in_folder("Inbox")) == 1  # deferred
    env.clock.t += 600
    svc.poll_once()
    assert len(env.conv.calls) == 1


def test_reconvert_with_an_app_fix_synthesizes_only_the_changed_part(env, monkeypatch):
    from test_pipeline import BOOK, FakeEngine

    from anagnostes.tts import registry

    eng = FakeEngine()
    monkeypatch.setattr(registry, "get_engine", lambda name, cfg: eng)
    monkeypatch.setattr(registry, "unload_others", lambda keep: None)
    env.drive.add("Inbox", "[simple] Book.md", BOOK.encode("utf-8"))
    svc = env.make(convert=None)  # the real pipeline
    svc.poll_once()
    (item_id,) = {f.folder.split("/")[1] for f in env.drive.files.values()
                  if f.folder.startswith("Library/")}  # fmt: skip
    first = env.drive.in_folder(f"Library/{item_id}")
    assert len(eng.calls) == 3

    env.drive.add("state", "pronunciations-iphone-1a2b3c4d.json", _fixes_doc(**{
        "en:Alpha": _fix("Alfa", "2026-12-08T12:00:00.000Z")}))  # fmt: skip
    env.drive.add("Inbox", f"{item_id}.reconvert.json", b'{"engine": "simple"}')
    eng.calls.clear()
    sent = len(env.drive.uploads)
    svc.poll_once()
    assert eng.spoken == ["Chapter Two", "Alfa beta gamma.", "Delta."]  # part 2 only
    lib = env.drive.in_folder(f"Library/{item_id}")
    assert {n: lib[n] for n in ("part-001.mp3", "part-001.json", "part-003.mp3")} == {
        n: first[n] for n in ("part-001.mp3", "part-001.json", "part-003.mp3")}  # fmt: skip
    assert lib["part-002.mp3"] != first["part-002.mp3"]
    assert {n for _, n in env.drive.uploads[sent:]} == {
        "part-002.mp3", "part-002.json", "manifest.json"}  # fmt: skip
    m = json.loads(lib["manifest.json"])
    assert m["converted"] and "status" not in m
    assert env.drive.in_folder("Inbox") == {}
