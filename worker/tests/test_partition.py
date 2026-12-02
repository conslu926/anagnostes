import dataclasses

import pytest

from anagnostes.config import load_config
from anagnostes.formats import manifest_dict, validate_manifest
from anagnostes.models import (
    Chapter,
    Document,
    Footnote,
    FootnoteUnit,
    Heading,
    ItemHints,
    Paragraph,
    PartResult,
    SentenceUnit,
)
from anagnostes.text.partition import PlanError, plan_item

SHA = "ab12cd34" * 8
SIMPLE = ItemHints(engine="simple")


@pytest.fixture
def cfg(tmp_path):
    voices = tmp_path / "voices"
    voices.mkdir()
    return dataclasses.replace(
        load_config(),
        voices_dir=voices,
        work_dir=tmp_path / "work",
        log_dir=tmp_path / "logs",
    )


def add_voice(cfg, name):
    (cfg.voices_dir / f"{name}.wav").write_bytes(b"RIFF")
    (cfg.voices_dir / f"{name}.txt").write_text("hello", encoding="utf-8")


def plan(doc, cfg, hints=None, **kw):
    return plan_item(doc, hints or ItemHints(), cfg, source_name="src.txt", source_sha256=SHA, **kw)


def article(*blocks, title="An Article", source_type="txt"):
    return Document(title, None, source_type, [Chapter(None, 0, list(blocks))])


def sentences(part):
    return [u for u in part.units if isinstance(u, SentenceUnit)]


# ---- type, engine, voice ------------------------------------------------------------------------
def test_article_vs_book(cfg):
    a = plan(article(Paragraph("One. Two.")), cfg)
    assert a.type == "article" and a.engine == "simple" and a.voice == "bm_lewis"
    two = Document(
        "Book",
        "Me",
        "md",
        [Chapter("A", 1, [Paragraph("Alpha.")]), Chapter("B", 1, [Paragraph("Beta.")])],
    )
    add_voice(cfg, "me")
    b = plan(two, cfg)
    assert b.type == "book" and b.engine == "expressive" and b.voice == "me"
    assert [p.title for p in b.parts] == ["A", "B"]
    assert b.id.endswith("-ab12cd34")
    epub = Document("E", None, "epub", [Chapter("Only", 0, [Paragraph("Text here.")])])
    assert plan(epub, cfg).type == "book"


def test_empty_chapters_dropped(cfg):
    doc = Document(
        "Book",
        None,
        "md",
        [
            Chapter("Empty", 0, [Heading("Empty", 0)]),
            Chapter("A", 0, [Paragraph("Alpha.")]),
            Chapter("B", 0, [Paragraph("Beta.")]),
        ],
    )
    add_voice(cfg, "me")
    p = plan(doc, cfg)
    assert [x.title for x in p.parts] == ["A", "B"]


def test_french_forces_simple_siwis(cfg):
    add_voice(cfg, "me")
    h = ItemHints(language="fr", engine="expressive")
    p = plan(article(Paragraph("Bonjour le monde.")), cfg, h)
    assert (p.engine, p.voice, p.language, p.dialogue_voice) == ("simple", "ff_siwis", "fr", None)


def test_expressive_voice_and_dialogue(cfg):
    add_voice(cfg, "me")
    doc = article(Paragraph("Hello there."))
    p = plan(doc, cfg, ItemHints(engine="expressive"))
    assert p.voice == "me" and p.dialogue_voice is None  # no me_dialogue yet
    add_voice(cfg, "me_dialogue")
    assert plan(doc, cfg, ItemHints(engine="expressive")).dialogue_voice == "me_dialogue"
    off = plan(doc, cfg, ItemHints(engine="expressive", dialogue=False))
    assert off.dialogue_voice is None
    cfg2 = dataclasses.replace(cfg, expressive=dataclasses.replace(cfg.expressive, dialogue=False))
    assert plan(doc, cfg2, ItemHints(engine="expressive")).dialogue_voice is None
    assert plan(doc, cfg, ItemHints(engine="simple")).dialogue_voice is None


def test_missing_expressive_voice_lists_available(cfg):
    add_voice(cfg, "alice")
    with pytest.raises(PlanError) as e:
        plan(article(Paragraph("Hello.")), cfg, ItemHints(engine="expressive", voice="bob"))
    assert "bob" in str(e.value) and "alice" in str(e.value)


def test_empty_document(cfg):
    with pytest.raises(PlanError, match="No readable text found"):
        plan(article(Heading("Only", 0), Footnote("n")), cfg)
    with pytest.raises(PlanError):
        plan(article(Paragraph("...")), cfg)


# ---- units, toc ---------------------------------------------------------------------------------
def test_units_paragraphs_footnotes_toc(cfg):
    doc = article(
        Footnote("early note"),
        Heading("Intro", 0),
        Paragraph("First sentence. Second one."),
        Footnote("1. A note."),
        Paragraph("Third."),
        Heading("Section", 1),
        Paragraph("Fourth."),
    )
    p = plan(doc, cfg)
    part = p.parts[0]
    kinds = [type(u).__name__ for u in part.units]
    assert kinds == [
        "FootnoteUnit", "SentenceUnit", "SentenceUnit", "SentenceUnit", "FootnoteUnit",
        "SentenceUnit", "SentenceUnit", "SentenceUnit",
    ]  # fmt: skip
    s = sentences(part)
    assert [x.paragraph for x in s] == [0, 1, 1, 2, 3, 4]
    assert [x.kind for x in s] == ["heading", "text", "text", "text", "heading", "text"]
    assert s[0].display == "Intro" and s[0].segments[0].text == "Intro"
    fns = [u for u in part.units if isinstance(u, FootnoteUnit)]
    assert [f.paragraph for f in fns] == [0, 1]
    assert [(t.title, t.level, t.part, t.sentence) for t in p.toc] == [
        ("Intro", 0, 1, 0),
        ("Section", 1, 1, 4),
    ]


def test_article_without_headings_has_empty_toc(cfg):
    assert plan(article(Paragraph("Just text.")), cfg).toc == []


def test_book_chapter_without_heading_gets_toc_entry(cfg):
    add_voice(cfg, "me")
    doc = Document(
        "B",
        None,
        "md",
        [
            Chapter("One", 0, [Paragraph("Alpha.")]),
            Chapter("Two", 0, [Heading("Two", 0), Paragraph("Beta. Gamma.")]),
        ],
    )
    p = plan(doc, cfg)
    assert [(t.title, t.part, t.sentence) for t in p.toc] == [("One", 1, 0), ("Two", 2, 0)]
    mf = manifest_dict(
        p, [PartResult(i, "t", None, None, 5.0) for i in (1, 2)], "2026-01-01T00:00:00Z"
    )
    assert validate_manifest(mf, {1: 1, 2: 3}) == []


def test_pronouncer_applied_to_spoken_only(cfg):
    class Pron:
        def apply(self, text, lang, engine):
            assert engine == "simple"
            return text.replace("Aquinas", "Ah-kwy-nus")

    p = plan(article(Paragraph("Aquinas wrote.")), cfg, pron=Pron())
    u = sentences(p.parts[0])[0]
    assert u.display == "Aquinas wrote." and u.segments[0].text == "Ah-kwy-nus wrote."


# ---- splitting ----------------------------------------------------------------------------------
def long_cfg(cfg, minutes):
    return dataclasses.replace(cfg, parts_max_minutes=minutes)


def test_split_at_headings(cfg):
    # limit = 0.2 min * 60 * 15 = 180 chars; each section is ~100 chars
    sec = "Word " * 19 + "end."
    blocks = []
    for i in range(4):
        blocks += [Heading(f"S{i}", 1), Paragraph(sec)]
    add_voice(cfg, "me")
    doc = Document(
        "Book", None, "md", [Chapter("Ch", 0, blocks), Chapter("Two", 0, [Paragraph("x y.")])]
    )
    p = plan(doc, long_cfg(cfg, 0.2), SIMPLE)
    assert [x.title for x in p.parts[:4]] == [
        "Ch",
        "Ch (continued)",
        "Ch (continued)",
        "Ch (continued)",
    ]
    assert p.parts[-1].title == "Two"
    for part in p.parts[:-1]:
        assert sum(len(u.display) for u in sentences(part)) <= 180
        assert sentences(part)[0].kind == "heading"
        assert part.units  # never empty
    assert [(t.title, t.part, t.sentence) for t in p.toc if t.title.startswith("S")] == [
        ("S0", 1, 0), ("S1", 2, 0), ("S2", 3, 0), ("S3", 4, 0)
    ]  # fmt: skip
    assert [x.index for x in p.parts] == list(range(1, len(p.parts) + 1))


def test_split_at_paragraphs_when_no_headings(cfg):
    paras = [Paragraph(f"Paragraph number {i} has some words in it, fine.") for i in range(12)]
    doc = article(*paras, Footnote("a note"))
    p = plan(doc, long_cfg(cfg, 0.2), SIMPLE)  # 180 chars
    assert len(p.parts) > 2
    assert p.parts[0].title == "An Article"
    assert all(x.title == "An Article (continued)" for x in p.parts[1:])
    total = sum(len(sentences(x)) for x in p.parts)
    assert total == 12
    for part in p.parts:
        assert sentences(part)
        assert sum(len(u.display) for u in sentences(part)) <= 180
        pars = [u.paragraph for u in sentences(part)]
        assert pars == list(range(len(pars)))  # contiguous from 0 per part
    assert isinstance(p.parts[-1].units[-1], FootnoteUnit)


def test_heading_only_section_stays_with_next(cfg):
    sec = "Word " * 19 + "end."
    blocks = [Paragraph(sec), Heading("Part I", 0), Heading("Chapter 1", 1), Paragraph(sec)]
    p = plan(article(*blocks), long_cfg(cfg, 0.2), SIMPLE)
    assert len(p.parts) == 2
    assert [u.display for u in sentences(p.parts[1])][:2] == ["Part I", "Chapter 1"]


# ---- TOC rules ----------------------------------------------------------------------------------
def toc_of(p):
    return [(t.title, t.level, t.part, t.sentence) for t in p.toc]


def test_chapter_entry_added_when_mid_chapter_heading(cfg):
    doc = Document(
        "B",
        None,
        "md",
        [
            Chapter("Ch1", 1, [Paragraph("Alpha."), Heading("Sec", 2), Paragraph("Beta.")]),
            Chapter("Ch2", 1, [Heading("Ch2", 1), Paragraph("Gamma.")]),
        ],
    )
    p = plan(doc, cfg, SIMPLE)
    assert toc_of(p) == [("Ch1", 1, 1, 0), ("Sec", 2, 1, 1), ("Ch2", 1, 2, 0)]


def test_heading_only_chapters_carried_forward(cfg):
    doc = Document(
        "B",
        None,
        "epub",
        [
            Chapter("Part I", 0, [Heading("Part I", 0)]),
            Chapter("Chapter 1", 1, [Heading("Chapter 1", 1), Paragraph("Alpha.")]),
            Chapter("Chapter 2", 1, [Paragraph("Beta.")]),
        ],
    )
    p = plan(doc, cfg, SIMPLE)
    assert toc_of(p) == [("Part I", 0, 1, 0), ("Chapter 1", 1, 1, 0), ("Chapter 2", 1, 2, 0)]
    mf = manifest_dict(
        p, [PartResult(i, "t", None, None, 5.0) for i in (1, 2)], "2026-01-01T00:00:00Z"
    )
    assert validate_manifest(mf, {1: 2, 2: 1}) == []


def test_continuation_parts_get_toc_entries(cfg):
    paras = [Paragraph(f"Paragraph number {i} has some words in it, fine.") for i in range(12)]
    p = plan(article(*paras), long_cfg(cfg, 0.2), SIMPLE)
    assert p.type == "book"  # an article that splits into several parts is a book
    assert len(p.parts) > 2
    for part in p.parts:
        assert any(t.part == part.index and t.sentence == 0 for t in p.toc)
    assert p.toc[1].title == "An Article (continued)"


def test_continuation_with_heading_at_start_has_no_extra_entry(cfg):
    sec = "Word " * 19 + "end."
    blocks = []
    for i in range(3):
        blocks += [Heading(f"S{i}", 1), Paragraph(sec)]
    p = plan(article(*blocks), long_cfg(cfg, 0.2), SIMPLE)
    assert [t.title for t in p.toc] == ["S0", "S1", "S2"]


def test_type_decided_after_split(cfg):
    add_voice(cfg, "me")
    p = plan(article(Paragraph("Short.")), cfg)
    assert (p.type, p.engine) == ("article", "simple")
    paras = [Paragraph(f"Paragraph number {i} has some words in it, fine.") for i in range(12)]
    big = plan(article(*paras), long_cfg(cfg, 0.2))
    assert (big.type, big.engine, big.voice) == ("book", "expressive", "me")
    forced = plan(article(*paras), long_cfg(cfg, 0.2), SIMPLE)
    assert forced.engine == "simple"


@pytest.mark.parametrize(
    ("source_type", "pages", "expected"),
    [
        ("pdf", 30, "book"),
        ("pdf", 29, "article"),
        ("pdf", None, "article"),  # page count unknown: decided by parts alone
        ("html", 300, "article"),  # the page rule is for PDFs only
    ],
)
def test_long_pdf_is_a_book_even_in_one_part(cfg, source_type, pages, expected):
    from anagnostes.scheduler import PDF_BOOK_PAGES

    assert PDF_BOOK_PAGES == 30
    add_voice(cfg, "me")
    doc = article(Paragraph("One short page. Two."), source_type=source_type)
    p = plan(doc, cfg, page_count=pages)
    assert len(p.parts) == 1 and p.type == expected
    assert p.engine == ("expressive" if expected == "book" else "simple")
    if expected == "book":  # every part of a book starts with a TOC entry
        assert [(t.title, t.part, t.sentence) for t in p.toc] == [("An Article", 1, 0)]
    else:
        assert p.toc == []


def test_voice_hint_ignored_for_simple_warns(cfg, caplog):
    with caplog.at_level("WARNING"):
        plan(article(Paragraph("Hello.")), cfg, ItemHints(voice="zed"))
    assert any("zed" in r.getMessage() for r in caplog.records)


def test_untitled_chapters_get_numbered_titles(cfg):
    doc = Document(
        "Book",
        None,
        "txt",
        [Chapter(None, 0, [Paragraph("Alpha.")]), Chapter("Two", 0, [Paragraph("Beta.")])],
    )
    p = plan(doc, cfg, SIMPLE)
    assert [pt.title for pt in p.parts] == ["Part 1", "Two"]
    assert p.toc[0].title == "Part 1"
    fr = plan(dataclasses.replace(doc, language="fr"), cfg, SIMPLE)
    assert fr.parts[0].title == "Partie 1"


def test_trailing_heading_only_chapter_is_dropped(cfg):
    doc = Document(
        "Book",
        None,
        "txt",
        [
            Chapter("One", 0, [Heading("One", 0), Paragraph("Alpha.")]),
            Chapter("Two", 0, [Heading("Two", 0), Paragraph("Beta.")]),
            Chapter("Appendix", 0, [Heading("Appendix", 0)]),
        ],
    )
    p = plan(doc, cfg, SIMPLE)
    assert [t.title for t in p.toc] == ["One", "Two"]
    assert (
        validate_manifest(
            manifest_dict(p, [PartResult(i + 1, "", "", "", 1.0) for i in range(2)], "now"),
            {1: 2, 2: 2},
        )
        == []
    )


# ---- Step 3 wiring: cleanup, dialogue, reference sections, language ------------------------------
def test_citations_and_markers_are_shown_but_not_spoken(cfg):
    p = plan(
        article(Paragraph("Grace perfects nature¹ (Aquinas 1265, 12). Next one.")), cfg, SIMPLE
    )
    u = sentences(p.parts[0])[0]
    assert "(Aquinas 1265, 12)" in u.display
    assert u.segments[0].text == "Grace perfects nature."


def test_marker_only_sentence_is_not_played(cfg):
    p = plan(article(Paragraph("Real words here. [12]")), cfg, SIMPLE)
    units = p.parts[0].units
    assert [u.display for u in sentences(p.parts[0])] == ["Real words here."]
    assert any(isinstance(u, FootnoteUnit) and u.text == "[12]" for u in units)


def test_dialogue_segments_only_with_dialogue_voice(cfg):
    add_voice(cfg, "me")
    text = '"Come down," her father called. "Now."'
    p = plan(article(Paragraph(text)), cfg, ItemHints(engine="expressive"))
    assert p.dialogue_voice is None
    assert all(len(u.segments) == 1 for u in sentences(p.parts[0]))
    add_voice(cfg, "me_dialogue")
    p = plan(article(Paragraph(text)), cfg, ItemHints(engine="expressive"))
    assert p.dialogue_voice == "me_dialogue"
    first, second = sentences(p.parts[0])
    assert [(s.text, s.role) for s in first.segments] == [
        ("Come down,", "dialogue"),
        ("her father called.", "narration"),
    ]
    assert second.segments[0].role == "dialogue"
    assert first.display == '"Come down," her father called.'


def test_open_quote_does_not_cross_paragraphs(cfg):
    add_voice(cfg, "me")
    add_voice(cfg, "me_dialogue")
    doc = article(Paragraph('"I never close this.'), Paragraph("Plain narration."))
    p = plan(doc, cfg, ItemHints(engine="expressive"))
    assert sentences(p.parts[0])[1].segments[0].role == "narration"


def test_reference_sections_are_not_read(cfg):
    doc = Document(
        "Book", None, "txt",
        [
            Chapter("One", 0, [Heading("One", 0), Paragraph("Alpha."),
                               Heading("References", 1), Paragraph("Smith, J. 2019. A book."),
                               Heading("After", 1), Paragraph("Beta.")]),
            Chapter("Two", 0, [Heading("Two", 0), Paragraph("Gamma.")]),
            Chapter("Bibliography", 0, [Heading("Bibliography", 0), Paragraph("Jones 2020.")]),
        ],
    )  # fmt: skip
    p = plan(doc, cfg, SIMPLE)
    spoken = [u.display for pt in p.parts for u in sentences(pt)]
    assert spoken == ["One", "Alpha.", "After", "Beta.", "Two", "Gamma."]
    assert [t.title for t in p.toc] == ["One", "After", "Two"]


FRENCH = (
    "Le matin, il est parti dans la ville avec les enfants de son frère. "
    "Elle était dans le jardin et nous avons parlé pendant une heure de la pluie et du temps. "
) * 30


def test_language_detected_from_text(cfg):
    p = plan(article(Paragraph(FRENCH)), cfg)
    assert p.language == "fr" and p.engine == "simple" and p.voice == cfg.simple.voice_fr


def test_language_hint_wins(cfg):
    p = plan(article(Paragraph(FRENCH)), cfg, ItemHints(language="en", engine="simple"))
    assert p.language == "en"


def test_file_language_used_for_short_text(cfg):
    doc = dataclasses.replace(article(Paragraph("Bonjour.")), language="fr")
    assert plan(doc, cfg, SIMPLE).language == "fr"
