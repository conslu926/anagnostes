import pytest

from anagnostes.extract import ExtractError, extract
from anagnostes.models import Footnote, Heading, Paragraph


def write(tmp_path, name, content, enc="utf-8"):
    p = tmp_path / name
    p.write_bytes(content.encode(enc))
    return p


def paras(ch):
    return [b.text for b in ch.blocks if isinstance(b, Paragraph)]


GUTENBERG = """Pride and Prejudice

by Jane Austen


CHAPTER I.

It is a truth universally ac-
knowledged, that a single man in possession of a
good fortune, must be in want of a wife.

However little known the feelings or views of such a
man may be on his first entering a neighbourhood.


CHAPTER II.

Mr. Bennet was among the earliest of those who waited on Mr. Bingley.
"""


def test_gutenberg_chapters(tmp_path):
    doc = extract(write(tmp_path, "pp.txt", GUTENBERG))
    assert doc.title == "Pride and Prejudice" and doc.author == "Jane Austen"
    assert doc.source_type == "txt" and doc.language is None
    assert [c.title for c in doc.chapters] == ["CHAPTER I.", "CHAPTER II."]
    assert all(c.level == 0 for c in doc.chapters)
    assert doc.chapters[0].blocks[0] == Heading("CHAPTER I.", 0)
    p = paras(doc.chapters[0])
    assert p[0].startswith("It is a truth universally acknowledged, that a single man in")
    assert p[0].endswith("want of a wife.")
    assert "\n" not in p[1]


def test_caps_title_merges_and_parts(tmp_path):
    src = (
        "Part One\n\nChapter 1\n\nTEXT ONE\n\nHello there. More.\n\n"
        "Chapter Two: The Storm\n\nIt blew.\n\nPart Two\n\nChapter 3\n\nEnd of it.\n"
    )
    doc = extract(write(tmp_path, "b.txt", src), title_hint="Hinted")
    assert doc.title == "Hinted"
    heads = [(b.title, b.level) for c in doc.chapters for b in c.blocks if isinstance(b, Heading)]
    assert heads == [
        ("Part One", 0),
        ("Chapter 1. TEXT ONE", 1),
        ("Chapter Two: The Storm", 1),
        ("Part Two", 0),
        ("Chapter 3", 1),
    ]
    assert [c.title for c in doc.chapters] == ["Part One", "Part Two"]


def test_text_before_first_heading_is_own_chapter(tmp_path):
    src = "Preface text paragraph here.\n\nChapter 1\n\nOne.\n\nChapter 2\n\nTwo.\n"
    doc = extract(write(tmp_path, "x.txt", src), title_hint="T")
    assert [c.title for c in doc.chapters] == [None, "Chapter 1", "Chapter 2"]
    assert paras(doc.chapters[0]) == ["Preface text paragraph here."]


def test_no_headings(tmp_path):
    src = "A Short Note\n\nFirst paragraph is\nhere.\n\nSecond one.\n"
    doc = extract(write(tmp_path, "My Note.txt", src))
    assert doc.title == "A Short Note" and doc.author is None
    assert len(doc.chapters) == 1 and doc.chapters[0].title is None
    assert paras(doc.chapters[0]) == ["First paragraph is here.", "Second one."]


def test_title_falls_back_to_hint_then_stem(tmp_path):
    src = "This opening line is a full sentence with a period.\n\nAnd more.\n"
    p = write(tmp_path, "stem name.txt", src)
    assert extract(p).title == "stem name"
    assert extract(p, title_hint="Hint").title == "Hint"


def test_cp1252_curly_quotes(tmp_path):
    p = write(tmp_path, "c.txt", "Note\n\nHe said “hello” — it’s fine.\n", "cp1252")
    doc = extract(p)
    assert paras(doc.chapters[0]) == ["He said “hello” — it’s fine."]


def test_bom_and_zero_width(tmp_path):
    p = write(tmp_path, "z.txt", "﻿Title\n\nwo\u200brd one⁠.\n")
    doc = extract(p)
    assert doc.title == "Title" and paras(doc.chapters[0]) == ["word one."]


MD = """# My Article

by Someone Else

Intro with *emphasis*, **bold**, `code`, a [link](http://x.y/z) and an image ![alt](a.png)
<span>tag</span> text.

## Section A

- first item
- second [item](u)

> quoted line

```python
print("not read")
```

| a | b |
|---|---|
| 1 | 2 |

---

Setext Head
-----------

Closing paragraph.[^1]

[^1]: A note.
"""


def test_markdown(tmp_path):
    doc = extract(write(tmp_path, "a.md", MD))
    assert doc.title == "My Article" and doc.author == "Someone Else"
    assert doc.source_type == "md"
    assert [c.title for c in doc.chapters] == [None, "Section A", "Setext Head"]
    blocks = [b for c in doc.chapters for b in c.blocks]
    assert blocks[0] == Heading("My Article", 0)
    assert Heading("Section A", 1) in blocks and Heading("Setext Head", 1) in blocks
    texts = [b.text for b in blocks if isinstance(b, Paragraph)]
    assert texts == [
        "Intro with emphasis, bold, code, a link and an image tag text.",
        "first item",
        "second item",
        "quoted line",
        "Closing paragraph.",
    ]
    assert blocks[-1] == Footnote("A note.")
    assert not any("print" in b.text for b in blocks if hasattr(b, "text"))


def test_markdown_chapters_and_level_normalisation(tmp_path):
    src = "## One\n\ntext a\n\n### Sub\n\ntext b\n\n## Two\n\ntext c\n"
    doc = extract(write(tmp_path, "b.md", src))
    assert [c.title for c in doc.chapters] == ["One", "Two"]
    assert doc.chapters[0].level == 0
    assert Heading("Sub", 1) in doc.chapters[0].blocks
    assert doc.title == "b"


def test_errors(tmp_path):
    with pytest.raises(ExtractError):  # dispatched to the EPUB extractor: not a zip
        extract(write(tmp_path, "a.epub", "x"))
    with pytest.raises(ExtractError):
        extract(write(tmp_path, "a.docx", "x"))
    with pytest.raises(ExtractError, match="no readable text"):
        extract(write(tmp_path, "e.txt", "\n\n  \n"))


def test_lone_h1_title_splits_on_h2(tmp_path):
    src = "# Book\n\nintro\n\n## One\n\na\n\n## Two\n\nb\n"
    doc = extract(write(tmp_path, "t.md", src))
    assert doc.title == "Book"
    assert [c.title for c in doc.chapters] == [None, "One", "Two"]


def test_lone_part_keeps_heading_in_first_chapter(tmp_path):
    src = "Part One\n\nChapter 1\n\na.\n\nChapter 2\n\nb.\n"
    doc = extract(write(tmp_path, "p.txt", src), title_hint="T")
    assert [c.title for c in doc.chapters] == ["Chapter 1", "Chapter 2"]
    assert doc.chapters[0].blocks[:2] == [Heading("Part One", 0), Heading("Chapter 1", 1)]
    assert doc.chapters[0].level == 1


def test_lone_h1_no_preamble_keeps_title_heading(tmp_path):
    src = "# Book\n\n## One\n\na\n\n## Two\n\nb\n"
    doc = extract(write(tmp_path, "t2.md", src))
    assert doc.chapters[0].blocks[0] == Heading("Book", 0)
    assert [c.title for c in doc.chapters] == ["One", "Two"]


def test_join_lines_wrapped_no_blank_lines_is_fast(tmp_path):
    import time

    body = "\n".join(
        f"line {i} of some hard wrapped text that goes on and on" for i in range(20000)
    )
    p = write(tmp_path, "wrapped.txt", body)
    t0 = time.perf_counter()
    doc = extract(p)
    assert time.perf_counter() - t0 < 1.5
    assert len(paras(doc.chapters[0])) == 1


def test_dehyphenation_unchanged(tmp_path):
    doc = extract(
        write(tmp_path, "h.txt", "Intro line\n\nan exam-\nple of well-\nKnown things\n- x")
    )
    assert "example" in paras(doc.chapters[0])[-1]
    assert "well- Known" in paras(doc.chapters[0])[-1]


PG = """The Project Gutenberg eBook of Foo Bar

Title: Foo Bar
        or, The Long Subtitle

Author: Ann Writer

Language: English

*** START OF THE PROJECT GUTENBERG EBOOK FOO BAR ***

Produced by Some Volunteers and
the Online Team

CHAPTER I.

It was a dark and stormy night, and the rain fell in torrents.

CHAPTER II.

Morning came at last, grey and cold.

THE END

*** END OF THE PROJECT GUTENBERG EBOOK FOO BAR ***

Updated editions will replace the previous one.
"""


def test_gutenberg_boilerplate_stripped(tmp_path):
    doc = extract(write(tmp_path, "pg.txt", PG))
    assert doc.title == "Foo Bar" and doc.author == "Ann Writer"
    text = " ".join(getattr(b, "text", None) or b.title for ch in doc.chapters for b in ch.blocks)
    assert "Gutenberg" not in text and "Produced by" not in text
    assert "Updated editions" not in text and "Volunteers" not in text
    assert [c.title for c in doc.chapters] == ["CHAPTER I.", "CHAPTER II."]
    assert paras(doc.chapters[1])[-1] == "THE END"


def test_gutenberg_title_beats_filename_hint_and_old_marker_variant(tmp_path):
    src = (
        "Title: Old Book\nAuthor: Bob\n\n***START OF THIS PROJECT GUTENBERG EBOOK OLD BOOK***\n\n"
        "Some text here.\n\nMore text here.\n\n*** end of this project gutenberg ebook old book ***\n"
        "junk\n"
    )
    doc = extract(write(tmp_path, "pg123.txt", src), title_hint="pg123")
    assert doc.title == "Old Book" and doc.author == "Bob"
    assert "junk" not in paras(doc.chapters[0])[-1]


def test_gutenberg_short_first_line_is_kept(tmp_path):
    src = (
        "Title: Moby Dick\nAuthor: Herman Melville\n\n"
        "*** START OF THE PROJECT GUTENBERG EBOOK MOBY DICK ***\n\n"
        "Call me Ishmael\n\nSome years ago I went.\n\nAnd more here.\n"
    )
    doc = extract(write(tmp_path, "pg2701.txt", src))
    assert doc.title == "Moby Dick"
    assert paras(doc.chapters[0])[0] == "Call me Ishmael"


def test_gutenberg_repeated_title_line_is_dropped(tmp_path):
    src = (
        "Title: Moby Dick\n\n*** START OF THE PROJECT GUTENBERG EBOOK MOBY DICK ***\n\n"
        "MOBY-DICK\n\nSome years ago I went.\n\nAnd more here.\n"
    )
    doc = extract(write(tmp_path, "pg2701.txt", src))
    assert paras(doc.chapters[0]) == ["Some years ago I went.", "And more here."]


def test_gutenberg_start_only(tmp_path):
    src = "Title: T\n\n*** START OF THE PROJECT GUTENBERG EBOOK T ***\n\nA line.\n\nAnother line.\n"
    doc = extract(write(tmp_path, "s.txt", src))
    assert doc.title == "T"
    assert paras(doc.chapters[0]) == ["A line.", "Another line."]


def test_shouted_first_line_is_not_title(tmp_path):
    doc = extract(write(tmp_path, "a.txt", "NO! STOP!\n\nHe ran away from the house.\n"))
    assert doc.title == "a"
    assert paras(doc.chapters[0])[0] == "NO! STOP!"


def test_shouted_mid_text_is_not_heading(tmp_path):
    src = "Some intro line here.\n\nWHAT?\n\nHe did not answer.\n\nCHAPTER ONE\n\nText.\n"
    doc = extract(write(tmp_path, "w.txt", src))
    heads = [b.title for ch in doc.chapters for b in ch.blocks if isinstance(b, Heading)]
    assert "WHAT?" not in heads
    assert "WHAT?" in [t for ch in doc.chapters for t in paras(ch)]


def test_the_end_last_stays_paragraph_but_caps_heading_works(tmp_path):
    src = "Opening words of a book.\n\nTHE RETURN\n\nHe came back home.\n\nTHE END\n"
    doc = extract(write(tmp_path, "e.txt", src))
    blocks = [b for ch in doc.chapters for b in ch.blocks]
    assert any(isinstance(b, Heading) and b.title == "THE RETURN" for b in blocks)
    assert isinstance(blocks[-1], Paragraph) and blocks[-1].text == "THE END"
