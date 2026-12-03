import dataclasses
import itertools
import json
from pathlib import Path

import numpy as np
import pytest

from anagnostes import formats, pipeline
from anagnostes.config import load_config
from anagnostes.models import ItemHints
from anagnostes.text.partition import PlanError
from anagnostes.tts import registry

SR = 24000


class FakeEngine:
    name = "simple"
    model_id = "fake"
    sample_rate = SR

    def __init__(self):
        self.calls: list[tuple[str, list[str]]] = []
        self.fail_on: str | None = None  # raise when a text contains this

    def load(self):
        pass

    def unload(self):
        pass

    def voices(self, lang):
        return ["bm_lewis", "ff_siwis"]

    def synthesize(self, text, voice, lang, speed=1.0):
        return self.synthesize_batch([text], voice, lang, speed)[0]

    def synthesize_batch(self, texts, voice, lang, speed=1.0):
        self.calls.append((voice, list(texts)))
        out = []
        for t in texts:
            if self.fail_on and self.fail_on in t:
                raise RuntimeError("boom")
            n = max(int(0.01 * len(t) * SR), SR // 10)
            x = np.arange(n) / SR
            out.append((0.3 * np.sin(2 * np.pi * 220 * x)).astype(np.float32))
        return out

    @property
    def spoken(self):
        return [t for _, ts in self.calls for t in ts]


@pytest.fixture
def cfg(tmp_path):
    voices = tmp_path / "voices"
    voices.mkdir()
    return dataclasses.replace(
        load_config(), voices_dir=voices, work_dir=tmp_path / "work", log_dir=tmp_path / "logs"
    )


@pytest.fixture
def fake(monkeypatch):
    eng = FakeEngine()
    monkeypatch.setattr(registry, "get_engine", lambda name, cfg: eng)
    monkeypatch.setattr(registry, "unload_others", lambda keep: None)
    return eng


BOOK = """# My Book

by Some Author

## Chapter One

First para of one. It has two sentences.

Second para of one.[^1]

[^1]: A footnote that must not be spoken.

## Chapter Two

Alpha beta gamma. Delta.

## Chapter Three

Last chapter text here.
"""


def write(tmp_path, name, text):
    p = tmp_path / name
    p.write_text(text, encoding="utf-8")
    return p


def check_output(result, n_parts=None):
    manifest = json.loads(result.manifest.read_text(encoding="utf-8"))
    counts = {}
    for p in manifest["parts"]:
        timing = json.loads((result.out_dir / p["timing"]).read_text(encoding="utf-8"))
        assert formats.validate_timing(timing) == []
        sents = [b for b in timing["blocks"] if b["type"] == "sentence"]
        counts[p["index"]] = len(sents)
        assert (result.out_dir / p["audio"]).stat().st_size > 0
        assert abs(sents[-1]["end"] - p["duration"]) < 0.1
        for a, b in itertools.pairwise(sents):  # only the configured pauses between sentences
            gap = round(b["start"] - a["end"], 2)
            assert gap in (0.3, 0.6, 0.8), gap  # sentence / paragraph / heading pause
    assert formats.validate_manifest(manifest, counts) == []
    if n_parts is not None:
        assert len(manifest["parts"]) == n_parts
    return manifest


def test_convert_markdown_book(tmp_path, cfg, fake):
    src = write(tmp_path, "book.md", BOOK)
    msgs: list[str] = []
    res = pipeline.convert_item(
        src, ItemHints(engine="simple"), cfg, tmp_path / "out", progress=msgs.append
    )
    assert res.status == "done" and res.manifest == res.out_dir / "manifest.json"
    m = check_output(res, 3)
    assert m["type"] == "book" and m["engine"] == "simple" and m["voice"] == "bm_lewis"
    assert m["author"] == "Some Author" and m["created"].endswith("Z") and "converted" not in m
    assert [t["title"] for t in m["toc"]] == [
        "My Book",
        "Chapter One",
        "Chapter Two",
        "Chapter Three",
    ]
    assert abs(m["totalDuration"] - sum(p["duration"] for p in m["parts"])) < 0.2
    assert not any("footnote" in t for t in fake.spoken)  # footnote text never spoken
    timing = json.loads((res.out_dir / "part-001.json").read_text(encoding="utf-8"))
    assert any(b["type"] == "footnote" for b in timing["blocks"])
    assert msgs and "part 1/3" in msgs[0]
    # work dir keeps only the source
    wd = cfg.work_dir / m["id"]
    assert [p.name for p in wd.iterdir()] == ["source"]
    assert (wd / "source" / "book.md").is_file()


def test_convert_txt_article(tmp_path, cfg, fake):
    src = write(tmp_path, "note.txt", "A Short Note\n\nOne sentence here. Another one.\n\nMore.\n")
    res = pipeline.convert_item(src, ItemHints(), cfg, tmp_path / "out", title_hint="A Short Note")
    m = check_output(res, 1)
    assert m["type"] == "article" and m["toc"] == []
    assert res.seconds_audio > 0 and res.seconds_compute > 0
    # same paragraph -> sentence pause; different paragraph -> paragraph pause
    t = json.loads((res.out_dir / "part-001.json").read_text(encoding="utf-8"))["blocks"]
    assert round(t[1]["start"] - t[0]["end"], 2) == 0.3
    assert round(t[2]["start"] - t[1]["end"], 2) == 0.6


def test_no_text_is_plan_error(tmp_path, cfg, fake):
    from anagnostes.extract import ExtractError

    src = write(tmp_path, "empty.txt", "  \n")
    with pytest.raises((PlanError, ExtractError)):
        pipeline.convert_item(src, ItemHints(), cfg, tmp_path / "out")


def test_resume_skips_finished_parts(tmp_path, cfg, fake):
    src = write(tmp_path, "book.md", BOOK)
    out = tmp_path / "out"
    fake.fail_on = "Alpha"  # part 2
    with pytest.raises(RuntimeError):
        pipeline.convert_item(src, ItemHints(engine="simple"), cfg, out)
    assert not out.exists() or not list(out.rglob("part-*"))
    item = out / next(cfg.work_dir.iterdir()).name
    stage = next(cfg.work_dir.iterdir()) / "staging"  # parts are staged until all are done
    assert (stage / "part-001.mp3").is_file() and (stage / "part-001.json").is_file()
    assert not (stage / "part-002.mp3").exists() and not (item / "manifest.json").exists()
    first_mp3 = (stage / "part-001.mp3").read_bytes()

    fake.fail_on = None
    fake.calls.clear()
    res = pipeline.convert_item(src, ItemHints(engine="simple"), cfg, out)
    assert res.status == "done"
    assert not any("First para" in t for t in fake.spoken)  # part 1 not re-synthesized
    assert (item / "part-001.mp3").read_bytes() == first_mp3
    m = check_output(res, 3)
    assert "converted" not in m


def test_block_level_resume_uses_checkpoints(tmp_path, cfg, fake, monkeypatch):
    monkeypatch.setattr(pipeline, "BLOCK_SENTENCES", 3)
    text = "\n\n".join(f"Sentence number {i} is here." for i in range(8))
    src = write(tmp_path, "many.txt", "Many\n\n" + text + "\n")
    out = tmp_path / "out"
    fake.fail_on = "number 6"  # blocks 0,1 (sentences 0-5) succeed; block 2 fails
    with pytest.raises(RuntimeError):
        pipeline.convert_item(src, ItemHints(), cfg, out, title_hint="Many")
    chunks = list(cfg.work_dir.glob("*/part-001.chunks/*.npz"))
    assert sorted(p.name for p in chunks) == ["0000.npz", "0001.npz"]
    fake.fail_on = None
    fake.calls.clear()
    res = pipeline.convert_item(src, ItemHints(), cfg, out, title_hint="Many")
    spoken = fake.spoken
    assert spoken == ["Sentence number 6 is here.", "Sentence number 7 is here."]
    check_output(res, 1)
    t = json.loads((res.out_dir / "part-001.json").read_text(encoding="utf-8"))["blocks"]
    assert len([b for b in t if b["type"] == "sentence"]) == 8


def test_corrupt_checkpoint_is_redone(tmp_path, cfg, fake, monkeypatch):
    monkeypatch.setattr(pipeline, "BLOCK_SENTENCES", 2)
    src = write(tmp_path, "a.txt", "T\n\nOne here. Two here. Three here. Four here.\n")
    fake.fail_on = "Three"
    with pytest.raises(RuntimeError):
        pipeline.convert_item(src, ItemHints(), cfg, tmp_path / "out", title_hint="T")
    ck = next(cfg.work_dir.glob("*/part-001.chunks/0000.npz"))
    ck.write_bytes(b"garbage")
    fake.fail_on = None
    fake.calls.clear()
    res = pipeline.convert_item(src, ItemHints(), cfg, tmp_path / "out", title_hint="T")
    assert res.status == "done"
    assert "One here." in fake.spoken


def test_should_yield_between_parts(tmp_path, cfg, fake):
    src = write(tmp_path, "book.md", BOOK)
    out = tmp_path / "out"
    res = pipeline.convert_item(
        src, ItemHints(engine="simple"), cfg, out, should_yield=lambda: True
    )
    assert res.status == "yielded" and res.manifest is None
    stage = cfg.work_dir / res.item_id / "staging"
    assert (stage / "part-001.mp3").is_file()
    assert not (stage / "part-002.mp3").exists()
    assert not (res.out_dir / "manifest.json").exists()
    assert (cfg.work_dir / res.item_id / "plan.json").is_file()
    fake.calls.clear()
    res2 = pipeline.convert_item(src, ItemHints(engine="simple"), cfg, out)
    assert res2.status == "done"
    assert not any("First para" in t for t in fake.spoken)
    check_output(res2, 3)


def test_reconversion_keeps_created_and_sets_converted(tmp_path, cfg, fake):
    src = write(tmp_path, "note.txt", "T\n\nHello there. Again.\n")
    out = tmp_path / "out"
    r1 = pipeline.convert_item(src, ItemHints(), cfg, out, title_hint="T")
    m1 = json.loads(r1.manifest.read_text(encoding="utf-8"))
    # reconvert from the cached source in the work dir
    cached = cfg.work_dir / m1["id"] / "source" / "note.txt"
    fake.calls.clear()
    r2 = pipeline.convert_item(cached, ItemHints(), cfg, out, title_hint="T")
    m2 = check_output(r2, 1)
    assert m2["id"] == m1["id"] and m2["created"] == m1["created"]
    assert m2["converted"].endswith("Z")
    assert fake.calls  # it really re-synthesized
    assert cached.is_file()


def test_changed_voice_starts_fresh(tmp_path, cfg, fake):
    src = write(tmp_path, "note.txt", "T\n\nHello there.\n")
    out = tmp_path / "out"
    pipeline.convert_item(src, ItemHints(), cfg, out, title_hint="T")
    fake.calls.clear()
    pipeline.convert_item(src, ItemHints(language="fr"), cfg, out, title_hint="T")
    assert fake.calls and fake.calls[0][0] == "ff_siwis"


@pytest.mark.gpu
def test_gpu_kokoro_end_to_end(tmp_path, cfg):
    src = write(
        tmp_path,
        "gpu.txt",
        "A Small Test\n\nThe quick brown fox jumps over the lazy dog. It was a bright day.\n\n"
        "Meanwhile, in the library, the reader opened an old book. It smelled of dust.\n\n"
        "At last the evening came, and the lamps were lit one by one.\n",
    )
    eng = registry.get_engine("simple", cfg)
    eng.synthesize("Warm up.", "bm_lewis", "en")  # first call has ~17 s one-off cost
    res = pipeline.convert_item(
        src, ItemHints(engine="simple"), cfg, tmp_path / "out", title_hint="A Small Test"
    )
    m = check_output(res, 1)
    assert m["voice"] == "bm_lewis" and m["totalDuration"] > 10
    print(f"\nGPU x real time: {res.seconds_audio / res.seconds_compute:.2f}")


# ---- reconversion safety, voices, pauses --------------------------------------------------------
def test_failed_reconversion_keeps_old_item(tmp_path, cfg, fake):
    src = write(tmp_path, "note.txt", "T\n\nHello there. Again.\n")
    out = tmp_path / "out"
    r1 = pipeline.convert_item(src, ItemHints(), cfg, out, title_hint="T")
    before = {p.name: p.read_bytes() for p in r1.out_dir.iterdir()}
    cached = cfg.work_dir / r1.item_id / "source" / "note.txt"
    fake.fail_on = "Hello"
    with pytest.raises(RuntimeError):
        pipeline.convert_item(cached, ItemHints(language="fr"), cfg, out, title_hint="T")
    assert {p.name: p.read_bytes() for p in r1.out_dir.iterdir()} == before
    # a later successful run replaces it
    fake.fail_on = None
    r3 = pipeline.convert_item(cached, ItemHints(language="fr"), cfg, out, title_hint="T")
    m = check_output(r3, 1)
    assert m["language"] == "fr" and "converted" in m


def test_reconversion_removes_stale_parts(tmp_path, cfg, fake):
    src = write(tmp_path, "book.md", BOOK)
    out = tmp_path / "out"
    r1 = pipeline.convert_item(src, ItemHints(engine="simple"), cfg, out)
    assert (r1.out_dir / "part-003.mp3").is_file()
    cached = cfg.work_dir / r1.item_id / "source" / "book.md"
    # same source, one-part plan is impossible; fake a smaller plan by hiding the stale check
    (r1.out_dir / "part-004.mp3").write_bytes(b"x")
    (r1.out_dir / "part-004.json").write_text("{}", encoding="utf-8")
    r2 = pipeline.convert_item(cached, ItemHints(engine="simple"), cfg, out)
    assert not (r2.out_dir / "part-004.mp3").exists()
    check_output(r2, 3)


def test_dialogue_voice_and_piece_gaps(tmp_path, cfg, fake, monkeypatch):
    from anagnostes import pipeline as pl
    from anagnostes.models import Segment, SentenceUnit
    from anagnostes.text import partition

    real = partition.plan_item

    def fake_plan(*a, **k):
        plan = real(*a, **k)
        plan.dialogue_voice = "bm_george"
        part = plan.parts[0]
        part.units[0] = SentenceUnit(
            display='"Come down," her father called.',
            segments=[
                Segment("Come down", "dialogue"),
                Segment("her father called", "narration"),
                Segment("loudly now", "narration"),
            ],
            paragraph=0,
            kind="text",
        )
        return plan

    monkeypatch.setattr(pl, "plan_item", fake_plan)
    src = write(tmp_path, "d.txt", "T\n\nPlaceholder text.\n\nSecond one here.\n")
    res = pl.convert_item(src, ItemHints(), cfg, tmp_path / "out", title_hint="T")
    voices = {t: v for v, ts in fake.calls for t in ts}
    assert voices["Come down"] == "bm_george"
    assert voices["her father called"] == "bm_lewis" and voices["loudly now"] == "bm_lewis"
    # first sentence audio = 3 pieces + gaps: role switch, then same-role gap
    n = lambda t: max(int(0.01 * len(t) * SR), SR // 10)
    expect = (
        (n("Come down") + n("her father called") + n("loudly now")) / SR
        + cfg.audio.role_switch_gap_s
        + cfg.audio.piece_gap_s
    )
    blocks = json.loads((res.out_dir / "part-001.json").read_text(encoding="utf-8"))["blocks"]
    s0 = blocks[0]
    assert abs((s0["end"] - s0["start"]) - expect) < 0.011


def test_heading_pause(tmp_path, cfg, fake):
    src = write(tmp_path, "h.md", "# Doc\n\n## Head\n\nBody text here.\n")
    res = pipeline.convert_item(src, ItemHints(), cfg, tmp_path / "out", title_hint="Doc")
    blocks = json.loads((res.out_dir / "part-001.json").read_text(encoding="utf-8"))["blocks"]
    sents = [b for b in blocks if b["type"] == "sentence"]
    heads = [b for b in sents if b["text"] == "Head"]
    assert heads
    nxt = sents[sents.index(heads[0]) + 1]
    assert round(nxt["start"] - heads[0]["end"], 2) == cfg.audio.heading_pause_s


def test_ignored_voice_hint_warns(tmp_path, cfg, fake, caplog):
    src = write(tmp_path, "note.txt", "T\n\nHello there.\n")
    with caplog.at_level("WARNING"):
        pipeline.convert_item(
            src, ItemHints(voice="whoever"), cfg, tmp_path / "out", title_hint="T"
        )
    assert any("whoever" in r.getMessage() for r in caplog.records)


def test_crash_during_publish_leaves_no_stale_manifest(tmp_path, cfg, fake, monkeypatch):
    src = write(tmp_path, "book.md", BOOK)
    out = tmp_path / "out"
    r1 = pipeline.convert_item(src, ItemHints(engine="simple"), cfg, out)
    cached = cfg.work_dir / r1.item_id / "source" / "book.md"

    real_copy = pipeline.shutil.copy2

    def flaky_copy(a, b, *args, **kw):
        if Path(a).name == "part-002.mp3":
            raise OSError("disk full")
        return real_copy(a, b, *args, **kw)

    monkeypatch.setattr(pipeline.shutil, "copy2", flaky_copy)
    with pytest.raises(OSError):  # re-conversion (new language) crashes mid-publish
        pipeline.convert_item(cached, ItemHints(engine="simple", language="fr"), cfg, out)
    assert not (r1.out_dir / "manifest.json").exists()  # never an old manifest over new parts

    monkeypatch.setattr(pipeline.shutil, "copy2", real_copy)
    fake.calls.clear()
    res = pipeline.convert_item(cached, ItemHints(engine="simple", language="fr"), cfg, out)
    assert fake.calls == []  # everything was staged: it only re-publishes
    assert not list(res.out_dir.glob(".part-*.tmp"))
    assert check_output(res, 3)["language"] == "fr"


# ---- covers and colour ----------------------------------------------------------------------------
def _png(color=(255, 120, 20), size=(400, 600)) -> bytes:
    import io

    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, "PNG")
    return buf.getvalue()


def _with_cover(monkeypatch, data, source_type=None):
    """Make extraction attach `data` (a callable returning bytes or None) as the raw cover, and
    optionally pretend the document came from another source type (e.g. "url")."""
    real = pipeline.extract_mod.extract

    def fake(path, title_hint=None):
        doc = real(path, title_hint=title_hint)
        doc.cover = data()
        if source_type:
            doc.source_type = source_type
        return doc

    monkeypatch.setattr(pipeline.extract_mod, "extract", fake)


def _pdf(tmp_path, pages: list[str], name: str) -> Path:
    import pymupdf

    doc = pymupdf.open()
    for i, head in enumerate(pages):
        page = doc.new_page()
        page.insert_text((72, 100), head, fontsize=20)
        y = 140
        for k in range(3):
            page.insert_text(
                (72, y), f"{head} line {k} of the quick brown fox near the river bank.", fontsize=11
            )
            y += 14
    if len(pages) > 1:
        doc.set_toc([[1, h, i + 1] for i, h in enumerate(pages)])
    out = tmp_path / name
    doc.save(out)
    doc.close()
    return out


def test_no_cover_gets_palette_colour(tmp_path, cfg, fake):
    from anagnostes import cover

    src = write(tmp_path, "note.txt", "T\n\nHello there.\n")
    res = pipeline.convert_item(src, ItemHints(), cfg, tmp_path / "out", title_hint="T")
    m = check_output(res, 1)
    assert "cover" not in m and not (res.out_dir / "cover.jpg").exists()
    assert m["color"] == cover.fallback_color(m["id"]) and m["color"] in cover.PALETTE


def test_cover_published_with_muted_colour(tmp_path, cfg, fake, monkeypatch):
    from anagnostes import cover

    _with_cover(monkeypatch, _png)
    src = write(tmp_path, "book.md", BOOK)
    res = pipeline.convert_item(src, ItemHints(engine="simple"), cfg, tmp_path / "out")
    m = check_output(res, 3)
    assert m["cover"] == "cover.jpg"
    jpg = (res.out_dir / "cover.jpg").read_bytes()
    assert jpg[:3] == b"\xff\xd8\xff" and len(jpg) <= cover.MAX_BYTES
    assert m["color"] == cover.cover_color(jpg) and m["color"] not in cover.PALETTE
    assert [p.name for p in (cfg.work_dir / m["id"]).iterdir()] == ["source"]


def test_bad_cover_never_fails_conversion(tmp_path, cfg, fake, monkeypatch, caplog):
    from anagnostes import cover

    _with_cover(monkeypatch, lambda: b"definitely not an image")
    src = write(tmp_path, "note.txt", "T\n\nHello there.\n")
    with caplog.at_level("INFO"):
        res = pipeline.convert_item(src, ItemHints(), cfg, tmp_path / "out", title_hint="T")
    m = check_output(res, 1)
    assert "cover" not in m and m["color"] == cover.fallback_color(m["id"])
    assert any("cover" in r.getMessage() for r in caplog.records)


def test_cover_problem_while_normalising_is_logged_not_raised(tmp_path, cfg, fake, monkeypatch):
    from anagnostes import cover

    def boom(data):
        raise RuntimeError("decoder exploded")

    monkeypatch.setattr(cover, "normalize_cover", boom)
    _with_cover(monkeypatch, _png)
    src = write(tmp_path, "note.txt", "T\n\nHello there.\n")
    m = check_output(pipeline.convert_item(src, ItemHints(), cfg, tmp_path / "o", title_hint="T"))
    assert "cover" not in m


def test_pdf_article_has_no_cover_pdf_book_has_one(tmp_path, cfg, fake):
    article = _pdf(tmp_path, ["Short Paper"], "paper.pdf")
    r1 = pipeline.convert_item(article, ItemHints(), cfg, tmp_path / "out")
    m1 = check_output(r1)
    assert m1["type"] == "article" and "cover" not in m1
    assert not (r1.out_dir / "cover.jpg").exists()

    book = _pdf(tmp_path, ["Alpha Chapter", "Bravo Chapter", "Carol Chapter"], "book.pdf")
    r2 = pipeline.convert_item(book, ItemHints(engine="simple"), cfg, tmp_path / "out")
    m2 = check_output(r2)
    assert m2["type"] == "book" and m2["cover"] == "cover.jpg"
    from PIL import Image

    with Image.open(r2.out_dir / "cover.jpg") as im:
        assert im.format == "JPEG" and max(im.size) <= 1000 and im.size[1] > im.size[0]


def _jpeg_size(path: Path) -> tuple[int, int]:
    from PIL import Image

    with Image.open(path) as im:
        assert im.format == "JPEG"
        return im.size


def test_url_resume_keeps_cover_when_page_no_longer_yields_it(tmp_path, cfg, fake, monkeypatch):
    covers = [_png((30, 60, 230))]  # first run finds a cover; the resumed run does not
    _with_cover(monkeypatch, lambda: covers[0], source_type="url")
    src = write(tmp_path, "book.md", BOOK)
    out = tmp_path / "out"
    fake.fail_on = "Alpha"  # part 2
    with pytest.raises(RuntimeError):
        pipeline.convert_item(src, ItemHints(engine="simple"), cfg, out)
    wd = next(cfg.work_dir.iterdir())
    assert (wd / "cover.jpg").is_file() and (wd / "plan.json").is_file()

    fake.fail_on = None
    fake.calls.clear()
    covers[0] = None  # e.g. the page's image host is down now
    res = pipeline.convert_item(src, ItemHints(engine="simple"), cfg, out)
    assert not any("First para" in t for t in fake.spoken)  # really resumed
    m = check_output(res, 3)
    assert m["cover"] == "cover.jpg" and _jpeg_size(res.out_dir / "cover.jpg") == (400, 600)


def test_url_reconversion_keeps_published_cover(tmp_path, cfg, fake, monkeypatch):
    covers = [_png()]
    _with_cover(monkeypatch, lambda: covers[0], source_type="url")
    src = write(tmp_path, "note.txt", "T\n\nHello there. Again.\n")
    out = tmp_path / "out"
    r1 = pipeline.convert_item(src, ItemHints(), cfg, out, title_hint="T")
    m1 = json.loads(r1.manifest.read_text(encoding="utf-8"))
    cached = cfg.work_dir / r1.item_id / "source" / "note.txt"
    covers[0] = None
    r2 = pipeline.convert_item(cached, ItemHints(language="fr"), cfg, out, title_hint="T")
    m2 = check_output(r2, 1)
    assert m2["cover"] == "cover.jpg" and m2["color"] == m1["color"] and "converted" in m2
    assert _jpeg_size(r2.out_dir / "cover.jpg") == (400, 600)


def test_url_fallback_cover_is_normalised_again(tmp_path, cfg, fake, monkeypatch):
    covers = [_png()]
    _with_cover(monkeypatch, lambda: covers[0], source_type="url")
    src = write(tmp_path, "note.txt", "T\n\nHello there.\n")
    out = tmp_path / "out"
    r1 = pipeline.convert_item(src, ItemHints(), cfg, out, title_hint="T")
    (r1.out_dir / "cover.jpg").write_bytes(b"tampered, not an image")
    cached = cfg.work_dir / r1.item_id / "source" / "note.txt"
    covers[0] = None
    r2 = pipeline.convert_item(cached, ItemHints(language="fr"), cfg, out, title_hint="T")
    m2 = check_output(r2, 1)
    assert "cover" not in m2 and not (r2.out_dir / "cover.jpg").exists()


@pytest.mark.parametrize("source_type", [None, "epub", "html"])
def test_reconversion_without_cover_removes_it_for_rereadable_sources(
    tmp_path, cfg, fake, monkeypatch, source_type
):
    from anagnostes import cover

    covers = [_png()]
    _with_cover(monkeypatch, lambda: covers[0], source_type=source_type)
    src = write(tmp_path, "note.txt", "T\n\nHello there. Again.\n")
    out = tmp_path / "out"
    r1 = pipeline.convert_item(src, ItemHints(engine="simple"), cfg, out, title_hint="T")
    assert (r1.out_dir / "cover.jpg").is_file()
    cached = cfg.work_dir / r1.item_id / "source" / "note.txt"
    covers[0] = None  # the source now yields no cover
    r2 = pipeline.convert_item(
        cached, ItemHints(engine="simple", language="fr"), cfg, out, title_hint="T"
    )
    m2 = check_output(r2, 1)
    assert "cover" not in m2 and not (r2.out_dir / "cover.jpg").exists()
    assert m2["color"] == cover.fallback_color(m2["id"])


def test_resume_without_cover_for_rereadable_source(tmp_path, cfg, fake, monkeypatch):
    covers = [_png()]
    _with_cover(monkeypatch, lambda: covers[0])
    src = write(tmp_path, "book.md", BOOK)
    out = tmp_path / "out"
    fake.fail_on = "Alpha"
    with pytest.raises(RuntimeError):
        pipeline.convert_item(src, ItemHints(engine="simple"), cfg, out)
    fake.fail_on = None
    covers[0] = None
    res = pipeline.convert_item(src, ItemHints(engine="simple"), cfg, out)
    assert "cover" not in check_output(res, 3)


def _plain_pdf(tmp_path, n_pages: int, name: str) -> Path:
    """`n_pages` pages of short body text, no outline: always fits in one part."""
    import pymupdf

    doc = pymupdf.open()
    for i in range(n_pages):
        page = doc.new_page()
        page.insert_text((72, 140), f"Page {i} speaks of item {i * 7} in the river.", fontsize=11)
    out = tmp_path / name
    doc.save(out)
    doc.close()
    return out


@pytest.mark.parametrize(("pages", "kind"), [(30, "book"), (29, "article")])
def test_long_pdf_in_one_part_is_a_book_with_cover(tmp_path, cfg, fake, pages, kind):
    src = _plain_pdf(tmp_path, pages, f"paper{pages}.pdf")
    res = pipeline.convert_item(src, ItemHints(engine="simple"), cfg, tmp_path / "out")
    m = check_output(res, 1)
    assert m["type"] == kind
    assert ("cover" in m) == (kind == "book")
    assert (res.out_dir / "cover.jpg").exists() == (kind == "book")


def test_pdf_render_only_for_books(tmp_path, cfg, fake, monkeypatch):
    from anagnostes.extract import pdf

    calls = []
    real = pdf.render_cover
    monkeypatch.setattr(pdf, "render_cover", lambda p: calls.append(p) or real(p))
    article = _pdf(tmp_path, ["Short Paper"], "paper.pdf")
    pipeline.convert_item(article, ItemHints(), cfg, tmp_path / "out")
    assert calls == []
    book = _pdf(tmp_path, ["Alpha Chapter", "Bravo Chapter", "Carol Chapter"], "book.pdf")
    pipeline.convert_item(book, ItemHints(engine="simple"), cfg, tmp_path / "out")
    assert len(calls) == 1


# ---- listening while converting (ARCHITECTURE §2.1 "Converting items") ---------------------------
def test_book_reports_each_unfinished_state(tmp_path, cfg, fake):
    src = write(tmp_path, "book.md", BOOK)
    seen, plans = [], []

    def on_partial(p):
        # The files exist now and are the finished parts (the caller copies them).
        assert all(f.is_file() for f in p.files)
        seen.append((p, sorted(f.name for f in p.files), fake.spoken[:]))

    res = pipeline.convert_item(src, ItemHints(engine="simple"), cfg, tmp_path / "out",
                                on_plan=plans.append, on_partial=on_partial)  # fmt: skip
    final = check_output(res, 3)
    (info,) = plans
    assert info.item_id == res.item_id and info.parts_total == 3 and info.type == "book"
    assert len(info.weights) == 3 and all(w > 0 for w in info.weights)
    assert [p.parts_done for p, _, _ in seen] == [1, 2]  # never for the finished book
    p1, names1, spoken1 = seen[0]
    assert names1 == ["part-001.json", "part-001.mp3"]
    assert not any("Alpha" in t for t in spoken1)  # reported before part 2 was synthesized
    m1 = p1.manifest
    assert m1["status"] == "converting" and m1["partsTotal"] == 3
    assert [p["index"] for p in m1["parts"]] == [1]
    assert all(t["part"] <= 1 for t in m1["toc"]) and m1["toc"]
    assert m1["totalDuration"] == round(m1["parts"][0]["duration"], 1)
    assert m1["created"] == final["created"] and m1["color"] == final["color"]
    assert m1["parts"][0] == final["parts"][0]  # the final manifest only extends it
    m2 = seen[1][0].manifest
    assert [p["index"] for p in m2["parts"]] == [1, 2] and m2["parts"] == final["parts"][:2]
    assert seen[0][0].conversion == seen[1][0].conversion
    assert "status" not in final and "partsTotal" not in final


def test_article_is_never_partial(tmp_path, cfg, fake):
    src = write(tmp_path, "note.txt", "A Short Note\n\nOne sentence here. Another one.\n")
    seen = []
    pipeline.convert_item(src, ItemHints(), cfg, tmp_path / "out", title_hint="A Short Note",
                          on_partial=seen.append)  # fmt: skip
    assert seen == []


def test_resumed_book_reports_its_finished_parts_first(tmp_path, cfg, fake):
    src = write(tmp_path, "book.md", BOOK)
    out = tmp_path / "out"
    seen = []
    fake.fail_on = "Alpha"  # part 2
    with pytest.raises(RuntimeError):
        pipeline.convert_item(src, ItemHints(engine="simple"), cfg, out, on_partial=seen.append)
    assert [p.parts_done for p in seen] == [1]
    fake.fail_on = None
    fake.calls.clear()
    pipeline.convert_item(src, ItemHints(engine="simple"), cfg, out, on_partial=seen.append)
    assert [p.parts_done for p in seen] == [1, 1, 2]  # the resume re-reports part 1 at once
    assert seen[0].conversion == seen[2].conversion  # the same conversion, continued


def test_partial_lists_finished_parts_but_manifest_only_the_prefix(tmp_path, cfg, fake):
    src = write(tmp_path, "book.md", BOOK)
    fake.fail_on = "Last chapter"  # part 3
    with pytest.raises(RuntimeError):
        pipeline.convert_item(src, ItemHints(engine="simple"), cfg, tmp_path / "out")
    work = next(cfg.work_dir.iterdir())
    staging = work / "staging"
    plan = formats.read_plan(work / "plan.json")
    meta = json.loads((work / "meta.json").read_text(encoding="utf-8"))
    (staging / "part-001.mp3").unlink()  # as if part 2 had finished before part 1
    p = pipeline._partial_item(plan, staging, work, meta, None, "#123456")
    assert sorted(f.name for f in p.files) == ["part-002.json", "part-002.mp3"]
    assert p.manifest is None and p.parts_done == 0 and p.parts_total == 3


def test_observer_failure_never_fails_the_conversion(tmp_path, cfg, fake):
    src = write(tmp_path, "book.md", BOOK)

    def boom(_):
        raise RuntimeError("observer broke")

    res = pipeline.convert_item(src, ItemHints(engine="simple"), cfg, tmp_path / "out",
                                on_plan=boom, on_partial=boom)  # fmt: skip
    assert res.status == "done"
    check_output(res, 3)


def test_a_broken_partial_item_never_fails_the_book(tmp_path, cfg, fake, monkeypatch):
    src = write(tmp_path, "book.md", BOOK)
    seen = []

    def broken(*a, **k):
        raise pipeline.PipelineError("cannot determine the duration of part 1")

    monkeypatch.setattr(pipeline, "_partial_manifest", broken)
    res = pipeline.convert_item(src, ItemHints(engine="simple"), cfg, tmp_path / "out",
                                on_partial=seen.append)  # fmt: skip
    assert res.status == "done" and seen == []
    check_output(res, 3)
