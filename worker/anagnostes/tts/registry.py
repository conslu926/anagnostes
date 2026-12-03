"""Cached engine instances, plus VRAM management between engines."""

from __future__ import annotations

from typing import Any

from anagnostes.models import EngineName
from anagnostes.tts.base import TTSEngine

_engines: dict[str, TTSEngine] = {}


def get_engine(name: EngineName, cfg: Any) -> TTSEngine:
    """Return the cached engine for `name`, creating it on first use (not loaded yet)."""
    if name not in _engines:
        if name == "simple":
            from anagnostes.tts.kokoro_engine import KokoroEngine

            _engines[name] = KokoroEngine(batch=cfg.simple.batch)
        elif name == "expressive":
            from anagnostes.tts.qwen3_engine import Qwen3Engine

            _engines[name] = Qwen3Engine(
                model_id=cfg.expressive.model,
                voices_dir=cfg.voices_dir,
                batch=cfg.expressive.batch,
                char_budget=cfg.expressive.char_budget,
            )
        else:
            raise ValueError(f"unknown engine {name!r}")
    return _engines[name]


def unload_all() -> None:
    for e in _engines.values():
        e.unload()


def unload_others(keep: EngineName) -> None:
    for n, e in _engines.items():
        if n != keep:
            e.unload()
