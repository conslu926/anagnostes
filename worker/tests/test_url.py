from __future__ import annotations

import ipaddress

import pytest

from anagnostes.extract import ExtractError, FetchError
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


def web(html: str | None, status: int = 200, ctype: str | None = "text/html; charset=utf-8"):
    """A trafilatura Response as fetch_response(decode=True) returns it."""
    from trafilatura.downloads import Response

    r = Response(html.encode("utf-8") if html is not None else b"", status, "https://example.com/a")
    r.store_headers({"Content-Type": ctype} if ctype else {})
    r.decode_data(True)
    return r


def serve_page(monkeypatch, resp):
    monkeypatch.setattr(url_mod.trafilatura, "fetch_response", lambda *a, **k: resp)


def test_success_sets_user_agent(monkeypatch, allow):
    seen = {}

    def fake_fetch(url, config=None, decode=False, **kw):
        seen["url"], seen["decode"] = url, decode
        seen["ua"] = config.get("DEFAULT", "USER_AGENTS")
        seen["timeout"] = config.get("DEFAULT", "DOWNLOAD_TIMEOUT")
        return web(PAGE)

    monkeypatch.setattr(url_mod.trafilatura, "fetch_response", fake_fetch)
    doc = extract_url("https://example.com/a")
    assert doc.source_type == "url"
    assert doc.title == "T"
    assert seen["ua"].startswith("Anagnostes/0.1") and seen["decode"] is True
    assert seen["timeout"] == "30"
    assert any(isinstance(b, Paragraph) for b in doc.chapters[0].blocks)


def test_fetch_error_is_an_extract_error():
    assert issubclass(FetchError, ExtractError)


@pytest.mark.parametrize(
    "resp",
    [
        None,  # DNS failure, refused connection, timeout (trafilatura returns None)
        web(PAGE, status=500),
        web(PAGE, status=503),
        web(PAGE, status=429),
        web("", status=200),  # empty answer
    ],
)
def test_temporary_download_failure_is_fetch_error(monkeypatch, allow, resp):
    serve_page(monkeypatch, resp)
    with pytest.raises(FetchError, match="Could not download https://example.com/a"):
        extract_url("https://example.com/a")


@pytest.mark.parametrize("exc", [TimeoutError("timed out"), ConnectionResetError("reset")])
def test_connection_exception_is_fetch_error(monkeypatch, allow, exc):
    def boom(*a, **k):
        raise exc

    monkeypatch.setattr(url_mod.trafilatura, "fetch_response", boom)
    with pytest.raises(FetchError):
        extract_url("https://example.com/a")


def _is_permanent(exc: ExtractError) -> bool:
    return not isinstance(exc, FetchError)


@pytest.mark.parametrize(
    ("resp", "message"),
    [
        (web(PAGE, status=404), "does not exist"),
        (web(PAGE, status=410), "does not exist"),
        (web(PAGE, status=403), "HTTP 403"),
        (web("%PDF-1.4", ctype="application/pdf"), "not a web page"),
        (web("<html><body><p>Too short.</p></body></html>"), "No article text"),
    ],
)
def test_permanent_failure_is_plain_extract_error(monkeypatch, allow, resp, message):
    serve_page(monkeypatch, resp)
    with pytest.raises(ExtractError, match=message) as info:
        extract_url("https://example.com/a")
    assert _is_permanent(info.value)


def test_robots_disallow(monkeypatch):
    monkeypatch.setattr(url_mod, "_robots_allows", lambda u: False)
    called = []
    monkeypatch.setattr(url_mod.trafilatura, "fetch_response", lambda *a, **k: called.append(1))
    with pytest.raises(ExtractError, match="robots.txt disallows") as info:
        extract_url("https://example.com/a")
    assert not called and _is_permanent(info.value)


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


# ---- cover ----------------------------------------------------------------------------------------
PUBLIC_IP = "93.184.216.34"


def _png(size=(400, 600)) -> bytes:
    import io

    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", size, (200, 40, 40)).save(buf, "PNG")
    return buf.getvalue()


class ImgResp:
    def __init__(self, body: bytes, status: int = 200, length: str | None = None):
        self.body, self.status, self.pos = body, status, 0
        self.headers = {"Content-Length": length} if length else {}

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self, n=-1):
        end = len(self.body) if n < 0 else self.pos + n
        chunk, self.pos = self.body[self.pos : end], min(end, len(self.body))
        return chunk


def _page_with(meta: str) -> str:
    return PAGE.replace("<title>T</title>", f"<title>T</title>{meta}")


@pytest.fixture
def dns(monkeypatch):
    """Fake resolver: host -> list of addresses (default: one public address). No network."""
    table: dict[str, list[str]] = {}

    def fake_getaddrinfo(host, port, *a, **k):
        try:
            addrs = table.get(host, [str(ipaddress.ip_address(host))])  # literals map to themselves
        except ValueError:
            addrs = table.get(host, [PUBLIC_IP])
        if not addrs:
            raise OSError("no such host")
        return [(2, 1, 6, "", (a, port)) for a in addrs]

    monkeypatch.setattr(url_mod.socket, "getaddrinfo", fake_getaddrinfo)
    return table


def _serve(monkeypatch, meta: str, resp):
    """Page with `meta` in its head; image requests get `resp` (or raise it). Returns the log."""
    seen: list = []

    def fake_open(req, timeout=None):
        seen.append((req.full_url, req.get_header("User-agent"), timeout))
        if isinstance(resp, Exception):
            raise resp
        return resp

    serve_page(monkeypatch, web(_page_with(meta)))
    monkeypatch.setattr(url_mod, "_open", fake_open)
    return seen


def test_cover_downloaded_from_relative_og_image(monkeypatch, allow, dns):
    img = _png()
    seen = _serve(monkeypatch, '<meta property="og:image" content="/img/cover.png">', ImgResp(img))
    doc = extract_url("https://example.com/posts/a")
    assert doc.cover == img
    url, ua, timeout = seen[0]
    assert url == "https://example.com/img/cover.png"
    assert ua.startswith("Anagnostes/") and timeout == url_mod.DOWNLOAD_TIMEOUT


def test_cover_from_twitter_image(monkeypatch, allow, dns):
    img = _png()
    seen = _serve(monkeypatch, '<meta name="twitter:image" content="pic.png">', ImgResp(img))
    assert extract_url("https://example.com/posts/a").cover == img
    assert [s[0] for s in seen] == ["https://example.com/posts/pic.png"]


def test_cover_read_in_chunks(monkeypatch, allow, dns):
    img = _png((900, 900)) + b"\0" * (300 * 1024)  # several chunks
    _serve(monkeypatch, '<meta property="og:image" content="/c.png">', ImgResp(img))
    assert extract_url("https://example.com/a").cover == img


@pytest.mark.parametrize(
    "resp",
    [
        ImgResp(b"x" * (5 * 1024 * 1024 + 10)),  # over the cap while reading
        ImgResp(b"tiny", length=str(6 * 1024 * 1024)),  # declared over the cap
        ImgResp(b"", status=404),
        OSError("timed out"),
    ],
)
def test_cover_failure_is_never_an_error(monkeypatch, allow, dns, resp):
    _serve(monkeypatch, '<meta property="og:image" content="https://cdn.example.com/c.jpg">', resp)
    doc = extract_url("https://example.com/a")
    assert doc.cover is None and doc.title == "T"


def test_cover_download_deadline(monkeypatch, allow, dns):
    clock = [1000.0]

    class Slow(ImgResp):
        def read(self, n=-1):
            clock[0] += 11  # each chunk "takes" 11 s
            return super().read(n)

    monkeypatch.setattr(url_mod.time, "monotonic", lambda: clock[0])
    _serve(monkeypatch, '<meta property="og:image" content="/c.png">', Slow(b"y" * (300 * 1024)))
    assert extract_url("https://example.com/a").cover is None


def test_no_og_image_means_no_download(monkeypatch, allow, dns):
    serve_page(monkeypatch, web(PAGE))

    def boom(*a, **k):
        raise AssertionError("nothing to download")

    monkeypatch.setattr(url_mod, "_open", boom)
    assert extract_url("https://example.com/a").cover is None


def test_cover_respects_robots(monkeypatch, dns):
    monkeypatch.setattr(url_mod, "_robots_allows", lambda u: "/img/" not in u)
    seen = _serve(monkeypatch, '<meta property="og:image" content="/img/c.png">', ImgResp(_png()))
    assert extract_url("https://example.com/a").cover is None
    assert seen == []


@pytest.mark.parametrize(
    ("image_url", "addrs"),
    [
        ("http://localhost/c.png", ["127.0.0.1"]),
        ("http://intranet.example/c.png", ["10.0.0.5"]),
        ("http://router.example/c.png", ["192.168.1.1"]),
        ("http://meta.example/c.png", ["169.254.169.254"]),  # cloud metadata, link-local
        ("http://v6.example/c.png", ["::1"]),
        ("http://mapped.example/c.png", ["::ffff:127.0.0.1"]),
        ("http://mixed.example/c.png", [PUBLIC_IP, "10.1.2.3"]),  # every address must be global
        ("http://gone.example/c.png", []),  # does not resolve
        ("http://127.0.0.1:8080/c.png", ["127.0.0.1"]),
        ("ftp://files.example.com/c.png", [PUBLIC_IP]),
    ],
)
def test_cover_refuses_non_public_hosts(monkeypatch, dns, image_url, addrs):
    host = url_mod.urlsplit(image_url).hostname
    dns[host] = addrs
    robots: list[str] = []
    monkeypatch.setattr(url_mod, "_robots_allows", lambda u: robots.append(u) or True)
    seen = _serve(monkeypatch, f'<meta property="og:image" content="{image_url}">', ImgResp(_png()))
    assert extract_url("https://example.com/a").cover is None
    assert seen == []  # never connected
    assert robots == ["https://example.com/a"]  # only the page's robots.txt, not the image's


@pytest.mark.parametrize(
    ("target", "ok"),
    [
        ("https://cdn.example.com/c.png", True),
        ("http://127.0.0.1/c.png", False),
        ("http://internal.example/c.png", False),
        ("ftp://cdn.example.com/c.png", False),
        ("file:///etc/passwd", False),
    ],
)
def test_redirects_are_rechecked_on_every_hop(dns, target, ok):
    import urllib.error
    import urllib.request

    dns["internal.example"] = ["172.16.0.9"]
    handler = url_mod._PublicRedirects()
    req = urllib.request.Request("https://example.com/c.png")
    if ok:
        new = handler.redirect_request(req, None, 302, "Found", {}, target)
        assert new.full_url == target
    else:
        with pytest.raises(urllib.error.URLError):
            handler.redirect_request(req, None, 302, "Found", {}, target)


def test_opener_uses_the_checking_redirect_handler(monkeypatch):
    import urllib.request

    built = []

    class FakeOpener:
        def open(self, req, timeout=None):
            return ("opened", req.full_url, timeout)

    def fake_build(*handlers):
        built.extend(handlers)
        return FakeOpener()

    monkeypatch.setattr(url_mod.urllib.request, "build_opener", fake_build)
    req = urllib.request.Request("https://example.com/c.png")
    assert url_mod._open(req, 7) == ("opened", "https://example.com/c.png", 7)
    assert built == [url_mod._PublicRedirects]
