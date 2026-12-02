from pathlib import Path

import pymupdf

from anagnostes.scheduler import ARTICLE, BOOK, Scheduler, guess_priority, pdf_page_count


def test_guess_priority_by_type():
    pages = {"short.pdf": 3, "long.pdf": 30}
    count = lambda p: pages[p.name]
    assert guess_priority(Path("[fr] Roman.epub"), count) == BOOK
    assert guess_priority(Path("long.pdf"), count) == BOOK
    assert guess_priority(Path("short.pdf"), count) == ARTICLE
    for name in ("a.txt", "b.md", "c.html", "d.url"):
        assert guess_priority(Path(name), count) == ARTICLE


def test_unreadable_pdf_counts_as_article(tmp_path):
    bad = tmp_path / "bad.pdf"
    bad.write_bytes(b"not a pdf")
    assert guess_priority(bad) == ARTICLE


def test_real_pdf_page_count(tmp_path):
    doc = pymupdf.open()
    for _ in range(31):
        doc.new_page()
    p = tmp_path / "book.pdf"
    doc.save(str(p))
    doc.close()
    assert pdf_page_count(p) == 31
    assert guess_priority(p) == BOOK


def test_order_is_priority_then_arrival():
    s = Scheduler()
    s.add("b1", "book one", BOOK)
    s.add("a1", "article one", ARTICLE)
    s.add("b2", "book two", BOOK)
    s.add("a2", "article two", ARTICLE)
    assert not s.add("a1", "dup", ARTICLE)
    assert s.queued() == ["a1", "a2", "b1", "b2"]
    assert s.head() == ("a1", "article one")
    s.remove("a1")
    s.remove("a2")
    assert s.head() == ("b1", "book one")


def test_should_yield_only_for_better_priority():
    s = Scheduler()
    s.add("b1", None, BOOK)
    s.current = "b1"
    assert not s.should_yield()
    s.add("b2", None, BOOK)
    assert not s.should_yield()  # books wait their turn
    s.add("a1", None, ARTICLE)
    assert s.should_yield()
    s.current = "a1"
    assert not s.should_yield()  # nothing beats an article
    s.current = None
    assert not s.should_yield()


def test_should_yield_refreshes_first():
    s = Scheduler()
    s.add("b1", None, BOOK)
    s.current = "b1"
    s.refresh = lambda: s.add("a1", None, ARTICLE)
    assert s.should_yield()
