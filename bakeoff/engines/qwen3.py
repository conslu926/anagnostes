"""Qwen3-TTS runner (see CONTRACT.md). Run with the main .venv."""

from __future__ import annotations

import os
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
import _common as C

CHARS_PER_S = 15.0
LANG_NAMES = {"en": "English", "fr": "French"}


CHUNK_GAP_S = 0.08  # silence between clause chunks of one sentence (a comma-length breath)


def split_for_synthesis(text: str, max_chars: int) -> list[str]:
    """Split a long sentence at clause punctuation into chunks of at most ~max_chars.

    Autoregressive TTS time grows with the longest item in a batch, so one 90-word sentence
    stalls everything. Chunks are synthesized separately and rejoined; the sentence remains one
    highlight unit. Falls back to word boundaries when a clause alone is too long.
    """
    if len(text) <= max_chars:
        return [text]
    clauses = [c for c in re.split(r"(?<=[,;:—–])\s+", text) if c]
    pieces: list[str] = []
    for c in clauses:
        while len(c) > max_chars:  # a clause too long on its own: cut at the last space
            cut = c.rfind(" ", 0, max_chars)
            cut = cut if cut > 0 else max_chars
            pieces.append(c[:cut])
            c = c[cut:].lstrip()
        pieces.append(c)
    chunks: list[str] = []
    for p in pieces:
        if chunks and len(chunks[-1]) + 1 + len(p) <= max_chars:
            chunks[-1] += " " + p
        else:
            chunks.append(p)
    return chunks


def plan_batches(texts: list[str], max_batch: int, char_budget: int) -> list[list[int]]:
    """Length-aware batches of passage indices.

    Sort by length descending, then greedily fill a batch while
    (longest chars in batch) * (batch size) <= char_budget and size <= max_batch, so very long
    sentences run alone and short ones are batched together. A batch's first (longest) member is
    always accepted even if it alone exceeds the budget.
    """
    order = sorted(range(len(texts)), key=lambda i: len(texts[i]), reverse=True)
    batches: list[list[int]] = []
    cur: list[int] = []
    for i in order:
        if cur and (len(cur) + 1 > max_batch
                    or len(texts[cur[0]]) * (len(cur) + 1) > char_budget):
            batches.append(cur)
            cur = []
        cur.append(i)
    if cur:
        batches.append(cur)
    return batches


def run() -> None:
    a = C.parse_args(default_batch=8, extra=[
        ("--model", {"default": "Qwen/Qwen3-TTS-12Hz-1.7B-Base"}),
        ("--char-budget", {"type": int, "default": 1600}),
        ("--max-chunk-chars", {"type": int, "default": 160})])
    if not a.ref_wav or not a.ref_text:
        raise SystemExit("qwen3 needs --ref-wav and --ref-text")
    C.add_worker_to_path()
    import numpy as np
    import torch
    from anagnostes.gpu import reset_vram_peak, setup_gpu, vram_peak_gb

    setup_gpu()
    from qwen_tts import Qwen3TTSModel

    sentences = C.load_passage(a.passage, a.lang)
    language = LANG_NAMES[a.lang]
    t0 = time.perf_counter()
    m = Qwen3TTSModel.from_pretrained(a.model, device_map="cuda:0", dtype=torch.bfloat16,
                                      attn_implementation="sdpa")
    prompt = m.create_voice_clone_prompt(ref_audio=str(a.ref_wav),
                                         ref_text=C.read_ref_text(a.ref_text))
    load_s = time.perf_counter() - t0

    def gen(texts: list[str]) -> tuple[list[np.ndarray], int]:
        n = len(texts)
        wavs, sr = m.generate_voice_clone(text=texts, language=[language] * n,
                                          voice_clone_prompt=prompt * n)
        return [np.asarray(w, dtype=np.float32).reshape(-1) for w in wavs], int(sr)

    # Warm the batched shape with one full batch of short sentences (not timed).
    warm = [s[:60] for s in sentences[: a.batch]] or ["Warm up."]
    _, sr = gen(warm)
    reset_vram_peak()
    # Synthesis units: (sentence index, chunk text). Long sentences become clause chunks.
    units = [(si, ch) for si, s in enumerate(sentences)
             for ch in split_for_synthesis(s, a.max_chunk_chars)]
    texts = [u[1] for u in units]
    plan = plan_batches(texts, a.batch, a.char_budget)
    out: list[np.ndarray] = [np.zeros(0, dtype=np.float32)] * len(units)
    n_split = sum(1 for s in sentences if len(s) > a.max_chunk_chars)
    notes: list[str] = [f"batch plan {[len(b) for b in plan]}",
                        (f"{len(units)} synthesis units; {n_split} long sentences split at "
                         f"clauses (max {a.max_chunk_chars} chars, {CHUNK_GAP_S}s joins)")]

    def bad(k: int, c: np.ndarray) -> bool:
        return len(c) / sr < 0.2 or len(c) / sr > 4 * len(texts[k]) / CHARS_PER_S + 1.0

    with C.Timer() as t:
        for b in plan:
            for k, c in zip(b, gen([texts[k] for k in b])[0]):
                out[k] = c
        for k in range(len(units)):
            if bad(k, out[k]):
                old = len(out[k]) / sr
                out[k] = gen([texts[k]])[0][0]
                msg = f"unit {k} (sentence {units[k][0]}) regenerated alone " \
                      f"({old:.1f}s -> {len(out[k]) / sr:.1f}s)"
                if bad(k, out[k]):
                    msg += "; STILL empty/too long after retry"
                notes.append(msg)
    gap = np.zeros(int(CHUNK_GAP_S * sr), dtype=np.float32)
    clips: list[np.ndarray] = []
    for si in range(len(sentences)):
        parts = [out[k] for k, u in enumerate(units) if u[0] == si]
        joined = [parts[0]]
        for p in parts[1:]:
            joined += [gap, p]
        clips.append(np.concatenate(joined))
    C.write_outputs(a.out, engine="qwen3", model=a.model, voice=a.voice, lang=a.lang, sr=sr,
                    batch=a.batch, clips=clips, compute_s=t.seconds, load_s=load_s,
                    vram_gb=vram_peak_gb(), notes="; ".join(notes))


if __name__ == "__main__":
    C.main_guard(run)
