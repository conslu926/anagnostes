import dataclasses
import json

import pytest
from test_pipeline import FakeEngine

from anagnostes import __main__ as cli
from anagnostes.config import load_config
from anagnostes.tts import registry


@pytest.fixture
def env(tmp_path, monkeypatch):
    voices = tmp_path / "voices"
    voices.mkdir()
    pron = tmp_path / "pronunciations.toml"
    pron.write_text("[en]\n", encoding="utf-8")
    cfg = dataclasses.replace(
        load_config(),
        voices_dir=voices,
        work_dir=tmp_path / "work",
        log_dir=tmp_path / "logs",
        pronunciations=pron,
        app_pronunciations=tmp_path / "state" / "pronunciations-app.json",
    )
    monkeypatch.setattr(cli, "load_config", lambda: cfg)
    monkeypatch.setattr(cli, "_setup_logging", lambda cfg: None)
    eng = FakeEngine()
    monkeypatch.setattr(registry, "get_engine", lambda name, cfg: eng)
    monkeypatch.setattr(registry, "unload_others", lambda keep: None)
    return cfg, eng, tmp_path


def test_convert_then_reconvert_after_dictionary_edit(env, capsys):
    cfg, eng, tmp = env
    src = tmp / "[simple] note.txt"
    src.write_text("Note\n\nAquinas wrote much.\n", encoding="utf-8")
    out = tmp / "lib"
    assert cli.main(["convert", str(src), "--out", str(out)]) == 0
    item = next(out.iterdir())
    assert "Aquinas wrote much." in eng.spoken

    cfg.pronunciations.write_text('[en]\nAquinas = "Akwinas"\n', encoding="utf-8")
    eng.calls.clear()
    src.unlink()  # reconvert works from the saved copy, not the original
    assert cli.main(["reconvert", item.name, "--out", str(out)]) == 0
    assert "Akwinas wrote much." in eng.spoken
    manifest = json.loads((item / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["engine"] == "simple" and "converted" in manifest


def test_reconvert_unknown_item(env, capsys):
    assert cli.main(["reconvert", "no-such-item-12345678"]) == 1
    assert "no saved source" in capsys.readouterr().err


def test_bad_dictionary_is_a_clear_error(env, capsys):
    cfg, _, tmp = env
    cfg.pronunciations.write_text("[en\nbroken", encoding="utf-8")
    src = tmp / "a.txt"
    src.write_text("Some text here.\n", encoding="utf-8")
    assert cli.main(["convert", str(src), "--out", str(tmp / "lib")]) == 1
    assert "pronunciations.toml" in capsys.readouterr().err
