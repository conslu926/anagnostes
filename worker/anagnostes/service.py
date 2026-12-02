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
"""

from __future__ import annotations

import json
import logging
import re
import shutil
import time
import traceback
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal, Protocol

from anagnostes import formats
from anagnostes.config import Config
from anagnostes.drive.auth import AUTH_HINT, AuthError
from anagnostes.drive.client import DriveFile, is_not_found, is_permanent_error
from anagnostes.drive.inbox import (
    InboxJob,
    InboxScanner,
    ScanResult,
    is_valid_item_id,
    safe_filename,
    sha256_of,
    slug_for_key,
)
from anagnostes.inputs import parse_hints
from anagnostes.models import ItemHints
from anagnostes.scheduler import ARTICLE, BOOK, Scheduler, guess_priority, pdf_page_count
from anagnostes.status import STATUS_FILE, StatusWriter

log = logging.getLogger(__name__)

MAX_BACKOFF_S = 300.0
FETCH_ATTEMPTS = 5  # a FetchError item goes to Failed after this many tries ...
FETCH_MIN_SPAN_S = 3600.0  # ... spread over at least this long
FETCH_RETRY_S = 300.0  # first retry delay; doubles each time (5, 10, 20, 40 min)
_PROGRESS = re.compile(r"part (\d+)/(\d+): (\d+)/(\d+) sentences")
_JOB_FILE = "job.json"
_RECENT_FILE = "recent.json"


class DriveLike(Protocol):
    def refresh(self) -> None: ...
    def ensure_layout(self) -> Any: ...
    def list_inbox(self) -> list[DriveFile]: ...
    def download(self, file_id: str, dest: Path) -> Path: ...
    def delete(self, file_id: str) -> None: ...
    def upload_item(self, item_dir: Path, item_id: str, source_dir: Path | None = None) -> None: ...
    def upload_failed(self, name: str, source_path: Path | None, error_text: str) -> None: ...
    def item_files(self, item_id: str, subfolder: str | None = None) -> list[DriveFile]: ...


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
                 unload: Callable[[], None] = _default_unload) -> None:  # fmt: skip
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

    # ---- loop ----------------------------------------------------------------------------------
    def run_forever(self) -> int:
        log.info("Anagnostes worker started (poll every %.0f s)", self.cfg.poll_interval_s)
        try:
            while True:
                more = self.poll_once()
                if not more:
                    self._sleep(max(self.cfg.poll_interval_s, self.backoff))
        except KeyboardInterrupt:
            log.info("Anagnostes worker stopped")
            self.status.write("idle", message="stopped")
            return 0

    def poll_once(self) -> bool:
        """One iteration. True when more work can run now and the loop should not sleep."""
        try:
            return self._poll()
        except KeyboardInterrupt:
            raise
        except Exception as e:
            log.exception("Unexpected error in the worker loop")
            self._bump_backoff()
            self.status.write("error", message=f"unexpected error: {type(e).__name__}: {e}")
            return False
        finally:
            self.scheduler.current = None

    def _poll(self) -> bool:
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
                self.status.write("idle")
            self._gpu_idle()
            return False
        self._idle_since = None
        self._unloaded = False
        _, job = head
        if self._run_job(drive, job) == "ok":
            self.backoff = 0.0
        if len(self.scheduler) == 0:
            self.status.write("idle")
            self._idle_since = self._clock()
            return False
        return self.scheduler.head() is not None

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

    # ---- Drive connection ----------------------------------------------------------------------
    def _auth_problem(self, e: BaseException) -> None:
        msg = str(e) if "python -m anagnostes auth" in str(e) else f"{e}; {AUTH_HINT}"
        if msg != self._auth_msg:
            log.error("Google Drive: %s", msg)
            self._auth_msg = msg
        self.drive = None
        self.status.write("error", message=msg)

    def _drive_problem(self, what: str, e: BaseException, quiet: bool = False) -> None:
        if isinstance(e, AuthError) or _grant_refused(e):
            self._auth_problem(e)
            return
        if _http_status(e) == 401:
            self.drive = None  # reconnect (and refresh the token) next poll
        self._bump_backoff()
        log.warning("%s failed (%s: %s); retrying in %.0f s",
                    what, type(e).__name__, e, self.backoff)  # fmt: skip
        if not quiet:
            self.status.write("error", message=f"Google Drive unreachable: {what}; will retry")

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
        if not self._cleaned and not quiet:
            self._cleaned = True
            self._cleanup_orphans(res)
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
            if job.key in self.scheduler or job.key in self._handled:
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
                self.scheduler.remove(key)
                self._troubles.pop(key, None)
        self._handled &= res.present
        return True

    def _cleanup_orphans(self, res: ScanResult) -> None:
        """Remove work/inbox/<slug> and work/out/<id> folders that no Inbox file owns any more
        (left by a crash, or by a file someone took out of the Inbox while the worker was off)."""
        live = {slug_for_key(k) for k in res.present}
        keep_local = res.local_dir is None  # cannot see local jobs now: keep their folders
        referenced: set[str] = set()
        try:
            dirs = [d for d in self.inbox_root.iterdir() if d.is_dir()]
        except OSError:
            dirs = []
        for d in dirs:
            if d.name in live or (keep_local and d.name.startswith("local-")):
                try:
                    st = json.loads((d / _JOB_FILE).read_text(encoding="utf-8"))
                    if isinstance(st, dict) and isinstance(st.get("item_id"), str):
                        referenced.add(st["item_id"])
                except (OSError, ValueError):
                    pass
                continue
            log.info("Removing leftover work folder %s", d.name)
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

    def _finish(self, job: InboxJob, item_id: str | None) -> None:
        sha = None
        if job.origin == "api":
            fetched = job.dest(self._job_dir(job))
            try:
                sha = sha256_of(fetched) if fetched.is_file() else None
            except OSError:
                sha = None
        shutil.rmtree(self._job_dir(job), ignore_errors=True)
        if item_id:
            shutil.rmtree(self.out_root / item_id, ignore_errors=True)
        self.scheduler.remove(job.key)
        self._troubles.pop(job.key, None)
        self.scanner.mark_done(job, sha)

    # ---- running one job -----------------------------------------------------------------------
    def _run_job(self, drive: DriveLike, job: InboxJob) -> Literal["ok", "trouble"]:
        """Run (or continue) one job. "trouble" when a Drive problem stopped it (job kept)."""
        self.scheduler.current = job.key
        self.status.write("converting", item=job.name, progress=0.0)
        try:
            try:
                self._advance(drive, job)
            except _ItemFault as f:
                log.error("%s: %s", job.name, f)
                self._fail(drive, job, error_text(job.name, f), self._known_source(job))
            except _Gone:
                log.info("%s disappeared from the Inbox; dropping it", job.name)
                shutil.rmtree(self._job_dir(job), ignore_errors=True)
                self.scheduler.remove(job.key)
                self._troubles.pop(job.key, None)
        except _DriveTrouble as t:
            self._drive_problem(t.what, t.cause)
            n = self._troubles[job.key] = self._troubles.get(job.key, 0) + 1
            delay = min(self.cfg.poll_interval_s * 2 ** (n - 1), MAX_BACKOFF_S)
            self.scheduler.defer(job.key, self._clock() + delay)
            return "trouble"
        finally:
            self.scheduler.current = None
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
            self._drive(
                f"uploading {item_id}",
                lambda: drive.upload_item(
                    self.out_root / item_id, item_id, src_dir if src_dir.is_dir() else None
                ),
            )
            self._write_state(job, stage="uploaded", item_id=item_id)
            log.info("Uploaded %s to Library/%s", job.name, item_id)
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
        try:
            if job.is_reconvert:
                source, hints, title = self._prepare_reconvert(drive, job, fetched)
            else:
                hints, clean = parse_hints(job.name)  # the Inbox name, not the local copy's
                source, title = fetched, (Path(clean).stem.strip() or None)
            result = self._call_convert(source, hints, title, job)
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

    def _call_convert(self, source: Path, hints: ItemHints, title: str | None,
                      job: InboxJob) -> Any:  # fmt: skip
        convert = self._convert_fn
        if convert is None:
            from anagnostes.pipeline import convert_item as convert

        def progress(msg: str) -> None:
            log.info("%s: %s", job.name, msg)
            m = _PROGRESS.search(msg)
            if not m:
                return
            part, total, done, n = (int(g) for g in m.groups())
            frac = ((part - 1) + (done / n if n else 1.0)) / max(total, 1)
            self.status.write("converting", item=job.name, part=f"{part}/{total}", progress=frac)

        self.out_root.mkdir(parents=True, exist_ok=True)
        return convert(
            source,
            hints,
            self.cfg,
            self.out_root,
            should_yield=self.scheduler.should_yield,
            progress=progress,
            title_hint=title,
        )

    def _fail(self, drive: DriveLike, job: InboxJob, text: str, source: Path | None) -> None:
        src = str(source) if source else None
        self._write_state(job, stage="failed", error=text, source=src)
        self._report_failure(drive, job, src, text)

    def _report_failure(self, drive: DriveLike, job: InboxJob, source: str | None,
                        text: str) -> None:  # fmt: skip
        src = Path(source) if source and Path(source).is_file() else None
        try:
            self._drive(f"writing Failed/{job.name}",
                        lambda: drive.upload_failed(job.name, src, text))  # fmt: skip
        except _ItemFault as f:
            # Without a copy in Failed/ the original must stay where it is.
            log.error("Could not write Failed/%s (%s); leaving it in the Inbox:\n%s",
                      job.name, f, text)  # fmt: skip
            self._handled.add(job.key)
            self.scheduler.remove(job.key)
            return
        log.warning("%s moved to Failed/", job.name)
        self._remove_original(drive, job)
        self._finish(job, None)

    # ---- reconversion --------------------------------------------------------------------------
    def _prepare_reconvert(self, drive: DriveLike, job: InboxJob,
                           request: Path) -> tuple[Path, ItemHints, str | None]:  # fmt: skip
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
        if old_manifest is not None:  # lets the pipeline keep the item's original `created`
            dest = self.out_root / item_id / "manifest.json"
            if not dest.is_file():
                self._drive(f"downloading Library/{item_id}/manifest.json",
                            lambda: drive.download(old_manifest.id, dest))  # fmt: skip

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
        return source, hints, Path(clean).stem.strip() or None
