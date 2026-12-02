from __future__ import annotations

import pytest

from anagnostes.extract import ExtractError
from anagnostes.extract import url as url_mod
from anagnostes.extract.url import extract_url
from anagnostes.models import Paragraph

PAGE = (
    "<html lang='en'><head><title>T</title></head><body><article><h1>T</h1><p>"
    + " ".join(f"Sentence {i} of the fetched article is here." for i in range(12))
    + "</p><h2>Next</h2><p>"
    + " ".join(f"More {i} text about the topic at hand." for i in range(12))
    + "</p></article></body></html>"
)


@pytest.fixture
def allow(monkeypatch):
    monkeypatch.setattr(url_mod, "_robots_allows", lambda u: True)


@pytest.mark.parametrize("bad", ["ftp://example.com/x", "file:///etc/passwd", "javascript:1", "x"])
def test_rejects_non_http(bad):
    with pytest.raises(ExtractError, match="http"):
        extract_url(bad)


def test_success_sets_user_agent(monkeypatch, allow):
    seen = {}

    def fake_fetch(url, config=None, **kw):
        seen["url"] = url
        seen["ua"] = config.get("DEFAULT", "USER_AGENTS")
        seen["timeout"] = config.get("DEFAULT", "DOWNLOAD_TIMEOUT")
        return PAGE

    monkeypatch.setattr(url_mod.trafilatura, "fetch_url", fake_fetch)
    doc = extract_url("https://example.com/a")
    assert doc.source_type == "url"
    assert doc.title == "T"
    assert seen["ua"].startswith("Anagnostes/0.1")
    assert seen["timeout"] == "30"
    assert any(isinstance(b, Paragraph) for b in doc.chapters[0].blocks)


def test_download_failure(monkeypatch, allow):
    monkeypatch.setattr(url_mod.trafilatura, "fetch_url", lambda *a, **k: None)
    with pytest.raises(ExtractError, match="Could not download https://example.com/a"):
        extract_url("https://example.com/a")


def test_robots_disallow(monkeypatch):
    monkeypatch.setattr(url_mod, "_robots_allows", lambda u: False)
    called = []
    monkeypatch.setattr(url_mod.trafilatura, "fetch_url", lambda *a, **k: called.append(1))
    with pytest.raises(ExtractError, match="robots.txt disallows"):
        extract_url("https://example.com/a")
    assert not called


def test_robots_parsing(monkeypatch):
    class Resp:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self, n=-1):
            return b"User-agent: *\nDisallow: /private\n"

    monkeypatch.setattr(url_mod.urllib.request, "urlopen", lambda *a, **k: Resp())
    assert url_mod._robots_allows("https://example.com/public")
    assert not url_mod._robots_allows("https://example.com/private/x")


def test_robots_unreachable_proceeds(monkeypatch):
    def boom(*a, **k):
        raise OSError("no network")

    monkeypatch.setattr(url_mod.urllib.request, "urlopen", boom)
    assert url_mod._robots_allows("https://example.com/a")


@pytest.mark.network
def test_live_page():
    doc = extract_url("https://en.wikipedia.org/wiki/Hippocampus")
    text = " ".join(b.text for c in doc.chapters for b in c.blocks if isinstance(b, Paragraph))
    assert "hippocampus" in text.lower()
    assert len(text) > 2000
