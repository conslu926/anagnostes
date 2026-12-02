import pytest

from anagnostes.inputs import detect_input, parse_hints, read_url_file


def test_no_tags():
    h, name = parse_hints("Book.epub")
    assert (h.language, h.engine, h.voice, h.dialogue) == (None, None, None, True)
    assert name == "Book.epub"


def test_combined_tags_any_case_and_spaces():
    h, name = parse_hints("[FR][Expressive] [nodialogue] Title.epub")
    assert h.language == "fr" and h.engine == "expressive" and h.dialogue is False
    assert name == "Title.epub"


def test_voice_tag():
    h, name = parse_hints("[expressive:Me_2] X.pdf")
    assert h.engine == "expressive" and h.voice == "Me_2" and name == "X.pdf"


def test_unknown_tag_stays():
    h, name = parse_hints("[draft] [fr] X.txt")
    assert h.language is None and name == "[draft] [fr] X.txt"
    h, name = parse_hints("[fr][draft] X.txt")
    assert h.language == "fr" and name == "[draft] X.txt"


def test_conflict_last_wins():
    assert parse_hints("[fr][en] a.txt")[0].language == "en"
    assert parse_hints("[simple][expressive] a.txt")[0].engine == "expressive"


@pytest.mark.parametrize(
    "name,kind",
    [
        ("a.EPUB", "epub"),
        ("a.pdf", "pdf"),
        ("a.htm", "html"),
        ("a.html", "html"),
        ("a.txt", "txt"),
        ("a.md", "md"),
        ("a.markdown", "md"),
        ("a.url", "url"),
    ],
)
def test_detect_by_extension(tmp_path, name, kind):
    p = tmp_path / name
    p.write_text("hello world\n", encoding="utf-8")
    assert detect_input(p) == kind


def test_detect_unknown(tmp_path):
    p = tmp_path / "a.docx"
    p.write_text("x", encoding="utf-8")
    with pytest.raises(ValueError):
        detect_input(p)


def test_url_txt(tmp_path):
    p = tmp_path / "a.txt"
    p.write_text("\n  https://example.com/a?b=1  \n\n", encoding="utf-8")
    assert detect_input(p) == "url"
    assert read_url_file(p) == "https://example.com/a?b=1"
    p.write_text("https://example.com\nand more text\n", encoding="utf-8")
    assert detect_input(p) == "txt"
    with pytest.raises(ValueError):
        read_url_file(p)


def test_url_file(tmp_path):
    p = tmp_path / "x.url"
    p.write_text("[InternetShortcut]\r\nURL=https://example.com/x\r\n", encoding="utf-8")
    assert detect_input(p) == "url"
    assert read_url_file(p) == "https://example.com/x"
