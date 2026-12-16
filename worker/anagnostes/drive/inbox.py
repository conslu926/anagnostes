"""Inbox scanning: the API Inbox plus the Drive for Desktop mirror (ARCHITECTURE.md §3.5).

The API Inbox (files the app uploaded) is authoritative and keyed by Drive file id. The local
mirror also shows those files, so a local file whose (name, size) matches an API Inbox file is
ignored. A local file becomes a job only once its size and mtime are unchanged across two polls
(it may still be copying or syncing).

Inbox file names come from other devices: they are never used as local paths as they are; a
downloaded file is saved under `safe_filename(name)`.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import string
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Protocol

from anagnostes.drive.client import DriveFile

log = logging.getLogger(__name__)

RECONVERT_SUFFIX = ".reconvert.json"
ITEM_ID = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{8}$")  # ids.make_id output
MAX_LOCAL_NAME = 100  # keeps work\inbox\<slug>\<name> and work\<id>\source\<name> < 260 chars
_TEMP_SUFFIXES = (".tmp", ".part", ".partial", ".crdownload", ".download")
_MIRROR_NAMES = ("My Drive", "Mon Drive")  # Drive for Desktop's folder name in English / French
_REDETECT_S = 300.0
# How long a converted API file's (name, size, sha256) still hides its copy in the local mirror:
# Drive for Desktop removes that copy only after it syncs the deletion, which can take a while
# if the PC was offline. The sha256 makes a long window safe.
_RECENT_S = 24 * 3600.0
_UNSAFE = re.compile(r'[\\/:*?"<>|\x00-\x1f\x7f]')
_RESERVED = {"CON", "PRN", "AUX", "NUL"} | {f"{p}{i}" for p in ("COM", "LPT") for i in range(1, 10)}


class InboxDrive(Protocol):
    def download(self, file_id: str, dest: Path) -> Path: ...
    def delete(self, file_id: str) -> None: ...


def is_ignored_name(name: str) -> bool:
    low = name.lower()
    return (
        name.startswith(("~$", "."))
        or low == "desktop.ini"
        or low == "thumbs.db"
        or low.endswith(_TEMP_SUFFIXES)
    )


def safe_filename(name: str, max_len: int = MAX_LOCAL_NAME) -> str:
    """A Windows-safe file name for `name`: no path separators or reserved characters, no
    trailing dots/spaces, no reserved device names, at most `max_len` characters. The leading
    `[tags]` and the extension are kept, so hints and type detection still work."""
    # Leading dots would make a hidden file (or ".."); trailing dots/spaces Windows drops.
    s = _UNSAFE.sub("_", name).strip(". ")
    stem, ext = s, ""
    dot = s.rfind(".")
    if 0 < dot and len(s) - dot <= 16 and " " not in s[dot:]:
        stem, ext = s[:dot], s[dot:]
    stem = stem.rstrip(". ") or "file"
    if stem.split(".")[0].strip().upper() in _RESERVED:
        stem = "_" + stem
    stem = stem[: max(1, max_len - len(ext))].rstrip(". ") or "file"
    return stem + ext


def reconvert_id(name: str) -> str | None:
    """The id part of an `<id>.reconvert.json` request name (not yet validated), else None."""
    if name.lower().endswith(RECONVERT_SUFFIX):
        return name[: -len(RECONVERT_SUFFIX)]
    return None


def request_version(f: DriveFile) -> str | None:
    """Which version of an Inbox file this is (modifiedTime and md5): the app rewrites a
    reconvert request in place, under the same file id, when the user asks again."""
    if not f.modified and not f.md5:
        return None
    return f"{f.modified}|{f.md5 or f.size}"


def is_valid_item_id(item_id: str) -> bool:
    return bool(ITEM_ID.match(item_id))


def slug_for_key(key: str) -> str:
    """The work folder name of a job key ("api:<id>" or "local:<name>")."""
    origin, _, rest = key.partition(":")
    if origin == "api":
        return "api-" + "".join(c for c in rest if c.isalnum() or c in "-_")
    return "local-" + hashlib.sha1(rest.encode("utf-8")).hexdigest()[:12]


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


@dataclass
class InboxJob:
    key: str  # stable: "api:<file id>" or "local:<file name>"
    name: str  # the file name as it appears in the Inbox (tags included); never a local path
    origin: Literal["api", "local"]
    size: int | None
    file_id: str | None = None
    path: Path | None = None
    reconvert_of: str | None = None  # id part of a `<id>.reconvert.json` request (unvalidated)
    mtime_ns: int | None = None  # local jobs: identifies this version of the file

    @property
    def is_reconvert(self) -> bool:
        return self.reconvert_of is not None

    @property
    def slug(self) -> str:
        """A filesystem-safe, stable folder name for this job's work files."""
        return slug_for_key(self.key)

    @property
    def local_name(self) -> str:
        return safe_filename(self.name)

    def dest(self, dest_dir: Path) -> Path:
        """Where an API job's original is downloaded to."""
        return Path(dest_dir) / self.local_name

    def fetch(self, drive: InboxDrive | None, dest_dir: Path) -> Path:
        """Bring the original into `dest_dir` (kept between attempts) and return its path.
        A local job is read in place: the mirror file stays until the job is finished."""
        if self.origin == "local":
            assert self.path is not None
            return self.path
        assert self.file_id is not None and drive is not None
        dest = self.dest(dest_dir)
        if dest.is_file() and (self.size is None or dest.stat().st_size == self.size):
            return dest
        return drive.download(self.file_id, dest)

    def remove(self, drive: InboxDrive | None) -> None:
        """Remove the original from the Inbox."""
        if self.origin == "local":
            assert self.path is not None
            self.path.unlink(missing_ok=True)
        else:
            assert self.file_id is not None and drive is not None
            drive.delete(self.file_id)


def detect_local_inbox(drive_letters: str = string.ascii_uppercase) -> Path | None:
    """`<X>:\\My Drive\\Anagnostes\\Inbox` on the first drive letter that has it."""
    for letter in drive_letters:
        for mirror in _MIRROR_NAMES:
            p = Path(f"{letter}:\\") / mirror / "Anagnostes" / "Inbox"
            try:
                if p.is_dir():
                    return p
            except OSError:
                continue
    return None


@dataclass
class _Seen:
    size: int
    mtime_ns: int


@dataclass
class ScanResult:
    jobs: list[InboxJob]  # ready jobs, API first (oldest first), then local
    present: set[str] = field(default_factory=set)  # keys of everything currently in Inbox
    api_ok: bool = True
    local_dir: Path | None = None


class InboxScanner:
    """Merges the API Inbox and the local mirror into jobs. Keeps state between polls; the
    list of recently converted API files survives restarts in `recent_file`."""

    def __init__(self, local_inbox: Path | None = None,
                 detect: Callable[[], Path | None] = detect_local_inbox,
                 clock: Callable[[], float] = time.monotonic,
                 recent_file: Path | None = None,
                 wall: Callable[[], float] = time.time) -> None:  # fmt: skip
        self._configured = Path(local_inbox) if local_inbox else None
        self._detect = detect
        self._clock = clock
        self._wall = wall
        self._detected: Path | None = None
        self._last_detect = float("-inf")
        self._seen: dict[str, _Seen] = {}
        self._recent_file = Path(recent_file) if recent_file else None
        self._recent: list[dict] = self._load_recent()
        self._sha_cache: dict[tuple[str, int, int], str] = {}

    # ---- recently finished API files -----------------------------------------------------------
    def _load_recent(self) -> list[dict]:
        if self._recent_file is None or not self._recent_file.is_file():
            return []
        try:
            obj = json.loads(self._recent_file.read_text(encoding="utf-8"))
            items = obj.get("items", []) if isinstance(obj, dict) else []
            return [
                r for r in items
                if isinstance(r, dict) and isinstance(r.get("name"), str)
                and isinstance(r.get("time"), (int, float))
            ]  # fmt: skip
        except (OSError, ValueError):
            log.warning("Ignoring an unreadable %s", self._recent_file)
            return []

    def _save_recent(self) -> None:
        if self._recent_file is None:
            return
        try:
            self._recent_file.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._recent_file.with_name(f".{self._recent_file.name}.tmp")
            tmp.write_text(json.dumps({"items": self._recent}, indent=1), encoding="utf-8")
            os.replace(tmp, self._recent_file)
        except OSError as e:
            log.warning("cannot write %s: %s", self._recent_file, e)

    def _prune_recent(self) -> None:
        now = self._wall()
        kept = [r for r in self._recent if now - r["time"] < _RECENT_S]
        if len(kept) != len(self._recent):
            self._recent = kept
            self._save_recent()

    def mark_done(self, job: InboxJob, sha256: str | None = None) -> None:
        """Remember a converted API file so its local mirror copy (which Drive for Desktop
        removes only after it syncs the deletion) is not converted a second time."""
        if job.origin != "api":
            return
        self._recent.append(
            {"name": job.name, "size": job.size, "sha256": sha256, "time": self._wall()}
        )
        self._save_recent()

    def _is_recent_echo(self, p: Path, st: Any) -> bool:
        matches = [r for r in self._recent if r["name"] == p.name and r.get("size") == st.st_size]
        if not matches:
            return False
        if any(not r.get("sha256") for r in matches):
            return True
        ck = (str(p), st.st_size, st.st_mtime_ns)
        if ck not in self._sha_cache:
            try:
                self._sha_cache[ck] = sha256_of(p)
            except OSError:
                return True  # cannot read it now; look again next poll
        return any(r["sha256"] == self._sha_cache[ck] for r in matches)

    # ---- scanning ------------------------------------------------------------------------------
    def local_dir(self) -> Path | None:
        if self._configured is not None:
            return self._configured
        now = self._clock()
        if self._detected is None and now - self._last_detect >= _REDETECT_S:
            self._last_detect = now
            self._detected = self._detect()
            if self._detected is not None:
                log.info("Local Inbox: %s", self._detected)
        return self._detected

    def _local_files(self, d: Path) -> list[tuple[Path, Any]]:
        out = []
        try:
            entries = sorted(d.iterdir(), key=lambda p: p.name.lower())
        except OSError as e:
            log.warning("cannot read the local Inbox %s: %s", d, e)
            return []
        for p in entries:
            if is_ignored_name(p.name):
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            if not p.is_file():
                continue
            out.append((p, st))
        return out

    def scan(self, api_files: list[DriveFile] | None) -> ScanResult:
        """`api_files` is the API Inbox listing, or None when the API was not reachable."""
        self._prune_recent()
        result = ScanResult(jobs=[], api_ok=api_files is not None)
        api_sigs: set[tuple[str, int | None]] = set()
        for f in api_files or []:
            api_sigs.add((f.name, f.size))
            if f.is_folder or is_ignored_name(f.name):
                continue
            key = f"api:{f.id}"
            result.present.add(key)
            if f.size is None:  # a Google Doc etc.: no bytes to download
                log.warning("Skipping %s in the Inbox: Google-native files are not supported",
                            f.name)  # fmt: skip
                continue
            result.jobs.append(
                InboxJob(
                    key, f.name, "api", f.size, file_id=f.id, reconvert_of=reconvert_id(f.name)
                )
            )

        local = self.local_dir()
        result.local_dir = local
        seen_now: dict[str, _Seen] = {}
        if local is not None:
            for p, st in self._local_files(local):
                if (p.name, st.st_size) in api_sigs or self._is_recent_echo(p, st):
                    continue
                key = f"local:{p.name}"
                result.present.add(key)
                cur = _Seen(st.st_size, st.st_mtime_ns)
                seen_now[p.name] = cur
                if self._seen.get(p.name) != cur:
                    continue  # new or still changing: wait for the next poll
                result.jobs.append(
                    InboxJob(key, p.name, "local", st.st_size, path=p,
                             reconvert_of=reconvert_id(p.name), mtime_ns=st.st_mtime_ns)
                )  # fmt: skip
        self._seen = seen_now
        return result
