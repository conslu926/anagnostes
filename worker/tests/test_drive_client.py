"""Drive client tests over googleapiclient's HttpMockSequence: no network, no credentials."""

import hashlib
import json
import re
from urllib.parse import parse_qs, urlparse

import pytest
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError
from googleapiclient.http import HttpMockSequence

from anagnostes.drive.client import APP_PROPERTIES, Drive, Layout


class Recorder(HttpMockSequence):
    """HttpMockSequence that remembers every request."""

    def __init__(self, responses):
        super().__init__(responses)
        self.requests: list[tuple[str, str, object]] = []

    def request(self, uri, method="GET", body=None, headers=None, *args, **kwargs):
        if hasattr(body, "read"):  # an upload chunk: keep its bytes
            body = body.read()
        self.requests.append((method, uri, body))
        return super().request(uri, method, body, headers, *args, **kwargs)


def ok(obj=None, **headers):
    return ({"status": "200", **headers}, json.dumps(obj) if obj is not None else "")


def make(responses, cache=None):
    http = Recorder(responses)
    svc = build("drive", "v3", http=http, cache_discovery=False, static_discovery=True)
    return Drive(svc, cache), http


def query(uri: str) -> dict:
    return {k: v[0] for k, v in parse_qs(urlparse(uri).query).items()}


def body_json(body) -> dict:
    if isinstance(body, bytes):
        body = body.decode("utf-8")
    return json.loads(body)


LAYOUT = {"root": "R", "inbox": "I", "library": "L", "failed": "F", "state": "S"}


def cached(tmp_path):
    p = tmp_path / "state" / "layout.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(LAYOUT), encoding="utf-8")
    return p


def test_ensure_layout_creates_missing_folders(tmp_path):
    cache = tmp_path / "state" / "layout.json"
    responses = [ok({"files": []}), ok({"id": "R"})]
    for i in ("I", "L", "F", "S"):
        responses += [ok({"files": []}), ok({"id": i})]
    drive, http = make(responses, cache)
    assert drive.ensure_layout() == Layout(**LAYOUT)
    assert json.loads(cache.read_text(encoding="utf-8")) == LAYOUT

    method, uri, _ = http.requests[0]
    q = query(uri)["q"]
    assert method == "GET"
    assert "name='Anagnostes'" in q and "'root' in parents" in q and "trashed=false" in q
    assert "mimeType='application/vnd.google-apps.folder'" in q
    creates = [body_json(b) for m, u, b in http.requests if m == "POST"]
    assert [c["name"] for c in creates] == ["Anagnostes", "Inbox", "Library", "Failed", "state"]
    assert all(c["appProperties"] == APP_PROPERTIES for c in creates)
    assert creates[1]["parents"] == ["R"]
    assert "'R' in parents" in query(http.requests[2][1])["q"]
    assert drive.ensure_layout() == Layout(**LAYOUT)  # cached in memory: no more requests
    assert len(http.requests) == 10


def test_ensure_layout_finds_existing_folders(tmp_path):
    responses = [ok({"files": [{"id": "R", "name": "Anagnostes"}]})]
    responses += [ok({"files": [{"id": i}]}) for i in ("I", "L", "F", "S")]
    drive, http = make(responses, tmp_path / "layout.json")
    assert drive.ensure_layout() == Layout(**LAYOUT)
    assert all(m == "GET" for m, _, _ in http.requests)


def test_cached_layout_is_checked_once_and_rebuilt_when_trashed(tmp_path):
    cache = cached(tmp_path)
    drive, http = make([ok({"id": "R", "trashed": False})], cache)
    assert drive.ensure_layout().inbox == "I"
    assert http.requests[0][0] == "GET" and "/files/R" in http.requests[0][1]

    responses = [ok({"id": "R", "trashed": True}), ok({"files": [{"id": "R2"}]})]
    responses += [ok({"files": [{"id": i + "2"}]}) for i in ("I", "L", "F", "S")]
    drive, _ = make(responses, cache)
    assert drive.ensure_layout().inbox == "I2"
    assert json.loads(cache.read_text(encoding="utf-8"))["root"] == "R2"


def test_list_inbox_follows_pages(tmp_path):
    responses = [
        ok({"id": "R"}),
        ok({"files": [{"id": "a", "name": "A.epub", "size": "10"}], "nextPageToken": "t2"}),
        ok({"files": [{"id": "b", "name": "B.pdf", "size": "20", "md5Checksum": "x"}]}),
    ]
    drive, http = make(responses, cached(tmp_path))
    files = drive.list_inbox()
    assert [(f.id, f.name, f.size) for f in files] == [("a", "A.epub", 10), ("b", "B.pdf", 20)]
    assert "pageToken" not in query(http.requests[1][1])
    assert query(http.requests[2][1])["pageToken"] == "t2"
    assert "'I' in parents" in query(http.requests[1][1])["q"]


def test_stale_folder_id_is_revalidated(tmp_path):
    cache = cached(tmp_path)
    responses = [
        ok({"id": "R"}),
        ({"status": "404"}, json.dumps({"error": {"code": 404, "message": "not found"}})),
        ok({"files": [{"id": "R"}]}),
        ok({"files": [{"id": "I9"}]}),
        ok({"files": [{"id": "L"}]}),
        ok({"files": [{"id": "F"}]}),
        ok({"files": [{"id": "S"}]}),
        ok({"files": [{"id": "x", "name": "X.txt", "size": "1"}]}),
    ]
    drive, http = make(responses, cache)
    assert [f.id for f in drive.list_inbox()] == ["x"]
    assert "'I9' in parents" in query(http.requests[-1][1])["q"]
    assert json.loads(cache.read_text(encoding="utf-8"))["inbox"] == "I9"


def test_download_writes_the_file(tmp_path):
    drive, http = make([({"status": "200"}, b"file bytes")])
    out = drive.download("abc", tmp_path / "sub" / "Book.epub")
    assert out.read_bytes() == b"file bytes"
    assert "alt=media" in http.requests[0][1]
    assert not list((tmp_path / "sub").glob(".*"))


def test_delete_ignores_missing(tmp_path):
    drive, http = make([({"status": "204"}, ""), ({"status": "404"}, "{}")])
    drive.delete("a")
    drive.delete("b")
    assert [m for m, _, _ in http.requests] == ["DELETE", "DELETE"]


def test_delete_raises_other_errors(tmp_path):
    drive, _ = make([({"status": "403"}, "{}")])
    with pytest.raises(HttpError):
        drive.delete("a")


def _item(tmp_path):
    d = tmp_path / "item"
    d.mkdir()
    (d / "part-001.mp3").write_bytes(b"A" * 100)
    (d / "part-001.json").write_text('{"blocks": [1]}', encoding="utf-8")
    (d / "manifest.json").write_text('{"id": "x"}', encoding="utf-8")
    return d


def _uploads(http):
    """(method, name or file id) of each upload session start, in order."""
    out = []
    for m, u, b in http.requests:
        if "uploadType=resumable" in u or "uploadType=multipart" in u:
            name = body_json(b).get("name") if m == "POST" and b else u.split("/files/")[-1]
            out.append((m, name.split("?")[0]))
    return out


def test_upload_item_skips_same_size_replaces_changed_and_sends_manifest_last(tmp_path):
    d = _item(tmp_path)
    remote = [
        {"id": "p1", "name": "part-001.mp3", "size": "100"},  # same size: skipped
        {"id": "j1", "name": "part-001.json", "size": "3"},  # changed: replaced in place
        {"id": "p2", "name": "part-002.mp3", "size": "50"},  # stale: deleted
        {"id": "m", "name": "manifest.json", "size": "11"},
    ]
    responses = [
        ok({"id": "R"}),  # layout check
        ok({"files": [{"id": "IT"}]}),  # Library/<id> found
        ok({"files": remote}),
        ({"status": "200"}, b'{"id": "x"}'),  # the old manifest: not a partial of this conversion
        ({"status": "204"}, ""),  # delete the old manifest first (parts change)
        ({"status": "204"}, ""),  # delete part-002.mp3
        ok(location="https://upload.example/s1"),
        ok({"id": "j1"}),
        ok(location="https://upload.example/s2"),
        ok({"id": "m2"}),
    ]
    drive, http = make(responses, cached(tmp_path))
    drive.upload_item(d, "x-12345678")
    deletes = [u.split("/files/")[-1].split("?")[0] for m, u, _ in http.requests if m == "DELETE"]
    assert deletes == ["m", "p2"]
    assert _uploads(http) == [("PATCH", "j1"), ("POST", "manifest.json")]
    meta = body_json([b for m, u, b in http.requests if m == "POST"][-1])
    assert meta["parents"] == ["IT"] and meta["appProperties"] == APP_PROPERTIES


def test_upload_item_is_a_no_op_when_everything_matches(tmp_path):
    d = _item(tmp_path)

    def md5(p):
        return hashlib.md5(p.read_bytes()).hexdigest()

    remote = [
        {"id": n, "name": n, "size": str((d / n).stat().st_size), "md5Checksum": md5(d / n)}
        for n in ("part-001.mp3", "part-001.json", "manifest.json")
    ]
    responses = [ok({"id": "R"}), ok({"files": [{"id": "IT"}]}), ok({"files": remote})]
    drive, http = make(responses, cached(tmp_path))
    drive.upload_item(d, "x-12345678")
    assert len(http.requests) == 3


def test_upload_item_new_with_source(tmp_path):
    d = _item(tmp_path)
    src = tmp_path / "source"
    src.mkdir()
    (src / "[fr] Livre.epub").write_bytes(b"epub")
    responses = [
        ok({"id": "R"}),
        ok({"files": []}),  # Library/<id> missing
        ok({"id": "IT"}),  # created
        ok({"files": []}),  # no remote files
        ok(location="https://u/1"), ok({"id": "a"}),  # part-001.json
        ok(location="https://u/2"), ok({"id": "b"}),  # part-001.mp3
        ok({"files": []}), ok({"id": "SRC"}),  # source/ folder created
        ok({"files": []}),  # source/ is empty
        ok(location="https://u/3"), ok({"id": "c"}),  # the source file
        ok(location="https://u/4"), ok({"id": "d"}),  # manifest
    ]  # fmt: skip
    drive, http = make(responses, cached(tmp_path))
    drive.upload_item(d, "livre-12345678", source_dir=src)
    assert [n for _, n in _uploads(http)] == [
        "part-001.json", "part-001.mp3", "[fr] Livre.epub", "manifest.json",
    ]  # fmt: skip
    folders = [body_json(b) for m, u, b in http.requests if m == "POST" and "upload" not in u]
    assert [f["name"] for f in folders] == ["livre-12345678", "source"]
    assert folders[0]["parents"] == ["L"] and folders[1]["parents"] == ["IT"]


def test_upload_failed_writes_source_and_error(tmp_path):
    src = tmp_path / "Bad.pdf"
    src.write_bytes(b"%PDF")
    responses = [
        ok({"id": "R"}),
        ok({"files": []}), ok({"id": "FB"}),  # Failed/Bad.pdf created
        ok({"files": []}),
        ok(location="https://u/1"), ok({"id": "a"}),
        ok(location="https://u/2"), ok({"id": "b"}),
    ]  # fmt: skip
    drive, http = make(responses, cached(tmp_path))
    drive.upload_failed("Bad.pdf", src, "Stage: extracting\n")
    folder = body_json(http.requests[2][2])
    assert folder["name"] == "Bad.pdf" and folder["parents"] == ["F"]
    assert [n for _, n in _uploads(http)] == ["Bad.pdf", "error.txt"]
    sent = [b for _, u, b in http.requests if "u/2" in u]
    assert sent == [b"Stage: extracting\n"]


def test_item_files_missing_item(tmp_path):
    drive, _ = make([ok({"id": "R"}), ok({"files": []})], cached(tmp_path))
    assert drive.item_files("nope-12345678", "source") == []


def test_connect_builds_offline(tmp_path):
    from google.oauth2.credentials import Credentials

    drive = Drive.connect(Credentials("a-fake"), tmp_path / "layout.json")
    assert isinstance(drive, Drive)


def test_upload_item_sends_cover_before_manifest(tmp_path):
    d = _item(tmp_path)
    (d / "cover.jpg").write_bytes(b"\xff\xd8 fake jpeg made by the test")
    remote = [
        {"id": "p1", "name": "part-001.mp3", "size": "100"},
        {"id": "j1", "name": "part-001.json", "size": str((d / "part-001.json").stat().st_size)},
    ]
    responses = [
        ok({"id": "R"}),
        ok({"files": [{"id": "IT"}]}),
        ok({"files": remote}),
        ok(location="https://u/1"), ok({"id": "c"}),  # cover.jpg (new)
        ok(location="https://u/2"), ok({"id": "m"}),  # manifest
    ]  # fmt: skip
    drive, http = make(responses, cached(tmp_path))
    drive.upload_item(d, "x-12345678")
    assert [n for _, n in _uploads(http)] == ["cover.jpg", "manifest.json"]


def test_upload_item_skips_same_cover_and_deletes_a_stale_one(tmp_path):
    d = _item(tmp_path)
    same = [
        {"id": n, "name": n, "size": str((d / n).stat().st_size)}
        for n in ("part-001.mp3", "part-001.json", "manifest.json")
    ]
    # Same-size cover: nothing to do.
    (d / "cover.jpg").write_bytes(b"12345")
    responses = [
        ok({"id": "R"}),
        ok({"files": [{"id": "IT"}]}),
        ok({"files": [*same, {"id": "cv", "name": "cover.jpg", "size": "5"}]}),
    ]
    drive, http = make(responses, cached(tmp_path))
    drive.upload_item(d, "x-12345678")
    assert len(http.requests) == 3

    # The new item has no cover: the remote one is stale; the manifest goes first, then the
    # cover, and the manifest is sent again last.
    (d / "cover.jpg").unlink()
    responses = [
        ok({"id": "R"}),
        ok({"files": [{"id": "IT"}]}),
        ok({"files": [*same, {"id": "cv", "name": "cover.jpg", "size": "5"}]}),
        ({"status": "200"}, b'{"id": "x"}'),  # the old manifest: not a partial of this conversion
        ({"status": "204"}, ""),
        ({"status": "204"}, ""),
        ok(location="https://u/1"), ok({"id": "m2"}),
    ]  # fmt: skip
    drive, http = make(responses, cached(tmp_path))
    drive.upload_item(d, "x-12345678")
    deletes = [u.split("/files/")[-1].split("?")[0] for m, u, _ in http.requests if m == "DELETE"]
    assert deletes == ["manifest.json", "cv"]
    assert [n for _, n in _uploads(http)] == ["manifest.json"]


def test_old_manifest_is_deleted_before_anything_is_uploaded(tmp_path):
    d = _item(tmp_path)
    remote = [
        {"id": "m", "name": "manifest.json", "size": "11"},
        {"id": "p1", "name": "part-001.mp3", "size": "99"},  # changed
        {"id": "j1", "name": "part-001.json", "size": "3"},  # changed
    ]
    responses = [
        ok({"id": "R"}),
        ok({"files": [{"id": "IT"}]}),
        ok({"files": remote}),
        ({"status": "200"}, b'{"id": "x"}'),  # the old manifest: not a partial of this conversion
        ({"status": "204"}, ""),
        ok(location="https://u/1"), ok({"id": "j1"}),
        ok(location="https://u/2"), ok({"id": "p1"}),
        ok(location="https://u/3"), ok({"id": "m2"}),
    ]  # fmt: skip
    drive, http = make(responses, cached(tmp_path))
    drive.upload_item(d, "x-12345678")
    writes = [(m, u) for m, u, _ in http.requests if m != "GET"]
    assert writes[0][0] == "DELETE" and "/files/m" in writes[0][1]
    assert _uploads(http) == [("PATCH", "j1"), ("PATCH", "p1"), ("POST", "manifest.json")]


def _err(status, reason=None):
    import httplib2

    body = {"error": {"errors": [{"reason": reason}] if reason else []}}
    return HttpError(httplib2.Response({"status": status}), json.dumps(body).encode())


def test_permanent_error_classification():
    from google.auth.exceptions import TransportError

    from anagnostes.drive.client import is_permanent_error

    for e in (_err(400), _err(403, "cannotDownloadFile"), _err(404), _err(410)):
        assert is_permanent_error(e)
    for e in (_err(401), _err(408), _err(429), _err(500), _err(503),
              _err(403, "rateLimitExceeded"), _err(403, "userRateLimitExceeded"),
              TransportError("offline"), OSError("reset")):  # fmt: skip
        assert not is_permanent_error(e)


def test_raw_http_does_not_treat_308_as_a_redirect():
    # Drive answers each chunk of a resumable upload with 308 "Resume Incomplete". If httplib2
    # follows it as a redirect, every file larger than one chunk fails with
    # RedirectMissingLocation (seen with a 1.5 h book in Step 6).
    from anagnostes.drive.client import _raw_http

    http = _raw_http()
    assert 308 not in http.redirect_codes
    assert 301 in http.redirect_codes and 302 in http.redirect_codes
    assert http.timeout == 120


def test_multi_chunk_upload_survives_308_resume_incomplete():
    # End to end through httplib2's own redirect handling: a fake server that answers the
    # first chunk with 308 (no Location) and the second with 200.
    import http.server
    import threading

    import httplib2
    from googleapiclient.http import HttpRequest, MediaInMemoryUpload

    from anagnostes.drive.client import _raw_http

    hits: list[str] = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):  # keep test output quiet
            pass

        def _body(self) -> None:
            n = int(self.headers.get("Content-Length") or 0)
            if n:
                self.rfile.read(n)

        def do_POST(self):  # start of the resumable session
            self._body()
            hits.append("start")
            self.send_response(200)
            self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/session")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_PUT(self):
            rng = self.headers.get("Content-Range", "")
            self._body()
            hits.append(rng)
            if len(hits) == 2:  # "start", then the first chunk: more to come
                self.send_response(308)
                self.send_header("Range", "bytes=0-262143")
                self.send_header("Content-Length", "0")
                self.end_headers()
            else:
                body = b'{"id": "abc"}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        media = MediaInMemoryUpload(b"x" * 524288, mimetype="audio/mpeg", chunksize=262144,
                                    resumable=True)  # fmt: skip
        req = HttpRequest(
            _raw_http(timeout=10),
            lambda resp, content: content,
            f"http://127.0.0.1:{srv.server_port}/upload?uploadType=resumable",
            method="POST",
            body="{}",
            headers={"content-type": "application/json"},
            resumable=media,
        )
        resp = None
        while resp is None:
            _, resp = req.next_chunk()
        assert b"abc" in resp
        assert len([h for h in hits if h != "start"]) == 2

        # The same upload through a plain httplib2.Http (308 counted as a redirect) fails.
        import pytest

        hits.clear()
        media2 = MediaInMemoryUpload(b"x" * 524288, mimetype="audio/mpeg", chunksize=262144,
                                     resumable=True)  # fmt: skip
        req2 = HttpRequest(
            httplib2.Http(timeout=10),
            lambda resp, content: content,
            f"http://127.0.0.1:{srv.server_port}/upload?uploadType=resumable",
            method="POST",
            body="{}",
            headers={"content-type": "application/json"},
            resumable=media2,
        )
        with pytest.raises(httplib2.RedirectMissingLocation):
            while req2.next_chunk()[1] is None:
                pass
    finally:
        srv.shutdown()


# ---- listening while converting (ARCHITECTURE §2.1 "Converting items") ---------------------------
CREATED = "2026-12-01T10:00:00Z"


def _book(tmp_path, n_parts):
    d = tmp_path / "book"
    d.mkdir(exist_ok=True)
    files = []
    for i in range(1, n_parts + 1):
        mp3, js = d / f"part-{i:03d}.mp3", d / f"part-{i:03d}.json"
        mp3.write_bytes(bytes([i]) * (100 + i))
        js.write_text(f'{{"blocks": [{i}]}}', encoding="utf-8")
        files += [mp3, js]
    return d, files


def _partial_manifest(k, total, created=CREATED, status="converting"):
    m = {
        "id": "b-12345678", "created": created, "totalDuration": float(k),
        "parts": [{"index": i, "title": f"Ch {i}", "audio": f"part-{i:03d}.mp3",
                   "timing": f"part-{i:03d}.json", "duration": 1.0} for i in range(1, k + 1)],
        "toc": [],
    }  # fmt: skip
    if status:
        m["status"], m["partsTotal"] = status, total
    return m


def _remote_of(files):
    return [
        {"id": f"r-{p.name}", "name": p.name, "size": str(p.stat().st_size),
         "md5Checksum": hashlib.md5(p.read_bytes()).hexdigest()}
        for p in files
    ]  # fmt: skip


def _media(obj):
    return ({"status": "200"}, json.dumps(obj).encode("utf-8"))


def _sent(http):
    """(method, target) of each media upload: a file name for a new file, an id otherwise."""
    out = []
    for m, u, b in http.requests:
        if "/upload/" not in u or "upload.example" in u:
            continue
        if m == "POST":
            text = b.decode("utf-8", "replace") if isinstance(b, bytes) else str(b)
            name = re.search(r'"name": "([^"]+)"', text).group(1)
            out.append(("POST", name))
        else:
            out.append((m, u.split("/files/")[-1].split("?")[0]))
    return out


def test_upload_partial_of_a_new_book_sends_parts_then_a_converting_manifest(tmp_path):
    _, files = _book(tmp_path, 1)
    responses = [
        ok({"id": "R"}),
        ok({"files": []}), ok({"id": "IT"}),  # Library/<id> created
        ok({"files": []}),
        ok(location="https://upload.example/1"), ok({"id": "a"}),
        ok(location="https://upload.example/2"), ok({"id": "b"}),
        ok({"id": "m"}),  # manifest (small: one multipart request)
    ]  # fmt: skip
    drive, http = make(responses, cached(tmp_path))
    assert drive.upload_partial("b-12345678", files, _partial_manifest(1, 3)) is True
    assert _sent(http)[-1] == ("POST", "manifest.json")
    body = http.requests[-1][2]
    assert b'"status": "converting"' in body and b'"partsTotal": 3' in body
    assert not [m for m, _, _ in http.requests if m == "DELETE"]


def test_growing_conversion_never_deletes_the_old_manifest_first(tmp_path):
    _, files = _book(tmp_path, 2)
    remote = _remote_of(files[:2]) + [{"id": "m", "name": "manifest.json", "size": "10"}]
    responses = [
        ok({"id": "R"}),
        ok({"files": [{"id": "IT"}]}),
        ok({"files": remote}),
        _media(_partial_manifest(1, 3)),  # the published partial: the same conversion
        ok(location="https://upload.example/1"), ok({"id": "c"}),  # part-002.mp3
        ok(location="https://upload.example/2"), ok({"id": "d"}),  # part-002.json
        ok({"id": "m"}),  # manifest replaced in place
    ]  # fmt: skip
    drive, http = make(responses, cached(tmp_path))
    assert drive.upload_partial("b-12345678", files, _partial_manifest(2, 3))
    assert not [m for m, _, _ in http.requests if m == "DELETE"]
    assert _sent(http)[-1] == ("PATCH", "m")
    assert len(http.requests) == 9  # every response used; part 1 was not sent again


def test_complete_upload_after_partials_keeps_the_manifest_until_replaced(tmp_path):
    d, files = _book(tmp_path, 2)
    (d / "manifest.json").write_text(json.dumps(_partial_manifest(2, 2, status=None)), "utf-8")
    remote = _remote_of(files[:2]) + [{"id": "m", "name": "manifest.json", "size": "10"}]
    responses = [
        ok({"id": "R"}),
        ok({"files": [{"id": "IT"}]}),
        ok({"files": remote}),
        _media(_partial_manifest(1, 2)),
        ok(location="https://upload.example/1"), ok({"id": "c"}),
        ok(location="https://upload.example/2"), ok({"id": "d"}),
        ok(location="https://upload.example/3"), ok({"id": "m"}),  # the complete manifest
    ]  # fmt: skip
    drive, http = make(responses, cached(tmp_path))
    drive.upload_item(d, "b-12345678")
    assert not [m for m, _, _ in http.requests if m == "DELETE"]
    assert len(http.requests) == 10


def test_partial_of_another_conversion_is_taken_down_first(tmp_path):
    _, files = _book(tmp_path, 1)
    remote = [{"id": "m", "name": "manifest.json", "size": "10"},
              {"id": "p1", "name": "part-001.mp3", "size": "7"}]  # fmt: skip
    responses = [
        ok({"id": "R"}),
        ok({"files": [{"id": "IT"}]}),
        ok({"files": remote}),
        _media(_partial_manifest(1, 3, created="2026-11-01T00:00:00Z")),  # an older attempt
        ({"status": "204"}, ""),  # its manifest goes before any part is replaced
        ok(location="https://upload.example/1"), ok({"id": "p1"}),
        ok(location="https://upload.example/2"), ok({"id": "j1"}),
        ok({"id": "m2"}),
    ]  # fmt: skip
    drive, http = make(responses, cached(tmp_path))
    assert drive.upload_partial("b-12345678", files, _partial_manifest(1, 3))
    writes = [(m, u) for m, u, _ in http.requests if m not in ("GET",)]
    assert writes[0][0] == "DELETE" and "/files/m" in writes[0][1]
    assert _sent(http)[-1] == ("POST", "manifest.json")


def test_partial_never_replaces_a_finished_item(tmp_path):
    _, files = _book(tmp_path, 1)
    remote = [{"id": "m", "name": "manifest.json", "size": "10"},
              {"id": "p1", "name": "part-001.mp3", "size": "7"}]  # fmt: skip
    finished = _partial_manifest(3, 3, created="2026-11-01T00:00:00Z", status=None)
    responses = [ok({"id": "R"}), ok({"files": [{"id": "IT"}]}), ok({"files": remote}),
                 _media(finished)]  # fmt: skip
    drive, http = make(responses, cached(tmp_path))
    assert drive.upload_partial("b-12345678", files, _partial_manifest(1, 3)) is False
    assert all(m == "GET" for m, _, _ in http.requests)


def test_reconversion_with_changed_parts_still_deletes_the_manifest_first(tmp_path):
    d, _ = _book(tmp_path, 1)
    (d / "manifest.json").write_text(json.dumps(_partial_manifest(1, 1, status=None)), "utf-8")
    remote = [{"id": "m", "name": "manifest.json", "size": "10"},
              {"id": "p1", "name": "part-001.mp3", "size": "7"},
              {"id": "j1", "name": "part-001.json", "size": "3"}]  # fmt: skip
    old = _partial_manifest(1, 1, created=CREATED, status=None)
    old["converted"] = "2026-11-02T00:00:00Z"  # an earlier conversion of the same item
    responses = [
        ok({"id": "R"}), ok({"files": [{"id": "IT"}]}), ok({"files": remote}), _media(old),
        ({"status": "204"}, ""),
        ok(location="https://upload.example/1"), ok({"id": "p1"}),
        ok(location="https://upload.example/2"), ok({"id": "j1"}),
        ok(location="https://upload.example/3"), ok({"id": "m2"}),
    ]  # fmt: skip
    drive, http = make(responses, cached(tmp_path))
    drive.upload_item(d, "b-12345678")
    writes = [(m, u) for m, u, _ in http.requests if m != "GET"]
    assert writes[0][0] == "DELETE" and "/files/m" in writes[0][1]


def test_retract_partial_only_removes_a_converting_manifest(tmp_path):
    folder = [ok({"id": "R"}), ok({"files": [{"id": "IT"}]}),
              ok({"files": [{"id": "m", "name": "manifest.json", "size": "9"}]})]  # fmt: skip
    drive, http = make([*folder, _media(_partial_manifest(1, 3)), ({"status": "204"}, "")],
                       cached(tmp_path))  # fmt: skip
    assert drive.retract_partial("b-12345678") is True
    assert http.requests[-1][0] == "DELETE"
    drive, http = make([*folder, _media(_partial_manifest(3, 3, status=None))], cached(tmp_path))
    assert drive.retract_partial("b-12345678") is False
    assert all(m == "GET" for m, _, _ in http.requests)


def test_put_state_file_creates_once_then_updates_in_place(tmp_path):
    responses = [
        ok({"id": "R"}),
        ok({"files": []}),  # state/worker-status.json does not exist yet
        ok({"id": "WS"}),  # created
        ok({"id": "WS"}),  # second write: updated in place, no lookup
        ({"status": "404"}, json.dumps({"error": {"code": 404}})),  # deleted by someone
        ok({"id": "WS2"}),  # created again
    ]
    drive, http = make(responses, cached(tmp_path))
    drive.put_state_file("worker-status.json", b'{"state": "idle"}')
    first = http.requests[2]
    assert first[0] == "POST" and "uploadType=multipart" in first[1]
    assert b'"parents": ["S"]' in first[2] and b'"anagnostes": "1"' in first[2]
    assert "'S' in parents" in query(http.requests[1][1])["q"]
    drive.put_state_file("worker-status.json", b'{"state": "converting"}')
    assert http.requests[3][0] == "PATCH" and "/files/WS" in http.requests[3][1]
    assert http.requests[3][2] == b'{"state": "converting"}'
    drive.put_state_file("worker-status.json", b'{"state": "idle"}')
    assert http.requests[5][0] == "POST"
    assert len(http.requests) == 6


def test_md5_of_a_local_file_is_computed_once(tmp_path, monkeypatch):
    from anagnostes.drive import client

    p = tmp_path / "part-001.mp3"
    p.write_bytes(b"x" * 10)
    calls = []
    real = client._md5
    monkeypatch.setattr(client, "_md5", lambda path: calls.append(path) or real(path))
    drive, _ = make([])
    remote = client.DriveFile("a", p.name, 10, md5=real(p))
    assert drive._same(p, remote) and drive._same(p, remote)
    assert len(calls) == 1


def test_partial_without_a_manifest_never_disturbs_a_published_one(tmp_path):
    # Part 1 unfinished (parts finishing out of order): nothing to list, so whatever manifest
    # is published stays, and so do the files it names.
    _, files = _book(tmp_path, 1)
    remote = [{"id": "m", "name": "manifest.json", "size": "10"},
              {"id": "p1", "name": "part-001.mp3", "size": "7"}]  # fmt: skip
    responses = [ok({"id": "R"}), ok({"files": [{"id": "IT"}]}), ok({"files": remote})]
    drive, http = make(responses, cached(tmp_path))
    assert drive.upload_partial("b-12345678", files, None) is False
    assert all(m == "GET" for m, _, _ in http.requests) and len(http.requests) == 3


def test_md5_cache_is_bounded(tmp_path, monkeypatch):
    from anagnostes.drive import client

    monkeypatch.setattr(client, "MD5_CACHE_MAX", 8)
    drive, _ = make([])
    for i in range(30):
        p = tmp_path / f"f{i}.bin"
        p.write_bytes(bytes([i]))
        drive._md5_of(p)
    assert len(drive._md5s) <= 8


def test_list_state_files_by_prefix_and_read_one(tmp_path):
    listed = [
        {"id": "a", "name": "pronunciations-iphone-1.json", "size": "40"},
        {"id": "b", "name": "my pronunciations-x.json", "size": "2"},  # a word inside the name
        {"id": "c", "name": "pronunciations-dir", "mimeType": "application/vnd.google-apps.folder"},
    ]
    responses = [ok({"id": "R"}), ok({"files": listed}), ({"status": "200"}, b'{"version": 1}')]
    drive, http = make(responses, cached(tmp_path))
    files = drive.list_state_files("pronunciations-")
    assert [f.id for f in files] == ["a"]
    q = query(http.requests[1][1])["q"]
    assert "name contains 'pronunciations-'" in q and "'S' in parents" in q
    assert "trashed=false" in q
    assert drive.read_file("a") == b'{"version": 1}'
    assert "alt=media" in http.requests[2][1] and "/files/a" in http.requests[2][1]
