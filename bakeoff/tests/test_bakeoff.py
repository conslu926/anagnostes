import importlib.util
import json
import sys
from pathlib import Path

import numpy as np
import pytest

HERE = Path(__file__).resolve().parent
BAKE = HERE.parent
sys.path.insert(0, str(BAKE / "engines"))
sys.path.insert(0, str(BAKE))
import _common as C
import run_bakeoff as rb


@pytest.fixture
def env(tmp_path, monkeypatch):
    prep = tmp_path / "prep"
    prep.mkdir()
    for n in ["real", "_standin"]:
        (prep / f"{n}.wav").write_bytes(b"x")
        (prep / f"{n}.txt").write_text("hi", encoding="utf-8")
    (prep / "orphan.wav").write_bytes(b"x")  # no transcript
    monkeypatch.setitem(rb.ENGINES, "fakeA", (Path(sys.executable), HERE / "fake_engine.py", []))
    monkeypatch.setattr(rb, "convert_mp3", lambda wav: "")
    return tmp_path, prep


def test_list_jobs(env):
    tmp, prep = env
    jobs = rb.list_jobs(["kokoro", "fakeA"], None, ["en", "fr"], False, tmp / "out", prep)
    names = [j.out.name for j in jobs]
    assert "kokoro-bm_george-en" in names and "kokoro-ff_siwis-fr" in names
    assert "kokoro-ff_siwis-en" not in names
    assert "fakeA-real-en" in names and "fakeA-real-fr" in names
    assert not any("_standin" in n or "orphan" in n for n in names)
    jobs = rb.list_jobs(["fakeA"], ["_standin"], ["en"], True, tmp / "out", prep)
    assert [j.out.name for j in jobs] == ["fakeA-_standin-en"]


def test_run_skip_failure_and_results(env):
    tmp, prep = env
    results = tmp / "RESULTS.md"
    results.write_text("# Mine\nbefore\n<!-- results:start -->\nold\n<!-- results:end -->\nafter\n",
                       encoding="utf-8")
    args = ["--engines", "fakeA", "--include-standin", "--langs", "en", "--out-root",
            str(tmp / "out"), "--prepared-dir", str(prep), "--results", str(results)]
    assert rb.main(args) == 0
    assert (tmp / "out" / "fakeA-real-en" / "stats.json").exists()
    text = results.read_text(encoding="utf-8")
    assert text.startswith("# Mine\nbefore\n") and text.endswith("after\n")
    assert "\nold\n" not in text and "| fakeA | fake-model | real | en | 10.0 |" in text
    # skip-existing leaves the stats file untouched
    st = tmp / "out" / "fakeA-real-en" / "stats.json"
    st.write_text(st.read_text(encoding="utf-8").replace("fake-model", "kept"), encoding="utf-8")
    rb.main(args + ["--skip-existing"])
    assert "kept" in st.read_text(encoding="utf-8")
    # a failing job is recorded and the run continues
    (prep / "boom.wav").write_bytes(b"x")
    (prep / "boom.txt").write_text("t", encoding="utf-8")
    assert rb.main(args) == 0
    assert "kaboom" in (tmp / "out" / "fakeA-boom-en" / "error.txt").read_text(encoding="utf-8")
    text = results.read_text(encoding="utf-8")
    assert "FAILED: RuntimeError: kaboom" in text and "| fakeA |  | boom | en |" in text


def test_missing_engine_skipped(env, capsys):
    tmp, prep = env
    rb.ENGINES["ghost"] = (tmp / "nope.exe", tmp / "nope.py", [])
    try:
        rb.main(["--engines", "ghost", "--out-root", str(tmp / "o"), "--results",
                 str(tmp / "R.md"), "--prepared-dir", str(prep)])
    finally:
        del rb.ENGINES["ghost"]
    assert "skip ghost" in capsys.readouterr().out
    assert rb.START in (tmp / "R.md").read_text(encoding="utf-8")


def test_update_results_creates_and_preserves(tmp_path):
    p = tmp_path / "R.md"
    rb.update_results(p, "T1")
    t = p.read_text(encoding="utf-8")
    assert "How to listen" in t and "## Notes" in t and "T1" in t
    p.write_text(t + "my note\n", encoding="utf-8")
    rb.update_results(p, "T2")
    t2 = p.read_text(encoding="utf-8")
    assert "T2" in t2 and "T1" not in t2 and t2.endswith("my note\n")


def test_join_and_stats(tmp_path):
    sr = 1000
    clips = [np.ones(100, np.float32), np.ones(50, np.float32), np.ones(10, np.float32)]
    j = C.join_clips(clips, sr)
    assert len(j) == 100 + 600 + 50 + 300 + 10
    assert j[100:700].max() == 0
    stats = C.write_outputs(tmp_path, engine="e", model="m", voice="v", lang="en", sr=sr,
                            batch=1, clips=clips, compute_s=0.5, load_s=1.0, vram_gb=2.0)
    assert stats["audio_seconds"] == 1.06 and stats["realtime_factor"] == 2.12
    on_disk = json.loads((tmp_path / "stats.json").read_text(encoding="utf-8"))
    assert on_disk["sentences"][0] == {"i": 0, "seconds": 0.1}
    assert (tmp_path / "clip.wav").exists()


def test_args_and_passage(tmp_path):
    pj = tmp_path / "p.json"
    pj.write_text(json.dumps({"en": ["a", "b"], "fr": ["c"]}), encoding="utf-8")
    assert C.load_passage(pj, "fr") == ["c"]
    a = C.parse_args(["--passage", str(pj), "--lang", "en", "--voice", "v", "--out", "o"],
                     default_batch=8)
    assert a.batch == 8


def test_plan_batches_order_and_budget():
    spec = importlib.util.spec_from_file_location("qwen3_runner", BAKE / "engines" / "qwen3.py")
    q = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(q)
    texts = ["a" * n for n in [10, 500, 20, 30, 1000, 15, 25, 12, 8, 40]]
    plan = q.plan_batches(texts, 4, 1600)
    flat = sorted(i for b in plan for i in b)
    assert flat == list(range(len(texts)))
    assert plan[0] == [4] and plan[1][0] == 1 and len(plan[1]) == 3
    for b in plan:
        assert len(b) <= 4
        assert len(texts[b[0]]) * len(b) <= 1600 or len(b) == 1
    # restoring passage order from the plan
    out = [None] * len(texts)
    for b in plan:
        for i in b:
            out[i] = texts[i]
    assert out == texts


def test_split_for_synthesis():
    spec = importlib.util.spec_from_file_location("qwen3_runner2", BAKE / "engines" / "qwen3.py")
    q = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(q)
    short = "A short sentence."
    assert q.split_for_synthesis(short, 160) == [short]
    passage = json.loads((BAKE / "passage.json").read_text(encoding="utf-8"))["en"]
    long = max(passage, key=len)
    chunks = q.split_for_synthesis(long, 160)
    assert len(chunks) > 1 and all(len(c) <= 160 for c in chunks)
    assert " ".join(chunks).split() == long.split()  # no words lost or reordered
    nocomma = "word " * 80
    assert all(len(c) <= 160 for c in q.split_for_synthesis(nocomma.strip(), 160))


def test_timeout_and_keep_old_results(env):
    tmp, prep = env
    (prep / "slow.wav").write_bytes(b"x")
    (prep / "slow.txt").write_text("t", encoding="utf-8")
    job = rb.Job("fakeA", "slow", "en", prep / "slow.wav", prep / "slow.txt",
                 tmp / "out" / "fakeA-slow-en")
    # a previous good result must survive a timeout
    job.out.mkdir(parents=True)
    (job.out / "stats.json").write_text(json.dumps({"model": "old", "voice": "slow",
                                                    "lang": "en"}), encoding="utf-8")
    err = rb.run_job(job, tmp / "p.json", timeout=1)
    assert "timed out" in err
    assert json.loads((job.out / "stats.json").read_text(encoding="utf-8"))["model"] == "old"
    assert not job.out.with_name(job.out.name + ".tmp").exists()
    table = rb.build_table(tmp / "out")
    assert "FAILED: timed out" in table and "stale results" in table


def test_build_table_malformed(tmp_path):
    d = tmp_path / "kokoro-bm_george-en"
    d.mkdir()
    (d / "stats.json").write_text("{not json", encoding="utf-8")
    d2 = tmp_path / "kokoro-bm_lewis-en"
    d2.mkdir()
    (d2 / "stats.json").write_text(json.dumps({"model": "m"}), encoding="utf-8")
    t = rb.build_table(tmp_path)
    assert "?" in t and "| kokoro |" in t
    rb.update_results(tmp_path / "R.md", t)
