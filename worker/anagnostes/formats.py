"""On-disk formats shared with the web app (SPEC.md §4, ARCHITECTURE.md §2). Lead-owned.

- part-NNN.json : {"blocks": [sentence | footnote, ...]}
- manifest.json : item metadata, parts, toc
- plan.json     : serialized ItemPlan in work/<id>/ (worker-internal, for resuming)

Every writer goes through `atomic_write_json` (temp file + os.replace), so a power cut never
leaves a half-written file that looks finished.
"""

from __future__ import annotations

import json
import math
import os
import re
import tempfile
from dataclasses import asdict
from pathlib import Path
from typing import Any

from .cover import fallback_color
from .models import (
    FootnoteUnit,
    ItemPlan,
    PartPlan,
    PartResult,
    Segment,
    SentenceUnit,
    TocEntry,
    Unit,
)

TIME_DECIMALS = 2
_COVER_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*\.jpg$")
_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")
_PART_HASH = re.compile(r"^[0-9a-f]{16}$")


def part_filenames(index: int, total_parts: int) -> tuple[str, str]:
    """('part-001.mp3', 'part-001.json'); 4 digits when an item has more than 999 parts."""
    width = 4 if total_parts > 999 else 3
    stem = f"part-{index:0{width}d}"
    return f"{stem}.mp3", f"{stem}.json"


def atomic_write_json(path: Path, obj: Any) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            json.dump(obj, f, ensure_ascii=False, indent=1)
            f.write("\n")
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


# ---- part-NNN.json -----------------------------------------------------------------------------
def timing_blocks(units: list[Unit], times: list[tuple[float, float]]) -> list[dict]:
    """Blocks for one part. `times` holds (start, end) seconds for each SentenceUnit, in order."""
    sentences = [u for u in units if isinstance(u, SentenceUnit)]
    if len(sentences) != len(times):
        raise ValueError(f"{len(sentences)} sentences but {len(times)} time spans")
    blocks: list[dict] = []
    i = 0
    for u in units:
        if isinstance(u, SentenceUnit):
            start, end = times[i]
            blocks.append({
                "type": "sentence",
                "i": i,
                "text": u.display,
                "start": round(start, TIME_DECIMALS),
                "end": round(end, TIME_DECIMALS),
                "paragraph": u.paragraph,
            })  # fmt: skip
            i += 1
        else:
            blocks.append({"type": "footnote", "text": u.text, "paragraph": u.paragraph})
    return blocks


def write_timing(path: Path, units: list[Unit], times: list[tuple[float, float]]) -> None:
    obj = {"blocks": timing_blocks(units, times)}
    errors = validate_timing(obj)
    if errors:
        raise ValueError("invalid timing: " + "; ".join(errors[:5]))
    atomic_write_json(path, obj)


def validate_timing(obj: Any) -> list[str]:
    errs: list[str] = []
    if not isinstance(obj, dict) or not isinstance(obj.get("blocks"), list):
        return ["timing must be an object with a 'blocks' list"]
    expect_i = 0
    prev_end = -math.inf
    prev_par = -1
    for n, b in enumerate(obj["blocks"]):
        where = f"block {n}"
        if not isinstance(b, dict):
            errs.append(f"{where}: not an object")
            continue
        par = b.get("paragraph")
        if not isinstance(par, int) or par < 0:
            errs.append(f"{where}: paragraph must be a non-negative integer")
        elif par < prev_par:
            errs.append(f"{where}: paragraph index goes backwards")
        else:
            prev_par = par
        if not isinstance(b.get("text"), str):
            errs.append(f"{where}: text must be a string")
        t = b.get("type")
        if t == "sentence":
            if b.get("i") != expect_i:
                errs.append(f"{where}: expected i={expect_i}, got {b.get('i')!r}")
            expect_i += 1
            s, e = b.get("start"), b.get("end")
            if not all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in (s, e)):
                errs.append(f"{where}: start/end must be numbers")
                continue
            if s < 0 or e <= s:
                errs.append(f"{where}: need 0 <= start < end (got {s}, {e})")
            if s < prev_end:
                errs.append(
                    f"{where}: starts at {s} before the previous sentence ends ({prev_end})"
                )
            prev_end = e
        elif t == "footnote":
            extra = {"i", "start", "end"} & set(b)
            if extra:
                errs.append(f"{where}: footnote must not have {sorted(extra)}")
        else:
            errs.append(f"{where}: unknown type {t!r}")
    return errs


# ---- manifest.json -----------------------------------------------------------------------------
def manifest_dict(
    plan: ItemPlan, parts: list[PartResult], created: str, converted: str | None = None,
    *, cover: str | None = None, color: str | None = None,
) -> dict:  # fmt: skip
    """`cover` is the cover image's file name in the item folder (omitted when None); `color`
    is always written, defaulting to the id's palette tone."""
    parts = sorted(parts, key=lambda p: p.index)
    total = len(parts)
    out = {
        "id": plan.id,
        "title": plan.title,
        "author": plan.author,
        "type": plan.type,
        "language": plan.language,
        "created": created,
        "engine": plan.engine,
        "voice": plan.voice,
        "totalDuration": round(sum(p.duration for p in parts), 1),
        "parts": [
            {
                "index": p.index,
                "title": p.title,
                "audio": part_filenames(p.index, total)[0],
                "timing": part_filenames(p.index, total)[1],
                "duration": round(p.duration, 1),
                **({"hash": p.hash} if p.hash else {}),
            }
            for p in parts
        ],
        "toc": [asdict(t) for t in plan.toc],
    }
    if converted:
        out["converted"] = converted
    if cover:
        out["cover"] = cover
    out["color"] = color or fallback_color(plan.id)
    return out


def write_manifest(
    path: Path, plan: ItemPlan, parts: list[PartResult], created: str,
    converted: str | None = None, *, cover: str | None = None, color: str | None = None,
) -> None:  # fmt: skip
    obj = manifest_dict(plan, parts, created, converted, cover=cover, color=color)
    errors = validate_manifest(obj)
    if errors:
        raise ValueError("invalid manifest: " + "; ".join(errors[:5]))
    atomic_write_json(path, obj)


def validate_manifest(obj: Any, sentence_counts: dict[int, int] | None = None) -> list[str]:
    """Check a manifest. If `sentence_counts` (part index -> number of sentences) is given,
    TOC entries are also checked against the parts' timing files."""
    errs: list[str] = []
    if not isinstance(obj, dict):
        return ["manifest must be an object"]
    for key, typ in [("id", str), ("title", str), ("created", str), ("voice", str)]:
        if not isinstance(obj.get(key), typ) or not obj.get(key):
            errs.append(f"'{key}' must be a non-empty string")
    if obj.get("author") is not None and not isinstance(obj.get("author"), str):
        errs.append("'author' must be a string or null")
    if obj.get("type") not in ("book", "article"):
        errs.append("'type' must be 'book' or 'article'")
    if obj.get("language") not in ("en", "fr"):
        errs.append("'language' must be 'en' or 'fr'")
    if obj.get("engine") not in ("simple", "expressive"):
        errs.append("'engine' must be 'simple' or 'expressive'")
    if "cover" in obj and not (isinstance(obj["cover"], str) and _COVER_NAME.match(obj["cover"])):
        errs.append("'cover' must be a plain .jpg file name")
    if "color" in obj and not (isinstance(obj["color"], str) and _COLOR.match(obj["color"])):
        errs.append("'color' must be '#rrggbb'")
    parts = obj.get("parts")
    if not isinstance(parts, list) or not parts:
        errs.append("'parts' must be a non-empty list")
        parts = []
    total = 0.0
    for n, p in enumerate(parts, start=1):
        if not isinstance(p, dict):
            errs.append(f"part {n}: not an object")
            continue
        if p.get("index") != n:
            errs.append(
                f"part {n}: index must be {n} (1-based, contiguous), got {p.get('index')!r}"
            )
        audio, timing = part_filenames(n, len(parts))
        if p.get("audio") != audio or p.get("timing") != timing:
            errs.append(f"part {n}: files must be {audio} / {timing}")
        d = p.get("duration")
        if not isinstance(d, (int, float)) or isinstance(d, bool) or d <= 0:
            errs.append(f"part {n}: duration must be a positive number")
        else:
            total += d
        if not isinstance(p.get("title"), str):
            errs.append(f"part {n}: title must be a string")
        if "hash" in p and not (isinstance(p["hash"], str) and _PART_HASH.match(p["hash"])):
            errs.append(f"part {n}: hash must be 16 hex characters")
    td = obj.get("totalDuration")
    if not isinstance(td, (int, float)) or abs(td - total) > 0.05 * max(1, len(parts)) + 0.1:
        errs.append(f"'totalDuration' must equal the sum of part durations ({total:.1f})")
    toc = obj.get("toc")
    if not isinstance(toc, list):
        errs.append("'toc' must be a list")
        toc = []
    prev = (0, -1)
    for n, t in enumerate(toc):
        if not isinstance(t, dict):
            errs.append(f"toc {n}: not an object")
            continue
        part, sent, lvl = t.get("part"), t.get("sentence"), t.get("level")
        if not isinstance(t.get("title"), str) or not t.get("title"):
            errs.append(f"toc {n}: title must be a non-empty string")
        if not isinstance(lvl, int) or lvl < 0:
            errs.append(f"toc {n}: level must be a non-negative integer")
        if not isinstance(part, int) or not 1 <= part <= len(parts):
            errs.append(f"toc {n}: part {part!r} out of range")
            continue
        if not isinstance(sent, int) or sent < 0:
            errs.append(f"toc {n}: sentence must be a non-negative integer")
            continue
        if sentence_counts and part in sentence_counts and sent >= sentence_counts[part]:
            errs.append(f"toc {n}: sentence {sent} beyond part {part}'s {sentence_counts[part]}")
        if (part, sent) < prev:
            errs.append(f"toc {n}: entries must be ordered by (part, sentence)")
        prev = (part, sent)
    return errs


# ---- plan.json (worker-internal) ----------------------------------------------------------------
def plan_to_dict(plan: ItemPlan) -> dict:
    d = asdict(plan)
    for p, pd in zip(plan.parts, d["parts"]):
        for u, ud in zip(p.units, pd["units"]):
            ud["unit"] = "sentence" if isinstance(u, SentenceUnit) else "footnote"
    return d


def plan_from_dict(d: dict) -> ItemPlan:
    parts = []
    for pd in d["parts"]:
        units: list[Unit] = []
        for ud in pd["units"]:
            if ud["unit"] == "sentence":
                units.append(SentenceUnit(
                    display=ud["display"],
                    segments=[Segment(**s) for s in ud["segments"]],
                    paragraph=ud["paragraph"],
                    kind=ud.get("kind", "text"),
                ))  # fmt: skip
            else:
                units.append(FootnoteUnit(text=ud["text"], paragraph=ud["paragraph"]))
        parts.append(PartPlan(index=pd["index"], title=pd["title"], units=units))
    fields = {k: v for k, v in d.items() if k not in ("parts", "toc")}
    return ItemPlan(**fields, parts=parts, toc=[TocEntry(**t) for t in d["toc"]])


def write_plan(path: Path, plan: ItemPlan) -> None:
    atomic_write_json(path, plan_to_dict(plan))


def read_plan(path: Path) -> ItemPlan:
    return plan_from_dict(json.loads(Path(path).read_text(encoding="utf-8")))
