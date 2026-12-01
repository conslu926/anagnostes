"""Tiny fake engine for orchestrator tests: writes stats.json + a wav, or fails."""
import argparse
import json
import sys
from pathlib import Path

p = argparse.ArgumentParser()
p.add_argument("--passage")
p.add_argument("--lang")
p.add_argument("--voice")
p.add_argument("--out")
p.add_argument("--ref-wav")
p.add_argument("--ref-text")
p.add_argument("--model", default="fake-model")
a = p.parse_args()
if a.voice == "slow":
    import time

    time.sleep(30)
if a.voice == "boom":
    print("RuntimeError: kaboom", file=sys.stderr)
    sys.exit(1)
out = Path(a.out)
out.mkdir(parents=True, exist_ok=True)
(out / "clip.wav").write_bytes(b"RIFF")
(out / "stats.json").write_text(json.dumps({
    "engine": "fake", "model": a.model, "voice": a.voice, "lang": a.lang, "sample_rate": 24000,
    "batch": 1, "audio_seconds": 10.0, "compute_seconds": 2.0, "realtime_factor": 5.0,
    "load_seconds": 1.0, "vram_peak_gb": 0.5, "sentences": [], "notes": ""}), encoding="utf-8")
