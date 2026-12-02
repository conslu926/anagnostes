"""Command line: `python -m anagnostes auth | run | status | convert <file> | reconvert <id>`."""

from __future__ import annotations

import argparse
import json
import logging
import logging.handlers
import os
import sys
from pathlib import Path

from anagnostes.config import Config, ConfigError, load_config
from anagnostes.inputs import parse_hints
from anagnostes.models import ItemHints

log = logging.getLogger("anagnostes")


def _setup_logging(cfg: Config) -> None:
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    if sys.stderr is not None:  # pythonw (autostart) has no console
        console = logging.StreamHandler()
        console.setFormatter(fmt)
        root.addHandler(console)
    try:
        cfg.log_dir.mkdir(parents=True, exist_ok=True)
        fh = logging.handlers.RotatingFileHandler(
            cfg.log_dir / "worker.log", maxBytes=1_000_000, backupCount=3, encoding="utf-8"
        )
        fh.setFormatter(fmt)
        root.addHandler(fh)
    except OSError as e:
        log.warning("cannot write the log file in %s: %s", cfg.log_dir, e)
    _fill_missing_streams()


def _fill_missing_streams() -> None:
    """Under pythonw (autostart) sys.stdout/sys.stderr are None. print() tolerates that, but
    third-party code (progress bars, model downloads) may write to them and crash; give them a
    sink. Called after the log handlers exist, so no console handler points at the sink."""
    for name in ("stdout", "stderr"):
        if getattr(sys, name) is None:
            setattr(sys, name, open(os.devnull, "w", encoding="utf-8"))  # noqa: SIM115


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="anagnostes", description="Anagnostes PC worker")
    sub = p.add_subparsers(dest="command", required=True)
    c = sub.add_parser("convert", help="convert one file into an audio item")
    c.add_argument("file", type=Path)
    c.add_argument("--out", type=Path, default=None, help="output folder (default: library_local)")
    c.add_argument("--engine", choices=["simple", "expressive"])
    c.add_argument("--voice", help="expressive voice name")
    c.add_argument("--lang", choices=["en", "fr"])
    c.add_argument("--no-dialogue", action="store_true", help="read quoted speech in one voice")
    r = sub.add_parser(
        "reconvert", help="convert an item again, e.g. after editing pronunciations.toml"
    )
    r.add_argument("item_id", help="the item id printed by convert (its folder name)")
    r.add_argument("--out", type=Path, default=None, help="output folder (default: library_local)")
    sub.add_parser("auth", help="sign in to Google Drive once (opens the browser)")
    sub.add_parser("run", help="watch the Drive Inbox and convert what arrives (Ctrl+C stops)")
    sub.add_parser("status", help="show what the worker is doing (logs/status.json)")
    return p


def _auth(cfg: Config) -> int:
    from anagnostes.drive.auth import AuthError, run_auth_flow

    try:
        tok = run_auth_flow(cfg.repo_root)
    except AuthError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except Exception as e:  # noqa: BLE001 - e.g. the browser flow was cancelled
        print(f"error: sign-in did not complete ({type(e).__name__}: {e})", file=sys.stderr)
        return 1
    print(f"Signed in. Token saved to {tok}")
    return 0


def _status(cfg: Config) -> int:
    from anagnostes.status import STATUS_FILE, format_status, read_status

    print(format_status(read_status(cfg.log_dir / STATUS_FILE)))
    if not _worker_running(cfg):
        # status.json is only rewritten by a live worker; after a hard stop it can be stale.
        print("Worker:   not running (start it with `python -m anagnostes run` or at logon)")
    return 0


def _worker_running(cfg: Config) -> bool:
    """True when a worker holds the single-instance lock (a free lock means none is running)."""
    from anagnostes.instance import LOCK_FILE, AlreadyRunning, InstanceLock

    try:
        with InstanceLock(cfg.log_dir / LOCK_FILE):
            return False
    except AlreadyRunning:
        return True


def _serve(cfg: Config) -> int:
    from anagnostes.instance import LOCK_FILE, AlreadyRunning, InstanceLock
    from anagnostes.service import Service

    try:
        with InstanceLock(cfg.log_dir / LOCK_FILE):
            return Service(cfg).run_forever()
    except AlreadyRunning:
        # Not an error: autostart and a manual start may race; one worker is enough.
        log.info("Anagnostes worker is already running; this one exits")
        print("Anagnostes worker is already running.")
        return 0


def _reconvert(args: argparse.Namespace, cfg: Config) -> int:
    src_dir = cfg.work_dir / args.item_id / "source"
    files = sorted(src_dir.iterdir()) if src_dir.is_dir() else []
    if len(files) != 1:
        print(
            f"error: no saved source for {args.item_id!r} in {cfg.work_dir}; "
            "convert the original file again instead",
            file=sys.stderr,
        )
        return 1
    hints, clean_name = parse_hints(files[0].name)  # the saved copy keeps its [tags]
    out_root = args.out if args.out is not None else cfg.repo_root / "library_local"
    return _run(files[0], hints, Path(clean_name).stem.strip() or None, out_root, cfg)


def _convert(args: argparse.Namespace, cfg: Config) -> int:
    source: Path = args.file
    if not source.is_file():
        print(f"error: file not found: {source}", file=sys.stderr)
        return 1
    hints, clean_name = parse_hints(source.name)
    if args.lang:
        hints.language = args.lang
    if args.engine:
        hints.engine = args.engine
    if args.voice:
        hints.voice = args.voice
    if args.no_dialogue:
        hints.dialogue = False
    out_root = args.out if args.out is not None else cfg.repo_root / "library_local"
    return _run(source, hints, Path(clean_name).stem.strip() or None, out_root, cfg)


def _run(
    source: Path, hints: ItemHints, title_hint: str | None, out_root: Path, cfg: Config
) -> int:
    from anagnostes.extract import ExtractError
    from anagnostes.pipeline import PipelineError, convert_item
    from anagnostes.text.partition import PlanError
    from anagnostes.text.pronounce import PronounceError
    from anagnostes.tts.base import TTSError

    try:
        result = convert_item(source, hints, cfg, out_root, progress=print, title_hint=title_hint)
    except PronounceError as e:
        print(f"error in {cfg.pronunciations.name}: {e}", file=sys.stderr)
        return 1
    except (ExtractError, PlanError, PipelineError, TTSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except Exception as e:
        log.exception("conversion failed")
        print(f"error: {type(e).__name__}: {e}", file=sys.stderr)
        return 1

    manifest = json.loads(result.manifest.read_text(encoding="utf-8")) if result.manifest else {}
    total = float(manifest.get("totalDuration", result.seconds_audio))
    speed = result.seconds_audio / result.seconds_compute if result.seconds_compute else 0.0
    print(f"item id:    {result.item_id}")
    print(f"parts:      {len(manifest.get('parts', []))}")
    print(f"audio:      {total:.1f} s ({total / 60:.1f} min)")
    print(f"compute:    {result.seconds_compute:.1f} s ({speed:.1f}x real time)")
    print(f"output:     {result.out_dir}")
    return 0


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):  # a cp1252 console must not crash on a title
        try:
            stream.reconfigure(errors="replace")  # type: ignore[union-attr]
        except (AttributeError, ValueError):
            pass
    args = _parser().parse_args(argv)
    try:
        cfg = load_config()
    except ConfigError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    if args.command == "status":
        return _status(cfg)
    _setup_logging(cfg)
    if args.command == "auth":
        return _auth(cfg)
    if args.command == "run":
        return _serve(cfg)
    return _reconvert(args, cfg) if args.command == "reconvert" else _convert(args, cfg)


if __name__ == "__main__":
    sys.exit(main())
