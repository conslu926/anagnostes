"""Fetch a web page politely and extract its article body."""

from __future__ import annotations

import http.client
import ipaddress
import logging
import socket
import time
import urllib.error
import urllib.request
from urllib.parse import urljoin, urlsplit, urlunsplit
from urllib.robotparser import RobotFileParser

import trafilatura
from trafilatura.settings import use_config

from anagnostes.extract import ExtractError, FetchError
from anagnostes.extract.html import (
    MAX_COVER_BYTES,
    _parse,
    decode_data_uri,
    html_to_document,
    meta_image,
)
from anagnostes.models import Document

log = logging.getLogger(__name__)

USER_AGENT = "Anagnostes/0.1 (personal text-to-speech reader)"
DOWNLOAD_TIMEOUT = 30
_ROBOTS_TIMEOUT = 10


def _robots_allows(url: str) -> bool:
    """False only when robots.txt was fetched and forbids this URL for our user agent."""
    parts = urlsplit(url)
    robots_url = urlunsplit((parts.scheme, parts.netloc, "/robots.txt", "", ""))
    try:
        req = urllib.request.Request(robots_url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=_ROBOTS_TIMEOUT) as resp:
            if resp.status != 200:
                return True
            body = resp.read(512 * 1024).decode("utf-8", errors="replace")
    except (OSError, ValueError, http.client.HTTPException) as e:
        # Unreachable or missing robots.txt: proceed.
        log.info("robots.txt not available for %s (%s); proceeding", parts.netloc, e)
        return True
    parser = RobotFileParser()
    parser.parse(body.splitlines())
    return parser.can_fetch(USER_AGENT, url)


_PERMANENT_STATUS = {404, 410}
_HTML_TYPES = ("text/html", "application/xhtml+xml", "application/xml", "text/xml", "text/plain")


def _fetch_page(url: str) -> str:
    """The page's HTML. FetchError for problems that may go away (no connection, timeout,
    HTTP 429/5xx, empty answer); plain ExtractError for ones that will not (404/410 and other
    4xx, not an HTML page)."""
    cfg = use_config()
    cfg.set("DEFAULT", "USER_AGENTS", USER_AGENT)
    cfg.set("DEFAULT", "DOWNLOAD_TIMEOUT", str(DOWNLOAD_TIMEOUT))
    try:
        resp = trafilatura.fetch_response(url, decode=True, config=cfg)
    except (OSError, http.client.HTTPException) as e:
        raise FetchError(f"Could not download {url} ({e})") from e
    if resp is None:  # DNS failure, refused connection, timeout, retries exhausted
        raise FetchError(f"Could not download {url}")
    status = int(getattr(resp, "status", 0) or 0)
    if status == 429 or status >= 500:
        raise FetchError(f"Could not download {url} (HTTP {status}; will retry later)")
    if status in _PERMANENT_STATUS:
        raise ExtractError(f"The page {url} does not exist (HTTP {status})")
    if status != 200:
        raise ExtractError(f"Could not download {url} (HTTP {status})")
    ctype = ((resp.headers or {}).get("content-type") or "").split(";")[0].strip().lower()
    if ctype and ctype not in _HTML_TYPES:
        raise ExtractError(f"{url} is not a web page ({ctype})")
    if not resp.html:
        raise FetchError(f"Could not download {url} (empty response)")
    return resp.html


def extract_url(url: str, title_hint: str | None = None) -> Document:
    url = url.strip()
    parts = urlsplit(url)
    if parts.scheme.lower() not in ("http", "https") or not parts.netloc:
        raise ExtractError("Only http and https URLs are supported")
    if not _robots_allows(url):
        raise ExtractError("The site's robots.txt disallows fetching this page")
    html = _fetch_page(url)
    doc = html_to_document(html, url=url, title_hint=title_hint, source_type="url")
    doc.cover = _page_cover(html, url)
    return doc


# ---- cover ---------------------------------------------------------------------------------------
COVER_DEADLINE = 30.0  # seconds for the whole image download, on top of the per-read timeout
_CHUNK = 64 * 1024


def _cover_url(html: str, page_url: str) -> str | None:
    try:
        meta = trafilatura.extract_metadata(html, default_url=page_url)
        image = (getattr(meta, "image", None) or "").strip() if meta is not None else ""
    except Exception as e:  # noqa: BLE001 - metadata is best effort
        log.info("trafilatura metadata failed: %s", e)
        image = ""
    if not image:
        image = meta_image(_parse(html)) or ""
    return urljoin(page_url, image) if image else None


def _is_public_ip(addr: str) -> bool:
    try:
        ip = ipaddress.ip_address(addr.split("%", 1)[0])  # drop an IPv6 scope id
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_global


def _url_is_public(url: str) -> bool:
    """http(s) URL whose host resolves only to global addresses: page metadata must not make
    the worker reach localhost, the LAN or link-local services (SSRF)."""
    parts = urlsplit(url)
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https") or not parts.hostname:
        return False
    try:
        port = parts.port or (443 if scheme == "https" else 80)
        infos = socket.getaddrinfo(parts.hostname, port, proto=socket.IPPROTO_TCP)
    except (OSError, ValueError, UnicodeError):
        return False
    addrs = [info[4][0] for info in infos]
    return bool(addrs) and all(_is_public_ip(str(a)) for a in addrs)


class _PublicRedirects(urllib.request.HTTPRedirectHandler):
    """Follow a redirect only to another public http(s) URL (re-checked on every hop)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not _url_is_public(newurl):
            raise urllib.error.URLError(f"refused redirect to {newurl}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _open(req: urllib.request.Request, timeout: float):  # returns an http response
    return urllib.request.build_opener(_PublicRedirects).open(req, timeout=timeout)


def _download_image(img_url: str) -> bytes | None:
    """Same polite fetch as the page (robots.txt, user agent, timeout), public hosts only,
    capped at 5 MB and COVER_DEADLINE seconds in total."""
    if not _url_is_public(img_url):
        log.info("cover image %s is not on a public http(s) host; skipped", img_url)
        return None
    if not _robots_allows(img_url):
        log.info("robots.txt disallows the cover image %s", img_url)
        return None
    deadline = time.monotonic() + COVER_DEADLINE
    req = urllib.request.Request(img_url, headers={"User-Agent": USER_AGENT})
    chunks: list[bytes] = []
    total = 0
    with _open(req, DOWNLOAD_TIMEOUT) as resp:
        if getattr(resp, "status", 200) != 200:
            return None
        length = resp.headers.get("Content-Length") if getattr(resp, "headers", None) else None
        if length and length.isdigit() and int(length) > MAX_COVER_BYTES:
            log.info("cover image too large (%s bytes)", length)
            return None
        while chunk := resp.read(_CHUNK):
            total += len(chunk)
            if total > MAX_COVER_BYTES:
                log.info("cover image over %d bytes; skipped", MAX_COVER_BYTES)
                return None
            if time.monotonic() > deadline:
                log.info("cover image download took over %.0f s; skipped", COVER_DEADLINE)
                return None
            chunks.append(chunk)
    return b"".join(chunks) or None


def _page_cover(html: str, page_url: str) -> bytes | None:
    """og:image / twitter:image of the page, downloaded; None on any problem."""
    try:
        img_url = _cover_url(html, page_url)
        if not img_url:
            return None
        if img_url.lower().startswith("data:"):
            return decode_data_uri(img_url)
        return _download_image(img_url)
    except Exception as e:  # noqa: BLE001 - a missing cover is never an error
        log.info("no cover for %s: %s", page_url, e)
        return None
