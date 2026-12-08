"""`parts[].hash` (ARCHITECTURE §2.1 "Part hash"): a fingerprint of everything that decides a
part's MP3 and timing JSON, so a reconversion can reuse a part whose hash did not change.

Covered: the engine, its model, voice (and dialogue voice, plus the bytes of a cloned voice's
reference clip and transcript), language, speed, the chunk length, the MP3 bitrate and tags
(part title, author), every pause and gap, and each unit of the part as written to part-NNN.json
and spoken: display text, kind, paragraph, every segment's spoken text (after the pronunciation
dictionary) and role, and footnotes. Left out on purpose: Kokoro's batch size and the
checkpoint block size, which only change how many pieces run per forward pass (the output
matches within float rounding), and the part's index and file names, which are not in the files.

Bump ENGINE_REV whenever synthesis, assembly or encoding code changes what it produces.
"""

from __future__ import annotations

import hashlib
import json
import logging
from pathlib import Path
from typing import Any

from anagnostes.config import Config
from anagnostes.models import ItemPlan, PartPlan, SentenceUnit

log = logging.getLogger(__name__)

ENGINE_REV = 1
LENGTH = 16  # hex characters


def _file_digest(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def _voice_files(cfg: Config, voice: str | None) -> dict[str, str | None] | None:
    """A cloned voice is its reference clip and transcript: replacing them under the same name
    changes the voice."""
    if not voice:
        return None
    return {ext: _file_digest(cfg.voices_dir / f"{voice}.{ext}") for ext in ("wav", "txt")}


def item_settings(plan: ItemPlan, cfg: Config) -> dict[str, Any]:
    """The item-wide inputs of every part's hash (computed once per conversion)."""
    simple = plan.engine == "simple"
    a = cfg.audio
    settings: dict[str, Any] = {
        "rev": ENGINE_REV,
        "engine": plan.engine,
        "model": cfg.simple.model if simple else cfg.expressive.model,
        "voice": plan.voice,
        "dialogueVoice": plan.dialogue_voice,
        "language": plan.language,
        "speed": cfg.simple.speed if simple else cfg.expressive.speed,
        "maxChunkChars": cfg.expressive.max_chunk_chars,  # the pipeline chunks for both engines
        "bitrate": a.bitrate,
        "pauses": [
            a.sentence_pause_s,
            a.paragraph_pause_s,
            a.heading_pause_s,
            a.piece_gap_s,
            a.role_switch_gap_s,
        ],
        "artist": plan.author,  # an MP3 tag
    }
    if not simple:  # Kokoro voices are built in; cloned voices are files the user can replace
        voices = [plan.voice, plan.dialogue_voice]
        settings["voiceFiles"] = [_voice_files(cfg, v) for v in voices]
    return settings


def _unit(u: Any) -> list:
    if isinstance(u, SentenceUnit):
        return ["s", u.display, u.kind, u.paragraph, [[s.text, s.role] for s in u.segments]]
    return ["f", u.text, u.paragraph]


def part_hash(settings: dict[str, Any], part: PartPlan) -> str:
    body = {"item": settings, "title": part.title, "units": [_unit(u) for u in part.units]}
    blob = json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()[:LENGTH]


def part_hashes(plan: ItemPlan, cfg: Config) -> dict[int, str]:
    """{part index: hash} for every part of the plan."""
    settings = item_settings(plan, cfg)
    return {p.index: part_hash(settings, p) for p in plan.parts}
