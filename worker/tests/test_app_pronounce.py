"""Pronunciation fixes from the app (ARCHITECTURE §2.7): parsing, merging, layering, cache."""

import json
import logging
from pathlib import Path

from anagnostes.text import app_pronounce as ap
from anagnostes.text.pronounce import Pronouncer

T1 = "2026-12-08T12:00:00.000Z"
T2 = "2026-12-08T12:01:00.000Z"
T3 = "2026-12-08T12:02:00.000Z"


def e(say="x", updated=T1, deleted=False, **extra):
    return {"say": say, "updated": updated, "deleted": deleted, **extra}


def doc(**entries):
    return json.dumps({"version": 1, "entries": entries}).encode("utf-8")


def toml(tmp_path: Path, text: str) -> Pronouncer:
    f = tmp_path / "p.toml"
    f.write_text(text, encoding="utf-8")
    return Pronouncer.load(f)


# ---- parsing --------------------------------------------------------------------------------------
def test_parse_keeps_good_entries_and_logs_bad_ones(caplog):
    data = {
        "en:Mustang": e("mustang"),
        "fr:Pléiade": e("play ad"),
        "de:Haus": e("house"),  # unknown language
        "Mustang": e("m"),  # no language
        "en:" + "x" * 61: e("long"),  # written form too long
        "en:empty": e("  "),  # nothing to say
        "en:long say": e("y" * 201),
        "en:when": e("w", updated="yesterday"),
        "en:flag": e("f", deleted="no"),
        "en:notdict": "say this",
        "en:gone": {"updated": T1, "deleted": True},  # a tombstone needs no say
    }
    with caplog.at_level(logging.WARNING):
        got = ap.parse({"version": 1, "entries": data}, "state/pronunciations-a.json")
    assert set(got) == {"en:Mustang", "fr:Pléiade", "en:gone"}
    skipped = [r.getMessage() for r in caplog.records]
    assert len(skipped) == 8 and all("pronunciations-a.json" in m for m in skipped)


def test_bad_files_are_skipped(caplog):
    with caplog.at_level(logging.WARNING):
        assert ap.parse_bytes(b"{not json", "a") == {}
        assert ap.parse_bytes(b"[1, 2]", "b") == {}
        assert ap.parse_bytes(b'{"version": 1}', "c") == {}
        assert ap.parse_bytes(b'{"version": 2, "entries": {}}', "d") == {}
        assert ap.parse_bytes(b"\xff\xfe", "e") == {}
    assert len(caplog.records) == 5
    # a BOM is fine (written by some Windows tools)
    assert ap.parse_bytes(b"\xef\xbb\xbf" + doc(**{"en:a": e("b")}), "f") == {"en:a": e("b")}


# ---- merging --------------------------------------------------------------------------------------
def test_merge_newest_wins_per_key():
    a = {"en:Mustang": e("old", T1), "en:Only": e("a", T1)}
    b = {"en:Mustang": e("new", T2)}
    assert ap.merge(a, b) == {"en:Mustang": e("new", T2), "en:Only": e("a", T1)}
    assert ap.merge(b, a) == ap.merge(a, b)  # order of the files does not matter


def test_merge_tie_rules():
    live, gone = e("x", T1), e("x", T1, deleted=True)
    assert ap.merge({"en:k": live}, {"en:k": gone})["en:k"] == gone  # a deletion wins a tie
    assert ap.merge({"en:k": gone}, {"en:k": live})["en:k"] == gone
    small, big = e("aaa", T1), e("bbb", T1)  # then the larger canonical JSON
    assert ap.merge({"en:k": big}, {"en:k": small})["en:k"] == big
    assert ap.merge({"en:k": small}, {"en:k": big})["en:k"] == big
    # times are compared as times, not strings
    assert ap.merge({"en:k": e("a", "2026-12-08T13:00:00+01:00")},
                    {"en:k": e("b", "2026-12-08T12:00:00.001Z")})["en:k"]["say"] == "b"  # fmt: skip


def test_tombstone_can_be_overwritten_later():
    gone = e("x", T2, deleted=True)
    assert ap.merge({"en:k": gone}, {"en:k": e("y", T3)})["en:k"]["say"] == "y"
    assert ap.merge({"en:k": gone}, {"en:k": e("y", T1)})["en:k"] == gone


# ---- the live layer ---------------------------------------------------------------------------
def test_layer_drops_deleted_and_groups_capitals():
    merged = {
        "en:Mustang": e("mustang", T1),
        "en:mustang": e("MUS tang", T2),  # same word, newer: wins
        "en:Gone": e("g", T1, deleted=True),
        "fr:Pléiade": e(" play ad ", T1),
        "en:old  phrase": e("p", T1),
    }
    assert ap.layer(merged) == {
        "en": {"mustang": "MUS tang", "old phrase": "p"},
        "fr": {"Pléiade": "play ad"},
    }
    # a newer deletion of one spelling takes down the older live one too
    merged["en:MUSTANG"] = e("", T3, deleted=True)
    assert "mustang" not in ap.layer(merged)["en"]


# ---- layering over pronunciations.toml ----------------------------------------------------------
def test_app_entry_replaces_toml_entry_ignoring_capitals(tmp_path):
    base = toml(tmp_path, '[en]\n"mustang" = { say = "toml", ipa = "mˈʌstæŋ" }\n"Rome" = "Roam"\n')
    p = base.with_app({"en": {"Mustang": "app"}})
    assert p.apply("A mustang ran. MUSTANG!", "en") == "A app ran. App!"
    # the app layer has no ipa, so Kokoro English gets the respelling too
    assert p.apply("a mustang", "en", "simple") == "a app"
    assert p.apply("Rome", "en") == "Roam"  # other TOML entries stay
    assert len(p) == 2 and len(base) == 2  # the base dictionary is not changed
    assert base.apply("a mustang", "en", "expressive") == "a toml"


def test_app_entries_match_like_toml(tmp_path):
    p = Pronouncer.empty().with_app({"en": {"US": "you ess", "cf.": "compare", "Rome": "Roam"}})
    assert p.apply("US and us", "en") == "You ess and us"  # acronyms match exactly
    assert p.apply("See cf. this", "en") == "See compare this"
    assert p.apply("Romeo in Rome's walls", "en") == "Romeo in Roam's walls"  # whole words
    assert p.apply("US", "fr") == "US"  # per language


def test_deleted_app_entry_only_removes_the_app_layer(tmp_path):
    base = toml(tmp_path, '[en]\n"Mustang" = "toml"\n')
    merged = {"en:mustang": e("app", T1)}
    assert base.with_app(ap.layer(merged)).apply("Mustang", "en") == "App"
    merged["en:mustang"] = e("app", T2, deleted=True)
    assert base.with_app(ap.layer(merged)).apply("Mustang", "en") == "Toml"


def test_fingerprint_follows_the_app_layer(tmp_path):
    base = toml(tmp_path, '[en]\n"a" = "b"\n')
    assert base.with_app({}).fingerprint() == base.fingerprint()
    assert base.with_app({"en": {"c": "d"}}).fingerprint() != base.fingerprint()


# ---- cache --------------------------------------------------------------------------------------
def test_cache_round_trip_and_bad_cache(tmp_path, caplog):
    path = tmp_path / "state" / "pronunciations-app.json"
    assert ap.load_cache(path) == {} and ap.load_cache(None) == {}
    merged = {"en:Mustang": e("mustang"), "en:gone": e("g", deleted=True)}
    ap.save_cache(path, merged)
    assert ap.load_cache(path) == merged
    assert json.loads(path.read_text(encoding="utf-8"))["version"] == 1
    path.write_text("{broken", encoding="utf-8")
    with caplog.at_level(logging.WARNING):
        assert ap.load_cache(path) == {}


def test_newest_spelling_decides_even_when_it_is_a_tombstone(tmp_path):
    base = toml(tmp_path, '[en]\n"mustang" = "toml"\n')
    merged = {"en:mustang": e("app", T1), "en:Mustang": e("", T2, deleted=True)}
    assert ap.layer(merged)["en"] == {}  # no app fix for the word at all
    assert base.with_app(ap.layer(merged)).apply("a mustang", "en") == "a toml"
    merged["en:MUSTANG"] = e("again", T3)  # a newer live spelling brings it back
    assert ap.layer(merged)["en"] == {"MUSTANG": "again"}
