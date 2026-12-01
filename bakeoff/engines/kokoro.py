"""Kokoro runner (see CONTRACT.md). Run with the main .venv."""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
import _common as C

# This file is named kokoro.py and would shadow the real package.
_HERE = Path(__file__).resolve().parent
sys.path[:] = [p for p in sys.path if Path(p or ".").resolve() != _HERE]

REPO_ID = "hexgrad/Kokoro-82M"


def run() -> None:
    a = C.parse_args(default_batch=1)
    C.add_worker_to_path()
    import numpy as np
    from anagnostes.gpu import reset_vram_peak, setup_gpu, vram_peak_gb

    device = setup_gpu()
    from kokoro import KPipeline

    sentences = C.load_passage(a.passage, a.lang)
    t0 = time.perf_counter()
    pipe = KPipeline(lang_code="b" if a.lang == "en" else "f", device=device, repo_id=REPO_ID)
    load_s = time.perf_counter() - t0

    def synth(text: str) -> np.ndarray:
        chunks = [c.detach().cpu().numpy().reshape(-1) for _, _, c in pipe(text, voice=a.voice)
                  if c is not None]
        return np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)

    synth("Warm up.")
    reset_vram_peak()
    clips = []
    with C.Timer() as t:
        for s in sentences:
            clips.append(synth(s))
    C.write_outputs(a.out, engine="kokoro", model=REPO_ID, voice=a.voice, lang=a.lang, sr=24000,
                    batch=1, clips=clips, compute_s=t.seconds, load_s=load_s,
                    vram_gb=vram_peak_gb())


if __name__ == "__main__":
    C.main_guard(run)
