"""Thin Drive v3 wrapper for the worker (ARCHITECTURE.md §3.2, §3.5 "Worker uploads").

Everything the worker creates carries `appProperties: {anagnostes: "1"}`. All calls retry
transient failures themselves (`execute(num_retries=5)`, `next_chunk(num_retries=5)`); whatever
still fails propagates (HttpError, google.auth TransportError, OSError) for the service to
classify. Folder ids are cached in `worker/state/layout.json`; a 404 on a cached folder id
throws the cache away, rebuilds the layout and retries the call once.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import mimetypes
import os
import re
from collections.abc import Callable
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, TypeVar

log = logging.getLogger(__name__)

ROOT_NAME = "Anagnostes"
SUBFOLDERS = ("Inbox", "Library", "Failed", "state")
FOLDER_MIME = "application/vnd.google-apps.folder"
APP_PROPERTIES = {"anagnostes": "1"}
CHUNK = 8 * 1024 * 1024  # resumable chunk size; a multiple of 256 KiB
RETRIES = 5
_FILE_FIELDS = "id,name,size,mimeType,modifiedTime,createdTime,md5Checksum"
# Files of a published item other than manifest.json (cover.jpg: ARCHITECTURE §2.1 "Cover").
_ITEM_FILE = re.compile(r"^(part-\d{3,}\.(mp3|json)|cover\.jpg)$")
_MIME = {".mp3": "audio/mpeg", ".json": "application/json", ".txt": "text/plain"}

T = TypeVar("T")


@dataclass
class Layout:
    root: str
    inbox: str
    library: str
    failed: str
    state: str


@dataclass
class DriveFile:
    id: str
    name: str
    size: int | None  # None for Google-native files (Docs etc.), which cannot be downloaded
    mime_type: str = ""
    modified: str = ""
    created: str = ""
    md5: str | None = None

    @classmethod
    def from_api(cls, f: dict) -> DriveFile:
        size = f.get("size")
        return cls(
            id=f["id"],
            name=f.get("name", ""),
            size=int(size) if size is not None else None,
            mime_type=f.get("mimeType", ""),
            modified=f.get("modifiedTime", ""),
            created=f.get("createdTime", ""),
            md5=f.get("md5Checksum"),
        )

    @property
    def is_folder(self) -> bool:
        return self.mime_type == FOLDER_MIME


def _raw_http(timeout: float = 120) -> Any:
    """The httplib2 connection for Drive, set up like googleapiclient.http.build_http():
    - an explicit timeout (httplib2's default waits forever on a dead connection);
    - 308 is NOT a redirect. Drive answers every chunk of a resumable upload but the last with
      308 "Resume Incomplete"; treated as a redirect it fails with RedirectMissingLocation, so
      any file larger than one chunk (CHUNK) could never be uploaded."""
    import httplib2

    http = httplib2.Http(timeout=timeout)
    http.redirect_codes = set(http.redirect_codes) - {308}
    return http


def _q(name: str) -> str:
    """Quote a value for a Drive query string."""
    return "'" + name.replace("\\", "\\\\").replace("'", "\\'") + "'"


def _status(e: BaseException) -> int | None:
    resp = getattr(e, "resp", None)
    try:
        return int(getattr(resp, "status", None))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None


def is_not_found(e: BaseException) -> bool:
    from googleapiclient.errors import HttpError

    return isinstance(e, HttpError) and _status(e) == 404


_RATE_REASONS = {
    "rateLimitExceeded",
    "userRateLimitExceeded",
    "sharingRateLimitExceeded",
    "dailyLimitExceeded",
}


def _reasons(e: BaseException) -> set[str]:
    try:
        obj = json.loads(getattr(e, "content", b"") or b"{}")
        errs = obj.get("error", {}).get("errors", [])
        return {str(x.get("reason", "")) for x in errs if isinstance(x, dict)}
    except (ValueError, AttributeError, TypeError):
        return set()


def is_permanent_error(e: BaseException) -> bool:
    """A Drive 4xx that retrying will not fix (bad request, forbidden, not found...).
    401 (token), 408 (timeout), 429 and 403 rate limits are temporary."""
    from googleapiclient.errors import HttpError

    if not isinstance(e, HttpError):
        return False
    status = _status(e)
    if status is None or not 400 <= status < 500 or status in (401, 408, 429):
        return False
    return not (status == 403 and _reasons(e) & _RATE_REASONS)


def _md5(path: Path) -> str:
    h = hashlib.md5()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _mime(path: Path) -> str:
    return (
        _MIME.get(path.suffix.lower())
        or mimetypes.guess_type(path.name)[0]
        or "application/octet-stream"
    )


class Drive:
    """Drive v3 operations on the `Anagnostes/` tree. `service` is a googleapiclient Resource."""

    def __init__(self, service: Any, layout_cache: Path | None = None, creds: Any = None,
                 token_file: Path | None = None) -> None:  # fmt: skip
        self._svc = service
        self._cache = layout_cache
        self._creds = creds
        self._token_file = token_file
        self._layout: Layout | None = None
        self._verified = False

    @classmethod
    def connect(cls, creds: Any, layout_cache: Path | None = None,
                token_file: Path | None = None) -> Drive:  # fmt: skip
        import google_auth_httplib2
        from googleapiclient.discovery import build

        http = google_auth_httplib2.AuthorizedHttp(creds, http=_raw_http())
        svc = build("drive", "v3", http=http, cache_discovery=False)
        return cls(svc, layout_cache, creds=creds, token_file=token_file)

    # ---- credentials ---------------------------------------------------------------------------
    def refresh(self) -> None:
        """Refresh the access token when it has expired (and save it). Raises AuthError when the
        token was revoked; google.auth TransportError when offline."""
        if self._creds is not None and self._token_file is not None:
            from anagnostes.drive.auth import refresh_if_needed

            refresh_if_needed(self._creds, self._token_file)

    # ---- low level -----------------------------------------------------------------------------
    def _list(self, q: str, fields: str = _FILE_FIELDS, order: str | None = None) -> list[dict]:
        out: list[dict] = []
        token: str | None = None
        while True:
            kw: dict[str, Any] = {
                "q": q,
                "spaces": "drive",
                "fields": f"nextPageToken,files({fields})",
                "pageSize": 1000,
            }
            if order:
                kw["orderBy"] = order
            if token:
                kw["pageToken"] = token
            resp = self._svc.files().list(**kw).execute(num_retries=RETRIES)
            out.extend(resp.get("files", []))
            token = resp.get("nextPageToken")
            if not token:
                return out

    def _children(self, parent: str) -> list[DriveFile]:
        q = f"{_q(parent)} in parents and trashed=false"
        return [DriveFile.from_api(f) for f in self._list(q, order="createdTime")]

    def _find_folder(self, name: str, parent: str) -> str | None:
        q = (
            f"name={_q(name)} and mimeType='{FOLDER_MIME}' and {_q(parent)} in parents "
            "and trashed=false"
        )
        found = self._list(q, fields="id,name", order="createdTime")
        return found[0]["id"] if found else None

    def _create_folder(self, name: str, parent: str) -> str:
        body = {
            "name": name,
            "mimeType": FOLDER_MIME,
            "parents": [parent],
            "appProperties": APP_PROPERTIES,
        }
        f = self._svc.files().create(body=body, fields="id").execute(num_retries=RETRIES)
        log.info("Created Drive folder %s", name)
        return f["id"]

    def _folder(self, name: str, parent: str) -> str:
        return self._find_folder(name, parent) or self._create_folder(name, parent)

    # ---- layout --------------------------------------------------------------------------------
    def _read_cache(self) -> Layout | None:
        if self._cache is None or not self._cache.is_file():
            return None
        try:
            obj = json.loads(self._cache.read_text(encoding="utf-8"))
            return Layout(**{k: str(obj[k]) for k in Layout.__dataclass_fields__})
        except (OSError, ValueError, KeyError, TypeError):
            log.warning("Ignoring an unreadable layout cache %s", self._cache)
            return None

    def _write_cache(self, layout: Layout) -> None:
        if self._cache is None:
            return
        try:
            self._cache.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._cache.with_suffix(".tmp")
            tmp.write_text(json.dumps(asdict(layout), indent=2), encoding="utf-8")
            os.replace(tmp, self._cache)
        except OSError as e:
            log.warning("could not write the layout cache: %s", e)

    def _drop_layout(self) -> None:
        self._layout = None
        self._verified = False
        if self._cache is not None:
            self._cache.unlink(missing_ok=True)

    def ensure_layout(self) -> Layout:
        """Find or create `Anagnostes/{Inbox,Library,Failed,state}` and return their ids."""
        if self._layout is not None:
            return self._layout
        cached = self._read_cache()
        if cached is not None and not self._verified:
            # One cheap check per process: a trashed or deleted root means rebuild.
            try:
                meta = (
                    self._svc.files()
                    .get(fileId=cached.root, fields="id,trashed")
                    .execute(num_retries=RETRIES)
                )
                if meta.get("trashed"):
                    cached = None
            except Exception as e:
                if not is_not_found(e):
                    raise
                cached = None
            if cached is None:
                log.warning("Cached Drive folders are gone; looking them up again")
                self._drop_layout()
        if cached is not None:
            self._layout, self._verified = cached, True
            return cached
        root = self._folder(ROOT_NAME, "root")
        ids = {name: self._folder(name, root) for name in SUBFOLDERS}
        layout = Layout(root, ids["Inbox"], ids["Library"], ids["Failed"], ids["state"])
        self._write_cache(layout)
        self._layout, self._verified = layout, True
        return layout

    def _with_layout(self, fn: Callable[[Layout], T]) -> T:
        try:
            return fn(self.ensure_layout())
        except Exception as e:
            if not is_not_found(e):
                raise
            log.warning("A cached Drive folder id was not found; rebuilding the layout")
            self._drop_layout()
            return fn(self.ensure_layout())

    # ---- inbox ---------------------------------------------------------------------------------
    def list_inbox(self) -> list[DriveFile]:
        """Files (not folders) in Inbox that this Cloud project can see, oldest first."""
        files = self._with_layout(lambda lay: self._children(lay.inbox))
        return [f for f in files if not f.is_folder]

    def download(self, file_id: str, dest: Path) -> Path:
        """Download a file's bytes to `dest` (written to a temp name, then renamed)."""
        from googleapiclient.http import MediaIoBaseDownload

        dest = Path(dest)
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(f".{dest.name}.download")
        req = self._svc.files().get_media(fileId=file_id)
        try:
            with io.FileIO(tmp, "wb") as fh:
                dl = MediaIoBaseDownload(fh, req, chunksize=CHUNK)
                done = False
                while not done:
                    _, done = dl.next_chunk(num_retries=RETRIES)
            os.replace(tmp, dest)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
        return dest

    def delete(self, file_id: str) -> None:
        """Delete a file the worker can see. Already gone counts as success."""
        try:
            self._svc.files().delete(fileId=file_id).execute(num_retries=RETRIES)
        except Exception as e:
            if not is_not_found(e):
                raise
            log.info("Drive file %s was already gone", file_id)

    # ---- uploads -------------------------------------------------------------------------------
    def _put(self, path: Path, parent: str, existing: DriveFile | None) -> str:
        """Create a file in `parent`, or replace the contents of `existing` (keeps its id)."""
        from googleapiclient.http import MediaIoBaseUpload

        # MediaFileUpload with our own handle: MediaFileUpload only closes its file when garbage
        # collected, and on Windows an open handle blocks deleting work/out/<id> afterwards.
        size = path.stat().st_size
        with path.open("rb") as fh:
            media = MediaIoBaseUpload(fh, mimetype=_mime(path), chunksize=CHUNK, resumable=size > 0)
            files = self._svc.files()
            if existing is None:
                body = {"name": path.name, "parents": [parent], "appProperties": APP_PROPERTIES}
                req = files.create(body=body, media_body=media, fields="id")
            else:
                req = files.update(fileId=existing.id, media_body=media, fields="id")
            if size == 0:  # a resumable session cannot carry zero bytes
                return req.execute(num_retries=RETRIES)["id"]
            resp = None
            while resp is None:
                _, resp = req.next_chunk(num_retries=RETRIES)
            return resp["id"]

    @staticmethod
    def _same(local: Path, remote: DriveFile) -> bool:
        if remote.size is None or remote.size != local.stat().st_size:
            return False
        # Same size is the §3.5 rule; the md5 (when Drive reports one) also catches a
        # reconversion that happens to produce a file of identical length.
        return remote.md5 is None or remote.md5 == _md5(local)

    def _sync_files(self, local: list[Path], folder: str, remote: list[DriveFile],
                    stale: Callable[[str], bool] = lambda name: False) -> int:  # fmt: skip
        """Upload `local` into `folder` in order, skipping identical files. Deletes duplicate
        remote names and remote files for which `stale(name)` holds and that are not local.
        Returns the number of files uploaded."""
        by_name: dict[str, DriveFile] = {}
        for f in remote:
            if f.is_folder:
                continue
            if f.name in by_name:  # a duplicate from an interrupted earlier run
                self.delete(f.id)
            else:
                by_name[f.name] = f
        uploaded = 0
        names = {p.name for p in local}
        for name, f in by_name.items():
            if name not in names and stale(name):
                self.delete(f.id)
        for p in local:
            old = by_name.get(p.name)
            if old is not None and self._same(p, old):
                continue
            self._put(p, folder, old)
            uploaded += 1
        return uploaded

    def _item_folder(self, library: str, item_id: str) -> str:
        return self._folder(item_id, library)

    def upload_item(self, item_dir: Path, item_id: str, source_dir: Path | None = None) -> None:
        """Upload a finished item into `Library/<id>/`: parts (and cover.jpg) first, the source
        copy into `Library/<id>/source/`, `manifest.json` last. Idempotent: identical files are
        skipped, changed files replaced in place, and part files (or a cover) the new item does
        not have are deleted.

        When an existing item's parts change, its old manifest is deleted first, so the app
        never pairs an old manifest with new parts (the item reappears with the new manifest)."""
        item_dir = Path(item_dir)
        manifest = item_dir / "manifest.json"
        if not manifest.is_file():
            raise FileNotFoundError(f"{manifest} is missing; the item is not finished")
        parts = sorted(p for p in item_dir.iterdir() if p.is_file() and _ITEM_FILE.match(p.name))
        sources = sorted(p for p in Path(source_dir).iterdir() if p.is_file()) if source_dir else []

        def go(lay: Layout) -> None:
            folder = self._item_folder(lay.library, item_id)
            remote = self._children(folder)
            old_manifest = next((f for f in remote if f.name == "manifest.json"), None)
            remote_parts = [f for f in remote if _ITEM_FILE.match(f.name)]
            by_name = {f.name: f for f in remote_parts}
            local_names = {p.name for p in parts}
            changing = any(
                p.name not in by_name or not self._same(p, by_name[p.name]) for p in parts
            ) or any(f.name not in local_names for f in remote_parts)
            if old_manifest is not None and changing:
                self.delete(old_manifest.id)
                old_manifest = None
            n = self._sync_files(
                parts, folder, remote_parts, stale=lambda n: bool(_ITEM_FILE.match(n))
            )
            if sources:
                src_folder = self._folder("source", folder)
                n += self._sync_files(sources, src_folder, self._children(src_folder))
            n += self._sync_files([manifest], folder, [old_manifest] if old_manifest else [])
            log.info("Uploaded %s (%d file(s) sent)", item_id, n)

        self._with_layout(go)

    def item_files(self, item_id: str, subfolder: str | None = None) -> list[DriveFile]:
        """Files in `Library/<id>/` (or one of its subfolders); [] if the item does not exist."""

        def go(lay: Layout) -> list[DriveFile]:
            folder = self._find_folder(item_id, lay.library)
            if folder is not None and subfolder:
                folder = self._find_folder(subfolder, folder)
            if folder is None:
                return []
            return [f for f in self._children(folder) if not f.is_folder]

        return self._with_layout(go)

    def upload_failed(self, name: str, source_path: Path | None, error_text: str) -> None:
        """Put a copy of the source and an `error.txt` into `Failed/<name>/`."""
        import tempfile

        with tempfile.TemporaryDirectory(prefix="anagnostes-failed-") as td:
            err = Path(td) / "error.txt"
            err.write_text(error_text, encoding="utf-8", newline="\n")
            files = [err]
            if source_path is not None and Path(source_path).is_file():
                files.insert(0, Path(source_path))

            def go(lay: Layout) -> None:
                folder = self._folder(name, lay.failed)
                self._sync_files(files, folder, self._children(folder))

            self._with_layout(go)
        log.info("Wrote Failed/%s", name)
