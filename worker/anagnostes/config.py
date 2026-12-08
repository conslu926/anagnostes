"""Worker configuration: config.toml with config.local.toml deep-merged over it (ARCHITECTURE §3.7)."""

from __future__ import annotations

import math
import re
import tomllib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from anagnostes.models import EngineName


class ConfigError(ValueError):
    """A config value is missing or invalid; the message names the key."""


@dataclass
class SimpleCfg:
    model: str
    voice_en: str
    voice_fr: str
    speed: float
    # Sentence pieces per Kokoro forward pass (1 = one at a time, the pre-batching path).
    batch: int = 8


@dataclass
class ExpressiveCfg:
    model: str
    default_voice: str
    languages: list[str]
    batch: int
    char_budget: int
    max_chunk_chars: int
    dialogue: bool
    dialogue_suffix: str
    speed: float


@dataclass
class AudioCfg:
    bitrate: str
    sentence_pause_s: float
    paragraph_pause_s: float
    heading_pause_s: float
    piece_gap_s: float = 0.08
    role_switch_gap_s: float = 0.15


@dataclass
class Config:
    repo_root: Path
    book_engine: EngineName
    article_engine: EngineName
    simple: SimpleCfg
    expressive: ExpressiveCfg
    audio: AudioCfg
    parts_max_minutes: float
    poll_interval_s: float
    gpu_unload_idle_s: float
    voices_dir: Path
    work_dir: Path
    log_dir: Path
    local_inbox: Path | None
    pronunciations: Path
    # Upload a book part by part while it converts (ARCHITECTURE.md §2.1 "Converting items").
    upload_partial: bool = True
    # Last good merge of the app's pronunciation fixes (ARCHITECTURE.md §2.7); None = no app layer.
    app_pronunciations: Path | None = None


_ENGINES = ("simple", "expressive")
_LANGS = {"en", "fr"}
_BITRATE = re.compile(r"^[1-9]\d*k$")


def find_repo_root() -> Path:
    for d in Path(__file__).resolve().parents:
        if (d / "config.toml").is_file():
            return d
    raise ConfigError("config.toml not found in any parent directory of the worker package")


def _deep_merge(base: dict, over: dict) -> dict:
    out = dict(base)
    for k, v in over.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def _read(path: Path) -> dict:
    try:
        with path.open("rb") as f:
            return tomllib.load(f)
    except (tomllib.TOMLDecodeError, UnicodeDecodeError) as e:
        raise ConfigError(f"{path.name}: invalid TOML or not UTF-8 ({e})") from e
    except OSError as e:
        raise ConfigError(f"{path.name}: cannot read ({e})") from e


def _get(d: dict, dotted: str, default: Any = ...) -> Any:
    cur: Any = d
    for part in dotted.split("."):
        if not isinstance(cur, dict) or part not in cur:
            if default is ...:
                raise ConfigError(f"missing config key '{dotted}'")
            return default
        cur = cur[part]
    return cur


def _num(d: dict, key: str, *, positive: bool = True, default: Any = ...) -> float:
    v = _get(d, key, default)
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise ConfigError(f"config key '{key}' must be a number, got {v!r}")
    if not math.isfinite(v):
        raise ConfigError(f"config key '{key}' must be a finite number, got {v}")
    if (positive and v <= 0) or v < 0:
        raise ConfigError(
            f"config key '{key}' must be {'positive' if positive else '>= 0'}, got {v}"
        )
    return float(v)


def _int(d: dict, key: str, default: Any = ...) -> int:
    v = _get(d, key, default)
    if isinstance(v, bool) or not isinstance(v, int) or v <= 0:
        raise ConfigError(f"config key '{key}' must be a positive integer, got {v!r}")
    return v


def _str(d: dict, key: str, default: Any = ...) -> str:
    v = _get(d, key, default)
    if not isinstance(v, str) or (not v.strip() and default is ...):
        raise ConfigError(f"config key '{key}' must be a non-empty string, got {v!r}")
    return v


def _bool(d: dict, key: str, default: Any = ...) -> bool:
    v = _get(d, key, default)
    if not isinstance(v, bool):
        raise ConfigError(f"config key '{key}' must be true or false, got {v!r}")
    return v


def _engine(d: dict, key: str) -> EngineName:
    v = _get(d, key)
    if v not in _ENGINES:
        raise ConfigError(f"config key '{key}' must be one of {list(_ENGINES)}, got {v!r}")
    return v


def load_config(repo_root: Path | None = None) -> Config:
    root = Path(repo_root) if repo_root is not None else find_repo_root()
    base = root / "config.toml"
    if not base.is_file():
        raise ConfigError(f"config.toml not found in {root}")
    raw = _read(base)
    local = root / "config.local.toml"
    if local.is_file():
        raw = _deep_merge(raw, _read(local))

    langs = _get(raw, "engines.expressive.languages")
    if (
        not isinstance(langs, list)
        or not langs
        or not all(isinstance(x, str) and x in _LANGS for x in langs)
    ):
        raise ConfigError(
            f"config key 'engines.expressive.languages' must be a non-empty list drawn from "
            f"{sorted(_LANGS)}, got {langs!r}"
        )
    bitrate = _str(raw, "audio.bitrate")
    if not _BITRATE.match(bitrate):
        raise ConfigError(f"config key 'audio.bitrate' must look like '64k', got {bitrate!r}")

    def path(key: str) -> Path:
        p = Path(_str(raw, key))
        return p if p.is_absolute() else root / p

    inbox_raw = _str(raw, "paths.local_inbox", "")
    inbox = None
    if inbox_raw.strip():
        inbox = Path(inbox_raw)
        if not inbox.is_absolute():
            inbox = root / inbox

    return Config(
        repo_root=root,
        book_engine=_engine(raw, "defaults.book_engine"),
        article_engine=_engine(raw, "defaults.article_engine"),
        simple=SimpleCfg(
            model=_str(raw, "engines.simple.model"),
            voice_en=_str(raw, "engines.simple.voice_en"),
            voice_fr=_str(raw, "engines.simple.voice_fr"),
            speed=_num(raw, "engines.simple.speed"),
            batch=_int(raw, "engines.simple.batch", 8),
        ),
        expressive=ExpressiveCfg(
            model=_str(raw, "engines.expressive.model"),
            default_voice=_str(raw, "engines.expressive.default_voice"),
            languages=list(langs),
            batch=_int(raw, "engines.expressive.batch"),
            char_budget=_int(raw, "engines.expressive.char_budget"),
            max_chunk_chars=_int(raw, "engines.expressive.max_chunk_chars"),
            dialogue=_bool(raw, "engines.expressive.dialogue"),
            dialogue_suffix=_str(raw, "engines.expressive.dialogue_suffix"),
            speed=_num(raw, "engines.expressive.speed"),
        ),
        audio=AudioCfg(
            bitrate=bitrate,
            sentence_pause_s=_num(raw, "audio.sentence_pause_s", positive=False),
            paragraph_pause_s=_num(raw, "audio.paragraph_pause_s", positive=False),
            heading_pause_s=_num(raw, "audio.heading_pause_s", positive=False),
            piece_gap_s=_num(raw, "audio.piece_gap_s", positive=False, default=0.08),
            role_switch_gap_s=_num(raw, "audio.role_switch_gap_s", positive=False, default=0.15),
        ),
        parts_max_minutes=_num(raw, "parts.max_minutes"),
        poll_interval_s=_num(raw, "poll.interval_s"),
        gpu_unload_idle_s=_num(raw, "gpu.unload_idle_s"),
        voices_dir=path("paths.voices"),
        work_dir=path("paths.work"),
        log_dir=path("paths.logs"),
        local_inbox=inbox,
        pronunciations=path("paths.pronunciations"),
        upload_partial=_bool(raw, "drive.upload_partial", True),
        app_pronunciations=root / "worker" / "state" / "pronunciations-app.json",
    )
