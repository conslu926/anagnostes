"""Static server for the web app and the local test Library (run by serve-testlib.ps1).

Only /app/ and /testdata/library/ are served; every other path of the repo (secrets/, voices/,
config.local.toml, logs/ ...) answers 404, because -Lan exposes this server to the whole network.
Single byte ranges are supported: iOS Safari will not play an MP3 from a server without them.
"""

from __future__ import annotations

import argparse
import os
import posixpath
import re
import sys
from functools import partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import ClassVar
from urllib.parse import unquote, urlsplit

REPO = Path(__file__).resolve().parents[1]
ALLOWED = ("/app/", "/testdata/library/")
_RANGE_RE = re.compile(r"bytes=(\d*)-(\d*)$")


def allowed_path(raw_path: str) -> bool:
    """True when the request path, once decoded and normalized, lies under an allowed prefix."""
    path = unquote(urlsplit(raw_path).path).replace("\\", "/")
    if "\0" in path:
        return False
    norm = posixpath.normpath(path)
    if path.endswith("/"):
        norm += "/"
    # "/app" (no slash) is allowed so the base handler can redirect it to "/app/".
    return any(norm == p.rstrip("/") or norm.startswith(p) for p in ALLOWED)


class Handler(SimpleHTTPRequestHandler):
    extensions_map: ClassVar[dict[str, str]] = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".json": "application/json",
        ".webmanifest": "application/manifest+json",
        ".mp3": "audio/mpeg",
        ".svg": "image/svg+xml",
        ".css": "text/css",
        ".html": "text/html",
        ".png": "image/png",
    }

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def send_head(self):  # type: ignore[no-untyped-def]
        if not allowed_path(self.path):
            self.send_error(HTTPStatus.NOT_FOUND, "Not found")
            return None
        range_header = self.headers.get("Range")
        path = self.translate_path(self.path)
        if range_header is None or not os.path.isfile(path):
            return super().send_head()
        return self._send_range(path, range_header)

    def _send_range(self, path: str, range_header: str):  # type: ignore[no-untyped-def]
        size = os.path.getsize(path)
        m = _RANGE_RE.match(range_header.strip())
        if m is None or (m.group(1) == "" and m.group(2) == ""):
            return super().send_head()  # multi-range or malformed: send the whole file
        if m.group(1) == "":  # suffix range: the last N bytes
            start, end = max(0, size - int(m.group(2))), size - 1
        else:
            start = int(m.group(1))
            end = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
        if start >= size or start > end:
            self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
            self.send_header("Content-Range", f"bytes */{size}")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return None
        f = open(path, "rb")  # noqa: SIM115 - the base class's copyfile closes it
        f.seek(start)
        self.send_response(HTTPStatus.PARTIAL_CONTENT)
        self.send_header("Content-Type", self.guess_type(path))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        self._range_left = end - start + 1
        return f

    def copyfile(self, source, outputfile) -> None:  # type: ignore[no-untyped-def]
        left = getattr(self, "_range_left", None)
        if left is None:
            super().copyfile(source, outputfile)
            return
        self._range_left = None
        while left > 0:
            chunk = source.read(min(64 * 1024, left))
            if not chunk:
                break
            outputfile.write(chunk)
            left -= len(chunk)

    def do_GET(self) -> None:
        self._range_left = None
        f = self.send_head()
        if f:
            try:
                self.copyfile(f, self.wfile)
            finally:
                f.close()

    def send_response(self, code: int, message: str | None = None) -> None:
        super().send_response(code, message)
        if code == HTTPStatus.OK:
            self.send_header("Accept-Ranges", "bytes")


class Server(ThreadingHTTPServer):
    # On Windows SO_REUSEADDR lets a second server bind a port that is already in use, and
    # requests then go to whichever one Windows picks. Fail loudly instead.
    allow_reuse_address = os.name != "nt"


def main() -> int:
    ap = argparse.ArgumentParser(description="Serve app/ and testdata/library/ only.")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--bind", default="127.0.0.1")
    args = ap.parse_args()
    handler = partial(Handler, directory=str(REPO))
    try:
        httpd = Server((args.bind, args.port), handler)
    except OSError as e:
        print(f"error: cannot listen on {args.bind}:{args.port} ({e}); try -Port", file=sys.stderr)
        return 1
    with httpd:
        print(f"Serving {', '.join(ALLOWED)} from {REPO} on {args.bind}:{args.port}", flush=True)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
