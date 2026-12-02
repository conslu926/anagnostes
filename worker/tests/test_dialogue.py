import time

import pytest

from anagnostes.text.dialogue import split_dialogue


def roles(sentence: str, lang: str = "en", open_quote: str | None = None):
    segs, carry = split_dialogue(sentence, lang, open_quote)  # type: ignore[arg-type]
    return [(s.role, s.text) for s in segs], carry


def test_no_quotes_is_unchanged():
    s = "  Nothing to see here.  "
    assert roles(s) == ([("narration", s)], None)


def test_straight_double_with_tag():
    assert roles('"Come down," her father called.') == (
        [("dialogue", "Come down,"), ("narration", "her father called.")],
        None,
    )


def test_narration_dialogue_narration():
    out, carry = roles('He said, "Wait here." Then left.')
    assert out == [
        ("narration", "He said,"),
        ("dialogue", "Wait here."),
        ("narration", "Then left."),
    ]
    assert carry is None


def test_curly_double_with_apostrophes():
    out, _ = roles("“I don't know,” she said, “but I'll try.”")
    assert out == [
        ("dialogue", "I don't know,"),
        ("narration", "she said,"),
        ("dialogue", "but I'll try."),
    ]


@pytest.mark.parametrize(
    "s",
    [
        "It's the Joneses' dog, isn't it?",
        "'Tis the season, he thought.",
        "It was five o'clock, rock 'n' roll time.",
        "Back in the '90s we sang.",
        "Il habite à l'abbaye aujourd'hui.",
    ],
)
def test_apostrophes_are_not_quotes(s):
    assert roles(s, "fr" if "habite" in s else "en") == ([("narration", s)], None)


def test_curly_single_quotes():
    out, _ = roles("‘Who’s there?’ asked Tom.")
    assert out == [("dialogue", "Who’s there?"), ("narration", "asked Tom.")]


def test_straight_single_quotes():
    out, _ = roles("'I don't know,' she said.")
    assert out == [("dialogue", "I don't know,"), ("narration", "she said.")]


def test_nested_single_inside_double_stays_dialogue():
    out, _ = roles("“He said ‘run away now’ to me,” she whispered.")
    assert [r for r, _ in out] == ["dialogue", "narration"]
    assert "run away now" in out[0][1]


def test_french_guillemets():
    out, _ = roles("« Venez ici », dit-elle.", "fr")
    assert out == [("dialogue", "Venez ici"), ("narration", "dit-elle.")]


def test_french_guillemets_with_narrow_nbsp():
    out, _ = roles("« Venez ici » dit-elle.", "fr")
    assert out == [("dialogue", "Venez ici"), ("narration", "dit-elle.")]


def test_french_em_dash_with_incise():
    out, carry = roles("— Je ne sais pas, répondit-il, mais j'essaierai.", "fr")
    assert out == [
        ("dialogue", "Je ne sais pas,"),
        ("narration", "répondit-il,"),
        ("dialogue", "mais j'essaierai."),
    ]
    assert carry == "—"


def test_french_em_dash_incise_at_end():
    out, _ = roles("— Viens ici, dit-elle.", "fr")
    assert out == [("dialogue", "Viens ici,"), ("narration", "dit-elle.")]


def test_french_second_dash_closes_dialogue():
    out, carry = roles("— Je ne sais pas — dit-il — mais j'essaierai.", "fr")
    assert [r for r, _ in out] == ["dialogue", "narration", "dialogue"]
    assert carry == "—"


def test_french_dash_closed_then_narration_has_no_carry():
    out, carry = roles("— Viens — dit-il en riant.", "fr")
    assert out == [("dialogue", "Viens"), ("narration", "dit-il en riant.")]
    assert carry is None


def test_em_dash_ignored_in_english():
    s = "He waited — and waited."
    assert roles(s) == ([("narration", s)], None)


def test_em_dash_carry_over_in_french():
    out, carry = roles("Elle ne répondit pas.", "fr", "—")
    assert out == [("dialogue", "Elle ne répondit pas.")]
    assert carry == "—"


def test_carry_over_across_sentences():
    out, carry = roles('"This is long.')
    assert out == [("dialogue", "This is long.")]
    assert carry == '"'
    out, carry = roles('And it goes on."', "en", carry)
    assert out == [("dialogue", "And it goes on.")]
    assert carry is None


def test_carry_over_then_tag():
    out, carry = roles("it ends,” he said.", "en", "“")
    assert out == [("dialogue", "it ends,"), ("narration", "he said.")]
    assert carry is None


def test_stray_closing_mark_without_any_quote_is_left_alone():
    s = "It ended here.” Then more."
    assert roles(s) == ([("narration", s)], None)


def test_stray_closing_mark_dropped_when_sentence_has_a_quote():
    out, _ = roles('"Hi," he said.” Then more.')
    assert out == [("dialogue", "Hi,"), ("narration", "he said. Then more.")]


def test_scare_quote_is_narration():
    out, _ = roles('The word "hello" is short.')
    assert out == [("narration", "The word hello is short.")]


def test_one_word_with_comma_is_dialogue():
    out, _ = roles('"Yes," he said.')
    assert out == [("dialogue", "Yes,"), ("narration", "he said.")]


def test_long_quote_without_punctuation_is_dialogue():
    out, _ = roles('He said "this is quite a long phrase" firmly.')
    assert [r for r, _ in out] == ["narration", "dialogue", "narration"]


def test_only_marks_inside_gives_narration_fallback():
    out, _ = roles('"—"')
    assert out == [("narration", "—")] or [r for r, _ in out] == ["narration"]


@pytest.mark.parametrize("s", ['He is 5" tall.', '5" by 6" board', 'A 12" ruler, he said.'])
def test_straight_quote_after_digit_is_not_a_mark(s):
    assert roles(s) == ([("narration", s)], None)


def test_linear_time_on_many_single_quote_candidates():
    s = "x 'a " * 40000 + "y"
    start = time.perf_counter()
    split_dialogue(s, "en")
    assert time.perf_counter() - start < 1.0


@pytest.mark.parametrize(
    ("s", "expected"),
    [
        ('He called it "bad".', "He called it bad."),
        ("He sang 'Hello' and 'Goodbye'.", "He sang Hello and Goodbye."),
        ('The "foo" ("bar") end.', "The foo (bar) end."),
    ],
)
def test_punctuation_after_closing_quote_is_kept(s, expected):
    assert roles(s) == ([("narration", expected)], None)


@pytest.mark.parametrize("s", ["'Cos he said so.", "'Ello, mate.", "'Tis done."])
def test_dialect_elisions_are_narration(s):
    assert roles(s) == ([("narration", s)], None)


def test_sentence_initial_single_without_closer_carries_when_it_runs_on():
    out, carry = roles("'This is long and goes on.")
    assert out == [("dialogue", "This is long and goes on.")]
    assert carry == "'"


def test_sentence_initial_single_without_closer_and_no_punctuation_is_narration():
    s = "'Wait for me"
    assert roles(s) == ([("narration", s)], None)


def test_em_dash_ending_in_speech_tag_does_not_carry():
    out, carry = roles("— Bonjour, dit-il.", "fr")
    assert out == [("dialogue", "Bonjour,"), ("narration", "dit-il.")]
    assert carry is None


def test_em_dash_initial_dash_starts_new_line_even_when_carrying():
    out, carry = roles("— Bonjour.", "fr")
    assert (out, carry) == ([("dialogue", "Bonjour.")], "—")
    out, carry = roles("— Salut.", "fr", carry)
    assert (out, carry) == ([("dialogue", "Salut.")], "—")


def test_nested_single_inside_double_with_tag():
    out, _ = roles("\"Tell him 'go' now,\" she said.")
    assert out == [("dialogue", "Tell him 'go' now,"), ("narration", "she said.")]


def test_guillemets_mid_sentence():
    out, _ = roles("Il dit « oui » puis partit.", "fr")
    assert out == [("narration", "Il dit"), ("dialogue", "oui"), ("narration", "puis partit.")]


def test_incise_with_dit_on():
    out, _ = roles("— Il est parti, dit-on, hier.", "fr")
    assert out == [
        ("dialogue", "Il est parti,"),
        ("narration", "dit-on,"),
        ("dialogue", "hier."),
    ]


def test_hyphenated_imperative_is_not_an_incise():
    out, _ = roles("— Oui, allons-nous-en vite.", "fr")
    assert out == [("dialogue", "Oui, allons-nous-en vite.")]


@pytest.mark.parametrize(
    ("s", "lang"), [("He paused — then left.", "en"), ("Il hésita — puis partit.", "fr")]
)
def test_mid_sentence_dash_without_leading_dash_is_narration(s, lang):
    assert roles(s, lang) == ([("narration", s)], None)
