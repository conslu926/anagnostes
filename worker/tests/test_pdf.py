"""PDF extractor tests. PDFs are generated with PyMuPDF at test time (no binary fixtures)."""

from __future__ import annotations

from pathlib import Path

import pymupdf
import pytest

from anagnostes.extract import ExtractError, pdf
from anagnostes.extract.pdf import extract_pdf
from anagnostes.models import Footnote, Heading, Paragraph

BODY = 11
LEAD = 14  # line pitch
GAP = 30  # pitch between the last line of a paragraph and the first of the next

NAMES = ["Alpha", "Bravo", "Carol", "Delta", "Echo", "Fargo"]  # digits alone would repeat
SENT = "The quick brown fox jumps over the lazy dog near the quiet river bank today"


def _write(page, y: float, lines: list[str], x: float = 72, size: float = BODY) -> float:
    for ln in lines:
        page.insert_text((x, y), ln, fontsize=size)
        y += LEAD
    return y


def _paras(page, y: float, paras: list[list[str]], x: float = 72) -> float:
    for k, p in enumerate(paras):
        y = _write(page, y, p, x)
        y += GAP - LEAD
    return y


def _save(doc, tmp_path: Path, name: str = "t.pdf") -> Path:
    out = tmp_path / name
    doc.save(out)
    doc.close()
    return out


def _texts(document, kind) -> list[str]:
    return [b.text for c in document.chapters for b in c.blocks if isinstance(b, kind)]


def _all_text(document) -> str:
    return "\n".join(_texts(document, Paragraph))


def test_outline_gives_chapters_and_nested_headings(tmp_path):
    doc = pymupdf.open()
    for i, (head, size) in enumerate([("Alpha", 20), ("Beta", 20), ("Gamma", 20)]):
        page = doc.new_page()
        _write(page, 100, [head], size=size)
        y = 140
        if i == 1:
            y = _write(page, y, ["Section B1"], size=15) + 10
        _paras(
            page, y, [[f"{NAMES[i]} {SENT} number {i}.", "A second line of the paragraph here."]]
        )
    doc.set_toc([[1, "Alpha", 1], [1, "Beta", 2], [2, "Section B1", 2], [1, "Gamma", 3]])
    d = extract_pdf(_save(doc, tmp_path))
    assert [c.title for c in d.chapters] == ["Alpha", "Beta", "Gamma"]
    beta = d.chapters[1].blocks
    assert beta[0] == Heading("Beta", 0)
    assert Heading("Section B1", 1) in beta
    assert beta.index(Heading("Section B1", 1)) < beta.index(
        next(b for b in beta if isinstance(b, Paragraph))
    )
    # in-text title lines are not duplicated as paragraphs
    assert "Alpha" not in _all_text(d).split("\n")
    assert "Section B1" not in _all_text(d)
    assert d.source_type == "pdf"
    assert d.language is None


def test_outline_title_not_found_goes_to_top_of_page(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    _paras(page, 100, [[SENT + "."]])
    doc.set_toc([[1, "Missing Title", 1]])
    d = extract_pdf(_save(doc, tmp_path))
    assert d.chapters[0].blocks[0] == Heading("Missing Title", 0)
    assert SENT in _all_text(d)


def test_font_size_headings_without_outline(tmp_path):
    doc = pymupdf.open()
    p1 = doc.new_page()
    _write(p1, 100, ["Chapter One"], size=22)
    y = _write(p1, 150, ["Opening Section"], size=16)
    _paras(p1, y + 10, [[SENT + ".", "Second line of body text goes here."]])
    p2 = doc.new_page()
    _write(p2, 100, ["Chapter Two"], size=22)
    _paras(p2, 150, [[SENT + " again.", "More body text goes on this line."]])
    d = extract_pdf(_save(doc, tmp_path))
    assert [c.title for c in d.chapters] == ["Chapter One", "Chapter Two"]
    assert Heading("Opening Section", 1) in d.chapters[0].blocks
    assert d.chapters[0].blocks[0] == Heading("Chapter One", 0)


def test_no_headings_gives_single_chapter(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    _paras(page, 100, [[SENT + "."], [SENT + " again."]])
    d = extract_pdf(_save(doc, tmp_path, "plain-name.pdf"))
    assert len(d.chapters) == 1
    assert d.chapters[0].title is None
    assert len(_texts(d, Paragraph)) == 2
    assert d.title == "plain-name"  # stem fallback


def test_running_headers_footers_and_page_numbers_removed(tmp_path):
    doc = pymupdf.open()
    for i in range(1, 5):
        page = doc.new_page()
        page.insert_text((72, 35), "The Great Book - Chapter", fontsize=9)
        _paras(page, 120, [[f"Body paragraph {NAMES[i]} " + SENT + ".", "Another line of text."]])
        page.insert_text((300, 805), str(i), fontsize=9)
    d = extract_pdf(_save(doc, tmp_path))
    text = _all_text(d)
    assert "Great Book" not in text
    assert "805" not in text
    for i in range(1, 5):
        assert f"Body paragraph {NAMES[i]}" in text
    assert not any(t.strip().isdigit() for t in _texts(d, Paragraph))


@pytest.mark.parametrize("label", ["Page 7", "- 7 -", "7 | A Title", "vii"])
def test_page_number_variants_removed(tmp_path, label):
    doc = pymupdf.open()
    page = doc.new_page()
    _paras(page, 120, [[SENT + "."]])
    page.insert_text((250, 805), label, fontsize=9)
    d = extract_pdf(_save(doc, tmp_path))
    assert _all_text(d) == SENT + "."


def test_footnote_becomes_footnote_block_and_marker_removed(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    lead = "Augustine wrote about memory"
    page.insert_text((72, 100), lead, fontsize=BODY)
    x = 72 + pymupdf.get_text_length(lead, fontsize=BODY)
    page.insert_text((x, 96), "1", fontsize=7)
    page.insert_text((x + 5, 100), " in his Confessions.", fontsize=BODY)
    _write(page, 114, ["It is a long and winding road through time."])
    _paras(page, 160, [[SENT + "."]])
    page.insert_text((72, 700), "1 See Augustine, Confessions X.", fontsize=8)
    d = extract_pdf(_save(doc, tmp_path))
    blocks = d.chapters[0].blocks
    paras = _texts(d, Paragraph)
    assert paras[0].startswith("Augustine wrote about memory in his Confessions.")
    assert "memory1" not in paras[0] and "1 in" not in paras[0]
    notes = _texts(d, Footnote)
    assert notes == ["1. See Augustine, Confessions X."]
    # the footnote follows the paragraph that carried the marker, not the page end
    assert isinstance(blocks[1], Footnote)
    assert isinstance(blocks[2], Paragraph)


def test_footnote_without_marker_match_goes_to_end_of_page(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    _paras(page, 100, [[SENT + "."], [SENT + " again."]])
    page.insert_text((72, 700), "* An editorial remark.", fontsize=8)
    d = extract_pdf(_save(doc, tmp_path))
    blocks = d.chapters[0].blocks
    assert isinstance(blocks[-1], Footnote)
    assert blocks[-1].text.startswith("*")
    assert len(_texts(d, Paragraph)) == 2


def test_hyphenated_line_join(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    _write(page, 100, ["The wonderful exam-", "ple of care and the Berlin-", "Brandenburg gate."])
    d = extract_pdf(_save(doc, tmp_path))
    text = _all_text(d)
    assert "example" in text
    assert "Berlin-Brandenburg" in text  # uppercase after hyphen keeps the hyphen


def test_paragraph_split_by_gap_and_indent(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    _write(page, 100, ["First paragraph line one,", "and its second line."])
    _write(page, 100 + 2 * LEAD + 16, ["Second paragraph after a gap,", "and its second line."])
    y = 100 + 4 * LEAD + 32
    page.insert_text((72 + 24, y), "Indented third paragraph begins,", fontsize=BODY)
    page.insert_text((72, y + LEAD), "and wraps back to the margin.", fontsize=BODY)
    d = extract_pdf(_save(doc, tmp_path))
    paras = _texts(d, Paragraph)
    assert paras == [
        "First paragraph line one, and its second line.",
        "Second paragraph after a gap, and its second line.",
        "Indented third paragraph begins, and wraps back to the margin.",
    ]


def test_paragraph_continued_across_page_break(tmp_path):
    doc = pymupdf.open()
    p1 = doc.new_page()
    _paras(p1, 100, [["A short opening paragraph that ends."]])
    _write(p1, 150, ["This sentence runs right to the bottom of the page and"])
    p2 = doc.new_page()
    _write(p2, 100, ["continues on the next page until it finishes."])
    _paras(p2, 130, [["Next paragraph starts fresh."]])
    d = extract_pdf(_save(doc, tmp_path))
    paras = _texts(d, Paragraph)
    assert paras == [
        "A short opening paragraph that ends.",
        (
            "This sentence runs right to the bottom of the page and "
            "continues on the next page until it finishes."
        ),
        "Next paragraph starts fresh.",
    ]


def test_unfinished_sentence_survives_extra_leading_or_smaller_line(tmp_path):
    # Real books: a line holding "√n" pushes the next one down, and a line of inline code is
    # set smaller; neither should split the sentence (SICP, "the num- / ber of steps").
    doc = pymupdf.open()
    page = doc.new_page()
    y = _write(page, 100, [SENT, SENT, "and the divisors stop at the root. Consequently, the num-"])
    _write(page, y + 8, ["ber of steps grows like the square root of n."])
    y += 8 + LEAD + GAP
    y = _write(page, y, ["Here are the definitions"])
    _write(page, y, ["of balance and withdraw in a smaller face."], size=9)
    y += LEAD + GAP
    y = _write(page, y, ["The loop looks like this:"])
    _write(page, y + 8, ["print(x) for each item"])
    d = extract_pdf(_save(doc, tmp_path))
    paras = _texts(d, Paragraph)
    assert any("the number of steps grows" in p for p in paras), paras
    assert "Here are the definitions of balance and withdraw in a smaller face." in paras
    assert "The loop looks like this:" in paras  # a colon introduces a display
    assert "print(x) for each item" in paras


def test_no_join_across_page_when_sentence_ended(tmp_path):
    doc = pymupdf.open()
    p1 = doc.new_page()
    _write(p1, 100, ["This page ends with a full stop."])
    p2 = doc.new_page()
    _write(p2, 100, ["and this one starts lowercase anyway."])
    d = extract_pdf(_save(doc, tmp_path))
    assert len(_texts(d, Paragraph)) == 2


def test_two_column_reading_order(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    _write(page, 100, [f"left column line {i} of the text." for i in range(6)], x=50)
    _write(page, 100, [f"right column line {i} of the text." for i in range(6)], x=330)
    d = extract_pdf(_save(doc, tmp_path))
    text = _all_text(d)
    assert text.index("left column line 5") < text.index("right column line 0")


def test_metadata_title_and_author(tmp_path):
    doc = pymupdf.open()
    _paras(doc.new_page(), 100, [[SENT + "."]])
    doc.set_metadata({"title": "A Real Title", "author": "Jane Doe"})
    d = extract_pdf(_save(doc, tmp_path), title_hint="hint")
    assert d.title == "A Real Title"
    assert d.author == "Jane Doe"


@pytest.mark.parametrize("junk", ["", "Untitled", "Microsoft Word - draft.docx", "book.pdf"])
def test_junk_metadata_title_rejected(tmp_path, junk):
    doc = pymupdf.open()
    _paras(doc.new_page(), 100, [[SENT + "."]])
    doc.set_metadata({"title": junk})
    d = extract_pdf(_save(doc, tmp_path, "stem-name.pdf"), title_hint="From Hint")
    assert d.title == "From Hint"
    assert d.author is None
    doc2 = pymupdf.open()
    _paras(doc2.new_page(), 100, [[SENT + "."]])
    doc2.set_metadata({"title": junk})
    assert extract_pdf(_save(doc2, tmp_path, "stem-name.pdf")).title == "stem-name"


def test_title_from_largest_font_on_first_page(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    _write(page, 80, ["My Big Title"], size=24)
    _paras(page, 140, [[SENT + "."]])
    assert extract_pdf(_save(doc, tmp_path, "x.pdf")).title == "My Big Title"


def test_password_protected(tmp_path):
    doc = pymupdf.open()
    _paras(doc.new_page(), 100, [[SENT + "."]])
    out = tmp_path / "locked.pdf"
    doc.save(out, encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw="secret", owner_pw="owner")
    doc.close()
    with pytest.raises(ExtractError, match="password-protected"):
        extract_pdf(out)


def test_not_a_pdf(tmp_path):
    bad = tmp_path / "bad.pdf"
    bad.write_bytes(b"this is definitely not a pdf")
    with pytest.raises(ExtractError):
        extract_pdf(bad)


def test_empty_pdf_has_no_readable_text(tmp_path):
    doc = pymupdf.open()
    doc.new_page()
    with pytest.raises(ExtractError):
        extract_pdf(_save(doc, tmp_path))


def _scanned(tmp_path: Path, pages: int = 1) -> Path:
    src = pymupdf.open()
    page = src.new_page()
    _write(page, 100, ["Scanned text about the river bank and the quick brown fox."], size=20)
    pix = page.get_pixmap(dpi=200)
    out = pymupdf.open()
    for _ in range(pages):
        o = out.new_page()
        o.insert_image(o.rect, pixmap=pix)
    return _save(out, tmp_path, "scan.pdf")


def test_scanned_pdf_without_ocr_raises(tmp_path, monkeypatch):
    monkeypatch.setattr(pdf, "_resolve_tessdata", lambda explicit: None)
    with pytest.raises(ExtractError, match="needs OCR"):
        extract_pdf(_scanned(tmp_path, pages=2))


def test_minority_scanned_pages_are_skipped(tmp_path, monkeypatch):
    monkeypatch.setattr(pdf, "_resolve_tessdata", lambda explicit: None)
    doc = pymupdf.open()
    for i in range(3):
        _paras(doc.new_page(), 100, [[f"Real page {NAMES[i]} " + SENT + "."]])
    pix = pymupdf.open()
    pg = pix.new_page()
    _write(pg, 100, ["x"], size=20)
    img = pg.get_pixmap(dpi=50)
    blank = doc.new_page()
    blank.insert_image(blank.rect, pixmap=img)
    d = extract_pdf(_save(doc, tmp_path))
    assert "Real page Carol" in _all_text(d)


def test_tessdata_resolution(tmp_path, monkeypatch):
    monkeypatch.setenv("TESSDATA_PREFIX", str(tmp_path))
    assert pdf._resolve_tessdata(None) == tmp_path
    assert pdf._resolve_tessdata(tmp_path / "nope") is None
    assert pdf._resolve_tessdata(tmp_path) == tmp_path


@pytest.mark.ocr
def test_ocr_reads_scanned_page(tmp_path):
    d = extract_pdf(_scanned(tmp_path))
    assert "river" in _all_text(d).lower()


# ---- regressions found on real-world PDFs --------------------------------------------------------
def test_page_numbers_in_wide_margin_bands_removed(tmp_path):
    doc = pymupdf.open()
    for i, roman in enumerate(["iv", "v", "vi"]):
        page = doc.new_page()
        page.insert_text((300, 75), str(40 + i), fontsize=9)  # ~8.9% from the top of an A4 page
        _paras(page, 200, [[f"Page body {NAMES[i]} " + SENT + "."]])
        page.insert_text((300, 735), roman, fontsize=9)  # ~87% down
    text = _all_text(extract_pdf(_save(doc, tmp_path)))
    assert all(tok not in text.split() for tok in ("40", "41", "42", "iv", "v", "vi"))
    assert "Page body Carol" in text


def test_alternating_running_head_on_few_pages_removed(tmp_path):
    doc = pymupdf.open()
    for i in range(20):
        page = doc.new_page()
        if i in (3, 7, 11, 15):  # a head that appears on 20% of pages only
            page.insert_text((72, 60), f"Chapter {i}. The way of the program", fontsize=9)
        _paras(page, 200, [[f"Unique page text {chr(97 + i) * 6} " + SENT + "."]])
    text = _all_text(extract_pdf(_save(doc, tmp_path)))
    assert "The way of the program" not in text
    assert text.count("Unique page text") == 20


def test_dotted_section_numbers_and_bare_label_lines(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    _write(page, 100, ["3.2.1 The Rules for Evaluation"], size=15)
    y = _paras(page, 140, [[SENT + "."]])
    page.insert_text((72, y + 10), "3.1", fontsize=15)
    page.insert_text((120, y + 10), "Encoder and Decoder Stacks", fontsize=15)
    _paras(page, y + 40, [[SENT + " again."]])
    doc.set_toc(
        [
            [1, "3.2.1 The Rules for Evaluation", 1],
            [2, "3.1 Encoder and Decoder Stacks", 1],
        ]
    )
    d = extract_pdf(_save(doc, tmp_path))
    heads = [h.title for c in d.chapters for h in c.blocks if isinstance(h, Heading)]
    assert heads == ["3.2.1 The Rules for Evaluation", "3.1 Encoder and Decoder Stacks"]
    text = _all_text(d)
    assert "Rules for Evaluation" not in text
    assert "Encoder and Decoder" not in text
    assert "3.1" not in text.split()


def test_outline_prefers_heading_over_figure_label(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    _paras(page, 100, [[SENT + "."]])
    page.insert_text((72, 200), "Scaled Attention", fontsize=BODY)  # a figure label
    _paras(page, 260, [["Paragraph after the figure label."]])
    page.insert_text((72, 500), "Scaled Attention", fontsize=BODY, fontname="hebo")
    _paras(page, 540, [["Paragraph under the real heading."]])
    doc.set_toc([[1, "Scaled Attention", 1]])
    d = extract_pdf(_save(doc, tmp_path))
    blocks = [b for c in d.chapters for b in c.blocks]
    heading = blocks.index(Heading("Scaled Attention", 0))
    after = next(
        i for i, b in enumerate(blocks) if getattr(b, "text", "").startswith("Paragraph after")
    )
    assert heading > after


def test_hanging_indent_list_items_keep_wrapped_lines_together(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text(
        (72, 100), "1. First item that wraps onto another line with cor-", fontsize=BODY
    )
    page.insert_text((90, 114), "rections at the end.", fontsize=BODY)
    page.insert_text((72, 128), "2. Second item.", fontsize=BODY)
    d = extract_pdf(_save(doc, tmp_path))
    assert _texts(d, Paragraph) == [
        "1. First item that wraps onto another line with corrections at the end.",
        "2. Second item.",
    ]


def test_indent_after_full_width_line_does_not_split(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    full = "This line runs all the way across the text column of the page, edge to edge."
    _write(page, 100, [full, full, full])
    _write(page, 142, ["Another wrapped line."], x=90)
    d = extract_pdf(_save(doc, tmp_path))
    assert len(_texts(d, Paragraph)) == 1


def test_title_precedence_metadata_font_hint_stem(tmp_path):
    def make(meta_title: str, big: str | None) -> Path:
        doc = pymupdf.open()
        page = doc.new_page()
        if big:
            _write(page, 80, [big], size=24)
        _paras(page, 140, [[SENT + "."]])
        doc.set_metadata({"title": meta_title})
        return _save(doc, tmp_path, "stem.pdf")

    assert extract_pdf(make("Meta Title", "Big Title"), "Hint").title == "Meta Title"
    assert extract_pdf(make("", "Big Title"), "Hint").title == "Big Title"
    assert extract_pdf(make("ab", "draft.docx"), "Hint").title == "Hint"
    assert extract_pdf(make("", None)).title == "stem"


def test_glued_marker_in_normal_font_removed(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 100), "The early history", fontsize=BODY)
    x = 72 + pymupdf.get_text_length("The early history", fontsize=BODY)
    page.insert_text((x, 100), "1", fontsize=8)  # same baseline, just smaller
    page.insert_text((x + 5, 100), " of Lisp is told elsewhere.", fontsize=BODY)
    text = _all_text(extract_pdf(_save(doc, tmp_path)))
    assert text == "The early history of Lisp is told elsewhere."


def test_small_number_led_rows_are_not_footnotes(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    _write(page, 500, ["Body text before the table keeps going here."])
    page.insert_text((72, 514), "12 apples 15 pears", fontsize=8)  # table row, no gap
    page.insert_text((200, 600), "3 indented small line", fontsize=8)  # not at the margin
    d = extract_pdf(_save(doc, tmp_path))
    assert _texts(d, Footnote) == []
    assert "apples" in _all_text(d)


def test_drop_cap_merged_into_next_line(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 110), "T", fontsize=36)
    page.insert_text((105, 100), "he rest of the first line of text", fontsize=BODY)
    _write(page, 114, ["and a second line follows it."], x=105)
    d = extract_pdf(_save(doc, tmp_path))
    assert _texts(d, Paragraph) == [
        "The rest of the first line of text and a second line follows it."
    ]
    assert not any(isinstance(b, Heading) for c in d.chapters for b in c.blocks)


def test_rotated_sidebar_text_dropped(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    _paras(page, 100, [[SENT + "."]])
    page.insert_text((30, 500), "SIDEBAR NOISE TEXT", fontsize=BODY, rotate=90)
    assert "SIDEBAR" not in _all_text(extract_pdf(_save(doc, tmp_path)))


def test_contents_pages_and_noise_paragraphs_dropped(tmp_path):
    doc = pymupdf.open()
    p1 = doc.new_page()
    _write(p1, 100, ["Contents"], size=16)
    _write(p1, 140, [f"Section {NAMES[i]} " + ". " * 20 + str(i + 3) for i in range(5)])
    p2 = doc.new_page()
    y = _paras(p2, 100, [[SENT + "."], ["(1)"], ["N"]])
    y = _paras(p2, y, [[f"{w} {k}"] for k, w in enumerate(["alpha", "beta", "gamma", "delta"] * 2)])
    _paras(p2, y, [["A closing paragraph after the table."]])
    d = extract_pdf(_save(doc, tmp_path))
    assert _texts(d, Paragraph) == [SENT + ".", "A closing paragraph after the table."]


# ---- words must never be lost to the table / running-head filters -------------------------------
@pytest.mark.parametrize(
    "lines",
    [
        ["Anna Karenina", "Count Vronsky", "Stepan Oblonsky", "Darya Alexandrovna",
         "Konstantin Levin", "Kitty Shcherbatskaya", "Alexei Karenin"],
        ["Yes", "No", "Why", "Go on", "Never", "Perhaps", "Tomorrow", "Oh"],
        ["- Oui", "- Non", "- Peut-etre", "- Jamais", "- Demain", "- Pourquoi", "- Alors"],
    ],
)  # fmt: skip
def test_runs_of_short_word_lines_are_kept(tmp_path, lines):
    doc = pymupdf.open()
    page = doc.new_page()
    y = _paras(page, 100, [[SENT + "."]])
    _paras(page, y, [[ln] for ln in lines])
    text = _all_text(extract_pdf(_save(doc, tmp_path)))
    for ln in lines:
        assert ln in text


def test_numeric_table_run_is_dropped(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page()
    y = _paras(page, 100, [[SENT + "."]])
    _paras(page, y, [[c] for c in ["12.5", "7 B", "Jul-2021", "3.1 %", "-", "967", "22 d"]])
    assert _all_text(extract_pdf(_save(doc, tmp_path))) == SENT + "."


def test_refrain_at_page_bottom_is_not_a_running_head(tmp_path):
    doc = pymupdf.open()
    for i in range(5):
        page = doc.new_page()
        y = _paras(page, 100, [[f"Stanza {NAMES[i]} " + SENT + "."]])
        _paras(page, y, [["Nevermore, said the raven, nevermore."]])
    text = _all_text(extract_pdf(_save(doc, tmp_path)))
    assert text.count("Nevermore, said the raven") == 5


def test_french_dash_lines_are_not_table_cells():
    from anagnostes.extract.pdf import _drop_noise

    run = [
        Paragraph(f"— {w}")
        for w in ["Oui", "Non", "Peut-être", "Jamais", "Demain", "Pourquoi", "Alors"]
    ]
    assert _drop_noise(run) == run


def _cover_size(data: bytes) -> tuple[int, int]:
    import io

    from PIL import Image

    with Image.open(io.BytesIO(data)) as im:
        return im.size


def test_extractor_does_not_render_a_cover(tmp_path):
    doc = pymupdf.open()
    _paras(doc.new_page(), 100, [[f"{NAMES[0]} {SENT}."]])
    assert extract_pdf(_save(doc, tmp_path)).cover is None  # the pipeline renders books only


def test_render_cover_page_one(tmp_path):
    doc = pymupdf.open()
    page = doc.new_page(width=420, height=595)
    page.draw_rect(page.rect, color=None, fill=(0.6, 0.2, 0.1))
    _paras(page, 100, [[f"{NAMES[0]} {SENT}."]])
    doc.new_page(width=2000, height=300)  # later pages do not matter
    w, h = _cover_size(pdf.render_cover(_save(doc, tmp_path)))
    assert abs(h - 1000) <= 2 and abs(w - 706) <= 2


@pytest.mark.parametrize("size", [(2000, 600), (200, 700), (10, 5000)])
def test_render_cover_skips_extreme_aspect(tmp_path, size):
    doc = pymupdf.open()
    doc.new_page(width=size[0], height=size[1])
    assert pdf.render_cover(_save(doc, tmp_path)) is None


def test_render_cover_caps_pixels(tmp_path, monkeypatch):
    monkeypatch.setattr(pdf, "COVER_MAX_PIXELS", 250_000)
    doc = pymupdf.open()
    doc.new_page(width=900, height=600)
    w, h = _cover_size(pdf.render_cover(_save(doc, tmp_path)))
    assert w * h <= 252_000 and abs(w / h - 1.5) < 0.02


def test_render_cover_bad_file_is_none(tmp_path):
    bad = tmp_path / "bad.pdf"
    bad.write_bytes(b"%PDF-1.4 nonsense")
    assert pdf.render_cover(bad) is None
    assert pdf.render_cover(tmp_path / "missing.pdf") is None
