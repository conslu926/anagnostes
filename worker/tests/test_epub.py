"""EPUB extractor tests. Every EPUB is built in memory with zipfile; no binary fixtures."""

import zipfile

import pytest

from anagnostes.extract import ExtractError
from anagnostes.extract.epub import extract_epub
from anagnostes.models import Footnote, Heading, Paragraph

PROSE = "This is a plain sentence of real prose that goes on for a while. " * 4
NS = 'xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"'


def xhtml(body: str, title: str = "t") -> str:
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n'
        f"<html {NS}><head><title>{title}</title></head><body>{body}</body></html>"
    )


def nav_doc(items: str, extra: str = "") -> str:
    return xhtml(
        f'<nav epub:type="toc"><ol>{items}</ol></nav>'
        f'<nav epub:type="landmarks"><ol><li><a href="c1.xhtml">Start</a></li></ol></nav>{extra}'
    )


def ncx_doc(points: str) -> str:
    return (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">'
        f"<navMap>{points}</navMap></ncx>"
    )


def build(
    tmp_path,
    files: dict[str, str],
    spine: list[str],
    *,
    nav: str | None = None,
    ncx: str | None = None,
    title: str | None = "The Book",
    creator: str | None = "Ann Author",
    lang: str | None = "en",
    nonlinear: tuple[str, ...] = (),
    encryption: str | None = None,
    name: str = "book.epub",
):
    """files: names relative to OEBPS/. Returns the path of the written EPUB."""
    items = [
        f'<item id="{n.replace(".", "_")}" href="{n}" media-type="application/xhtml+xml"/>'
        for n in files
    ]
    if nav is not None:
        items.append(
            '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
        )
    if ncx is not None:
        items.append('<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>')
    refs = [f'<itemref idref="{n.replace(".", "_")}"/>' for n in spine]
    refs += [f'<itemref idref="{n.replace(".", "_")}" linear="no"/>' for n in nonlinear]
    meta = ""
    if title:
        meta += f"<dc:title>{title}</dc:title>"
    if creator:
        meta += f"<dc:creator>{creator}</dc:creator>"
    if lang:
        meta += f"<dc:language>{lang}</dc:language>"
    opf = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">'
        f'<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">{meta}</metadata>'
        f"<manifest>{''.join(items)}</manifest>"
        f"<spine{' toc=' + chr(34) + 'ncx' + chr(34) if ncx is not None else ''}>{''.join(refs)}</spine>"
        "</package>"
    )
    container = (
        '<?xml version="1.0"?><container version="1.0" '
        'xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>'
        '<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>'
        "</rootfiles></container>"
    )
    path = tmp_path / name
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        zf.writestr("META-INF/container.xml", container)
        if encryption:
            zf.writestr("META-INF/encryption.xml", encryption)
        zf.writestr("OEBPS/content.opf", opf)
        for n, content in files.items():
            zf.writestr(f"OEBPS/{n}", content)
        if nav is not None:
            zf.writestr("OEBPS/nav.xhtml", nav)
        if ncx is not None:
            zf.writestr("OEBPS/toc.ncx", ncx)
    return path


def kinds(chapter):
    return [
        (type(b).__name__[0], getattr(b, "title", None) or b.text, getattr(b, "level", None))
        for b in chapter.blocks
    ]


def paras(chapter):
    return [b.text for b in chapter.blocks if isinstance(b, Paragraph)]


def two_chapters(tmp_path, **kw):
    files = {
        "c1.xhtml": xhtml(f"<h1>Chapter One</h1><p>{PROSE}</p>"),
        "c2.xhtml": xhtml("<h1>Chapter Two</h1><p>Second chapter text.</p>"),
    }
    nav = nav_doc(
        '<li><a href="c1.xhtml">Chapter One</a></li><li><a href="c2.xhtml">Chapter Two</a></li>'
    )
    return build(tmp_path, files, ["c1.xhtml", "c2.xhtml"], nav=nav, **kw)


# ---- metadata and errors --------------------------------------------------------------------------
def test_metadata_and_source_type(tmp_path):
    doc = extract_epub(two_chapters(tmp_path))
    assert doc.title == "The Book"
    assert doc.author == "Ann Author"
    assert doc.source_type == "epub"
    assert [c.title for c in doc.chapters] == ["Chapter One", "Chapter Two"]


def test_title_falls_back_to_hint_then_stem(tmp_path):
    p = two_chapters(tmp_path, title=None, creator=None)
    doc = extract_epub(p, title_hint="My Hint")
    assert (doc.title, doc.author) == ("My Hint", None)
    assert extract_epub(p).title == "book"


@pytest.mark.parametrize(
    ("raw", "expected"),
    [("fr", "fr"), ("fr-FR", "fr"), ("fra", "fr"), ("en-GB", "en"), ("en", "en"),
     ("de", None), (None, None)],
)  # fmt: skip
def test_language_mapping(tmp_path, raw, expected):
    assert extract_epub(two_chapters(tmp_path, lang=raw)).language == expected


def test_not_a_zip(tmp_path):
    p = tmp_path / "bad.epub"
    p.write_bytes(b"this is not a zip file")
    with pytest.raises(ExtractError, match="not a zip"):
        extract_epub(p)


def test_zip_without_container(tmp_path):
    p = tmp_path / "x.epub"
    with zipfile.ZipFile(p, "w") as zf:
        zf.writestr("hello.txt", "hi")
    with pytest.raises(ExtractError, match="container"):
        extract_epub(p)


def test_missing_opf(tmp_path):
    p = tmp_path / "x.epub"
    container = (
        '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>'
        '<rootfile full-path="nope.opf"/></rootfiles></container>'
    )
    with zipfile.ZipFile(p, "w") as zf:
        zf.writestr("META-INF/container.xml", container)
    with pytest.raises(ExtractError, match="OPF"):
        extract_epub(p)


def test_drm_is_rejected(tmp_path):
    enc = (
        '<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" '
        'xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData>'
        '<enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>'
        '<enc:CipherData><enc:CipherReference URI="OEBPS/c1.xhtml"/></enc:CipherData>'
        "</enc:EncryptedData></encryption>"
    )
    with pytest.raises(ExtractError, match="DRM-protected"):
        extract_epub(two_chapters(tmp_path, encryption=enc))


def test_font_obfuscation_is_not_drm(tmp_path):
    enc = (
        '<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" '
        'xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData>'
        '<enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>'
        '<enc:CipherData><enc:CipherReference URI="OEBPS/f.otf"/></enc:CipherData>'
        "</enc:EncryptedData></encryption>"
    )
    assert len(extract_epub(two_chapters(tmp_path, encryption=enc)).chapters) == 2


def test_no_readable_text(tmp_path):
    files = {"c1.xhtml": xhtml('<img src="cover.jpg" alt="cover"/>')}
    with pytest.raises(ExtractError, match="no readable text"):
        extract_epub(build(tmp_path, files, ["c1.xhtml"]))


# ---- TOC structure ---------------------------------------------------------------------------------
def test_epub3_nav_nested_sections(tmp_path):
    files = {
        "c1.xhtml": xhtml(
            f'<h1>Chapter One</h1><p>{PROSE}</p><h2 id="a">Section A</h2><p>Alpha text.</p>'
            '<h2 id="b">Section B</h2><p>Beta text.</p>'
        ),
        "c2.xhtml": xhtml("<h1>Chapter Two</h1><p>Second.</p>"),
    }
    nav = nav_doc(
        '<li><a href="c1.xhtml">Chapter One</a><ol>'
        '<li><a href="c1.xhtml#a">Section A</a></li>'
        '<li><a href="c1.xhtml#b">Section B</a></li></ol></li>'
        '<li><a href="c2.xhtml">Chapter Two</a></li>'
    )
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml", "c2.xhtml"], nav=nav))
    assert [c.title for c in doc.chapters] == ["Chapter One", "Chapter Two"]
    got = kinds(doc.chapters[0])
    assert got == [
        ("H", "Chapter One", 0),
        ("P", PROSE.strip(), None),
        ("H", "Section A", 1),
        ("P", "Alpha text.", None),
        ("H", "Section B", 1),
        ("P", "Beta text.", None),
    ]
    assert kinds(doc.chapters[1]) == [("H", "Chapter Two", 0), ("P", "Second.", None)]


def test_epub2_ncx(tmp_path):
    files = {
        "c1.xhtml": xhtml(f'<h1>One</h1><p>{PROSE}</p><h2 id="s">Sub</h2><p>Sub text.</p>'),
        "c2.xhtml": xhtml("<h1>Two</h1><p>Second.</p>"),
    }
    ncx = ncx_doc(
        '<navPoint id="n1"><navLabel><text>Chapter One</text></navLabel><content src="c1.xhtml"/>'
        '<navPoint id="n2"><navLabel><text>Subsection</text></navLabel>'
        '<content src="c1.xhtml#s"/></navPoint></navPoint>'
        '<navPoint id="n3"><navLabel><text>Chapter Two</text></navLabel>'
        '<content src="c2.xhtml"/></navPoint>'
    )
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml", "c2.xhtml"], ncx=ncx))
    assert [c.title for c in doc.chapters] == ["Chapter One", "Chapter Two"]
    first = kinds(doc.chapters[0])
    assert first[0] == ("H", "Chapter One", 0)
    assert ("H", "Subsection", 1) in first
    # "One" (h1) and "Sub" (h2) are not duplicates of the TOC titles, so they stay as headings.
    assert ("H", "One", 1) in first


def test_two_chapters_in_one_file_split_by_anchors(tmp_path):
    files = {
        "all.xhtml": xhtml(
            f'<h1 id="c1">Alpha</h1><p>{PROSE}</p><h1 id="c2">Beta</h1><p>Beta body.</p>'
        )
    }
    nav = nav_doc(
        '<li><a href="all.xhtml#c1">Alpha</a></li><li><a href="all.xhtml#c2">Beta</a></li>'
    )
    doc = extract_epub(build(tmp_path, files, ["all.xhtml"], nav=nav))
    assert [c.title for c in doc.chapters] == ["Alpha", "Beta"]
    assert paras(doc.chapters[0]) == [PROSE.strip()]
    assert paras(doc.chapters[1]) == ["Beta body."]


def test_one_chapter_across_two_files(tmp_path):
    files = {
        "c1.xhtml": xhtml(f"<h1>Long Chapter</h1><p>{PROSE}</p>"),
        "c2.xhtml": xhtml("<p>Continuation in the next file.</p>"),
        "c3.xhtml": xhtml("<h1>Next</h1><p>Next text.</p>"),
    }
    nav = nav_doc(
        '<li><a href="c1.xhtml">Long Chapter</a></li><li><a href="c3.xhtml">Next</a></li>'
    )
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml", "c2.xhtml", "c3.xhtml"], nav=nav))
    assert len(doc.chapters) == 2
    assert paras(doc.chapters[0]) == [PROSE.strip(), "Continuation in the next file."]
    assert paras(doc.chapters[1]) == ["Next text."]


def test_front_matter_short_is_dropped(tmp_path):
    files = {
        "cover.xhtml": xhtml('<img src="c.jpg"/>'),
        "title.xhtml": xhtml("<h1>The Book</h1><p>Ann Author</p>"),
        "c1.xhtml": xhtml(f"<h1>Chapter One</h1><p>{PROSE}</p>"),
    }
    nav = nav_doc('<li><a href="c1.xhtml">Chapter One</a></li>')
    doc = extract_epub(build(tmp_path, files, ["cover.xhtml", "title.xhtml", "c1.xhtml"], nav=nav))
    assert [c.title for c in doc.chapters] == ["Chapter One"]


def test_front_matter_with_real_prose_is_kept(tmp_path):
    files = {
        "pre.xhtml": xhtml(f"<p>{PROSE}</p>"),
        "c1.xhtml": xhtml("<h1>Chapter One</h1><p>Body.</p>"),
    }
    nav = nav_doc('<li><a href="c1.xhtml">Chapter One</a></li>')
    doc = extract_epub(build(tmp_path, files, ["pre.xhtml", "c1.xhtml"], nav=nav))
    assert [c.title for c in doc.chapters] == [None, "Chapter One"]
    assert paras(doc.chapters[0]) == [PROSE.strip()]


def test_duplicate_heading_suppressed_but_unlisted_heading_kept(tmp_path):
    files = {
        "c1.xhtml": xhtml(
            f"<h2>Chapter 1</h2><h3>The Start</h3><p>{PROSE}</p>"
            "<h4>Unlisted</h4><p>Under unlisted.</p>"
        ),
    }
    nav = nav_doc('<li><a href="c1.xhtml">Chapter 1: The Start</a></li>')
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml"], nav=nav))
    heads = [(b.title, b.level) for b in doc.chapters[0].blocks if isinstance(b, Heading)]
    assert heads == [("Chapter 1: The Start", 0), ("Unlisted", 1)]


def test_linear_no_items_are_skipped(tmp_path):
    files = {
        "c1.xhtml": xhtml(f"<h1>One</h1><p>{PROSE}</p>"),
        "extra.xhtml": xhtml("<p>Hidden bonus text.</p>"),
    }
    nav = nav_doc('<li><a href="c1.xhtml">One</a></li>')
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml"], nav=nav, nonlinear=("extra.xhtml",)))
    assert all("Hidden" not in t for c in doc.chapters for t in paras(c))


def test_no_toc_falls_back_to_spine_files(tmp_path):
    files = {
        "a.xhtml": xhtml(f"<h1>Alpha</h1><p>{PROSE}</p>"),
        "b.xhtml": xhtml("<h2>Beta</h2><p>Beta text.</p>"),
        "c.xhtml": xhtml("<p>No heading here.</p>", title="Gamma"),
    }
    doc = extract_epub(build(tmp_path, files, ["a.xhtml", "b.xhtml", "c.xhtml"]))
    assert [c.title for c in doc.chapters] == ["Alpha", "Beta", "Gamma"]
    assert kinds(doc.chapters[1]) == [("H", "Beta", 0), ("P", "Beta text.", None)]


# ---- footnotes -------------------------------------------------------------------------------------
def test_footnotes_epub_type_noteref_and_aside(tmp_path):
    body = (
        "<h1>Chapter One</h1>"
        f'<p>{PROSE}Claim made here.<a epub:type="noteref" href="#n1">1</a> And more text.</p>'
        "<p>Next paragraph.</p>"
        '<aside epub:type="footnote" id="n1"><p>See Augustine, Confessions X.</p></aside>'
    )
    nav = nav_doc('<li><a href="c1.xhtml">Chapter One</a></li>')
    doc = extract_epub(build(tmp_path, {"c1.xhtml": xhtml(body)}, ["c1.xhtml"], nav=nav))
    blocks = doc.chapters[0].blocks
    assert isinstance(blocks[1], Paragraph)
    assert "1" not in blocks[1].text.split("Claim")[1]
    assert blocks[1].text.endswith("Claim made here. And more text.")
    assert blocks[2] == Footnote("1. See Augustine, Confessions X.")
    assert blocks[3] == Paragraph("Next paragraph.")
    assert len(blocks) == 4


def test_old_style_sup_links_with_separate_notes_file(tmp_path):
    files = {
        "c1.xhtml": xhtml(
            f'<h1>Chapter One</h1><p>{PROSE}A claim.<sup><a id="r1" href="notes.xhtml#fn1">1</a>'
            '</sup> Another<sup><a id="r2" href="notes.xhtml#fn2">[2]</a></sup> claim.</p>'
            "<p>Closing paragraph.</p>"
        ),
        "notes.xhtml": xhtml(
            "<h1>Notes</h1>"
            '<p id="fn1"><a href="c1.xhtml#r1">1</a> See Confessions X.</p>'
            '<p id="fn2"><a href="c1.xhtml#r2">2</a>. Compare City of God.</p>'
            '<p id="fn9">9 Never referenced.</p>'
        ),
    }
    nav = nav_doc(
        '<li><a href="c1.xhtml">Chapter One</a></li><li><a href="notes.xhtml">Notes</a></li>'
    )
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml", "notes.xhtml"], nav=nav))
    assert [c.title for c in doc.chapters] == ["Chapter One"]  # endnote chapter not read aloud
    blocks = doc.chapters[0].blocks
    texts = [(type(b).__name__, b.text) for b in blocks if not isinstance(b, Heading)]
    assert texts[0][1].endswith("A claim. Another claim.")
    assert texts[1:3] == [
        ("Footnote", "1. See Confessions X."),
        ("Footnote", "2. Compare City of God."),
    ]
    assert texts[3] == ("Paragraph", "Closing paragraph.")
    assert all("Never referenced" not in t for _, t in texts)


def test_footnote_bodies_removed_from_flow_and_deduped(tmp_path):
    body = (
        "<h1>Chapter One</h1>"
        f'<p>{PROSE}First<a href="#fn1" class="footnote-ref">1</a> and again'
        '<a href="#fn1" class="footnote-ref">1</a>.</p>'
        '<ol class="notes"><li id="fn1">The note body. <a href="#x" epub:type="backlink">↩</a></li></ol>'
        "<p>After the notes.</p>"
    )
    nav = nav_doc('<li><a href="c1.xhtml">Chapter One</a></li>')
    doc = extract_epub(build(tmp_path, {"c1.xhtml": xhtml(body)}, ["c1.xhtml"], nav=nav))
    blocks = doc.chapters[0].blocks[1:]
    assert [type(b).__name__ for b in blocks] == ["Paragraph", "Footnote", "Paragraph"]
    assert blocks[1].text == "1. The note body."
    assert "1" not in blocks[0].text.replace(PROSE.strip(), "")


def test_bare_superscript_marker_removed_but_not_exponents(tmp_path):
    body = f"<h1>C</h1><p>{PROSE}Word<sup>12</sup> then 10<sup>3</sup> and 1<sup>er</sup>.</p>"
    nav = nav_doc('<li><a href="c1.xhtml">C</a></li>')
    doc = extract_epub(build(tmp_path, {"c1.xhtml": xhtml(body)}, ["c1.xhtml"], nav=nav))
    assert paras(doc.chapters[0])[0].endswith("Word then 103 and 1er.")


# ---- text normalisation ----------------------------------------------------------------------------
def test_whitespace_br_nbsp_and_narrow_nbsp(tmp_path):
    body = (
        "<h1>C</h1><p>  Line one<br/>line\ntwo&#160;joined <i>ital</i> <b>bold</b>  Bonjour !</p>"
    )
    nav = nav_doc('<li><a href="c1.xhtml">C</a></li>')
    doc = extract_epub(build(tmp_path, {"c1.xhtml": xhtml(body)}, ["c1.xhtml"], nav=nav))
    assert paras(doc.chapters[0]) == ["Line one line two joined ital bold Bonjour !"]


def test_malformed_html_with_named_entities_still_parses(tmp_path):
    bad = (
        "<html><head><title>x</title></head><body><h1>Titre</h1>"
        f"<p>Caf&eacute;&nbsp;noir<br>sans fermer. {PROSE}"
        "<p>Second paragraphe.</body></html>"
    )
    nav = nav_doc('<li><a href="c1.xhtml">Titre</a></li>')
    doc = extract_epub(build(tmp_path, {"c1.xhtml": bad}, ["c1.xhtml"], nav=nav))
    ps = paras(doc.chapters[0])
    assert ps[0].startswith("Café noir sans fermer.")
    assert ps[-1] == "Second paragraphe."


def test_scripts_styles_images_and_scene_breaks_skipped(tmp_path):
    body = (
        "<h1>C</h1><style>p{color:red}</style><script>var x=1;</script>"
        '<p><img src="a.png" alt="alt text"/></p><p>* * *</p><p>Real text.</p>'
    )
    nav = nav_doc('<li><a href="c1.xhtml">C</a></li>')
    doc = extract_epub(build(tmp_path, {"c1.xhtml": xhtml(body)}, ["c1.xhtml"], nav=nav))
    assert paras(doc.chapters[0]) == ["Real text."]


# ---- regressions from the real-book review -------------------------------------------------------
def li(href: str, title: str, sub: str = "") -> str:
    return f'<li><a href="{href}">{title}</a>{sub}</li>'


def test_pg_footnotes_backlinks_do_not_swallow_story_paragraphs(tmp_path):
    files = {
        "c1.xhtml": xhtml(
            "<h2>BOOK I</h2><p>Intro paragraph.</p>"
            "<p>Now Neptune had gone off to the Ethiopians, who are at the world's end."
            '<a href="notes.xhtml#linknote-1" id="linknoteref-1" class="pginternal">'
            "<sup>[1]</sup></a> He had gone there to accept a hecatomb.</p>"
            "<p>Final story paragraph.</p>"
        ),
        "notes.xhtml": xhtml(
            '<h2><a id="chap25"/> FOOTNOTES:</h2>'
            '<p> <a id="linknote-1"/> </p>'
            '<p class="footnote"> <a href="c1.xhtml#linknoteref-1" class="pginternal">[1]</a><br/>'
            "  [ Black races are evidently known to the writer.] </p>"
        ),
    }
    nav = nav_doc(li("c1.xhtml", "BOOK I") + li("notes.xhtml", "FOOTNOTES:"))
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml", "notes.xhtml"], nav=nav))
    assert [c.title for c in doc.chapters] == ["BOOK I"]
    blocks = doc.chapters[0].blocks
    assert [type(b).__name__ for b in blocks] == [
        "Heading", "Paragraph", "Paragraph", "Footnote", "Paragraph",
    ]  # fmt: skip
    assert blocks[2].text == "Now Neptune had gone off to the Ethiopians, who are at the world's end. He had gone there to accept a hecatomb."  # fmt: skip
    assert blocks[3] == Footnote("1. [ Black races are evidently known to the writer.]")
    assert blocks[4] == Paragraph("Final story paragraph.")


def test_pg_wrapper_boilerplate_and_license_dropped(tmp_path):
    header = (
        '<div class="pg-boilerplate pgheader header" id="pg-header"><h2>The Project Gutenberg '
        "eBook of X</h2><div>This eBook is for the use of anyone anywhere.</div>"
        '<div id="pg-start-separator"><span>*** START OF THE PROJECT GUTENBERG EBOOK X ***</span>'
        "</div></div>"
    )
    footer = (
        '<div class="pg-boilerplate pgheader footer" id="pg-footer"><div><span>*** END OF THE '
        "PROJECT GUTENBERG EBOOK X ***</span></div>"
        '<h2 id="pg-footer-heading">THE FULL PROJECT GUTENBERG LICENSE</h2>'
        "<p>PLEASE READ THIS BEFORE YOU DISTRIBUTE OR USE THIS WORK.</p></div>"
    )
    files = {
        "c1.xhtml": xhtml(header + f"<h1>Real Chapter</h1><p>{PROSE}</p>"),
        "lic.xhtml": xhtml(footer),
    }
    nav = nav_doc(
        li("c1.xhtml", "Real Chapter") + li("lic.xhtml", "THE FULL PROJECT GUTENBERG LICENSE")
    )
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml", "lic.xhtml"], nav=nav))
    assert [c.title for c in doc.chapters] == ["Real Chapter"]
    assert all("Gutenberg" not in getattr(b, "text", "") for b in doc.chapters[0].blocks)


def test_pg_markers_in_plain_text_cut_header_and_footer(tmp_path):
    files = {
        "c1.xhtml": xhtml(
            "<p>Title: X</p><p>Release date: 1999</p>"
            "<p>*** START OF THE PROJECT GUTENBERG EBOOK X ***</p>"
            f"<h1>Chapter One</h1><p>{PROSE}</p>"
            "<p>*** END OF THE PROJECT GUTENBERG EBOOK X ***</p><p>License terms follow.</p>"
        )
    }
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml"]))
    text = [b.text for c in doc.chapters for b in c.blocks if isinstance(b, Paragraph)]
    assert text == [PROSE.strip()]


@pytest.mark.parametrize(
    "title",
    [
        "FOOTNOTES:",
        "Footnotes",
        "Endnotes",
        "Notes du traducteur",
        "Notes de l’éditeur",
        "Remarques",
        "Notes.",
    ],
)
def test_notes_chapter_title_variants_not_read(tmp_path, title):
    files = {
        "c1.xhtml": xhtml(f"<h1>One</h1><p>{PROSE}</p>"),
        "n.xhtml": xhtml(f"<h1>{title}</h1><p>An unreferenced note that must not be read.</p>"),
    }
    nav = nav_doc(li("c1.xhtml", "One") + li("n.xhtml", title))
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml", "n.xhtml"], nav=nav))
    assert [c.title for c in doc.chapters] == ["One"]


def test_endnotes_typed_section_is_not_read(tmp_path):
    files = {
        "c1.xhtml": xhtml(f"<h1>One</h1><p>{PROSE}</p>"),
        "back.xhtml": xhtml(
            '<section epub:type="endnotes"><h2>Back matter</h2><ol>'
            '<li id="n7" epub:type="endnote">Stray endnote text.</li></ol></section>'
        ),
    }
    nav = nav_doc(li("c1.xhtml", "One") + li("back.xhtml", "Back matter"))
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml", "back.xhtml"], nav=nav))
    assert all("Stray" not in b.text for c in doc.chapters for b in c.blocks if hasattr(b, "text"))


def test_no_usable_toc_and_no_spine_documents_raises(tmp_path):
    files = {"c1.xhtml": ""}
    nav = nav_doc(li("missing.xhtml", "Ghost"))
    with pytest.raises(ExtractError, match="no readable text"):
        extract_epub(build(tmp_path, files, ["c1.xhtml"], nav=nav))


def test_toc_entries_all_missing_falls_back_to_spine(tmp_path):
    files = {"c1.xhtml": xhtml(f"<h1>Only</h1><p>{PROSE}</p>")}
    nav = nav_doc(li("missing.xhtml", "Ghost"))
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml"], nav=nav))
    assert [c.title for c in doc.chapters] == ["Only"]


def test_latin1_without_declaration_is_not_mojibake(tmp_path):
    raw = (
        "<html><head><title>x</title></head><body><h1>Titre</h1>"
        f"<p>Café à la crème, naïve. {PROSE}<br></body></html>"
    ).encode("latin-1")
    nav = nav_doc(li("c1.xhtml", "Titre"))
    doc = extract_epub(build(tmp_path, {"c1.xhtml": raw}, ["c1.xhtml"], nav=nav))
    assert paras(doc.chapters[0])[0].startswith("Café à la crème, naïve.")


def test_publisher_boilerplate_skipped_by_type_and_title(tmp_path):
    files = {
        "imp.xhtml": xhtml(
            '<section epub:type="imprint"><h2>Imprint</h2><p>Made by hand.</p></section>'
        ),
        "unc.xhtml": xhtml("<h2>Uncopyright</h2><p>May you do good and not evil.</p>"),
        "toc.xhtml": xhtml("<h2>Table of Contents</h2><p>One Two Three</p>"),
        "c1.xhtml": xhtml(f"<h1>One</h1><p>{PROSE}</p>"),
        "col.xhtml": xhtml(
            '<section epub:type="colophon"><h2>Colophon</h2><p>Set in Type.</p></section>'
        ),
    }
    order = ["imp.xhtml", "toc.xhtml", "c1.xhtml", "col.xhtml", "unc.xhtml"]
    nav = nav_doc(
        li("imp.xhtml", "Imprint")
        + li("toc.xhtml", "Table of Contents")
        + li("c1.xhtml", "One")
        + li("col.xhtml", "Colophon")
        + li("unc.xhtml", "Uncopyright")
    )
    doc = extract_epub(build(tmp_path, files, order, nav=nav))
    assert [c.title for c in doc.chapters] == ["One"]


def test_heading_only_toc_entries_are_kept_as_chapters(tmp_path):
    files = {}
    files["c1.xhtml"] = xhtml(
        '<h2 id="l1">Livre premier—Un juste</h2>'
        f'<h2 id="a">Chapitre I</h2><p>{PROSE}</p>'
        '<p id="l2">Livre deuxième—La chute</p>'
        '<h2 id="b">Chapitre II</h2><p>Second.</p>'
    )
    nav = nav_doc(
        li("c1.xhtml#l1", "Livre premier—Un juste")
        + li("c1.xhtml#a", "Chapitre I")
        + li("c1.xhtml#l2", "Livre deuxième—La chute")
        + li("c1.xhtml#b", "Chapitre II")
    )
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml"], nav=nav))
    assert [c.title for c in doc.chapters] == [
        "Livre premier—Un juste", "Chapitre I", "Livre deuxième—La chute", "Chapitre II",
    ]  # fmt: skip
    assert doc.chapters[0].blocks == [Heading("Livre premier—Un juste", 0)]
    assert doc.chapters[2].blocks == [Heading("Livre deuxième—La chute", 0)]


def test_printed_contents_are_not_read(tmp_path):
    run = " ".join(f"Chapitre {r}--Titre {r}" for r in ("I", "II", "III", "IV", "V"))
    files = {
        "pre.xhtml": xhtml(f"<p>{run}</p>"),
        "c1.xhtml": xhtml(
            f'<h2 id="t">Tome I</h2><h3 id="m">TABLE DES MATIÈRES</h3><p>{run}</p>'
            f'<h2 id="a">Chapitre I</h2><p>{PROSE}</p>'
        ),
    }
    nav = nav_doc(
        li("c1.xhtml#t", "Tome I", '<ol><li><a href="c1.xhtml#m">TABLE DES MATIÈRES</a></li></ol>')
        + li("c1.xhtml#a", "Chapitre I")
    )
    doc = extract_epub(build(tmp_path, files, ["pre.xhtml", "c1.xhtml"], nav=nav))
    everything = [b for c in doc.chapters for b in c.blocks]
    assert not any(isinstance(b, Paragraph) and "Titre II" in b.text for b in everything)
    assert not any(isinstance(b, Heading) and "TABLE" in b.title for b in everything)
    assert doc.chapters[-1].title == "Chapitre I"


def test_caption_in_toc_title_uses_in_document_heading(tmp_path):
    files = {
        "c1.xhtml": xhtml(
            '<h2 id="a"><span class="caption">I hope Mr. Bingley will like it.</span><br/>'
            f"<br/>CHAPTER II.</h2><p>{PROSE}</p>"
        ),
        "c2.xhtml": xhtml("<h2>Introduction</h2><p>Second text.</p>"),
    }
    nav = nav_doc(
        li("c1.xhtml#a", "I hope Mr. Bingley will like it. CHAPTER II.")
        + li("c2.xhtml", "Author’s Introduction")
    )
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml", "c2.xhtml"], nav=nav))
    assert [c.title for c in doc.chapters] == ["CHAPTER II.", "Author’s Introduction"]
    assert doc.chapters[0].blocks[0] == Heading("CHAPTER II.", 0)
    assert paras(doc.chapters[0]) == [PROSE.strip()]


def test_chapters_whose_titles_merely_start_like_boilerplate_are_kept(tmp_path):
    titles = ["Copyright and the Public Domain", "Contents of the Letter", "Imprint of the Past"]
    files = {f"c{i}.xhtml": xhtml(f"<h1>{t}</h1><p>{PROSE}</p>") for i, t in enumerate(titles)}
    files["cp.xhtml"] = xhtml("<h2>Copyright Page</h2><p>All rights reserved.</p>")
    order = ["cp.xhtml", *[f"c{i}.xhtml" for i in range(len(titles))]]
    nav = nav_doc(
        li("cp.xhtml", "Copyright Page")
        + "".join(li(f"c{i}.xhtml", t) for i, t in enumerate(titles))
    )
    doc = extract_epub(build(tmp_path, files, order, nav=nav))
    assert [c.title for c in doc.chapters] == titles


def test_multi_paragraph_note_keeps_its_later_paragraphs(tmp_path):
    files = {
        "c1.xhtml": xhtml(
            f'<h1>Book I</h1><p>{PROSE}Neptune went off.<a id="r1" href="notes.xhtml#n1">'
            '<sup class="noteref">[1]</sup></a></p><p>Closing paragraph.</p>'
        ),
        "notes.xhtml": xhtml(
            "<h1>Footnotes</h1>"
            '<p class="footnote" id="n1"><a href="c1.xhtml#r1">[1]</a> First paragraph.</p>'
            '<p class="footnote">The addition was, I imagine, suggested.</p>'
            "<p>Unrelated tail.</p>"
        ),
    }
    nav = nav_doc(li("c1.xhtml", "Book I") + li("notes.xhtml", "Footnotes"))
    doc = extract_epub(build(tmp_path, files, ["c1.xhtml", "notes.xhtml"], nav=nav))
    notes = [b.text for c in doc.chapters for b in c.blocks if isinstance(b, Footnote)]
    assert notes == ["1. First paragraph. The addition was, I imagine, suggested."]
    paras = [b.text for c in doc.chapters for b in c.blocks if isinstance(b, Paragraph)]
    assert not any("addition" in p for p in paras)


def test_binary_spine_file_is_skipped_not_read(tmp_path):
    import random

    rng = random.Random(7)
    junk = bytes(rng.randrange(256) for _ in range(600)).decode("latin-1")
    files = {"bad.xhtml": junk, "c1.xhtml": xhtml(f"<h1>One</h1><p>{PROSE}</p>")}
    doc = extract_epub(build(tmp_path, files, ["bad.xhtml", "c1.xhtml"]))
    paras = [b.text for c in doc.chapters for b in c.blocks if isinstance(b, Paragraph)]
    assert paras == [PROSE.strip()]


# ---- cover ----------------------------------------------------------------------------------------
def _image(color=(200, 80, 40), fmt="PNG") -> bytes:
    import io

    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (300, 450), color).save(buf, fmt)
    return buf.getvalue()


def with_cover(
    tmp_path, *, manifest="", metadata="", tail="", images: dict[str, bytes], files=None,
    spine=None, nav=None,
):  # fmt: skip
    """two_chapters-style EPUB plus extra OPF markup and image entries (names under OEBPS/)."""
    files = files or {
        "c1.xhtml": xhtml(f"<h1>Chapter One</h1><p>{PROSE}</p>"),
        "c2.xhtml": xhtml(f"<h1>Chapter Two</h1><p>{PROSE}</p>"),
    }
    path = build(tmp_path, files, spine or ["c1.xhtml", "c2.xhtml"], nav=nav)
    with zipfile.ZipFile(path) as zf:
        entries = {n: zf.read(n) for n in zf.namelist()}
    opf = entries["OEBPS/content.opf"].decode("utf-8")
    opf = opf.replace("</manifest>", manifest + "</manifest>")
    opf = opf.replace("</metadata>", metadata + "</metadata>")
    opf = opf.replace("</package>", tail + "</package>")
    entries["OEBPS/content.opf"] = opf.encode("utf-8")
    entries.update({f"OEBPS/{n}": b for n, b in images.items()})
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("mimetype", entries.pop("mimetype"), compress_type=zipfile.ZIP_STORED)
        for n, b in entries.items():
            zf.writestr(n, b)
    return path


def test_cover_from_cover_image_property(tmp_path):
    img = _image()
    path = with_cover(
        tmp_path,
        manifest='<item id="ci" href="images/cover.png" media-type="image/png" '
        'properties="cover-image"/><item id="other" href="images/x.jpg" media-type="image/jpeg"/>',
        metadata='<meta name="cover" content="other"/>',
        images={"images/cover.png": img, "images/x.jpg": _image((0, 0, 0), "JPEG")},
    )
    doc = extract_epub(path)
    assert doc.cover == img
    assert [c.title for c in doc.chapters] == ["Chapter One", "Chapter Two"]


def test_cover_from_meta_name_cover(tmp_path):
    img = _image(fmt="JPEG")
    path = with_cover(
        tmp_path,
        manifest='<item id="cov" href="Cover.JPG" media-type="image/jpeg"/>',
        metadata='<meta name="cover" content="cov"/>',
        images={"Cover.JPG": img},
    )
    assert extract_epub(path).cover == img


def test_cover_from_guide_page(tmp_path):
    img = _image()
    files = {
        "cover.xhtml": xhtml('<div><img src="img/front%20page.png" alt="Cover"/></div>'),
        "c1.xhtml": xhtml(f"<h1>Chapter One</h1><p>{PROSE}</p>"),
    }
    path = with_cover(
        tmp_path,
        tail='<guide><reference type="cover" title="Cover" href="cover.xhtml"/></guide>',
        images={"img/front page.png": img},
        files=files,
        spine=["c1.xhtml"],  # the cover page is in the manifest but not in the spine
    )
    assert extract_epub(path).cover == img


def test_cover_from_nav_landmark(tmp_path):
    img = _image()
    nav = xhtml(
        '<nav epub:type="toc"><ol><li><a href="c1.xhtml">Chapter One</a></li></ol></nav>'
        '<nav epub:type="landmarks"><ol><li><a epub:type="cover" href="cover.xhtml">Cover</a>'
        "</li></ol></nav>"
    )
    files = {
        "cover.xhtml": xhtml('<p>Cover of the book</p><img src="pic.png"/>'),
        "c1.xhtml": xhtml(f"<h1>Chapter One</h1><p>{PROSE}</p>"),
    }
    path = with_cover(tmp_path, images={"pic.png": img}, files=files, spine=["c1.xhtml"], nav=nav)
    assert extract_epub(path).cover == img


def test_cover_from_first_spine_svg_page(tmp_path):
    img = _image(fmt="JPEG")
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
        'viewBox="0 0 300 450"><image width="300" height="450" xlink:href="c.jpg"/></svg>'
    )
    files = {
        "titlepage.xhtml": xhtml(svg),
        "c1.xhtml": xhtml(f"<h1>Chapter One</h1><p>{PROSE}</p>"),
    }
    path = with_cover(
        tmp_path, images={"c.jpg": img}, files=files, spine=["titlepage.xhtml", "c1.xhtml"]
    )
    doc = extract_epub(path)
    assert doc.cover == img
    assert any(PROSE.strip() in t for t in paras(doc.chapters[-1]))


def test_first_spine_page_with_text_is_not_a_cover(tmp_path):
    files = {
        "c1.xhtml": xhtml(f'<h1>Chapter One</h1><img src="fig.png"/><p>{PROSE}</p>'),
        "c2.xhtml": xhtml(f"<h1>Chapter Two</h1><p>{PROSE}</p>"),
    }
    path = with_cover(tmp_path, images={"fig.png": _image()}, files=files)
    assert extract_epub(path).cover is None


def test_no_cover_and_broken_cover_reference(tmp_path):
    assert extract_epub(two_chapters(tmp_path)).cover is None
    path = with_cover(
        tmp_path,
        manifest='<item id="ci" href="missing.png" media-type="image/png" '
        'properties="cover-image"/>',
        metadata='<meta name="cover" content="nonexistent-id"/>',
        images={},
    )
    doc = extract_epub(path)
    assert doc.cover is None and len(doc.chapters) == 2
