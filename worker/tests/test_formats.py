import json

import pytest

from anagnostes import formats as F
from anagnostes.models import (
    FootnoteUnit,
    ItemPlan,
    PartPlan,
    PartResult,
    Segment,
    SentenceUnit,
    TocEntry,
)


def _plan(n_parts=2):
    parts = []
    for p in range(1, n_parts + 1):
        parts.append(PartPlan(p, f"Chapter {p}", [
            SentenceUnit(f"Chapter {p}", [Segment(f"Chapter {p}")], 0, "heading"),
            SentenceUnit("“Come down,” he called.",
                         [Segment("Come down,", "dialogue"), Segment("he called.")], 1),
            FootnoteUnit("1. See Augustine, Confessions X.", 1),
            SentenceUnit("She came.", [Segment("She came.")], 2),
        ]))  # fmt: skip
    toc = [TocEntry(f"Chapter {p}", 0, p, 0) for p in range(1, n_parts + 1)]
    return ItemPlan("the-keeper-1a2b3c4d", "The Keeper", None, "book", "en", "expressive", "me",
                    "me_dialogue", parts, toc, "keeper.txt", "ab" * 32)  # fmt: skip


def test_timing_roundtrip_and_shape(tmp_path):
    plan = _plan(1)
    path = tmp_path / "part-001.json"
    F.write_timing(path, plan.parts[0].units, [(0.0, 1.234), (1.834, 3.0), (3.3, 4.56)])
    obj = json.loads(path.read_text(encoding="utf-8"))
    assert F.validate_timing(obj) == []
    s = [b for b in obj["blocks"] if b["type"] == "sentence"]
    assert [b["i"] for b in s] == [0, 1, 2]
    assert s[0]["end"] == 1.23 and s[1]["text"] == "“Come down,” he called."
    foot = next(b for b in obj["blocks"] if b["type"] == "footnote")
    assert set(foot) == {"type", "text", "paragraph"} and foot["paragraph"] == 1


def test_timing_rejects_bad_input(tmp_path):
    units = _plan(1).parts[0].units
    with pytest.raises(ValueError):
        F.write_timing(tmp_path / "x.json", units, [(0, 1), (1, 2)])  # 3 sentences, 2 spans
    with pytest.raises(ValueError):
        F.write_timing(tmp_path / "x.json", units, [(0, 1), (0.5, 2), (2, 3)])  # overlap
    assert not (tmp_path / "x.json").exists()
    bad = {"blocks": [{"type": "sentence", "i": 1, "text": "a", "start": 0, "end": 1,
                       "paragraph": 0},
                      {"type": "footnote", "text": "n", "paragraph": 0, "i": 3}]}  # fmt: skip
    errs = F.validate_timing(bad)
    assert any("expected i=0" in e for e in errs) and any("footnote must not" in e for e in errs)


def test_manifest(tmp_path):
    plan = _plan(2)
    parts = [PartResult(2, "Chapter 2", tmp_path / "b", tmp_path / "b", 20.04),
             PartResult(1, "Chapter 1", tmp_path / "a", tmp_path / "a", 10.06)]  # fmt: skip
    path = tmp_path / "manifest.json"
    F.write_manifest(path, plan, parts, "2026-12-01T20:00:00Z")
    m = json.loads(path.read_text(encoding="utf-8"))
    assert [p["index"] for p in m["parts"]] == [1, 2]
    assert m["parts"][0]["audio"] == "part-001.mp3" and m["parts"][1]["timing"] == "part-002.json"
    assert m["totalDuration"] == 30.1 and "converted" not in m
    assert m["toc"][1] == {"title": "Chapter 2", "level": 0, "part": 2, "sentence": 0}
    assert F.validate_manifest(m, sentence_counts={1: 3, 2: 3}) == []
    m["toc"][1]["sentence"] = 9
    assert any("beyond" in e for e in F.validate_manifest(m, sentence_counts={1: 3, 2: 3}))


def test_manifest_validation_catches_errors():
    errs = F.validate_manifest({"id": "x", "title": "t", "created": "c", "voice": "v",
                                "type": "novel", "language": "de", "engine": "simple",
                                "parts": [{"index": 2, "title": "a", "audio": "a.mp3",
                                           "timing": "a.json", "duration": 0}],
                                "totalDuration": 5, "toc": []})  # fmt: skip
    text = " ".join(errs)
    for needle in ("'type'", "'language'", "index must be 1", "files must be", "duration",
                   "totalDuration"):  # fmt: skip
        assert needle in text


def test_manifest_cover_and_color(tmp_path):
    from anagnostes.cover import PALETTE, fallback_color

    plan = _plan(1)
    parts = [PartResult(1, "Chapter 1", tmp_path / "a", tmp_path / "a", 10.0)]
    m = F.manifest_dict(plan, parts, "2026-12-01T20:00:00Z")
    assert "cover" not in m and m["color"] == fallback_color(plan.id) and m["color"] in PALETTE
    m = F.manifest_dict(plan, parts, "2026-12-01T20:00:00Z", cover="cover.jpg", color="#4a2e22")
    assert m["cover"] == "cover.jpg" and m["color"] == "#4a2e22"
    assert F.validate_manifest(m) == []
    path = tmp_path / "manifest.json"
    F.write_manifest(path, plan, parts, "2026-12-01T20:00:00Z", cover="cover.jpg", color="#123456")
    written = json.loads(path.read_text(encoding="utf-8"))
    assert (written["cover"], written["color"]) == ("cover.jpg", "#123456")
    for key, bad in [("cover", "../cover.jpg"), ("cover", "cover.png"), ("cover", "a/b.jpg"),
                     ("cover", 3), ("color", "red"), ("color", "#12345"), ("color", None)]:  # fmt: skip
        assert any(f"'{key}'" in e for e in F.validate_manifest({**m, key: bad})), (key, bad)
    # older manifests without the fields stay valid
    old = {k: v for k, v in m.items() if k not in ("cover", "color")}
    assert F.validate_manifest(old) == []


def test_part_filenames_width():
    assert F.part_filenames(7, 12) == ("part-007.mp3", "part-007.json")
    assert F.part_filenames(7, 1200) == ("part-0007.mp3", "part-0007.json")


def test_plan_roundtrip(tmp_path):
    plan = _plan(2)
    F.write_plan(tmp_path / "plan.json", plan)
    again = F.read_plan(tmp_path / "plan.json")
    assert again == plan
    assert isinstance(again.parts[0].units[2], FootnoteUnit)
    assert again.parts[0].units[1].segments[0].role == "dialogue"
