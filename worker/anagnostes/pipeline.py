"""Convert one item end to end, resumably (ARCHITECTURE.md §3.4).

Layout
  work/<id>/plan.json, meta.json, cover.jpg, source/<original>, part-NNN.chunks/NNNN.npz
  <out_root>/<id>/part-NNN.mp3, part-NNN.json, cover.jpg, manifest.json (manifest strictly last)

A part is finished iff its MP3 and timing JSON both exist in the output dir; both are written
atomically (MP3 first). A part in progress checkpoints every ~BLOCK_SENTENCES sentences, so a
restart repeats at most one block.

Listening while converting (ARCHITECTURE.md §2.1 "Converting items"): a book reports every
finished part through `on_partial` (a PartialItem: the finished part files, the cover, and a
`status: "converting"` manifest for the contiguous prefix 1..k), once after each part and once
at the start of a resumed run. The caller uploads it; the pipeline itself never touches Drive.

Reusing unchanged parts (ARCHITECTURE.md §2.1 "Part hash", §2.3): every part gets a hash of
everything that decides its files (parthash.py). When the output dir holds an earlier manifest
(a reconversion), a part whose hash equals the old part's is not synthesised: its old files are
copied into staging (from the output dir, else fetched through the caller's `old_files`) and
the part counts as finished, so checkpoints, resume and partial reports work as for any part.
If the old files cannot be had, the part is simply synthesised.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal, Protocol

import numpy as np

from anagnostes import cover as cover_mod
from anagnostes import extract as extract_mod
from anagnostes import formats, ids, parthash, scheduler
from anagnostes.audio import assemble
from anagnostes.audio.encode import encode_mp3
from anagnostes.config import Config
from anagnostes.models import Document, ItemHints, ItemPlan, PartPlan, PartResult, SentenceUnit
from anagnostes.text import app_pronounce
from anagnostes.text.chunking import chunk_for_synthesis
from anagnostes.text.partition import plan_item
from anagnostes.text.pronounce import Pronouncer
from anagnostes.tts import registry

log = logging.getLogger(__name__)

BLOCK_SENTENCES = 50


class PipelineError(Exception):
    """The converted output failed validation or could not be assembled."""


@dataclass
class ConvertResult:
    status: Literal["done", "yielded"]
    item_id: str
    out_dir: Path
    manifest: Path | None
    seconds_audio: float  # audio produced by the parts finished in this call
    seconds_compute: float  # wall time spent converting in this call
    parts_reused: int = 0  # unchanged parts copied from the earlier conversion in this call


class OldFiles(Protocol):
    """The published item being reconverted, as the caller sees it (the service: `Library/<id>/`
    on Drive). It is the authority for what may be reused: the local output dir may hold a
    newer, unpublished conversion (a crash after publishing it locally). No method raises."""

    def part(self, index: int, part_hash: str) -> dict | None:
        """The published manifest's entry for part `index` (audio, timing, duration) when it
        has exactly this hash; else None."""
        ...

    def matches(self, name: str, path: Path) -> bool:
        """True when the local file `path` holds the published bytes of `name`."""
        ...

    def fetch(self, name: str, dest: Path) -> bool:
        """Download the published `name` to `dest`, verified (size, md5)."""
        ...


@dataclass
class ItemInfo:
    """What the pipeline is about to convert (passed to `on_plan` once, after planning)."""

    item_id: str
    title: str
    type: str
    parts_total: int
    weights: list[int]  # characters per part, for progress over the whole item


@dataclass
class PartialItem:
    """A book in the middle of its conversion (passed to `on_partial`).

    `files` are every finished part's MP3/JSON (in any order; parts may some day finish out of
    order) plus cover.jpg; within one `conversion` a file name always has the same content.
    `manifest` lists only the contiguous finished prefix 1..`parts_done` (None while part 1 is
    unfinished). The files may be deleted once convert_item returns: copy what you keep."""

    item_id: str
    conversion: str  # identifies this conversion: its manifest's created/converted
    files: list[Path]
    manifest: dict | None
    parts_done: int
    parts_total: int


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _notify(fn: Callable[[Any], None] | None, arg: Any) -> None:
    """Call an observer; its failure must never fail the conversion."""
    if fn is None:
        return
    try:
        fn(arg)
    except Exception:
        log.exception("a conversion observer failed; conversion continues")


# ---- work dir ------------------------------------------------------------------------------------
def _read_json(path: Path) -> dict | None:
    try:
        obj = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return obj if isinstance(obj, dict) else None


def _wipe(work: Path, keep: tuple[str, ...] = ("source",)) -> None:
    for child in work.iterdir():
        if child.name in keep:
            continue
        if child.is_dir():
            shutil.rmtree(child, ignore_errors=True)
        else:
            child.unlink(missing_ok=True)


def _prepare_work(plan: ItemPlan, source: Path, work: Path, out: Path, settings: str) -> dict:
    """Reuse a matching work dir (resume) or start fresh. Returns the meta dict.

    A work dir is resumed only when both the plan and the synthesis settings (`settings`, the
    parthash.settings_digest) are the same, so a finished part's audio always fits its hash.
    Nothing in the output dir is touched here: a re-conversion keeps the old item intact until
    the new one is complete (see _publish)."""
    plan_path, meta_path = work / "plan.json", work / "meta.json"
    old = _read_json(plan_path)
    meta = _read_json(meta_path)
    if old is not None and meta is not None and old == formats.plan_to_dict(plan):
        if meta.get("settings") == settings:
            log.info("Resuming %s", plan.id)
            return meta
        if "settings" not in meta:
            # Started before settings were recorded: resume (its finished parts get no hash).
            # The part that was mid-synthesis has checkpoints made under unknown settings: drop
            # them, or that part would finish from them and be recorded with today's hash.
            for chunks in work.glob("part-*.chunks"):
                shutil.rmtree(chunks, ignore_errors=True)
            log.info("Resuming %s", plan.id)
            meta["settings"] = settings
            formats.atomic_write_json(meta_path, meta)
            return meta
        log.info("Synthesis settings of %s changed; starting it over", plan.id)

    _wipe(work)  # keep source/: it may hold the file we are converting from
    meta = {"created": _now(), "converted": None, "durations": {}, "hashes": {},
            "settings": settings}  # fmt: skip
    old_manifest = _read_json(out / "manifest.json")
    if old_manifest is not None:  # re-conversion: keep the original creation time
        created = old_manifest.get("created")
        if isinstance(created, str) and created:
            meta["created"] = created
        meta["converted"] = _now()
    src_dir = work / "source"
    src_dir.mkdir(parents=True, exist_ok=True)
    target = src_dir / source.name
    if not (target.exists() and os.path.samefile(target, source)):
        shutil.copy2(source, target)
    formats.atomic_write_json(meta_path, meta)
    formats.write_plan(plan_path, plan)  # last: its presence marks a usable work dir
    return meta


def _publish(staging: Path, out: Path, total: int) -> None:
    """Move the finished staged parts into the output dir, replacing any older ones, and drop
    stale part files that the new plan does not have. The manifest is written after this.

    The old manifest goes first: while parts are being swapped the folder is not an item, so
    nothing ever reads an old manifest against new parts. A crash here leaves work/<id> intact
    and the next run re-publishes without synthesizing anything."""
    out.mkdir(parents=True, exist_ok=True)
    (out / "manifest.json").unlink(missing_ok=True)
    for f in out.glob(".part-*.tmp"):  # leftovers from a crash in an earlier publish
        f.unlink(missing_ok=True)
    keep: set[str] = set()
    for i in range(1, total + 1):
        for name in formats.part_filenames(i, total):
            keep.add(name)
            tmp = out / f".{name}.tmp"
            shutil.copy2(staging / name, tmp)
            os.replace(tmp, out / name)
    for f in list(out.glob("part-*.mp3")) + list(out.glob("part-*.json")):
        if f.name not in keep:
            f.unlink(missing_ok=True)


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _pdf_pages(doc: Document, source: Path) -> int | None:
    """Page count of a PDF source (decides book vs article); None for other sources."""
    if doc.source_type != "pdf":
        return None
    try:
        return scheduler.pdf_page_count(source)
    except Exception as e:  # noqa: BLE001 - extraction already read it; never fail on a count
        log.info("cannot count pages of %s (%s)", source.name, e)
        return None


# ---- cover ---------------------------------------------------------------------------------------
def _raw_cover(doc: Document, plan: ItemPlan, source: Path) -> bytes | None:
    if doc.source_type == "pdf":
        if plan.type != "book":
            return None  # PDF articles never get a cover
        from anagnostes.extract.pdf import render_cover  # PyMuPDF: only when needed

        return render_cover(source)
    return doc.cover


def _prepare_cover(
    doc: Document, plan: ItemPlan, source: Path, work: Path, out: Path
) -> bytes | None:
    """The item's normalised cover, also kept as work/<id>/cover.jpg.

    Only URL items fall back to an earlier image (the copy saved in the work dir by an earlier
    run of this plan, else the one already published for this id), because a page can stop
    yielding its image when its host is down. Every other source is re-read from the same
    bytes, so no extracted cover means no cover. Fallback bytes are normalised again. Never
    raises: a cover problem only means no cover."""
    try:
        raw = _raw_cover(doc, plan, source)
        data = cover_mod.normalize_cover(raw) if raw else None
        saved = work / cover_mod.COVER_NAME
        if data is None and doc.source_type == "url":
            for old in (saved, out / cover_mod.COVER_NAME):
                if old.is_file() and (data := cover_mod.normalize_cover(old.read_bytes())):
                    log.info("Reusing the earlier cover of %s", plan.id)
                    break
        if data is None:
            saved.unlink(missing_ok=True)
        elif not (saved.is_file() and saved.read_bytes() == data):
            _atomic_write_bytes(saved, data)
        return data
    except Exception as e:  # noqa: BLE001 - decoration must never fail a conversion
        log.info("No cover for %s: %s", plan.id, e)
        return None


def _item_color(plan: ItemPlan, cover: bytes | None) -> str:
    if cover:
        try:
            return cover_mod.cover_color(cover)
        except Exception as e:  # noqa: BLE001
            log.info("Cover colour failed for %s: %s", plan.id, e)
    return cover_mod.fallback_color(plan.id)


def _publish_cover(out: Path, cover: bytes | None) -> bool:
    """Write (or remove) out/cover.jpg before the manifest. True if the item has a cover."""
    target = out / cover_mod.COVER_NAME
    try:
        if cover is None:
            target.unlink(missing_ok=True)
            return False
        _atomic_write_bytes(target, cover)
        return True
    except OSError as e:
        log.info("Could not publish the cover (%s); continuing without one", e)
        return False


def _save_meta(work: Path, meta: dict) -> None:
    formats.atomic_write_json(work / "meta.json", meta)


# ---- checkpoints ---------------------------------------------------------------------------------
def _save_block(path: Path, sentences: list[np.ndarray]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            np.savez(f, **{f"s{i}": a for i, a in enumerate(sentences)})
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _load_block(path: Path, expected: int) -> list[np.ndarray] | None:
    if not path.is_file():
        return None
    try:
        with np.load(path) as z:
            if len(z.files) != expected:
                return None
            return [z[f"s{i}"] for i in range(expected)]
    except Exception:  # noqa: BLE001 - a corrupt checkpoint just means "redo this block"
        log.warning("Discarding unreadable checkpoint %s", path.name)
        return None


# ---- synthesis -----------------------------------------------------------------------------------
def _synthesize_block(
    engine, plan: ItemPlan, cfg: Config, sentences: list[SentenceUnit]
) -> list[np.ndarray]:
    """Audio for each sentence, with pieces grouped by voice for batching."""
    pieces: list[tuple[int, str, str, str]] = []  # (sentence, role, voice, text)
    for si, s in enumerate(sentences):
        n_before = len(pieces)
        for seg in s.segments:
            for chunk in chunk_for_synthesis(seg, cfg.expressive.max_chunk_chars):
                if not chunk.text.strip():
                    continue
                voice = (
                    plan.dialogue_voice
                    if chunk.role == "dialogue" and plan.dialogue_voice
                    else plan.voice
                )
                pieces.append((si, chunk.role, voice, chunk.text))
        if len(pieces) == n_before:
            raise PipelineError(f"sentence has no speakable text: {s.display[:60]!r}")
    speed = cfg.simple.speed if plan.engine == "simple" else cfg.expressive.speed
    audio: list[np.ndarray | None] = [None] * len(pieces)
    for voice in dict.fromkeys(p[2] for p in pieces):
        idx = [k for k, p in enumerate(pieces) if p[2] == voice]
        out = engine.synthesize_batch([pieces[k][3] for k in idx], voice, plan.language, speed)
        if len(out) != len(idx):
            raise PipelineError("engine returned the wrong number of clips")
        for k, a in zip(idx, out):
            audio[k] = a
    result: list[np.ndarray] = []
    for si in range(len(sentences)):
        ks = [k for k, p in enumerate(pieces) if p[0] == si]
        result.append(
            assemble.join_pieces(
                [audio[k] for k in ks], [pieces[k][1] for k in ks],  # type: ignore[misc]
                engine.sample_rate, cfg.audio,
            )
        )  # fmt: skip
    return result


def _convert_part(
    engine, plan: ItemPlan, part: PartPlan, total_parts: int, cfg: Config, work: Path,
    out: Path, progress: Callable[[str], None] | None,
) -> float:  # fmt: skip
    """Synthesize, assemble and write one part. Returns its duration in seconds."""
    mp3_name, json_name = formats.part_filenames(part.index, total_parts)
    chunk_dir = work / f"part-{part.index:03d}.chunks"
    sentences = part.sentences
    n = len(sentences)
    audio: list[np.ndarray] = []
    started = time.perf_counter()
    synth_seconds = 0.0
    for b, lo in enumerate(range(0, n, BLOCK_SENTENCES)):
        block = sentences[lo : lo + BLOCK_SENTENCES]
        ckpt = chunk_dir / f"{b:04d}.npz"
        got = _load_block(ckpt, len(block))
        if got is None:
            got = _synthesize_block(engine, plan, cfg, block)
            _save_block(ckpt, got)
            synth_seconds += sum(a.size for a in got) / engine.sample_rate
        audio.extend(got)
        if progress:
            elapsed = max(time.perf_counter() - started, 1e-9)
            rt = f", {synth_seconds / elapsed:.1f}x real time" if synth_seconds else ""
            progress(f"part {part.index}/{total_parts}: {len(audio)}/{n} sentences{rt}")
    pauses = assemble.pause_after(part.units, cfg.audio)
    pcm, times = assemble.assemble_part(audio, pauses, engine.sample_rate)
    duration = encode_mp3(
        pcm, engine.sample_rate, out / mp3_name, cfg.audio.bitrate,
        title=part.title, artist=plan.author,
    )  # fmt: skip
    formats.write_timing(out / json_name, part.units, times)
    shutil.rmtree(chunk_dir, ignore_errors=True)
    return duration


def _is_finished(out: Path, index: int, total: int) -> bool:
    mp3, js = formats.part_filenames(index, total)
    return (out / mp3).is_file() and (out / js).is_file()


# ---- reusing unchanged parts ---------------------------------------------------------------------
def _old_parts(out: Path) -> dict[int, dict]:
    """Parts of the earlier conversion in `out` that carry a hash: {index: manifest part}."""
    return parthash.reusable_parts(_read_json(out / "manifest.json"))


def _recorded_hashes(meta: dict) -> dict[int, str]:
    """The hash recorded for each part when it finished (meta.json), which is what its files
    were made from; a part finished before hashes were recorded has none."""
    got = meta.get("hashes")
    if not isinstance(got, dict):
        return {}
    return {int(k): v for k, v in got.items() if k.isdigit() and isinstance(v, str)}


def _reuse_part(
    part: PartPlan, total: int, old: dict, out: Path, staging: Path, old_files: OldFiles | None
) -> float | None:
    """Copy an unchanged part's earlier files into staging under this conversion's names.
    Returns its duration, or None when they cannot be had (the part is then synthesised)."""
    names = list(zip((old["audio"], old["timing"]), formats.part_filenames(part.index, total)))
    tmps = [staging / f".{new}.reuse" for _, new in names]
    try:
        staging.mkdir(parents=True, exist_ok=True)
        for (old_name, _), tmp in zip(names, tmps):
            local = out / old_name
            if local.is_file() and (old_files is None or old_files.matches(old_name, local)):
                shutil.copyfile(local, tmp)
            elif old_files is None or not old_files.fetch(old_name, tmp):
                return None
        timing = _read_json(tmps[1])
        if timing is None or formats.validate_timing(timing):
            log.info("The earlier timing of part %d is not valid; synthesizing it", part.index)
            return None
        n = sum(1 for b in timing["blocks"] if b.get("type") == "sentence")
        if n != len(part.sentences):
            log.info("The earlier part %d has %d sentences, not %d; synthesizing it",
                     part.index, n, len(part.sentences))  # fmt: skip
            return None
        for tmp, (_, new) in zip(tmps, names):  # MP3 first: the JSON marks the part finished
            os.replace(tmp, staging / new)
        return float(old["duration"])
    except Exception as e:  # noqa: BLE001 - reuse is an optimisation; synthesis still works
        log.info("Cannot reuse part %d (%s: %s); synthesizing it", part.index,
                 type(e).__name__, e)  # fmt: skip
        return None
    finally:
        for tmp in tmps:
            tmp.unlink(missing_ok=True)


def _recorded_duration(out: Path, meta: dict, index: int, total: int) -> float:
    d = meta.get("durations", {}).get(str(index))
    if isinstance(d, (int, float)) and d > 0:
        return float(d)
    # Meta missing (crash between the part files and the meta write): last sentence end.
    timing = _read_json(out / formats.part_filenames(index, total)[1]) or {}
    ends = [b["end"] for b in timing.get("blocks", []) if b.get("type") == "sentence"]
    if not ends:
        raise PipelineError(f"cannot determine the duration of part {index}")
    return float(ends[-1])


# ---- partial items (listen while converting) ----------------------------------------------------
def _partial_manifest(
    plan: ItemPlan, staging: Path, meta: dict, k: int, cover_name: str | None, color: str,
    hashes: dict[int, str] | None = None,
) -> dict | None:  # fmt: skip
    """The §2.1 "converting" manifest for finished parts 1..k (file names use the full part
    count, so a > 999-part book keeps its 4-digit names)."""
    total = len(plan.parts)
    results = [
        PartResult(
            index=p.index,
            title=p.title,
            mp3=staging / formats.part_filenames(p.index, total)[0],
            timing=staging / formats.part_filenames(p.index, total)[1],
            duration=_recorded_duration(staging, meta, p.index, total),
            hash=(hashes or {}).get(p.index),
        )
        for p in plan.parts[:k]
    ]
    obj = formats.manifest_dict(
        plan, results, meta["created"], meta.get("converted"), cover=cover_name, color=color
    )
    for p in obj["parts"]:
        p["audio"], p["timing"] = formats.part_filenames(p["index"], total)
    obj["toc"] = [t for t in obj["toc"] if t["part"] <= k]
    obj["status"] = "converting"
    obj["partsTotal"] = total
    if total <= 999:  # validate_manifest names files by the listed count, not partsTotal
        counts = {p.index: len(p.sentences) for p in plan.parts[:k]}
        errors = formats.validate_manifest(obj, counts)
        if errors:
            log.warning("Partial manifest of %s is invalid (%s); not sent", plan.id, errors[0])
            return None
    return obj


def _partial_item(
    plan: ItemPlan, staging: Path, work: Path, meta: dict, cover_name: str | None, color: str,
    hashes: dict[int, str] | None = None,
) -> PartialItem:  # fmt: skip
    total = len(plan.parts)
    done = {p.index for p in plan.parts if _is_finished(staging, p.index, total)}
    files: list[Path] = []
    cover = work / cover_mod.COVER_NAME
    if cover_name and cover.is_file():
        files.append(cover)
    for i in sorted(done):
        files.extend(staging / n for n in formats.part_filenames(i, total))
    k = 0
    while k + 1 in done:
        k += 1
    manifest = _partial_manifest(plan, staging, meta, k, cover_name, color, hashes) if k else None
    conversion = f"{meta['created']}|{meta.get('converted') or ''}"
    return PartialItem(plan.id, conversion, files, manifest, k, total)


# ---- public entry point --------------------------------------------------------------------------
def convert_item(
    source: Path,
    hints: ItemHints,
    cfg: Config,
    out_root: Path,
    *,
    should_yield: Callable[[], bool] = lambda: False,
    progress: Callable[[str], None] | None = None,
    title_hint: str | None = None,
    on_plan: Callable[[ItemInfo], None] | None = None,
    on_partial: Callable[[PartialItem], None] | None = None,
    app_pronunciations: app_pronounce.Entries | None = None,
    old_files: OldFiles | None = None,
) -> ConvertResult:
    """Convert `source` into `out_root/<id>/`. `on_plan` hears about the item once it is
    planned; `on_partial` (books only) after each finished part that leaves the book unfinished,
    and at the start of a resumed run. Observer exceptions are logged, never raised.

    `app_pronunciations`: the merged app fixes (§2.7) to layer over pronunciations.toml; None
    reads the worker's last good merge (`cfg.app_pronunciations`). `old_files`: where the
    earlier conversion's files can be fetched when they are not in `out_root/<id>/`."""
    t0 = time.perf_counter()
    source = Path(source)
    sha = ids.sha256_file(source)
    doc = extract_mod.extract(source, title_hint=title_hint)
    pron = Pronouncer.load(cfg.pronunciations)
    if app_pronunciations is None:
        app_pronunciations = app_pronounce.load_cache(cfg.app_pronunciations)
    fixes = app_pronounce.layer(app_pronunciations)
    if any(fixes.values()):
        log.info("Using %d pronunciation fix(es) from the app", sum(map(len, fixes.values())))
        pron = pron.with_app(fixes)
    plan = plan_item(
        doc,
        hints,
        cfg,
        source_name=source.name,
        source_sha256=sha,
        pron=pron,
        page_count=_pdf_pages(doc, source),
    )

    work = cfg.work_dir / plan.id
    out = Path(out_root) / plan.id
    work.mkdir(parents=True, exist_ok=True)
    settings = parthash.item_settings(plan, cfg)
    hashes = parthash.part_hashes(plan, cfg, settings)
    meta = _prepare_work(plan, source, work, out, parthash.settings_digest(settings))
    cover = _prepare_cover(doc, plan, source, work, out)  # after _prepare_work, which wipes
    staging = work / "staging"  # new parts live here until the whole item is complete

    total = len(plan.parts)
    color = _item_color(plan, cover)
    cover_name = cover_mod.COVER_NAME if cover else None
    weights = [sum(len(s.display) for s in p.sentences) for p in plan.parts]
    # The earlier conversion of a reconversion, if any. With old_files the caller's published
    # item decides; the output dir's manifest may be a newer one that was never published.
    old_parts = _old_parts(out) if old_files is None else {}
    reconverting = bool(old_parts) or old_files is not None

    def earlier(index: int) -> dict | None:
        if old_files is not None:
            return old_files.part(index, hashes[index])
        old = old_parts.get(index)
        return old if old is not None and old["hash"] == hashes[index] else None

    def finished(index: int) -> None:
        meta.setdefault("hashes", {})[str(index)] = hashes[index]  # what its files came from
        _save_meta(work, meta)

    _notify(on_plan, ItemInfo(plan.id, plan.title, plan.type, total, weights))

    def report_partial() -> None:
        if on_partial is None or total < 2:
            return  # articles (one part) are uploaded only when complete

        def build_and_send(_: None) -> None:
            # Inside _notify's guard: a problem building the partial item (an unreadable
            # timing file, an invalid manifest...) must not fail the book either.
            if all(_is_finished(staging, p.index, total) for p in plan.parts):
                return  # the complete item follows at once
            on_partial(_partial_item(plan, staging, work, meta, cover_name, color,
                                     _recorded_hashes(meta)))  # fmt: skip

        _notify(build_and_send, None)

    if any(_is_finished(staging, p.index, total) for p in plan.parts):
        report_partial()  # a resumed run: let the caller re-send whatever is missing
    seconds_audio = 0.0
    done_this_call = 0
    reused = 0
    engine = None
    for part in plan.parts:
        if _is_finished(staging, part.index, total):
            continue
        old = earlier(part.index)
        if old is not None:
            duration = _reuse_part(part, total, old, out, staging, old_files)
            if duration is not None:
                meta.setdefault("durations", {})[str(part.index)] = duration
                finished(part.index)
                reused += 1
                if progress:
                    n = len(part.sentences)
                    progress(f"part {part.index}/{total}: {n}/{n} sentences (unchanged, reused)")
                report_partial()
                continue
        if done_this_call and should_yield():
            log.info("Yielding %s after %d part(s)", plan.id, done_this_call)
            _log_reuse(plan.id, reconverting, reused, done_this_call)
            return ConvertResult(
                "yielded", plan.id, out, None, seconds_audio, time.perf_counter() - t0, reused
            )
        if engine is None:
            registry.unload_others(plan.engine)
            engine = registry.get_engine(plan.engine, cfg)
            engine.load()
        duration = _convert_part(engine, plan, part, total, cfg, work, staging, progress)
        meta.setdefault("durations", {})[str(part.index)] = round(duration, 3)
        finished(part.index)
        seconds_audio += duration
        done_this_call += 1
        report_partial()

    results = [
        PartResult(
            index=p.index,
            title=p.title,
            mp3=out / formats.part_filenames(p.index, total)[0],
            timing=out / formats.part_filenames(p.index, total)[1],
            duration=_recorded_duration(staging, meta, p.index, total),
            hash=_recorded_hashes(meta).get(p.index),
        )
        for p in plan.parts
    ]
    _log_reuse(plan.id, reconverting, reused, done_this_call)
    created, converted = meta["created"], meta.get("converted")
    obj = formats.manifest_dict(plan, results, created, converted, cover=cover_name, color=color)
    counts = {p.index: len(p.sentences) for p in plan.parts}
    errors = formats.validate_manifest(obj, counts)
    if errors:
        raise PipelineError("invalid manifest: " + "; ".join(errors[:5]))
    _publish(staging, out, total)
    if not _publish_cover(out, cover):
        cover_name = None
    manifest = out / "manifest.json"
    formats.write_manifest(  # always last
        manifest, plan, results, created, converted, cover=cover_name, color=color
    )

    _wipe(work)  # keep source/ for re-conversion
    return ConvertResult(
        "done", plan.id, out, manifest, seconds_audio, time.perf_counter() - t0, reused
    )


def _log_reuse(item_id: str, reconverting: bool, reused: int, synthesized: int) -> None:
    if reconverting:  # a reconversion: say how much of it was spared
        log.info("%s: reused %d unchanged part(s), synthesized %d", item_id, reused, synthesized)
