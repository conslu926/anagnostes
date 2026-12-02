"""Fetch a web page politely and extract its article body."""

from __future__ import annotations

import http.client
import logging
import urllib.request
from urllib.parse import urlsplit, urlunsplit
from urllib.robotparser import RobotFileParser

import trafilatura
from trafilatura.settings import use_config

from anagnostes.extract import ExtractError
from anagnostes.extract.html import html_to_document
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


def extract_url(url: str, title_hint: str | None = None) -> Document:
    url = url.strip()
    parts = urlsplit(url)
    if parts.scheme.lower() not in ("http", "https") or not parts.netloc:
        raise ExtractError("Only http and https URLs are supported")
    if not _robots_allows(url):
        raise ExtractError("The site's robots.txt disallows fetching this page")
    cfg = use_config()
    cfg.set("DEFAULT", "USER_AGENTS", USER_AGENT)
    cfg.set("DEFAULT", "DOWNLOAD_TIMEOUT", str(DOWNLOAD_TIMEOUT))
    html = trafilatura.fetch_url(url, config=cfg)
    if not html:
        raise ExtractError(f"Could not download {url}")
    return html_to_document(html, url=url, title_hint=title_hint, source_type="url")
