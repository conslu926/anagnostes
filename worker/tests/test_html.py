from __future__ import annotations

from pathlib import Path

import pytest

from anagnostes.extract import ExtractError
from anagnostes.extract.html import extract_html, html_to_document
from anagnostes.models import Footnote, Heading, Paragraph


def _p(seed: str, n: int = 6) -> str:
    return " ".join(f"{seed} sentence number {i} says something worth reading." for i in range(n))


def _all(doc):
    return [b for c in doc.chapters for b in c.blocks]


BLOG = f"""<!doctype html><html lang="en-US"><head><title>My Blog | Home</title>
<meta name="author" content="Jane Doe"></head><body>
<nav><ul><li><a href="/">Home</a></li><li><a href="/about">About</a></li><li><a href="/x">Contact</a></li></ul></nav>
<header><div class="logo">My Blog</div></header>
<div class="sidebar"><div class="ad">BUY NOW cheap pills sponsored</div></div>
<article><h1>On Memory</h1>
<p>{_p("Intro")}</p>
<h2>First section</h2><p>{_p("Alpha")}</p>
<ul><li>A first list item worth reading aloud</li><li>A second list item worth reading aloud</li></ul>
<blockquote><p>{_p("Quote", 3)}</p></blockquote>
<h2>Second section</h2><p>{_p("Beta")}</p>
</article>
<footer>Copyright 2020 all rights reserved subscribe to our newsletter</footer></body></html>"""


def test_blog_article():
    doc = html_to_document(BLOG, url="https://example.com/post", title_hint="hint")
    assert doc.title == "On Memory"
    assert doc.author == "Jane Doe"
    assert doc.language == "en"
    assert doc.source_type == "html"
    assert len(doc.chapters) == 1
    blocks = doc.chapters[0].blocks
    heads = [b for b in blocks if isinstance(b, Heading)]
    assert [h.title for h in heads] == ["First section", "Second section"]
    assert all(h.level == 0 for h in heads)
    text = " ".join(b.text for b in blocks if isinstance(b, Paragraph))
    assert "Intro sentence number 0" in text
    assert "first list item" in text and "Quote sentence number 1" in text
    for junk in ("BUY NOW", "newsletter", "Contact"):
        assert junk not in text


def test_title_heading_not_duplicated():
    doc = html_to_document(BLOG, url=None, title_hint=None)
    assert not any(isinstance(b, Heading) and b.title == "On Memory" for b in _all(doc))


def test_wikipedia_like_references():
    html = f"""<html lang="en"><head><title>Hippocampus - Wikipedia</title></head><body>
<div id="content"><h1>Hippocampus</h1>
<p>{_p("The hippocampus")}<sup class="reference"><a href="#cite_note-1">[1]</a></sup> more text
{_p("Second")}<sup class="reference"><a href="#cite_note-2">[2]</a></sup></p>
<h2>Function</h2><p>{_p("Function")}</p>
<ol class="references">
<li id="cite_note-1"><a href="#cite_ref-1">^</a> Smith J (2001). A study of memory.</li>
<li id="cite_note-2"><a href="#cite_ref-2">^</a> Jones K (2005). Another study.</li>
</ol></div></body></html>"""
    doc = html_to_document(html, url=None, title_hint=None)
    blocks = _all(doc)
    body = " ".join(b.text for b in blocks if isinstance(b, Paragraph))
    assert "[1]" not in body and "[2]" not in body
    notes = [b.text for b in blocks if isinstance(b, Footnote)]
    assert notes == ["1. Smith J (2001). A study of memory.", "2. Jones K (2005). Another study."]
    assert isinstance(blocks[-1], Footnote)
    assert not any("Smith J" in b.text for b in blocks if isinstance(b, Paragraph))


def test_doc_noteref_footnotes():
    html = f"""<html><head><title>Essay</title></head><body><article><h1>Essay</h1>
<p>{_p("Body")}<a role="doc-noteref" href="#fn1">1</a> and more words follow here.</p>
<p>{_p("Other")}</p>
<aside role="doc-footnote" id="fn1"><p>1. See Augustine, Confessions X. <a href="#r1">↩</a></p></aside>
</article></body></html>"""
    doc = html_to_document(html, url=None, title_hint=None)
    blocks = _all(doc)
    body = " ".join(b.text for b in blocks if isinstance(b, Paragraph))
    assert "Confessions" not in body
    assert "words follow" in body
    notes = [b.text for b in blocks if isinstance(b, Footnote)]
    assert notes == ["1. See Augustine, Confessions X."]


def test_sup_exponent_kept():
    html = f"""<html><head><title>Maths</title></head><body><article><h1>Maths</h1>
<p>{_p("Area")} We write 10<sup>2</sup> for a hundred and the 5<sup>th</sup> case.</p>
</article></body></html>"""
    body = " ".join(
        b.text
        for b in _all(html_to_document(html, url=None, title_hint=None))
        if isinstance(b, Paragraph)
    )
    assert "10\u00b2" in body


def test_no_body_raises():
    html = (
        "<html><head><title>x</title></head><body><script>var a=1;</script><p>Hi</p></body></html>"
    )
    with pytest.raises(ExtractError, match="No article text found"):
        html_to_document(html, url=None, title_hint=None)


def test_french_page():
    html = f"""<html lang="fr"><head><title>Le Cerveau</title></head><body><article>
<h1>Le Cerveau</h1><p>{_p("Texte")}</p><h2>Partie</h2><p>{_p("Suite")}</p></article></body></html>"""
    doc = html_to_document(html, url=None, title_hint=None)
    assert doc.language == "fr"
    assert doc.title == "Le Cerveau"


def test_title_hint_and_untitled():
    body = f"<p>{_p('Plain')}</p><p>{_p('More')}</p>"
    doc = html_to_document(f"<html><body>{body}</body></html>", url=None, title_hint="From file")
    assert doc.title == "From file"
    doc2 = html_to_document(f"<html><body>{body}</body></html>", url=None, title_hint=None)
    assert doc2.title == "Untitled article"


def test_long_page_splits_into_chapters():
    secs = "".join(f"<h2>Part {i}</h2><p>{_p(f'Sec{i}', 200)}</p>" for i in range(1, 4))
    html = f"<html><head><title>Big</title></head><body><article><h1>Big</h1>{secs}</article></body></html>"
    doc = html_to_document(html, url=None, title_hint=None)
    assert [c.title for c in doc.chapters] == ["Part 1", "Part 2", "Part 3"]
    for c in doc.chapters:
        assert isinstance(c.blocks[0], Heading)


def test_short_page_stays_one_chapter():
    html = f"""<html><head><title>S</title></head><body><article><h1>S</h1>
<h2>A</h2><p>{_p("a")}</p><h2>B</h2><p>{_p("b")}</p></article></body></html>"""
    assert len(html_to_document(html, url=None, title_hint=None).chapters) == 1


@pytest.mark.parametrize(
    ("raw", "meta"),
    [
        ("utf-8", '<meta charset="utf-8">'),
        ("cp1252", '<meta charset="windows-1252">'),
        ("latin-1", '<meta http-equiv="Content-Type" content="text/html; charset=ISO-8859-1">'),
    ],
)
def test_charset_handling(tmp_path: Path, raw: str, meta: str):
    html = f"""<html><head>{meta}<title>Café</title></head><body><article>
<h1>Café</h1><p>{_p("Le café été")}</p><h2>Suite</h2><p>{_p("fin")}</p>
</article></body></html>"""
    f = tmp_path / "page.html"
    f.write_bytes(html.encode(raw))
    doc = extract_html(f)
    assert "café été" in " ".join(b.text for b in _all(doc) if isinstance(b, Paragraph))


def test_utf8_bom_and_fallback(tmp_path: Path):
    f = tmp_path / "a.html"
    f.write_bytes(b"\xef\xbb\xbf" + f"<html><body><p>{_p('Olé')}</p></body></html>".encode())
    assert "Olé" in _all(extract_html(f))[0].text
    g = tmp_path / "b.html"  # no declaration, invalid utf-8: cp1252
    g.write_bytes(f"<html><body><p>{_p('café')}</p></body></html>".encode("cp1252"))
    assert "café" in _all(extract_html(g))[0].text


def test_extract_html_uses_hint_when_untitled(tmp_path: Path):
    f = tmp_path / "saved-page.html"
    f.write_text(f"<html><body><p>{_p('x')}</p><p>{_p('y')}</p></body></html>", encoding="utf-8")
    assert extract_html(f, title_hint="My Hint").title == "My Hint"


def test_wikipedia_mw_heading_markup_keeps_headings():
    def sec(i: int) -> str:
        return (
            f'<div class="mw-heading mw-heading2"><h2 id="S{i}">Section {i}</h2>'
            '<span class="mw-editsection"><span class="mw-editsection-bracket">[</span>'
            f'<a href="/w/index.php?title=X&amp;action=edit&amp;section={i}">edit</a>'
            '<span class="mw-editsection-bracket">]</span></span></div>'
            f"<p>{_p(f'Sec{i}')}</p><p>{_p(f'More{i}')}</p>"
        )

    html = (
        '<html lang="en"><head><title>A - Wikipedia</title></head><body>'
        '<nav id="toc"><ul><li><a href="#S1">1 Section 1</a></li></ul></nav>'
        '<div id="content" class="mw-body"><h1 id="firstHeading">A</h1><div id="bodyContent">'
        f'<div id="mw-content-text"><div class="mw-parser-output"><p>{_p("Lead")}</p>'
        + "".join(sec(i) for i in range(1, 6))
        + '</div></div></div></div><footer><ul><li><a href="/a">About</a></li></ul></footer>'
        "</body></html>"
    )
    doc = html_to_document(html, url="https://en.wikipedia.org/wiki/A", title_hint=None)
    heads = [b.title for b in _all(doc) if isinstance(b, Heading)]
    assert heads == [f"Section {i}" for i in range(1, 6)]


def test_br_br_essay_becomes_paragraphs():
    paras = "<br /><br />".join(_p(f"Para{i}", 4) for i in range(8))
    html = f"<html><head><title>Essay</title></head><body><font>{paras}</font></body></html>"
    doc = html_to_document(html, url=None, title_hint=None)
    ps = [b for b in _all(doc) if isinstance(b, Paragraph)]
    assert len(ps) >= 8
    assert all(len(p.text) < 1000 for p in ps)


def test_long_paragraph_is_split():
    html = f"<html><body><article><p>{_p('Huge', 300)}</p></article></body></html>"
    ps = [
        b
        for b in _all(html_to_document(html, url=None, title_hint="t"))
        if isinstance(b, Paragraph)
    ]
    assert len(ps) > 1 and all(len(p.text) <= 5000 for p in ps)


@pytest.mark.parametrize(
    "author",
    ["Authority control databases", "Wikipedia contributors", "1234", "a b c d e f g h"],
)
def test_bad_author_rejected(author: str):
    from anagnostes.extract.html import _clean_author

    assert _clean_author(author, None) is None
    assert _clean_author("Jane Doe", None) == "Jane Doe"
    assert _clean_author("Jane Doe", "https://en.wikipedia.org/wiki/X") is None


def test_binary_garbage_rejected():
    html = f"<html><body><p>{'#@!%^&*()1234567890 ' * 100}</p></body></html>"
    with pytest.raises(ExtractError, match="does not look like a text page"):
        html_to_document(html, url=None, title_hint="x")


def test_oversized_html_rejected(tmp_path: Path):
    with pytest.raises(ExtractError, match="too large"):
        html_to_document("x" * (10 * 1024 * 1024 + 1), url=None, title_hint=None)
    f = tmp_path / "big.html"
    f.write_bytes(b"x" * (10 * 1024 * 1024 + 1))
    with pytest.raises(ExtractError, match="too large"):
        extract_html(f)


def test_unwrap_heading_divs_replaces_wrapper():
    import lxml.html

    from anagnostes.extract.html import _unwrap_heading_divs

    root = lxml.html.fromstring(
        '<body><div class="mw-heading mw-heading2"><h2 id="a">History</h2>'
        '<span class="mw-editsection">[<a href="/e">edit</a>]</span></div><p>text</p>'
        "<div><h3>Keep</h3><p>sibling block</p></div></body>"
    )
    _unwrap_heading_divs(root)
    assert [c.tag for c in root] == ["h2", "p", "div"]
    assert root[0].text_content() == "History"
    assert root[2][0].tag == "h3"  # a div with other blocks is left alone


def test_trafilatura_called_without_favor_precision(monkeypatch):
    import trafilatura

    from anagnostes.extract import html as html_mod

    seen: dict = {}

    def fake_extract(*args, **kwargs):
        seen.update(kwargs)

    monkeypatch.setattr(trafilatura, "extract", fake_extract)
    with pytest.raises(ExtractError):
        html_mod.html_to_document("<html><body><p>hi</p></body></html>", url=None, title_hint="t")
    assert seen  # the call was captured
    assert not seen.get("favor_precision", False)


# ---- cover (local files only, never the network) --------------------------------------------------
def _img_bytes(size=(400, 600), fmt="PNG") -> bytes:
    import io

    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", size, (40, 90, 160)).save(buf, fmt)
    return buf.getvalue()


def _page(head: str = "", body_top: str = "") -> str:
    return (
        f"<html><head><title>Cover test</title>{head}</head><body><article><h1>Cover test</h1>"
        f"{body_top}<p>{_p('Alpha')}</p><p>{_p('Beta')}</p></article></body></html>"
    )


@pytest.fixture
def no_network(monkeypatch):
    import urllib.request

    def boom(*a, **k):
        raise AssertionError("a local HTML file must never fetch from the network")

    monkeypatch.setattr(urllib.request, "urlopen", boom)


def test_cover_og_image_next_to_file(tmp_path: Path, no_network):
    img = _img_bytes()
    (tmp_path / "pics").mkdir()
    (tmp_path / "pics" / "cover.png").write_bytes(img)
    f = tmp_path / "a.html"
    f.write_text(_page('<meta property="og:image" content="pics/cover.png">'), encoding="utf-8")
    doc = extract_html(f)
    assert doc.cover == img and doc.title == "Cover test"


def test_cover_og_image_data_uri(tmp_path: Path, no_network):
    import base64

    img = _img_bytes(fmt="JPEG")
    uri = "data:image/jpeg;base64," + base64.b64encode(img).decode("ascii")
    f = tmp_path / "a.html"
    f.write_text(_page(f'<meta property="og:image" content="{uri}">'), encoding="utf-8")
    assert extract_html(f).cover == img


def test_cover_remote_og_image_falls_back_to_article_img(tmp_path: Path, no_network):
    big = _img_bytes((640, 480))
    (tmp_path / "small.png").write_bytes(_img_bytes((120, 120)))
    (tmp_path / "unsized.png").write_bytes(_img_bytes((200, 200)))  # real width < 300
    (tmp_path / "big.png").write_bytes(big)
    body = (
        '<img src="https://example.com/remote.jpg" width="800">'
        '<img src="small.png" width="120">'
        '<img src="unsized.png">'
        '<img src="big.png" width="640">'
    )
    head = '<meta property="og:image" content="https://example.com/og.jpg">'
    f = tmp_path / "a.html"
    f.write_text(_page(head, body), encoding="utf-8")
    assert extract_html(f).cover == big


def test_cover_none_for_remote_only_or_escaping_paths(tmp_path: Path, no_network):
    sub = tmp_path / "site"
    sub.mkdir()
    (tmp_path / "outside.png").write_bytes(_img_bytes())
    body = '<img src="https://example.com/a.jpg"><img src="../outside.png"><img src="/etc/x.png">'
    f = sub / "a.html"
    f.write_text(_page('<meta property="og:image" content="../outside.png">', body), "utf-8")
    assert extract_html(f).cover is None


def test_html_to_document_has_no_cover():
    assert html_to_document(_page(), url=None, title_hint=None).cover is None


@pytest.mark.parametrize(
    "src",
    [
        "%5C%5Cevil.example%5Cshare%5Cx.png",  # \evil.example\share\x.png once decoded
        "%2F%2Fevil.example/share/x.png",
        "%5C..%5Coutside.png",
        "%2E%2E/outside.png",
        "..%5Coutside.png",
        "C%3A/Windows/x.png",
        "C:x.png",
        "%2Fetc%2Fx.png",
        "a/../../outside.png",
    ],
)
def test_cover_rejects_encoded_unc_drive_and_traversal(
    tmp_path: Path, no_network, monkeypatch, src
):
    real_resolve = Path.resolve

    def guarded(self, *a, **k):
        if str(self).startswith(("\\\\", "//")):
            raise AssertionError(f"resolved a UNC path: {self}")
        return real_resolve(self, *a, **k)

    monkeypatch.setattr(Path, "resolve", guarded)
    sub = tmp_path / "site"
    sub.mkdir()
    (tmp_path / "outside.png").write_bytes(_img_bytes())
    head = f'<meta property="og:image" content="{src}">'
    f = sub / "a.html"
    f.write_text(_page(head, f'<img src="{src}" width="600">'), encoding="utf-8")
    assert extract_html(f).cover is None


def test_cover_encoded_but_local_name_still_works(tmp_path: Path, no_network):
    img = _img_bytes()
    (tmp_path / "my cover.png").write_bytes(img)
    f = tmp_path / "a.html"
    f.write_text(_page('<meta property="og:image" content="./my%20cover.png">'), "utf-8")
    assert extract_html(f).cover == img
