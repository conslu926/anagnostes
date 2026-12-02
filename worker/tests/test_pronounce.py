from pathlib import Path

import pytest

from anagnostes.text.pronounce import PronounceError, Pronouncer, unknown_symbols

REPO = Path(__file__).resolve().parents[2]


def make(tmp_path: Path, toml: str) -> Pronouncer:
    f = tmp_path / "p.toml"
    f.write_text(toml, encoding="utf-8")
    return Pronouncer.load(f)


def test_missing_file_is_empty(tmp_path):
    p = Pronouncer.load(tmp_path / "nope.toml")
    assert len(p) == 0
    assert p.apply("cf. this", "en") == "cf. this"


def test_bad_toml_names_line(tmp_path):
    with pytest.raises(PronounceError, match="line 2"):
        make(tmp_path, '[en]\n"a" = = "b"\n')


@pytest.mark.parametrize(
    "toml",
    [
        '[de]\n"a" = "b"\n',
        '[en]\n"a" = 3\n',
        '[en]\n"a" = { ipa = "x" }\n',
        '[en]\n"a b" = { say = "c", ipa = ["x", "y", "z"] }\n',
        '[en]\n"a" = { say = "c", ipa = "x y" }\n',
        '[en]\n"a" = { say = "c", foo = "x" }\n',
    ],
)
def test_invalid_entries(tmp_path, toml):
    with pytest.raises(PronounceError):
        make(tmp_path, toml)


def test_both_value_forms(tmp_path):
    p = make(tmp_path, '[en]\n"a" = "b"\n"c" = { say = "d", ipa = "ɛ" }\n')
    assert len(p) == 2
    assert p.apply("a c", "en") == "b d"
    assert p.apply("a c", "en", "simple") == "b [c](/ɛ/)"


def test_whole_words(tmp_path):
    p = make(tmp_path, '[en]\n"Rome" = "Roam"\n')
    assert p.apply("Romeo left Rome.", "en") == "Romeo left Roam."
    assert p.apply("Rome's walls, Rome-bound", "en") == "Roam's walls, Rome-bound"
    assert p.apply("Rome, Rome!", "en") == "Roam, Roam!"


def test_abbreviation_keeps_following_space(tmp_path):
    p = make(tmp_path, '[en]\n"cf." = "compare"\n')
    assert p.apply("See cf. page 3 (cf. Smith).", "en") == "See compare page 3 (compare Smith)."


def test_trailing_period_kept_at_sentence_end(tmp_path):
    p = make(tmp_path, '[en]\n"etc." = "et cetera"\n')
    assert p.apply("Bread, wine, etc.", "en") == "Bread, wine, et cetera."
    assert p.apply('He said "bread, etc."', "en") == 'He said "bread, et cetera."'
    assert p.apply("etc. and more", "en") == "et cetera and more"


def test_longest_first(tmp_path):
    p = make(tmp_path, '[en]\n"op." = "opus"\n"op. cit." = "opus citatum"\n')
    assert p.apply("see op. cit. and op. 5", "en") == "see opus citatum and opus 5"


def test_multiword_key_flexible_whitespace(tmp_path):
    p = make(tmp_path, '[en]\n"a priori" = "ah pree-or-ee"\n')
    assert p.apply("an a  priori\nclaim", "en") == "an ah pree-or-ee\nclaim"


def test_case_insensitive_and_capitalised_at_start(tmp_path):
    p = make(tmp_path, '[en]\n"ibidem" = "ib-id-em"\n"cf." = "compare"\n')
    assert p.apply("Ibidem, he said; ibidem.", "en") == "Ib-id-em, he said; ib-id-em."
    assert p.apply("Cf. page 2. CF. x", "en") == "Compare page 2. Compare x"


def test_case_sensitive_when_key_has_capital(tmp_path):
    p = make(tmp_path, '[en]\n"US" = "you ess"\n')
    assert p.apply("US and us", "en") == "You ess and us"


def test_capital_not_forced_when_respelling_starts_uppercase(tmp_path):
    p = make(tmp_path, '[en]\n"x" = "Ex"\n')
    assert p.apply("X", "en") == "Ex"


def test_single_pass(tmp_path):
    p = make(tmp_path, '[en]\n"a" = "b"\n"b" = "c"\n')
    assert p.apply("a b", "en") == "b c"


def test_languages_separate(tmp_path):
    p = make(tmp_path, '[en]\n"M." = "Mister"\n[fr]\n"M." = "Monsieur"\n')
    assert p.apply("M. Dupont", "fr") == "Monsieur Dupont"
    assert p.apply("M. Dupont", "en") == "Mister Dupont"


IPA_TOML = (
    '[en]\n"Aquinas" = { say = "uh-kwy-nus", ipa = "əˈkwaɪnəs" }\n'
    '"op. cit." = { say = "opus citatum", ipa = ["ˈOpəs", "kɪtˈɑːtəm"] }\n'
    '"Duns Scotus" = { say = "dunz skoh-tus", ipa = "dˈʌnz" }\n'
    '[fr]\n"Aquinas" = { say = "akinas", ipa = "əˈkwaɪnəs" }\n'
)


def test_ipa_only_for_simple_english(tmp_path):
    p = make(tmp_path, IPA_TOML)
    assert p.apply("Aquinas", "en", "simple") == "[Aquinas](/əˈkwaɪnəs/)"
    assert p.apply("Aquinas", "en", "expressive") == "Uh-kwy-nus"
    assert p.apply("Aquinas", "fr", "simple") == "Akinas"
    assert p.apply("Aquinas", "fr", "expressive") == "Akinas"


def test_multiword_ipa_list(tmp_path):
    p = make(tmp_path, IPA_TOML)
    assert p.apply("see op. cit.", "en", "simple") == "see [op](/ˈOpəs/) [cit](/kɪtˈɑːtəm/)."
    assert p.apply("see op. cit.", "en", "expressive") == "see opus citatum."


def test_multiword_key_with_single_ipa_falls_back(tmp_path):
    p = make(tmp_path, IPA_TOML)
    assert p.apply("Duns Scotus", "en", "simple") == "Dunz skoh-tus"


def test_fingerprint(tmp_path):
    a = make(tmp_path, '[en]\n"a" = "b"\n"c" = "d"\n')
    b = make(tmp_path, '[en]\n"c" = "d"\n"a" = "b"\n')
    c = make(tmp_path, '[en]\n"a" = "b"\n"c" = "e"\n')
    d = make(tmp_path, '[fr]\n"a" = "b"\n"c" = "d"\n')
    assert a.fingerprint() == b.fingerprint()
    assert a.fingerprint() != c.fingerprint()
    assert a.fingerprint() != d.fingerprint()
    assert a.fingerprint() != Pronouncer.empty().fingerprint()


def test_unknown_symbols():
    assert unknown_symbols("əˈkwaɪnəs") == set()
    assert unknown_symbols("x₫") == {"₫"}


def test_shipped_dictionary_loads_and_ipa_is_valid():
    p = Pronouncer.load(REPO / "pronunciations.toml")
    assert len(p) >= 40
    for entries in p._entries.values():
        for e in entries:
            for item in e.ipa:
                assert unknown_symbols(item) == set(), (e.key, item)
    assert p.apply("Cf. Smith", "en") == "Compare Smith"
    assert p.apply("M. Dupont", "fr") == "Monsieur Dupont"
    assert p.apply("see ibid.", "en", "simple") == "see [ibid](/ˈɪbɪdəm/)."


def test_multiword_headings_match_any_case(tmp_path):
    p = make(tmp_path, '[en]\n"Deo gratias" = "dayoh gratsiahs"\n')
    out = p.apply("DEO GRATIAS and deo gratias", "en")
    assert out == "Dayoh gratsiahs and dayoh gratsiahs"


def test_short_abbreviation_stays_case_sensitive(tmp_path):
    p = make(tmp_path, '[fr]\n"M." = "Monsieur"\n')
    assert p.apply("M. Dupont, 5 m. de haut", "fr") == "Monsieur Dupont, 5 m. de haut"


def test_ipa_sentence_final_period(tmp_path):
    p = make(tmp_path, '[en]\n"ibid." = { say = "ibbidem", ipa = "ˈɪbɪdəm" }\n')
    assert p.apply("He cited ibid.", "en", "simple") == "He cited [ibid](/ˈɪbɪdəm/)."
    assert p.apply("He cited ibid. here", "en", "simple") == "He cited [ibid](/ˈɪbɪdəm/) here"
    assert p.apply("He cited ibid.", "en") == "He cited ibbidem."


def test_possessive_goes_inside_markup(tmp_path):
    p = make(tmp_path, '[en]\n"Aquinas" = { say = "akwynus", ipa = "əkwˈInəs" }\n')
    assert p.apply("Aquinas's view", "en", "simple") == "[Aquinas's](/əkwˈInəsɪz/) view"
    assert p.apply("Aquinas’s view", "en", "simple") == "[Aquinas’s](/əkwˈInəsɪz/) view"
    assert p.apply("Aquinas's view", "en") == "Akwynus's view"


def test_possessive_voicing(tmp_path):
    p = make(
        tmp_path, '[en]\n"x" = { say = "y", ipa = "tˈɒlA" }\n"z" = { say = "y", ipa = "kˈɒt" }\n'
    )
    assert p.apply("x's", "en", "simple") == "[x's](/tˈɒlAz/)"
    assert p.apply("z's", "en", "simple") == "[z's](/kˈɒts/)"


def test_existing_markup_left_alone(tmp_path):
    p = make(tmp_path, '[en]\n"Aquinas" = { say = "akwynus", ipa = "əkwˈInəs" }\n')
    text = "[Aquinas](/əˈkwaɪnəs/) and Aquinas"
    assert p.apply(text, "en", "simple") == "[Aquinas](/əˈkwaɪnəs/) and [Aquinas](/əkwˈInəs/)"
    assert p.apply("[Aquinas](/x/)", "en") == "[Aquinas](/x/)"


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("See ibid. 12 now.", "See [ibid](/X/) 12 now."),
        ("(ibid.)", "([ibid](/X/).)"),
        ("He cited ibid.", "He cited [ibid](/X/)."),
        ("See ibid. and more.", "See [ibid](/X/) and more."),
    ],
)
def test_ipa_full_stop_only_at_sentence_end(tmp_path, text, expected):
    path = tmp_path / "p.toml"
    path.write_text('[en]\n"ibid." = { say = "ibbidem", ipa = "X" }\n', encoding="utf-8")
    assert Pronouncer.load(path).apply(text, "en", "simple") == expected
