"""Command line: `python -m anagnostes convert <file>` (other commands arrive in Step 5)."""

from __future__ import annotations

import argparse
import json
import logging
import logging.handlers
import sys
from pathlib import Path

from anagnostes.config import Config, ConfigError, load_config
from anagnostes.inputs import parse_hints

log = logging.getLogger("anagnostes")

_NOT_YET = "not available until Step 5"


def _setup_logging(cfg: Config) -> None:
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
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
    for name in ("run", "reconvert", "status"):
        sub.add_parser(name, help=f"({_NOT_YET})")
    return p


def _convert(args: argparse.Namespace, cfg: Config) -> int:
    from anagnostes.extract import ExtractError
    from anagnostes.pipeline import PipelineError, convert_item
    from anagnostes.text.partition import PlanError
    from anagnostes.tts.base import TTSError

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
    title_hint = Path(clean_name).stem.strip() or None
    try:
        result = convert_item(source, hints, cfg, out_root, progress=print, title_hint=title_hint)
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
    if args.command in ("run", "reconvert", "status"):
        print(f"{args.command}: {_NOT_YET}")
        return 2
    try:
        cfg = load_config()
    except ConfigError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    _setup_logging(cfg)
    return _convert(args, cfg)


if __name__ == "__main__":
    sys.exit(main())
