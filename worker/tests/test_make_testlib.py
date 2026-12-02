"""scripts/make-testlib.py draws covers for two test items so a rebuild keeps them."""

import importlib.util
import io
import json
import sys
from pathlib import Path

import pytest
from PIL import Image

from anagnostes import cover
from anagnostes.formats import validate_manifest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "make-testlib.py"


@pytest.fixture
def mt(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("make_testlib", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, "make_testlib", mod)  # dataclasses look the module up
    spec.loader.exec_module(mod)
    monkeypatch.setattr(mod, "OUT", tmp_path)
    return mod


def _item(out: Path, item_id: str, color: str = "#5b1e2d") -> Path:
    folder = out / item_id
    folder.mkdir()
    m = {
        "id": item_id,
        "title": "T",
        "author": None,
        "type": "book",
        "language": "en",
        "created": "2026-01-01T00:00:00Z",
        "engine": "simple",
        "voice": "bm_lewis",
        "totalDuration": 1.0,
        "parts": [
            {"index": 1, "title": "T", "audio": "part-001.mp3", "timing": "part-001.json",
             "duration": 1.0}
        ],
        "toc": [],
        "color": color,
    }  # fmt: skip
    (folder / "manifest.json").write_text(json.dumps(m, indent=1), encoding="utf-8")
    return folder


def _inp(mt, name):
    return next(i for i in mt.INPUTS if i.name == name)


@pytest.mark.parametrize(("name", "ratio"), [("clockmaker", 2 / 3), ("article-headings", 4 / 3)])
def test_cover_written_with_worker_colour(mt, tmp_path, name, ratio):
    folder = _item(tmp_path, "x-12345678")
    assert mt.apply_cover(_inp(mt, name), "x-12345678") is True
    jpg = (folder / "cover.jpg").read_bytes()
    assert jpg[:3] == b"\xff\xd8\xff" and len(jpg) <= cover.MAX_BYTES
    with Image.open(io.BytesIO(jpg)) as im:
        assert im.format == "JPEG" and max(im.size) <= 1000
        assert abs(im.size[0] / im.size[1] - ratio) < 0.01
    m = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    assert m["cover"] == "cover.jpg" and m["color"] == cover.cover_color(jpg)
    assert list(m)[-2:] == ["cover", "color"]  # the worker's key order
    assert validate_manifest(m) == []


def test_rebuild_is_idempotent(mt, tmp_path):
    folder = _item(tmp_path, "x-12345678")
    inp = _inp(mt, "clockmaker")
    mt.apply_cover(inp, "x-12345678")
    before = {p.name: (p.stat().st_mtime_ns, p.read_bytes()) for p in folder.iterdir()}
    assert mt.apply_cover(inp, "x-12345678") is False  # same drawing, same bytes
    after = {p.name: (p.stat().st_mtime_ns, p.read_bytes()) for p in folder.iterdir()}
    assert after == before


@pytest.mark.parametrize("name", ["short-parts", "article-plain", "french"])
def test_other_items_keep_no_cover(mt, tmp_path, name):
    folder = _item(tmp_path, "y-12345678")
    raw = (folder / "manifest.json").read_bytes()
    assert mt.apply_cover(_inp(mt, name), "y-12345678") is False
    assert not (folder / "cover.jpg").exists()
    assert (folder / "manifest.json").read_bytes() == raw
