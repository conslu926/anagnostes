"""Chatterbox Multilingual bake-off runner (see CONTRACT.md). Run with .venv-chatterbox."""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import time
import wave
from pathlib import Path

os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
ROOT = Path(__file__).resolve().parents[2]
# This file is named chatterbox.py: drop its own dir from sys.path so `import chatterbox` finds
# the real package, not this script.
sys.path[:] = [p for p in sys.path if Path(p or ".").resolve() != Path(__file__).resolve().parent]
sys.path.insert(0, str(ROOT / "worker"))

import numpy as np

MODEL = "ResembleAI/chatterbox (ChatterboxMultilingualTTS)"
EXAGGERATION = 0.5
CFG_WEIGHT = 0.5
SEED = 0


def _patch_watermarker(notes: list[str]) -> None:
    """Perth's implicit watermarker is flaky on ROCm/Windows; fall back to a no-op on failure."""
    import perth

    class _NoWatermark:
        def apply_watermark(self, wav, sample_rate=None, **kw):
            return wav

    orig = getattr(perth, "PerthImplicitWatermarker", None)

    def factory():
        try:
            wm = orig()
            wm.apply_watermark(np.zeros(24000, dtype=np.float32), sample_rate=24000)
            return wm
        except Exception as e:  # noqa: BLE001
            msg = f"Perth watermarker disabled ({type(e).__name__}: {e})"
            logging.getLogger(__name__).warning(msg)
            notes.append(msg)
            return _NoWatermark()

    perth.PerthImplicitWatermarker = factory


def _patch_sdpa(notes: list[str]) -> None:
    """Perceiver's flash_attention wraps SDPA in sdp_kernel(enable_mem_efficient=True), which
    re-enables the broken ROCm kernel ("CUDA error: invalid argument"). Use the global math-only
    setting from setup_gpu() instead."""
    import torch.nn.functional as F
    from chatterbox.models.t3.modules.perceiver import AttentionQKV

    def flash_attention(self, q, k, v, mask=None):
        return F.scaled_dot_product_attention(
            q, k, v, attn_mask=mask, dropout_p=self.dropout_rate if self.training else 0.0
        )

    AttentionQKV.flash_attention = flash_attention
    notes.append("patched perceiver AttentionQKV.flash_attention to math SDPA")


def _write_wav(path: Path, audio: np.ndarray, sr: int) -> None:
    pcm = np.rint(np.clip(audio, -1, 1) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def _wait_for_vram(torch, notes: list[str], min_gb: float = 5.0) -> None:
    for _ in range(40):  # 20 min
        free = torch.cuda.mem_get_info()[0] / 1e9
        if free >= min_gb:
            return
        print(f"waiting for VRAM ({free:.1f} GB free)", file=sys.stderr)
        time.sleep(30)
    msg = f"VRAM never reached {min_gb} GB free after 20 min wait; proceeding anyway"
    logging.getLogger(__name__).warning(msg)
    notes.append(msg)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--passage", required=True)
    ap.add_argument("--lang", required=True, choices=["en", "fr"])
    ap.add_argument("--voice", required=True)
    ap.add_argument("--ref-wav", required=True)
    ap.add_argument("--ref-text")  # unused: Chatterbox needs no transcript
    ap.add_argument("--out", required=True)
    ap.add_argument("--batch", type=int, default=1)  # no batching support
    a = ap.parse_args()

    from anagnostes.gpu import reset_vram_peak, setup_gpu, vram_peak_gb

    device = setup_gpu()
    import torch

    notes: list[str] = []
    if device == "cuda":
        _wait_for_vram(torch, notes)
    _patch_watermarker(notes)
    from chatterbox.mtl_tts import ChatterboxMultilingualTTS

    _patch_sdpa(notes)
    sentences = json.loads(Path(a.passage).read_text(encoding="utf-8"))[a.lang]
    t0 = time.perf_counter()
    model = ChatterboxMultilingualTTS.from_pretrained(device=device)
    load_s = time.perf_counter() - t0
    sr = model.sr

    def gen(text: str) -> np.ndarray:
        wav = model.generate(
            text,
            language_id=a.lang,
            audio_prompt_path=a.ref_wav,
            exaggeration=EXAGGERATION,
            cfg_weight=CFG_WEIGHT,
        )
        return wav.squeeze().float().cpu().numpy()

    torch.manual_seed(SEED)  # repeatable sampling across runs
    np.random.seed(SEED)
    gen("Hello there." if a.lang == "en" else "Bonjour à tous.")  # warm-up
    reset_vram_peak()

    parts, stats, compute = [], [], 0.0
    for i, text in enumerate(sentences):
        t = time.perf_counter()
        audio = gen(text)
        if device == "cuda":
            torch.cuda.synchronize()
        dt = time.perf_counter() - t
        compute += dt
        # CONTRACT: "seconds" is the sentence's audio length (used to cut clips back apart).
        stats.append({"i": i, "seconds": round(len(audio) / sr, 3), "compute_s": round(dt, 2)})
        gap = 0.60 if i == 0 else 0.30
        parts.append(audio)
        if i < len(sentences) - 1:
            parts.append(np.zeros(round(gap * sr), dtype=np.float32))
    clip = np.concatenate(parts)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    _write_wav(out / "clip.wav", clip, sr)
    audio_s = len(clip) / sr
    notes.insert(0, f"seed={SEED}, exaggeration={EXAGGERATION}, cfg_weight={CFG_WEIGHT}, language_id={a.lang}")
    (out / "stats.json").write_text(
        json.dumps(
            {
                "engine": "chatterbox",
                "model": MODEL,
                "voice": a.voice,
                "lang": a.lang,
                "sample_rate": sr,
                "batch": 1,
                "audio_seconds": round(audio_s, 1),
                "compute_seconds": round(compute, 1),
                "realtime_factor": round(audio_s / compute, 2) if compute > 0 else 0.0,
                "load_seconds": round(load_s, 1),
                "vram_peak_gb": round(vram_peak_gb(), 1),
                "sentences": stats,
                "notes": "; ".join(notes),
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # noqa: BLE001
        print(f"chatterbox failed: {type(e).__name__}: {e}", file=sys.stderr)
        if os.environ.get("BAKEOFF_TRACE"):
            import traceback

            traceback.print_exc()
        sys.exit(1)
