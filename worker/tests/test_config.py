import shutil
from pathlib import Path

import pytest

from anagnostes.config import ConfigError, load_config

REAL = Path(__file__).resolve().parents[2]


def _repo(tmp_path: Path, local: str | None = None) -> Path:
    shutil.copy(REAL / "config.toml", tmp_path / "config.toml")
    if local is not None:
        (tmp_path / "config.local.toml").write_text(local, encoding="utf-8")
    return tmp_path


def test_real_config_loads():
    cfg = load_config()
    assert cfg.repo_root == REAL
    assert cfg.book_engine == "expressive" and cfg.article_engine == "simple"
    assert cfg.expressive.languages == ["en"]
    assert cfg.audio.bitrate == "64k" and cfg.audio.piece_gap_s == 0.08
    assert cfg.audio.role_switch_gap_s == 0.15
    assert cfg.voices_dir == REAL / "voices" / "prepared"
    assert cfg.local_inbox is None
    assert cfg.pronunciations == REAL / "pronunciations.toml"
    assert cfg.parts_max_minutes == 45 and cfg.poll_interval_s == 30


def test_local_override_deep_merges(tmp_path):
    root = _repo(tmp_path, '[audio]\nsentence_pause_s = 0.5\n[paths]\nlocal_inbox = "inbox"\n')
    cfg = load_config(root)
    assert cfg.audio.sentence_pause_s == 0.5
    assert cfg.audio.paragraph_pause_s == 0.60  # untouched sibling key survives
    assert cfg.local_inbox == root / "inbox"


@pytest.mark.parametrize(
    ("local", "key"),
    [
        ('[defaults]\nbook_engine = "magic"\n', "defaults.book_engine"),
        ('[engines.expressive]\nlanguages = ["en", "de"]\n', "engines.expressive.languages"),
        ("[engines.expressive]\nlanguages = []\n", "engines.expressive.languages"),
        ('[audio]\nbitrate = "fast"\n', "audio.bitrate"),
        ("[engines.simple]\nspeed = 0\n", "engines.simple.speed"),
        ("[parts]\nmax_minutes = -1\n", "parts.max_minutes"),
        ("[engines.expressive]\nbatch = 0\n", "engines.expressive.batch"),
        ('[poll]\ninterval_s = "x"\n', "poll.interval_s"),
    ],
)
def test_validation_names_key(tmp_path, local, key):
    with pytest.raises(ConfigError, match=key.replace(".", r"\.")):
        load_config(_repo(tmp_path, local))


def test_missing_config(tmp_path):
    with pytest.raises(ConfigError, match=r"config\.toml"):
        load_config(tmp_path)


def test_nonfinite_and_bad_files(tmp_path):
    with pytest.raises(ConfigError, match=r"engines\.simple\.speed"):
        load_config(_repo(tmp_path, "[engines.simple]\nspeed = inf\n"))
    with pytest.raises(ConfigError, match=r"config\.local\.toml"):
        load_config(_repo(tmp_path, "[audio\n"))
    (tmp_path / "config.local.toml").write_bytes(b"\xff\xfe\x00bad")
    with pytest.raises(ConfigError, match=r"config\.local\.toml"):
        load_config(tmp_path)


def test_upload_partial_defaults_on_and_can_be_turned_off(tmp_path):
    assert load_config(_repo(tmp_path)).upload_partial is True
    assert load_config(_repo(tmp_path, "[drive]\nupload_partial = false\n")).upload_partial is False
    with pytest.raises(ConfigError, match=r"drive\.upload_partial"):
        load_config(_repo(tmp_path, '[drive]\nupload_partial = "yes"\n'))
    # an older config.toml without the [drive] section still loads
    text = (tmp_path / "config.toml").read_text(encoding="utf-8").split("[drive]")[0]
    (tmp_path / "config.toml").write_text(text, encoding="utf-8")
    (tmp_path / "config.local.toml").unlink()
    assert load_config(tmp_path).upload_partial is True


def test_simple_batch_key(tmp_path):
    assert load_config(_repo(tmp_path)).simple.batch == 8
    assert load_config(_repo(tmp_path, "[engines.simple]\nbatch = 1\n")).simple.batch == 1
    for bad in ("0", "-2", "2.5", '"8"', "true"):
        with pytest.raises(ConfigError, match=r"engines\.simple\.batch"):
            load_config(_repo(tmp_path, f"[engines.simple]\nbatch = {bad}\n"))
    # an older config.toml without the key still loads, with batching on
    text = (tmp_path / "config.toml").read_text(encoding="utf-8").replace("batch = 8 ", "# ", 1)
    (tmp_path / "config.toml").write_text(text, encoding="utf-8")
    (tmp_path / "config.local.toml").unlink()
    assert load_config(tmp_path).simple.batch == 8
