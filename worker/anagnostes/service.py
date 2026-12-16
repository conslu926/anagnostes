"""The worker's polling loop: `python -m anagnostes run` (ARCHITECTURE.md §3.4, §3.5, §3.8).

Each poll: check the Drive credentials, scan the Inbox (API + local mirror), queue new jobs,
then run the head of the queue. Error policy:
- the item's fault (anything raised while extracting, planning, synthesizing or validating; a
  bad reconvert request; a Drive 4xx that retrying cannot fix, such as a file Google will not
  let us download; a local file that cannot be written): `Failed/<name>/` gets the source and
  an `error.txt`, the Inbox original is removed, and the loop goes on;
- a temporary fetch failure (extract.FetchError, e.g. a URL while offline) is retried with a
  growing delay and only goes to Failed after FETCH_ATTEMPTS tries spanning FETCH_MIN_SPAN_S;
- a Drive / network / auth problem is nobody's fault: the job stays queued but moves behind
  the others with a growing not-before time, the loop backs off (up to 5 minutes), and a
  missing or revoked token puts `error` in the status file;
- nothing ends the loop except Ctrl+C.

Per-job state lives in `work/inbox/<job slug>/` (the downloaded original and `job.json`, which
records how far the job got), so a restart after a successful conversion only re-uploads, and
a restart after a successful upload only removes the Inbox original. Converted items are
written to `work/out/<id>/` and deleted after upload. Folders left by jobs that are no longer
in the Inbox are removed after the first successful scan.

Listening while converting (ARCHITECTURE.md §2.1, §3.5): each finished part of a book is copied
into `work/inbox/<slug>/partial/` and uploaded with a "converting" manifest by a background
SideWorker, so Drive never holds up synthesis; a failed partial upload is only logged (the next
part re-sends whatever is missing). `state/worker-status.json` (§2.6) is kept by WorkerStatus.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import time
import traceback
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal, Protocol

from anagnostes import formats, parthash
from anagnostes.background import SideWorker, Task
from anagnostes.config import Config
from anagnostes.drive.auth import AUTH_HINT, AuthError
from anagnostes.drive.client import DriveFile, is_not_found, is_permanent_error
from anagnostes.drive.inbox import (
    InboxJob,
    InboxScanner,
    ScanResult,
    is_valid_item_id,
    request_version,
    safe_filename,
    sha256_of,
    slug_for_key,
)
from anagnostes.inputs import parse_hints
from anagnostes.models import ItemHints
from anagnostes.scheduler import ARTICLE, BOOK, Scheduler, guess_priority, pdf_page_count
from anagnostes.status import STATUS_FILE, State, StatusWriter
from anagnostes.text import app_pronounce
from anagnostes.worker_status import RateEstimator, WorkerStatus

log = logging.getLogger(__name__)

MAX_BACKOFF_S = 300.0
FETCH_ATTEMPTS = 5  # a FetchError item goes to Failed after this many tries ...
FETCH_MIN_SPAN_S = 3600.0  # ... spread over at least this long
FETCH_RETRY_S = 300.0  # first retry delay; doubles each time (5, 10, 20, 40 min)
_PROGRESS = re.compile(r"part (\d+)/(\d+): (\d+)/(\d+) sentences")
_JOB_FILE = "job.json"
_RECENT_FILE = "recent.json"
_PARTIAL_DIR = "partial"
_FIXES_FILE = "pronunciations-app.json"  # the app's fixes as this job first saw them
# A failure to reach Google this soon after start (the network is often not up yet after boot)
# is logged but not shown as an error, unless Drive has answered since (ARCHITECTURE.md §2.6).
STARTUP_GRACE_S = 120.0


class DriveLike(Protocol):
    def refresh(self) -> None: ...
    def ensure_layout(self) -> Any: ...
    def list_inbox(self) -> list[DriveFile]: ...
    def download(self, file_id: str, dest: Path) -> Path: ...
    def delete(self, file_id: str) -> None: ...
    def upload_item(self, item_dir: Path, item_id: str, source_dir: Path | None = None) -> None: ...
    def upload_failed(self, name: str, source_path: Path | None, error_text: str) -> None: ...
    def item_files(self, item_id: str, subfolder: str | None = None) -> list[DriveFile]: ...
    def upload_partial(self, item_id: str, files: list[Path], manifest: dict | None) -> bool: ...
    def retract_partial(self, item_id: str) -> bool: ...
    def put_state_file(self, name: str, data: bytes) -> None: ...
    def list_state_files(self, prefix: str) -> list[DriveFile]: ...
    def read_file(self, file_id: str) -> bytes: ...


class RequestError(Exception):
    """A reconvert request that cannot be carried out (bad JSON, bad id, unknown item)."""


class _DriveTrouble(Exception):
    """A temporary Drive/network/auth failure inside a job: keep the job, try again later."""

    def __init__(self, what: str, cause: BaseException) -> None:
        super().__init__(f"{what}: {cause}")
        self.what = what
        self.cause = cause


class _ItemFault(Exception):
    """A failure outside the converter that is still this item's fault (a permanent Drive 4xx
    for this file, or its local copy cannot be written)."""

    def __init__(self, what: str, cause: BaseException) -> None:
        super().__init__(f"{what}: {cause}")
        self.what = what
        self.cause = cause


class _Gone(Exception):
    """The Inbox original disappeared before we could download it."""


def _grant_refused(e: BaseException) -> bool:
    """Google refused the saved sign-in (revoked, expired, client deleted) during an API call.
    Retrying cannot help; the owner must run `anagnostes auth` again. Network trouble while
    refreshing is a TransportError, not a RefreshError, and stays a retryable Drive problem."""
    try:
        from google.auth.exceptions import RefreshError
    except ImportError:  # google libraries missing: nothing to classify
        return False
    return isinstance(e, RefreshError) and getattr(e, "retryable", False) is not True


def _http_status(e: BaseException) -> int | None:
    resp = getattr(e, "resp", None)
    try:
        return int(getattr(resp, "status", None))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None


def default_connect(cfg: Config) -> Callable[[], DriveLike]:
    def connect() -> DriveLike:
        from anagnostes.drive import auth
        from anagnostes.drive.client import Drive

        creds = auth.load_credentials(cfg.repo_root)
        return Drive.connect(
            creds,
            layout_cache=cfg.repo_root / "worker" / "state" / "layout.json",
            token_file=auth.token_path(cfg.repo_root),
        )

    return connect


def _default_unload() -> None:
    from anagnostes.tts import registry

    registry.unload_all()


# ---- error.txt -----------------------------------------------------------------------------------
def _stage_of(e: BaseException) -> tuple[str, str]:
    """(stage, hint) for an item error."""
    from anagnostes.extract import ExtractError, FetchError
    from anagnostes.pipeline import PipelineError
    from anagnostes.text.partition import PlanError
    from anagnostes.text.pronounce import PronounceError
    from anagnostes.tts.base import TTSError

    if isinstance(e, _ItemFault):
        return e.what, (
            "Google Drive refused this file, or its copy could not be saved on the PC. Try "
            "uploading it again; details are in logs/worker.log."
        )
    if isinstance(e, RequestError):
        return "reading the reconvert request", "Send the reconversion again from the app."
    if isinstance(e, FetchError):
        return "downloading the source", (
            f"It failed {FETCH_ATTEMPTS} times over more than an hour. Check that the address "
            "opens in a browser, or save the page as HTML or PDF and upload that instead."
        )
    if isinstance(e, ExtractError):
        return "extracting the text", (
            "Check that the file opens normally on the PC. A web page that will not download "
            "(paywall, login) can be saved as HTML or PDF and uploaded instead."
        )
    if isinstance(e, PronounceError):
        return "reading pronunciations.toml", (
            "Fix the entry named above in pronunciations.toml, then put the file back in Inbox."
        )
    if isinstance(e, PlanError):
        return "splitting the text into parts", "The file may contain no readable text."
    if isinstance(e, TTSError):
        return "speech synthesis", (
            "Check the voice name in the file name tag and that the GPU is not busy with "
            "another program; details are in logs/worker.log."
        )
    if isinstance(e, PipelineError):
        return "assembling the audio", "Details are in logs/worker.log."
    return "converting", "Details are in logs/worker.log."


def error_text(name: str, e: BaseException) -> str:
    stage, hint = _stage_of(e)
    shown = e.cause if isinstance(e, _ItemFault) else e
    tb = "".join(traceback.format_exception(type(shown), shown, shown.__traceback__)).splitlines()
    short = "\n".join(tb[-20:])
    when = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    return (
        "Anagnostes could not convert this file.\n\n"
        f"File:  {name}\n"
        f"Stage: {stage}\n"
        f"Error: {type(shown).__name__}: {shown}\n"
        f"Hint:  {hint}\n"
        f"Time:  {when}\n\n"
        f"Traceback (last lines):\n{short}\n"
    )


def _link_or_copy(src: Path, tmp: Path, dest: Path) -> None:
    """Make `dest` hold `src`'s bytes: a hard link when the volume allows (work/ is one NTFS
    volume, so this costs nothing), else a copy. Via `tmp`, so `dest` is never half-written."""
    tmp.unlink(missing_ok=True)
    try:
        os.link(src, tmp)
    except OSError:
        shutil.copyfile(src, tmp)
    os.replace(tmp, dest)


# ---- reusing unchanged parts on a reconversion (§2.3) --------------------------------------------
def _md5_file(path: Path) -> str:
    h = hashlib.md5()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


class LibraryParts:
    """pipeline.OldFiles over `Library/<id>/`: the published item being reconverted. Its
    manifest decides which parts may be reused (by hash), and its files are checked by size and
    md5 against what Drive reports. Any Drive failure only means "not available" (the part is
    synthesised), and after one the rest are not tried, so an outage costs one round of
    retries, not one per part."""

    def __init__(self, drive: DriveLike, item_id: str, files: list[DriveFile],
                 manifest: Any) -> None:  # fmt: skip
        self._drive = drive
        self._item_id = item_id
        self._listing = {f.name: f for f in files if not f.is_folder}
        self._parts = parthash.reusable_parts(manifest)
        self._broken = False

    @classmethod
    def load(cls, drive: DriveLike, item_id: str) -> LibraryParts:
        """List `Library/<id>/` and read its manifest (raises on a Drive failure)."""
        files = drive.item_files(item_id)
        m = next((f for f in files if f.name == "manifest.json"), None)
        manifest = None
        if m is not None:
            try:
                manifest = json.loads(drive.read_file(m.id))
            except ValueError:
                manifest = None
        return cls(drive, item_id, files, manifest)

    def part(self, index: int, part_hash: str) -> dict | None:
        p = self._parts.get(index)
        return p if p is not None and p["hash"] == part_hash else None

    def _remote(self, name: str) -> DriveFile | None:
        return None if self._broken else self._listing.get(name)

    def _give_up(self, what: str, e: BaseException) -> None:
        self._broken = True
        log.info("Library/%s: %s failed (%s: %s); unchanged parts are synthesized again",
                 self._item_id, what, type(e).__name__, e)  # fmt: skip

    @staticmethod
    def _same(remote: DriveFile, path: Path) -> bool:
        if remote.size is None or path.stat().st_size != remote.size:
            return False
        return remote.md5 is None or _md5_file(path) == remote.md5

    def matches(self, name: str, path: Path) -> bool:
        remote = self._remote(name)
        try:
            return remote is not None and self._same(remote, path)
        except OSError:
            return False

    def fetch(self, name: str, dest: Path) -> bool:
        remote = self._remote(name)
        if remote is None:
            return False
        try:
            self._drive.download(remote.id, dest)
        except Exception as e:  # noqa: BLE001
            self._give_up(f"downloading {name}", e)
            return False
        try:
            if self._same(remote, dest):
                return True
        except OSError:
            pass
        log.info("Library/%s/%s does not match what Drive reports; synthesizing that part",
                 self._item_id, name)  # fmt: skip
        dest.unlink(missing_ok=True)
        return False


# ---- the service ---------------------------------------------------------------------------------
class Service:
    def __init__(self, cfg: Config, connect: Callable[[], DriveLike] | None = None, *,
                 convert: Callable[..., Any] | None = None,
                 scanner: InboxScanner | None = None,
                 status: StatusWriter | None = None,
                 clock: Callable[[], float] = time.monotonic,
                 wall: Callable[[], float] = time.time,
                 sleep: Callable[[float], None] = time.sleep,
                 page_count: Callable[[Path], int] = pdf_page_count,
                 unload: Callable[[], None] = _default_unload,
                 threaded: bool = True) -> None:  # fmt: skip
        """`threaded=False` runs the Drive side work (partial uploads, worker-status) inline on
        the main connection: deterministic, for tests."""
        self.cfg = cfg
        self.inbox_root = cfg.work_dir / "inbox"
        self.out_root = cfg.work_dir / "out"
        self._connect = connect or default_connect(cfg)
        self._convert_fn = convert
        self.scanner = scanner or InboxScanner(
            cfg.local_inbox, clock=clock, recent_file=self.inbox_root / _RECENT_FILE, wall=wall
        )
        self.status = status or StatusWriter(cfg.log_dir / STATUS_FILE)
        self._clock = clock
        self._wall = wall
        self._sleep = sleep
        self._page_count = page_count
        self._unload = unload
        self.scheduler = Scheduler(clock=clock)
        self.scheduler.refresh = self._refresh_while_converting
        self.drive: DriveLike | None = None
        self.backoff = 0.0
        self._troubles: dict[str, int] = {}  # job key -> Drive failures in a row
        self._last_scan = float("-inf")
        self._idle_since: float | None = None
        self._unloaded = True  # nothing is loaded at start
        self._handled: set[str] = set()  # finished jobs whose original could not be removed
        self._auth_msg: str | None = None
        self._cleaned = False
        self._started = clock()
        self._drive_answered = False  # ends the start-up grace early
        # Inbox file versions (modifiedTime|md5) from the last listing: the app rewrites a
        # reconvert request in place (same file id) when the user asks again.
        self._inbox_versions: dict[str, str | None] = {}
        # Drive work that must not hold up synthesis, each on its own connection when threaded.
        self._uploads = SideWorker("partial-uploads", self._connect, threaded=threaded,
                                   shared=lambda: self.drive)  # fmt: skip
        self.remote = WorkerStatus(self._connect, threaded=threaded, shared=lambda: self.drive,
                                   clock=clock)  # fmt: skip
        self._remote_state: tuple[State, str | None] = ("idle", None)
        self._cur: dict | None = None  # worker-status `current` while a job runs
        self._weights: list[int] | None = None  # characters per part of the current item
        self._eta = RateEstimator()
        self._partial_off: set[str] = set()  # jobs whose partial uploads Drive refused
        # Jobs given up (failed or gone) whose cleanup is queued behind an upload in flight:
        # no partial may be queued after that cleanup, nor the key queued again before it ran.
        self._dropped: set[str] = set()

    # ---- loop ----------------------------------------------------------------------------------
    def run_forever(self) -> int:
        log.info("Anagnostes worker started (poll every %.0f s)", self.cfg.poll_interval_s)
        try:
            while True:
                more = self.poll_once()
                if not more:
                    self._sleep(self._pause())
        except KeyboardInterrupt:
            log.info("Anagnostes worker stopped")
            self._cur = None
            self._set_status("idle", message="stopped")
            self.remote.flush()
            self.remote.close()
            self._uploads.close(timeout=1.0)
            return 0

    def _pause(self) -> float:
        """How long to sleep after a poll: the poll interval or the backoff, but never past the
        end of the start-up grace, so a Drive that is still unreachable then shows as an error
        about STARTUP_GRACE_S after the start rather than a whole backoff later."""
        wait = max(self.cfg.poll_interval_s, self.backoff)
        if self._in_grace():
            wait = min(wait, self._started + STARTUP_GRACE_S - self._clock() + 0.5)
        return max(wait, 0.0)

    def poll_once(self) -> bool:
        """One iteration. True when more work can run now and the loop should not sleep."""
        try:
            return self._poll()
        except KeyboardInterrupt:
            raise
        except Exception as e:
            log.exception("Unexpected error in the worker loop")
            self._bump_backoff()
            self._cur = None
            self._set_status("error", message=f"unexpected error: {type(e).__name__}: {e}")
            return False
        finally:
            self.scheduler.current = None

    def _poll(self) -> bool:
        self.remote.tick()
        drive = self._ensure_drive()
        if drive is None:
            self.scanner.scan(None)  # keep the local stability check going
            return False
        if not self._scan_and_enqueue(drive):
            return False
        head = self.scheduler.head()
        if head is None:
            if len(self.scheduler) == 0:
                self.backoff = 0.0
                self._set_status("idle")
            else:
                self._waiting()
            self._gpu_idle()
            return False
        self._idle_since = None
        self._unloaded = False
        _, job = head
        if self._run_job(drive, job) == "ok":
            self.backoff = 0.0
            if len(self.scheduler) and self.scheduler.head() is None:
                self._waiting()  # e.g. a URL that will be fetched again later
        if len(self.scheduler) == 0:
            self._set_status("idle")
            self._idle_since = self._clock()
            return False
        return self.scheduler.head() is not None

    def _waiting(self) -> None:
        """Every queued job is deferred: nothing is converting, so say so (the app would
        otherwise keep showing the last job as converting)."""
        self._cur = None
        self._set_status("idle", message="waiting to retry")

    def _gpu_idle(self) -> None:
        now = self._clock()
        if self._idle_since is None:
            self._idle_since = now
        elif not self._unloaded and now - self._idle_since >= self.cfg.gpu_unload_idle_s:
            try:
                self._unload()
                log.info("Nothing to do for %.0f s: unloaded the TTS engines",
                         now - self._idle_since)  # fmt: skip
            except Exception:
                log.exception("unloading the TTS engines failed")
            self._unloaded = True

    def _bump_backoff(self) -> None:
        self.backoff = min(max(self.backoff * 2, self.cfg.poll_interval_s), MAX_BACKOFF_S)

    # ---- status ---------------------------------------------------------------------------------
    def _set_status(self, state: State, *, item: str | None = None, part: str | None = None,
                    progress: float | None = None, message: str | None = None) -> None:  # fmt: skip
        """logs/status.json (as before) and state/worker-status.json on Drive."""
        self.status.write(state, item=item, part=part, progress=progress, message=message)
        self._remote_state = (state, message)
        self._push_remote()

    def _push_remote(self) -> None:
        state, message = self._remote_state
        current = dict(self._cur) if state == "converting" and self._cur is not None else None
        if current is not None and current.get("etaSeconds") is None:
            current.pop("etaSeconds", None)  # optional in §2.6: omitted when unknown
        queue = []
        for key in self.scheduler.queued():
            job = self.scheduler.job(key)
            if key == self.scheduler.current or job is None:
                continue
            kind = "book" if self.scheduler.priority(key) == BOOK else "article"
            queue.append({"inbox": job.name, "kind": kind})
        self.remote.update({"state": state, "message": message or "", "current": current,
                            "queue": queue})  # fmt: skip

    def _start_current(self, job: InboxJob) -> None:
        st = self._read_state(job)
        item = next((v for v in (st.get("item_id"), st.get("partial_item")) if isinstance(v, str)),
                    None)  # fmt: skip
        if item is None and job.is_reconvert and is_valid_item_id(job.reconvert_of or ""):
            item = job.reconvert_of
        self._cur = {"inbox": job.name, "item": item, "title": None, "part": None,
                     "partsTotal": None, "progress": 0.0, "etaSeconds": None}  # fmt: skip
        self._weights = None
        self._eta = RateEstimator()

    def _plan_seen(self, info: Any) -> None:
        """pipeline on_plan: the item is planned, so its id, title and size are known."""
        if self._cur is None:
            return
        self._cur.update(item=info.item_id, title=info.title, partsTotal=info.parts_total)
        w = list(info.weights)
        self._weights = w if len(w) == info.parts_total and sum(w) > 0 else None
        self._push_remote()

    def _fraction(self, part: int, total: int, done: int, n: int) -> float:
        within = done / n if n else 1.0
        w = self._weights if self._weights and len(self._weights) == total else [1] * total
        part = min(max(part, 1), total)
        return (sum(w[: part - 1]) + w[part - 1] * within) / max(sum(w), 1)

    # ---- Drive connection ----------------------------------------------------------------------
    def _auth_problem(self, e: BaseException) -> None:
        msg = str(e) if "python -m anagnostes auth" in str(e) else f"{e}; {AUTH_HINT}"
        if msg != self._auth_msg:
            log.error("Google Drive: %s", msg)
            self._auth_msg = msg
        self.drive = None
        self._set_status("error", message=msg)

    def _drive_problem(self, what: str, e: BaseException, quiet: bool = False) -> None:
        if isinstance(e, AuthError) or _grant_refused(e):
            self._auth_problem(e)
            return
        if _http_status(e) == 401:
            self.drive = None  # reconnect (and refresh the token) next poll
        self._bump_backoff()
        log.warning("%s failed (%s: %s); retrying in %.0f s",
                    what, type(e).__name__, e, self.backoff)  # fmt: skip
        if quiet:
            return
        if self._in_grace():
            # Just started (e.g. at logon, before the network is up): not an error yet.
            self._set_status("idle")
            return
        self._set_status("error", message=f"Google Drive unreachable: {what}; will retry")

    def _in_grace(self) -> bool:
        return not self._drive_answered and self._clock() - self._started < STARTUP_GRACE_S

    def _ensure_drive(self) -> DriveLike | None:
        if self.drive is None:
            try:
                self.drive = self._connect()
            except Exception as e:  # noqa: BLE001
                self._drive_problem("connecting to Google Drive", e)
                return None
        try:
            self.drive.refresh()
            self.drive.ensure_layout()
        except Exception as e:  # noqa: BLE001
            self._drive_problem("checking the Drive folders", e)
            return None
        self._auth_msg = None
        self._drive_answered = True
        return self.drive

    # ---- scanning ------------------------------------------------------------------------------
    def _refresh_while_converting(self) -> None:
        """Scheduler hook: look at the Inbox between parts of a long conversion."""
        if self.drive is None or self._clock() - self._last_scan < self.cfg.poll_interval_s:
            return
        try:
            self._scan_and_enqueue(self.drive, quiet=True)
        except Exception:
            log.exception("Inbox scan during a conversion failed")

    def _scan_and_enqueue(self, drive: DriveLike, quiet: bool = False) -> bool:
        self._last_scan = self._clock()
        try:
            api = drive.list_inbox()
        except Exception as e:  # noqa: BLE001
            self._drive_problem("listing the Inbox", e, quiet)
            self.scanner.scan(None)
            return False
        res = self.scanner.scan(api)
        self._inbox_versions = {f"api:{f.id}": request_version(f) for f in api}
        for key in self.scheduler.queued():
            queued = self.scheduler.job(key)
            if key != self.scheduler.current and queued is not None and self._rewritten(queued):
                self._restart_request(queued)  # queued again below, as it is now
        before = self.scheduler.queued()
        if not self._cleaned and not quiet:
            self._cleaned = True
            self._cleanup_orphans(res, drive)
        ready = {j.key: j for j in res.jobs}
        for key in self.scheduler.queued():
            # A local file that changed since it was queued (still changing, or replaced by
            # a new version) is re-queued once it is stable again.
            queued = self.scheduler.job(key)
            if key == self.scheduler.current or getattr(queued, "origin", "api") != "local":
                continue
            new = ready.get(key)
            changed = new is None or (new.size, new.mtime_ns) != (queued.size, queued.mtime_ns)
            if changed and key in res.present:
                log.info("%s changed in the local Inbox; it will be read again", key)
                self.scheduler.remove(key)
        for job in res.jobs:
            if job.key in self.scheduler or job.key in self._handled or job.key in self._dropped:
                continue
            try:
                prio = self._priority(drive, job)
            except _DriveTrouble as t:  # try to queue it again next poll
                self._drive_problem(t.what, t.cause, quiet)
                continue
            self.scheduler.add(job.key, job, prio)
            log.info("Queued %s (%s, from %s)", job.name, "book" if prio == BOOK else "article",
                     "the app" if job.origin == "api" else "the PC folder")  # fmt: skip
        for key in self.scheduler.queued():
            if key in res.present or key == self.scheduler.current:
                continue
            seen_fully = res.api_ok if key.startswith("api:") else res.local_dir is not None
            if seen_fully:
                log.info("%s left the Inbox; dropped from the queue", key)
                self._drop_job(drive, self.scheduler.job(key))
        self._handled &= res.present
        if self.scheduler.queued() != before:
            self._push_remote()  # the app shows the queue
        return True

    def _cleanup_orphans(self, res: ScanResult, drive: DriveLike) -> None:
        """Remove work/inbox/<slug> and work/out/<id> folders that no Inbox file owns any more
        (left by a crash, or by a file someone took out of the Inbox while the worker was off),
        and take down a "converting" manifest such a job left in the Library."""
        live = {slug_for_key(k) for k in res.present}
        keep_local = res.local_dir is None  # cannot see local jobs now: keep their folders
        referenced: set[str] = set()  # finished output a live job still has to upload
        owned: set[str] = set()  # items a live job is converting (or will upload) right now
        try:
            dirs = [d for d in self.inbox_root.iterdir() if d.is_dir()]
        except OSError:
            dirs = []

        def state_of(d: Path) -> dict:
            try:
                st = json.loads((d / _JOB_FILE).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return {}
            return st if isinstance(st, dict) else {}

        leftovers = []
        for d in dirs:
            if d.name in live or (keep_local and d.name.startswith("local-")):
                st = state_of(d)
                for k in ("item_id", "partial_item"):
                    if isinstance(st.get(k), str):
                        owned.add(st[k])
                if isinstance(st.get("item_id"), str):
                    referenced.add(st["item_id"])
            else:
                leftovers.append(d)
        for d in leftovers:
            log.info("Removing leftover work folder %s", d.name)
            item = state_of(d).get("partial_item")
            if item and item not in owned:  # the same book re-added to the Inbox keeps it
                self._retract(drive, item)
            shutil.rmtree(d, ignore_errors=True)
        try:
            outs = [d for d in self.out_root.iterdir() if d.is_dir()]
        except OSError:
            outs = []
        for d in outs:
            if d.name not in referenced:
                log.info("Removing leftover output folder %s", d.name)
                shutil.rmtree(d, ignore_errors=True)

    def _job_dir(self, job: InboxJob) -> Path:
        return self.inbox_root / job.slug

    def _priority(self, drive: DriveLike, job: InboxJob) -> int:
        if job.is_reconvert:
            item_id = job.reconvert_of or ""
            if not is_valid_item_id(item_id):
                return ARTICLE  # fails at once with a clear error
            src = self._cached_source(item_id)
            return guess_priority(src, self._page_count) if src else BOOK
        if job.origin == "local":
            assert job.path is not None
            return guess_priority(job.path, self._page_count)
        if job.name.lower().endswith(".pdf"):  # a page count needs the bytes
            try:
                return guess_priority(self._fetch(drive, job), self._page_count)
            except (_ItemFault, _Gone):
                return ARTICLE  # running it reports the problem
        return guess_priority(Path(job.local_name), self._page_count)

    def _cached_source(self, item_id: str) -> Path | None:
        if not is_valid_item_id(item_id):
            return None
        src_dir = self.cfg.work_dir / item_id / "source"
        if not src_dir.is_dir():
            return None
        files = [p for p in src_dir.iterdir() if p.is_file()]
        return max(files, key=lambda p: p.stat().st_mtime) if files else None

    # ---- job state file ------------------------------------------------------------------------
    def _read_state(self, job: InboxJob) -> dict:
        p = self._job_dir(job) / _JOB_FILE
        try:
            obj = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        # A different file under the same name (local job) starts over.
        if not isinstance(obj, dict) or (obj.get("name"), obj.get("size"), obj.get("mtime_ns")) != (
            job.name,
            job.size,
            job.mtime_ns,
        ):
            return {}
        return obj

    def _write_state(self, job: InboxJob, **fields: Any) -> None:
        state = {
            **self._read_state(job),
            "name": job.name,
            "size": job.size,
            "mtime_ns": job.mtime_ns,
            **fields,
        }
        d = self._job_dir(job)
        d.mkdir(parents=True, exist_ok=True)
        formats.atomic_write_json(d / _JOB_FILE, state)

    def _finish(self, job: InboxJob, item_id: str | None, *, release: bool = False,
                partial_item: Any = None) -> None:  # fmt: skip
        """Forget a job that is done. `release`: it failed, so its work folder (and the
        "converting" manifest of `partial_item`) are cleaned up behind any partial upload in
        flight, on the side worker, instead of waiting for it here."""
        sha = None
        if job.origin == "api":
            fetched = job.dest(self._job_dir(job))
            try:
                sha = sha256_of(fetched) if fetched.is_file() else None
            except OSError:
                sha = None
        if release:
            self._release(job, partial_item, remove_dir=True)
        else:
            self._stop_uploads(job)  # it may be reading files in the job folder
            shutil.rmtree(self._job_dir(job), ignore_errors=True)
            self._partial_off.discard(job.key)
        if item_id:
            shutil.rmtree(self.out_root / item_id, ignore_errors=True)
        self.scheduler.remove(job.key)
        self._troubles.pop(job.key, None)
        self.scanner.mark_done(job, sha)

    # ---- running one job -----------------------------------------------------------------------
    def _run_job(self, drive: DriveLike, job: InboxJob) -> Literal["ok", "trouble"]:
        """Run (or continue) one job. "trouble" when a Drive problem stopped it (job kept)."""
        self.scheduler.current = job.key
        self._start_current(job)
        self._set_status("converting", item=job.name, progress=0.0)
        try:
            try:
                self._advance(drive, job)
            except _ItemFault as f:
                log.error("%s: %s", job.name, f)
                self._fail(drive, job, error_text(job.name, f), self._known_source(job))
            except _Gone:
                log.info("%s disappeared from the Inbox; dropping it", job.name)
                self._drop_job(drive, job)
        except _DriveTrouble as t:
            self._drive_problem(t.what, t.cause)
            n = self._troubles[job.key] = self._troubles.get(job.key, 0) + 1
            delay = min(self.cfg.poll_interval_s * 2 ** (n - 1), MAX_BACKOFF_S)
            self.scheduler.defer(job.key, self._clock() + delay)
            return "trouble"
        finally:
            self.scheduler.current = None
            self._cur = None
        self._troubles.pop(job.key, None)
        return "ok"

    def _drive(self, what: str, fn: Callable[[], Any]) -> Any:
        try:
            return fn()
        except Exception as e:
            if is_permanent_error(e):
                raise _ItemFault(what, e) from e
            raise _DriveTrouble(what, e) from e

    def _known_source(self, job: InboxJob) -> Path | None:
        if job.origin == "local":
            return job.path
        p = job.dest(self._job_dir(job))
        return p if p.is_file() else None

    def _fetch(self, drive: DriveLike, job: InboxJob) -> Path:
        """The Inbox original as a local file (downloaded once, kept between attempts)."""
        if job.origin == "local":
            return job.fetch(drive, self._job_dir(job))
        jobdir = self._job_dir(job)
        dest = job.dest(jobdir)
        try:  # a local problem with the name or the disk is this item's, not Drive's
            jobdir.mkdir(parents=True, exist_ok=True)
            probe = dest.with_name(f".{dest.name}.probe")
            probe.touch()
            probe.unlink()
        except OSError as e:
            raise _ItemFault(f"saving {job.name} on the PC", e) from e
        try:
            return job.fetch(drive, jobdir)
        except Exception as e:
            if is_not_found(e):
                raise _Gone(job.name) from e
            if is_permanent_error(e):
                raise _ItemFault(f"downloading {job.name}", e) from e
            raise _DriveTrouble(f"downloading {job.name}", e) from e

    def _advance(self, drive: DriveLike, job: InboxJob) -> None:
        state = self._read_state(job)
        stage = state.get("stage")
        item_id = state.get("item_id")
        if stage == "failed":
            self._report_failure(drive, job, state.get("source"), state.get("error", ""))
            return
        if stage != "uploaded":
            if (
                stage != "converted"
                or not (self.out_root / str(item_id) / "manifest.json").is_file()
            ):
                item_id = self._convert_job(drive, job)
                if item_id is None:  # yielded, deferred, or failed and already reported
                    return
            src_dir = self.cfg.work_dir / item_id / "source"
            # The complete upload follows; a partial one still waiting is obsolete and one in
            # flight must finish first (it could otherwise land after the complete manifest).
            self._stop_uploads(job)
            self._drive(
                f"uploading {item_id}",
                lambda: drive.upload_item(
                    self.out_root / item_id, item_id, src_dir if src_dir.is_dir() else None
                ),
            )
            self._write_state(job, stage="uploaded", item_id=item_id)
            log.info("Uploaded %s to Library/%s", job.name, item_id)
        if self._request_rewritten(drive, job):
            self._restart_request(job)  # never delete a request sent again since we read it
            return
        self._remove_original(drive, job)
        self._finish(job, item_id)

    def _remove_original(self, drive: DriveLike, job: InboxJob) -> None:
        if job.origin == "api":
            try:
                self._drive(f"removing {job.name} from the Inbox", lambda: job.remove(drive))
            except _ItemFault as f:  # Drive will never let us: leave it, do not redo the job
                log.warning("Could not remove %s from the Inbox: %s", job.name, f)
                self._handled.add(job.key)
            return
        try:
            job.remove(drive)
        except OSError as e:  # e.g. locked by another program: leave it, do not redo the job
            log.warning("Could not remove %s from the local Inbox: %s", job.name, e)
            self._handled.add(job.key)

    def _convert_job(self, drive: DriveLike, job: InboxJob) -> str | None:
        """Convert; returns the item id when done, None when yielded, deferred or failed."""
        from anagnostes.extract import FetchError

        fetched = self._fetch(drive, job)
        self._note_request_version(job)
        try:
            old_files = None
            if job.is_reconvert:
                source, hints, title, old_files = self._prepare_reconvert(drive, job, fetched)
            else:
                hints, clean = parse_hints(job.name)  # the Inbox name, not the local copy's
                source, title = fetched, (Path(clean).stem.strip() or None)
            fixes = self._app_fixes(drive, job)
            result = self._call_convert(source, hints, title, job, fixes, old_files)
        except (_DriveTrouble, _ItemFault, KeyboardInterrupt):
            raise
        except FetchError as e:
            if self._retry_fetch_later(job, e):
                return None
            self._fail(drive, job, error_text(job.name, e), fetched)
            return None
        except Exception as e:
            log.exception("Converting %s failed", job.name)
            self._fail(drive, job, error_text(job.name, e), fetched)
            return None
        if result.status == "yielded":
            log.info("Paused %s for a shorter item", job.name)
            return None
        if job.is_reconvert and result.item_id != job.reconvert_of:
            log.warning("Reconverting %s produced id %s; uploading it under the new id",
                        job.reconvert_of, result.item_id)  # fmt: skip
        self._write_state(job, stage="converted", item_id=result.item_id)
        return result.item_id

    def _retry_fetch_later(self, job: InboxJob, e: BaseException) -> bool:
        """Count a temporary fetch failure; True (and the job deferred) while retries remain."""
        st = self._read_state(job)
        attempts = int(st.get("fetch_attempts", 0)) + 1
        first = float(st.get("fetch_first", self._wall()))
        if attempts >= FETCH_ATTEMPTS and self._wall() - first >= FETCH_MIN_SPAN_S:
            return False
        self._write_state(job, fetch_attempts=attempts, fetch_first=first)
        delay = min(FETCH_RETRY_S * 2 ** (attempts - 1), FETCH_MIN_SPAN_S)
        self.scheduler.defer(job.key, self._clock() + delay)
        log.warning("%s: %s; try %d, next in %.0f min", job.name, e, attempts, delay / 60)
        return True

    # ---- a reconvert request sent again (same file, rewritten in place) ------------------------
    def _note_request_version(self, job: InboxJob) -> None:
        """Remember which version of an app reconvert request this job read."""
        if job.origin != "api" or not job.is_reconvert:
            return
        if "request_version" not in self._read_state(job):
            self._write_state(job, request_version=self._inbox_versions.get(job.key))

    def _rewritten(self, job: InboxJob, now: str | None = None) -> bool:
        if job.origin != "api" or not job.is_reconvert:
            return False
        fetched = self._read_state(job).get("request_version")
        now = now if now is not None else self._inbox_versions.get(job.key)
        return bool(fetched) and bool(now) and now != fetched

    def _request_rewritten(self, drive: DriveLike, job: InboxJob) -> bool:
        """At the end of a reconvert: has the request been rewritten since it was read? Asks
        Drive now (a short job may finish between two scans)."""
        if job.origin != "api" or not job.is_reconvert:
            return False
        if not self._read_state(job).get("request_version"):
            return False
        try:
            files = drive.list_inbox()
        except Exception as e:
            # Never an item fault (the conversion succeeded): keep the request and let the next
            # attempt look again, like any other Drive trouble.
            raise _DriveTrouble(f"checking {job.name} in the Inbox", e) from e
        cur = next((f for f in files if f.id == job.file_id), None)
        return cur is not None and self._rewritten(job, request_version(cur))

    def _restart_request(self, job: InboxJob) -> None:
        """The user asked again (e.g. after another pronunciation fix): forget what this job
        read (request copy, fixes, stage) and run it from the start with the new request.
        Unchanged parts are reused, so this is cheap."""
        log.info("%s was sent again; reading it again from the start", job.name)
        shutil.rmtree(self._job_dir(job), ignore_errors=True)
        self.scheduler.remove(job.key)
        self._troubles.pop(job.key, None)

    # ---- pronunciation fixes from the app (§2.7) ------------------------------------------------
    def _app_fixes(self, drive: DriveLike, job: InboxJob) -> app_pronounce.Entries:
        """The app's fixes for this job: read from Drive when the job first converts and kept
        in its folder, so a book paused for an article or a retry resumes with the same text
        (a changed plan would start the book over).

        When Drive cannot be read, the last good merge is used and NOT kept for the job (the
        next attempt reads Drive again); a reconvert, which is usually sent because of a new
        fix, is deferred instead (_DriveTrouble) rather than read with possibly stale fixes."""
        snapshot = self._job_dir(job) / _FIXES_FILE
        if snapshot.is_file():
            return app_pronounce.load_cache(snapshot)
        fixes, problem = self._merge_app_fixes(drive)
        if problem is not None:
            if job.is_reconvert:
                raise _DriveTrouble("reading the pronunciation fixes", problem)
            return fixes
        try:
            app_pronounce.save_cache(snapshot, fixes)
        except OSError as e:
            log.info("Cannot keep the pronunciation fixes for %s (%s)", job.name, e)
        return fixes

    def _merge_app_fixes(
        self, drive: DriveLike
    ) -> tuple[app_pronounce.Entries, BaseException | None]:
        """Every device's `state/pronunciations-*.json` merged with the last good merge (the
        worker's local copy), which is saved again; just that copy (and the error) when Drive
        cannot be read."""
        cache = self.cfg.app_pronunciations
        known = app_pronounce.load_cache(cache)
        try:
            found = []
            for f in drive.list_state_files(app_pronounce.PREFIX):
                if not f.name.endswith(".json"):
                    continue
                try:
                    data = drive.read_file(f.id)
                except Exception as e:
                    if is_not_found(e):  # deleted since the listing
                        continue
                    raise
                found.append(app_pronounce.parse_bytes(data, f"state/{f.name}"))
        except Exception as e:  # noqa: BLE001 - fixes are an extra; never hold up a job
            log.info("Could not read the app's pronunciation fixes (%s: %s); using the last "
                     "ones read (%d)", type(e).__name__, e, len(known))  # fmt: skip
            return known, e
        merged = app_pronounce.merge(known, *found)
        if cache is not None and merged != known:
            try:
                app_pronounce.save_cache(cache, merged)
            except OSError as e:
                log.warning("Cannot save %s (%s)", cache, e)
        return merged, None

    def _call_convert(self, source: Path, hints: ItemHints, title: str | None, job: InboxJob,
                      fixes: app_pronounce.Entries | None = None,
                      old_files: Any = None) -> Any:  # fmt: skip
        convert = self._convert_fn
        if convert is None:
            from anagnostes.pipeline import convert_item as convert

        def progress(msg: str) -> None:
            log.info("%s: %s", job.name, msg)
            m = _PROGRESS.search(msg)
            if not m:
                return
            part, total, done, n = (int(g) for g in m.groups())
            frac = self._fraction(part, total, done, n)
            if "(unchanged, reused)" in msg:  # copied, not synthesized: says nothing of speed
                self._eta.rebase(self._clock(), frac)
            else:
                self._eta.observe(self._clock(), frac)
            if self._cur is not None:
                self._cur.update(part=part, partsTotal=total, progress=round(frac, 3),
                                 etaSeconds=self._eta.eta())  # fmt: skip
            self._set_status("converting", item=job.name, part=f"{part}/{total}", progress=frac)

        partial = self.cfg.upload_partial and not job.is_reconvert
        self.out_root.mkdir(parents=True, exist_ok=True)
        return convert(
            source,
            hints,
            self.cfg,
            self.out_root,
            should_yield=self.scheduler.should_yield,
            progress=progress,
            title_hint=title,
            on_plan=self._plan_seen,
            on_partial=(lambda p: self._partial_ready(job, p)) if partial else None,
            app_pronunciations=fixes,
            old_files=old_files,
        )

    # ---- listening while converting (§2.1 "Converting items") ---------------------------------
    def _partial_ready(self, job: InboxJob, p: Any) -> None:
        """pipeline on_partial (main thread): keep a copy of the finished files that the
        pipeline may delete, then let the side worker upload them. Never raises."""
        if job.key in self._partial_off or job.key in self._dropped:
            return
        mirror = self._job_dir(job) / _PARTIAL_DIR / hashlib.sha1(
            p.conversion.encode("utf-8")).hexdigest()[:12]  # fmt: skip
        try:
            # Copies of an earlier conversion of this job: removed by the upload task below,
            # which runs after any upload still reading them.
            stale = [d for d in mirror.parent.glob("*") if d != mirror]
            mirror.mkdir(parents=True, exist_ok=True)
            files = []
            for f in p.files:
                dest = mirror / f.name
                if not dest.is_file():  # same conversion, same name: same content
                    _link_or_copy(f, mirror / f".{f.name}.tmp", dest)
                files.append(dest)
            if self._read_state(job).get("partial_item") != p.item_id:
                self._write_state(job, partial_item=p.item_id)  # lets a failure retract it
        except OSError as e:
            log.info("Cannot keep the finished parts of %s for upload (%s)", job.name, e)
            return
        manifest = p.manifest

        def run(drive: DriveLike) -> None:
            for old in stale:
                shutil.rmtree(old, ignore_errors=True)
            self._upload_partial(drive, job, p.item_id, files, manifest)

        self._uploads.submit(job.key, Task(run))

    def _upload_partial(self, drive: DriveLike, job: InboxJob, item_id: str, files: list[Path],
                        manifest: dict | None) -> None:  # fmt: skip
        """Side worker: one partial upload. Failures never reach the conversion: a temporary
        one waits for the next part (which re-sends what is missing), a permanent one stops
        partial uploads for this job (the complete upload then reports it as usual)."""
        listed = len(manifest["parts"]) if manifest else 0
        try:
            drive.upload_partial(item_id, files, manifest)
        except Exception as e:
            if isinstance(e, AuthError) or _grant_refused(e):
                log.info("Partial upload of %s: Google Drive sign-in problem (%s)", item_id, e)
            elif is_permanent_error(e):
                self._partial_off.add(job.key)
                log.warning("Drive refused the partial upload of %s (%s); the book will be "
                            "uploaded when complete", item_id, e)  # fmt: skip
            else:
                log.info("Partial upload of %s failed (%s: %s); the next part retries",
                         item_id, type(e).__name__, e)  # fmt: skip
            raise  # the side worker drops its connection
        log.info("%s: parts 1-%d can be played while the rest converts", job.name, listed)

    def _stop_uploads(self, job: InboxJob) -> None:
        """Forget this job's waiting partial upload and let the one in flight finish (before
        the complete upload, which must land last)."""
        self._uploads.discard(job.key)
        if not self._uploads.wait_idle(job.key):
            log.warning("The partial upload of %s ended with its thread", job.name)

    def _retract(self, drive: DriveLike | None, item_id: Any) -> None:
        if drive is None or not isinstance(item_id, str) or not is_valid_item_id(item_id):
            return
        try:
            drive.retract_partial(item_id)
        except Exception as e:  # noqa: BLE001 - best effort; never stops the loop
            log.warning("Could not remove the partial manifest of %s: %s", item_id, e)

    def _release(self, job: InboxJob, item_id: Any, *, remove_dir: bool) -> None:
        """A job given up (failed, or its original gone): take its "converting" manifest down
        (the part files may stay; without a manifest the app ignores them) and, if asked,
        remove its work folder with the partial copies. Queued on the side worker under the
        job's key, so it runs after a partial upload still in flight and the main thread never
        waits for Drive; `_dropped` keeps any later partial (or a re-queue) from following it.
        Without a live side thread nothing can be in flight: done here at once."""
        key, jobdir = job.key, self._job_dir(job)
        self._dropped.add(key)
        self._uploads.discard(key)

        def cleanup(drive: DriveLike | None) -> None:
            try:
                self._retract(drive, item_id)
                if remove_dir:
                    shutil.rmtree(jobdir, ignore_errors=True)
            finally:
                self._dropped.discard(key)
                self._partial_off.discard(key)

        if self._uploads.alive():
            self._uploads.submit(key, Task(cleanup, lambda: cleanup(None)))
        else:
            cleanup(self.drive)

    def _drop_job(self, drive: DriveLike | None, job: InboxJob | None) -> None:
        """A job whose Inbox original is gone (removed mid-book, or before it ran): no Failed/
        entry, just forget it, its work folder (partial copies included) and its partial item."""
        if job is None:
            return
        item_id = self._read_state(job).get("partial_item")
        self.scheduler.remove(job.key)
        self._troubles.pop(job.key, None)
        self._release(job, item_id, remove_dir=True)

    def _fail(self, drive: DriveLike, job: InboxJob, text: str, source: Path | None) -> None:
        src = str(source) if source else None
        self._write_state(job, stage="failed", error=text, source=src)
        self._report_failure(drive, job, src, text)

    def _report_failure(self, drive: DriveLike, job: InboxJob, source: str | None,
                        text: str) -> None:  # fmt: skip
        src = Path(source) if source and Path(source).is_file() else None
        partial_item = self._read_state(job).get("partial_item")
        try:
            self._drive(f"writing Failed/{job.name}",
                        lambda: drive.upload_failed(job.name, src, text))  # fmt: skip
        except _ItemFault as f:
            # Without a copy in Failed/ the original must stay where it is.
            log.error("Could not write Failed/%s (%s); leaving it in the Inbox:\n%s",
                      job.name, f, text)  # fmt: skip
            self._handled.add(job.key)
            self.scheduler.remove(job.key)
            self._release(job, partial_item, remove_dir=False)
            return
        log.warning("%s moved to Failed/", job.name)
        self._remove_original(drive, job)
        self._finish(job, None, release=True, partial_item=partial_item)

    # ---- reconversion --------------------------------------------------------------------------
    def _prepare_reconvert(self, drive: DriveLike, job: InboxJob,
                           request: Path) -> tuple[Path, ItemHints, str | None,
                                                LibraryParts]:  # fmt: skip
        item_id = job.reconvert_of or ""
        if not is_valid_item_id(item_id):
            raise RequestError(f"{job.name}: {item_id!r} is not an item id")
        try:
            req = json.loads(request.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError) as e:
            raise RequestError(f"{job.name} is not valid JSON ({e})") from e
        if not isinstance(req, dict) or req.get("action", "reconvert") != "reconvert":
            raise RequestError(f'{job.name}: expected {{"action": "reconvert", ...}}')
        if req.get("id") not in (None, item_id):
            raise RequestError(f"{job.name}: its id {req.get('id')!r} does not match the name")
        engine = req.get("engine")
        if engine not in (None, "simple", "expressive"):
            raise RequestError(f"{job.name}: unknown engine {engine!r}")
        voice = req.get("voice")
        if voice is not None and not isinstance(voice, str):
            raise RequestError(f"{job.name}: voice must be a string")

        remote = self._drive(f"looking up Library/{item_id}", lambda: drive.item_files(item_id))
        old_manifest = next((f for f in remote if f.name == "manifest.json"), None)
        published = None
        if old_manifest is not None:  # lets the pipeline keep the item's original `created`
            # Always the Library's copy, also on a retry: work/out/<id>/ may hold a newer
            # conversion that was published locally but never uploaded (a crash in between).
            dest = self.out_root / item_id / "manifest.json"
            self._drive(f"downloading Library/{item_id}/manifest.json",
                        lambda: drive.download(old_manifest.id, dest))  # fmt: skip
            try:
                published = json.loads(dest.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                published = None  # nothing reusable; the conversion itself is still fine
        old_files = LibraryParts(drive, item_id, remote, published)

        source = self._cached_source(item_id)
        hint_name = source.name if source else ""
        if source is None:
            files = self._drive(f"looking up Library/{item_id}/source",
                                lambda: drive.item_files(item_id, "source"))  # fmt: skip
            if not files:
                raise RequestError(
                    f"no saved source for {item_id!r} (neither in work/ nor in Library/source/)"
                )
            f = files[-1]
            hint_name = f.name
            dest = self._job_dir(job) / "source" / safe_filename(f.name)
            source = self._drive(f"downloading the source of {item_id}",
                                 lambda: drive.download(f.id, dest))  # fmt: skip

        hints, clean = parse_hints(hint_name)  # the saved copy keeps its [tags]
        if engine:
            hints.engine = engine
        if voice:
            hints.voice = voice
        elif engine == "simple":
            hints.voice = None
        return source, hints, Path(clean).stem.strip() or None, old_files
