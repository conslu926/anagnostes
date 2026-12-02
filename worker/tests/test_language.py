import pytest

from anagnostes.text.language import detect_language

EN = (
    "The old librarian walked slowly along the shelves, and he stopped at the end of the row. "
    "It was a book that his teacher had given to him, which he had not read for many years. "
    "She was not sure that this was the right time, but they went with him from the room."
)
FR = (
    "Le vieux bibliothécaire marchait lentement le long des étagères, et il s'arrêta au bout "
    "de la rangée. C'était un livre que son maître lui avait donné, qui n'avait pas été lu "
    "depuis longtemps. Elle n'était pas sûre que ce soit le bon moment, mais nous sommes "
    "partis avec lui dans la nuit."
)


def test_english_prose():
    assert detect_language(EN) == "en"


def test_french_prose():
    assert detect_language(FR) == "fr"


def test_typographic_apostrophes():
    assert detect_language(FR.replace("'", "’")) == "fr"


def test_english_with_french_quotation():
    text = (
        EN
        + " "
        + EN
        + ' He whispered, "Il est dans la maison et nous sommes avec les enfants," and '
        "that was all that he said to her."
    )
    assert detect_language(text) == "en"


def test_french_with_english_proper_names():
    text = (
        "Le voyage de Sherlock Holmes et de Dr Watson dans les rues de London était long. "
        "Il est parti avec une valise, mais elle n'était pas pleine. Nous sommes arrivés "
        "à Baker Street pour la nuit, et le détective a dit que ce n'était pas fini."
    )
    assert detect_language(text) == "fr"


@pytest.mark.parametrize("text", ["", "   ", "Hello", "1234 5678"])
def test_empty_or_short_defaults_to_en(text):
    assert detect_language(text) == "en"


def test_three_words_does_not_crash():
    assert detect_language("Le chat est") in ("en", "fr")


def test_french_book_with_long_english_introduction():
    assert detect_language(EN * 60 + FR * 200) == "fr"


def test_english_book_with_french_tail_outside_windows():
    # Only three windows are read, so a short French appendix at the very end is ignored.
    assert detect_language(EN * 400 + FR * 3) == "en"
