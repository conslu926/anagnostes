"""Tests for text/clean.py: citations, footnote markers, reference titles, whitespace."""

from __future__ import annotations

import time

import pytest

from anagnostes.text.clean import (
    is_reference_section,
    normalize_whitespace,
    spoken_text,
    strip_citations,
    strip_footnote_markers,
)

CITATION_REMOVED = [
    ("It was so (Smith 2019).", "It was so."),
    ("It was so (Smith 2019, 45).", "It was so."),
    ("It was so (Smith 2019: 45–47).", "It was so."),
    ("It was so (Smith and Jones 2019).", "It was so."),
    ("It was so (Smith et al. 2019, p. 12).", "It was so."),
    ("It was so (Smith 2019; Jones 2020a).", "It was so."),
    ("It was so (see Smith 2019).", "It was so."),
    ("It was so (cf. Smith 2019).", "It was so."),
    ("It was so (e.g., Smith 2019).", "It was so."),
    ("It was so (Smith, 2019, pp. 3-5).", "It was so."),
    ("It was so (ibid.).", "It was so."),
    ("It was so (Ibid., 12).", "It was so."),
    ("It was so (ibid. 45).", "It was so."),
    ("It was so (op. cit., 3).", "It was so."),
    ("It was so (loc. cit.).", "It was so."),
    ("It was so (id. at 4).", "It was so."),
    ("Il le dit (ibid., p. 12).", "Il le dit."),
    ("Il le dit (op. cit.).", "Il le dit."),
    ("Il le dit (Dupont 2019, p. 45).", "Il le dit."),
    ("Il le dit (voir Dupont 2019).", "Il le dit."),
    ("Il le dit (cf. Dupont, 2019).", "Il le dit."),
    ("It was so [1].", "It was so."),
    ("It was so [12].", "It was so."),
    ("It was so [3, 4].", "It was so."),
    ("It was so [5–7].", "It was so."),
    ("It was so [1, p. 4].", "It was so."),
    ("It was so [a].", "It was so."),
    ("It was so (p. 45).", "It was so."),
    ("It was so (pp. 4–5).", "It was so."),
    ("It was so (Smith 2019) and then ended.", "It was so and then ended."),
    ("(Smith 2019) shows this.", "shows this."),
    ("He said (Smith 2019), (Jones 2020), too.", "He said, too."),
    ("It was so [1]. Next.", "It was so. Next."),
    ("[1]. Next", "Next"),
    ("[1] Next", "Next"),
    ("(Paris 1999) was said.", "was said."),
]


@pytest.mark.parametrize(("text", "expected"), CITATION_REMOVED)
def test_strip_citations_removes(text: str, expected: str) -> None:
    assert strip_citations(text) == expected


CITATION_KEPT = [
    "In 2019 (a bad year) we left.",
    "He was born in 1950 (or so).",
    "(see below)",
    "It was fine (for example, the 1990s).",
    "The war (1789–1799) was long.",
    "They moved (in 2019 they moved house and then left the country for good).",
    "Nineteen Eighty-Four (1984) is a novel.",
    "Casablanca (1942) is a film.",
    "Smith (2019) argues that it was so.",
    "Smith et al. (2019) argue it.",
    ". Already leading punctuation (Smith).",
    "The book (1984) is a novel.",
    "He left (In 2019).",
    "It happened (July 1789).",
    "It happened (Born 1950).",
    "It was (45) people.",
    "Interval [0, 1] is closed.",
    "The [a]pple fell.",
    "He wrote [sic] it.",
    "Call main() now.",
    "See (Chapter 3) for details.",
    "Plain text without anything special.",
    "",
]


@pytest.mark.parametrize("text", CITATION_KEPT)
def test_strip_citations_keeps(text: str) -> None:
    assert strip_citations(text) == text


def test_strip_citations_leaves_no_double_spaces_or_space_before_punctuation() -> None:
    out = strip_citations("One (Smith 2019) two (ibid.), three (Jones 2020); four (Smith 2019).")
    assert "  " not in out
    assert " ," not in out
    assert " ;" not in out
    assert out == "One two, three; four."


def test_strip_citations_no_empty_parens() -> None:
    assert strip_citations("Word ( (Smith 2019)) end.") == "Word end."


FOOTNOTE_REMOVED = [
    ("word.¹²", "word."),
    ("word¹ and more", "word and more"),
    ("word.ᵃ Next", "word. Next"),
    ("end.*", "end."),
    ("word†", "word†".replace("†", "")),
    ("word‡ next", "word next"),
    ("word§ next", "word next"),
    ("word¶", "word"),
    ("the end.12 Next", "the end. Next"),
    ("the end,3 next", "the end, next"),
    ("“quote”3", "“quote”"),
    ("“quote.”3 Then", "“quote.” Then"),
    ("He said (so)4 and left.", "He said (so) and left."),
    ("Really?7", "Really?"),
    ("It was so [12].", "It was so."),
    ("It was so[a].", "It was so."),
]


@pytest.mark.parametrize(("text", "expected"), FOOTNOTE_REMOVED)
def test_strip_footnote_markers_removes(text: str, expected: str) -> None:
    assert strip_footnote_markers(text) == expected


FOOTNOTE_KEPT = [
    "COVID19 spread.",
    "Water is H2O.",
    "Read John 3.16 today.",
    "Pi is 3.14.",
    "Meet at 10.30 tomorrow.",
    "See § 12 for details.",
    "* * *",
    "The F16 flew.",
    "Version 1.2.3 is out.",
    "See pp. 12. Then stop.",
    "See Fig.3 and No.5 and vol.2 here.",
    "2 * 3 = 6",
    "5*3 is 15",
    "**bold** text",
    "See §12 now.",
    "He was 1.80m tall, and 12 people came.",
    "In 1999. 12 people died.",
    "The end. 12 people came.",
    "He lives at H2O.3 street",
    "Chapter 3",
    "",
]


@pytest.mark.parametrize("text", FOOTNOTE_KEPT)
def test_strip_footnote_markers_keeps(text: str) -> None:
    assert strip_footnote_markers(text) == text


SPOKEN = [
    ("It was so (Smith 2019).¹ Next.", "It was so. Next."),
    ("Smith (2019) argues  that it\u00a0was so[1].", "Smith (2019) argues that it was so."),
    ("It was 5 m\u00b2 and 3 km\u00b2.", "It was 5 m\u00b2 and 3 km\u00b2."),
    (
        "Mc\u00b2 is x\u00b2 + y\u00b2 and E = mc\u00b2.",
        "Mc\u00b2 is x\u00b2 + y\u00b2 and E = mc\u00b2.",
    ),
    ("10\u2076 and x\u207b\u00b9", "10\u2076 and x\u207b\u00b9"),
    ("le 1\u1d49\u02b3 et le XIX\u1d49 si\u00e8cle", "le 1er et le XIXe si\u00e8cle"),
    ("M\u1d50\u1d49 Dupont", "Mme Dupont"),
    ("God\u00b9 said it\u00b3.", "God said it\u00b3."),
    ("He said word\u00b3 and left.", "He said word and left."),
    ("Gen.1 and Matt.5 and Ps.23 and Rom.8 agree.", "Gen.1 and Matt.5 and Ps.23 and Rom.8 agree."),
    ("Then.12 we left.", "Then.12 we left."),
    ("He left.12 Then (ibid., 12) he came back.*", "He left. Then he came back."),
    ("Plain sentence here.", "Plain sentence here."),
    ("In 2019 (a bad year) we left.", "In 2019 (a bad year) we left."),
    ("Read John 3.16 today.", "Read John 3.16 today."),
    ("  soft\u00adhyphen and\u200bzero  ", "softhyphen andzero"),
]


@pytest.mark.parametrize(("text", "expected"), SPOKEN)
def test_spoken_text(text: str, expected: str) -> None:
    assert spoken_text(text) == expected


REFERENCE_TITLES_TRUE = [
    "Bibliography",
    "Select Bibliography",
    "Selected Bibliography",
    "References",
    "Works Cited",
    "Sources",
    "Notes",
    "Endnotes",
    "Footnotes",
    "Further Reading",
    "Index",
    "Bibliographie",
    "Références",
    "Références bibliographiques",
    "Ouvrages cités",
    "REFERENCES",
    "references",
    "  Notes  ",
    "12. References",
    "IV. Bibliography",
    "3) Notes",
    "Chapitre 9 - Index".replace("Chapitre 9 - ", "9 - "),
    "Reférences",
    "References:",
    "External links",
    "See also",
    "Authority control",
    "Further reading",
    "Sources",
    "Liens externes",
    "Voir aussi",
    "Pour approfondir",
    "Œuvres citées",
    "Oeuvres citées",
]


@pytest.mark.parametrize("title", REFERENCE_TITLES_TRUE)
def test_is_reference_section_true(title: str) -> None:
    assert is_reference_section(title)


REFERENCE_TITLES_FALSE = [
    "Notes from Underground",
    "A Note on Sources and Method",
    "Indexing the Past",
    "Introduction",
    "Chapter 1",
    "Sources of the Nile",
    "Index of Prohibited Books",
    "Note",
    "Did Notes",
    "Mix Notes",
    "",
    "12.",
]


@pytest.mark.parametrize("title", REFERENCE_TITLES_FALSE)
def test_is_reference_section_false(title: str) -> None:
    assert not is_reference_section(title)


NORMALIZE = [
    ("a  b", "a b"),
    ("  a\tb\n\nc  ", "a b c"),
    ("a\u00a0b", "a b"),
    ("a\u00a0\u00a0 b", "a b"),
    ("co\u00adoperate", "cooperate"),
    ("a\u200bb\u200c\u200d\u2060\ufeffc", "abc"),
    ("« Bonjour\u202f! »", "« Bonjour\u202f! »"),
    ("« Bonjour\u202f! »  Oui", "« Bonjour\u202f! » Oui"),
    ("", ""),
    ("   ", ""),
]


@pytest.mark.parametrize(("text", "expected"), NORMALIZE)
def test_normalize_whitespace(text: str, expected: str) -> None:
    assert normalize_whitespace(text) == expected


SUPERSCRIPT_KEPT = [
    "5 m²",
    "3 km²",
    "x² + y²",
    "E = mc²",
    "10⁶",
    "x⁻¹",
    "V² here",
    "H₂O and 3km²",
]


@pytest.mark.parametrize("text", SUPERSCRIPT_KEPT)
def test_superscripts_in_maths_are_kept(text: str) -> None:
    assert strip_footnote_markers(text) == text


SUPERSCRIPT_NORMALISED = [
    ("1ᵉʳ", "1er"),
    ("XIXᵉ siècle", "XIXe siècle"),
    ("Mᵐᵉ Dupont", "Mme Dupont"),
]


@pytest.mark.parametrize(("text", "expected"), SUPERSCRIPT_NORMALISED)
def test_ordinal_superscripts_become_plain_letters(text: str, expected: str) -> None:
    assert strip_footnote_markers(text) == expected


SUPERSCRIPT_STRIPPED = [
    ("God¹ said", "God said"),
    ("word.¹²", "word."),
    ("word³", "word"),
    ("“quote”³", "“quote”"),
]


@pytest.mark.parametrize(("text", "expected"), SUPERSCRIPT_STRIPPED)
def test_superscript_markers_are_stripped(text: str, expected: str) -> None:
    assert strip_footnote_markers(text) == expected


def test_long_whitespace_run_before_paren_is_linear() -> None:
    text = " " * 500_000 + "("
    start = time.perf_counter()
    assert strip_citations(text) == text
    assert strip_footnote_markers(text) == text
    assert time.perf_counter() - start < 1.0


def test_long_whitespace_run_before_bracket_is_linear() -> None:
    text = "a" + " " * 500_000 + "["
    start = time.perf_counter()
    assert strip_citations(text) == text
    assert time.perf_counter() - start < 1.0


def test_long_whitespace_run_with_removal_is_linear() -> None:
    text = "a" + " " * 500_000 + "(Smith 2019) b" + " " * 500_000 + "()"
    start = time.perf_counter()
    strip_citations(text)
    assert time.perf_counter() - start < 1.0


@pytest.mark.parametrize("text", ["(x+y)² = x² + 2xy + y²", "the (a+b)³ term"])
def test_exponent_after_paren_is_kept(text):
    assert spoken_text(text) == text
