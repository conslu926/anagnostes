import json
from pathlib import Path

import pytest

from anagnostes.text.sentences import split_sentences

PASSAGE = Path(__file__).resolve().parents[2] / "bakeoff" / "passage.json"


@pytest.mark.parametrize("lang", ["en", "fr"])
def test_bakeoff_sentences_stay_whole(lang):
    data = json.loads(PASSAGE.read_text(encoding="utf-8"))
    for i, s in enumerate(data[lang]):
        if i == 0 or (lang == "en" and i == 11):
            continue
        assert split_sentences(s, lang) == [s]


def test_bakeoff_quote_and_heading_split():
    en = json.loads(PASSAGE.read_text(encoding="utf-8"))["en"]
    assert split_sentences(en[0], "en") == ["Chapter Three.", "The Reader in the Cloister."]
    assert split_sentences(en[11], "en") == [
        '"Slowly.',
        'Augustine first, then the Rule of St. Benedict."',
    ]


def test_quoted_sentences_split():
    text = '"Read to me," the librarian said. "Slowly. Augustine first." He sat.'
    assert split_sentences(text, "en") == [
        '"Read to me," the librarian said.',
        '"Slowly.',
        'Augustine first."',
        "He sat.",
    ]


@pytest.mark.parametrize(
    "text",
    [
        "Mr. Smith met Dr. Jones and Prof. Brown at St. Mary's.",
        "See J. R. R. Tolkien and A. Smith for details.",
        "Pi is 3.14 and e is 2.72, roughly.",
        "He paused and then... nothing happened.",
        "Compare cf. Augustine, e.g. the Confessions, i.e. book X, viz. chapter 3.",
        "See pp. 12 and vol. IV for more, fig. 3 too, and Ps. 23.",
        "Smith et al. showed this in ca. 1990.",
        '"Will you?" he asked.',
        "She bought apples, pears, etc. and left.",
    ],
)
def test_en_no_split(text):
    assert split_sentences(text, "en") == [text]


def test_en_splits():
    assert split_sentences('"Stop." She ran.', "en") == ['"Stop."', "She ran."]
    assert split_sentences("It rained. Then it stopped! Why? Nobody knew.", "en") == [
        "It rained.",
        "Then it stopped!",
        "Why?",
        "Nobody knew.",
    ]
    assert split_sentences("He waited... Then he left.", "en") == ["He waited...", "Then he left."]
    assert split_sentences("It was over. 1945 had begun.", "en") == [
        "It was over.",
        "1945 had begun.",
    ]
    assert split_sentences("He said no. Then he left (quietly.) Next.", "en") == [
        "He said no.",
        "Then he left (quietly.)",
        "Next.",
    ]


def test_newlines_split_and_normalise():
    assert split_sentences("First line\n\n  Second   line  \n", "en") == [
        "First line",
        "Second line",
    ]
    assert split_sentences("", "en") == []
    assert split_sentences("... \n ?!", "en") == []


@pytest.mark.parametrize(
    "text",
    [
        "M. Dupont et Mme Martin parlent à Mlle Durand.",
        "Il est mort en 52 av. J.-C. pendant la guerre.",
        "Cela date du XIIe s. environ.",
        "Voir p. ex. Pascal, cf. Pensées.",
        "« Venez ici ! » dit-il.",
        "Mgr Dubois est arrivé avec MM. Leroy et Petit.",
    ],
)
def test_fr_no_split(text):
    assert split_sentences(text, "fr") == [text]


def test_fr_splits():
    assert split_sentences("Il pleut. Elle sort ! « Non. » Il rit.", "fr") == [
        "Il pleut.",
        "Elle sort !",
        "« Non. »",
        "Il rit.",
    ]
    assert split_sentences("Il est né en 50 apr. J.-C. Il mourut tard.", "fr") == [
        "Il est né en 50 apr. J.-C.",
        "Il mourut tard.",
    ]


def test_never_punctuation_only():
    for s in split_sentences('Hello. " . ! Fine.', "en"):
        assert any(c.isalnum() for c in s)


def test_many_abbreviations_are_linear_time():
    import time

    for text in ("Mr. Smith " * 20000, "A. B. " * 20000):
        t0 = time.perf_counter()
        out = split_sentences(text, "en")
        assert time.perf_counter() - t0 < 3
        assert out == [" ".join(text.split())]


def test_abbreviation_and_initials_splits_unchanged():
    assert split_sentences("Mr. Smith met J. R. R. Tolkien. He left.", "en") == [
        "Mr. Smith met J. R. R. Tolkien.",
        "He left.",
    ]
    assert split_sentences("See no. 5. Then stop.", "en") == ["See no. 5.", "Then stop."]
