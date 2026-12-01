"""Automatic pronunciation check for bake-off clips (a proxy for listening, not a replacement).

Cuts each bake-off clip back into its sentences (lengths from stats.json, gaps from _common),
transcribes every sentence with Whisper in the job's language, and compares with the passage.
Writes bakeoff/PRONUNCIATION.md: word error rate per job, then the transcripts of the
sentences that stress pronunciation (Latin, abbreviations, numbers, names, footnote marker).

Run with the main venv:  .venv\\Scripts\\python bakeoff\\check_pronunciation.py
"""

from __future__ import annotations

import difflib
import json
import re
import sys
import unicodedata
from pathlib import Path

import numpy as np
import soundfile as sf

BAKE = Path(__file__).resolve().parent
sys.path.insert(0, str(BAKE / "engines"))
import _common as C  # noqa: E402

# Passage sentences that test something specific (index -> what to listen for).
FOCUS = {
    "en": {
        0: "heading",
        1: "name: Saint-Gall, Walafrid",
        5: "Latin: Claustrum sine armario, quasi castrum sine armamentario",
        6: "stray footnote marker after 'armoury'",
        7: "long academic sentence (prosody, breath)",
        8: "abbreviations cf. and e.g.; number 830; Vitruvius",
        9: "Mr.; year 1880; quotation",
        11: "St. Benedict",
        12: "Latin: tolle, lege",
    },
    "fr": {1: "liaison and rhythm", 2: "guillemets dialogue, murmura-t-il", 4: "Saint-Martin, complies"},
}


def norm_words(s: str) -> list[str]:
    s = unicodedata.normalize("NFKD", s.lower())
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = re.sub(r"[^\w\s']", " ", s.replace("-", " "))
    return s.split()


def wer(ref: str, hyp: str) -> float:
    r, h = norm_words(ref), norm_words(hyp)
    if not r:
        return 0.0
    sm = difflib.SequenceMatcher(a=r, b=h, autojunk=False)
    errors = sum(max(i2 - i1, j2 - j1) for op, i1, i2, j1, j2 in sm.get_opcodes() if op != "equal")
    return errors / len(r)


def cut_sentences(wav: np.ndarray, sr: int, seconds: list[float]) -> list[np.ndarray]:
    out, pos = [], 0
    pad = int(0.1 * sr)
    for i, s in enumerate(seconds):
        n = round(s * sr)
        out.append(wav[max(0, pos - pad) : pos + n + pad])
        pos += n + round((C.HEADING_GAP_S if i == 0 else C.GAP_S) * sr)
    return out


def main() -> int:
    C.add_worker_to_path()
    from anagnostes.audio.reference import _get_asr

    import librosa

    pipe = _get_asr()
    passage = json.loads((BAKE / "passage.json").read_text(encoding="utf-8"))
    jobs = sorted(p for p in (BAKE / "out").glob("*/stats.json") if "_standin" not in p.parent.name)
    rows, details = [], []
    for sp in jobs:
        st = json.loads(sp.read_text(encoding="utf-8"))
        lang = st["lang"]
        wav, sr = sf.read(str(sp.parent / "clip.wav"), dtype="float32")
        secs = [s["seconds"] for s in st["sentences"]]
        refs = passage[lang]
        hyps = []
        for seg in cut_sentences(wav, sr, secs):
            a16 = librosa.resample(seg, orig_sr=sr, target_sr=16000)
            long_form = len(a16) > 29 * 16000  # Whisper needs timestamps beyond 30 s
            res = pipe({"raw": a16, "sampling_rate": 16000}, return_timestamps=long_form,
                       generate_kwargs={"task": "transcribe",
                                        "language": "english" if lang == "en" else "french"})
            hyps.append(res["text"].strip())
        per = [wer(r, h) for r, h in zip(refs, hyps)]
        total_ref = sum(len(norm_words(r)) for r in refs)
        overall = sum(p * len(norm_words(r)) for p, r in zip(per, refs)) / max(total_ref, 1)
        worst = sorted(range(len(per)), key=lambda i: per[i], reverse=True)[:3]
        label = sp.parent.name.replace("-", " / ", 1)  # e.g. "qwen3 / 1.7b-Sir_Michael_Caine-en"
        clip_s = len(wav) / sr
        expect = sum(secs) + C.HEADING_GAP_S + C.GAP_S * max(len(secs) - 2, 0)
        if abs(clip_s - expect) > 0.5:  # sentence lengths do not add up: cutting would misalign
            rows.append(f"| {label} | skipped | clip {clip_s:.1f}s vs stats {expect:.1f}s |")
            print(f"{label}: SKIPPED, stats do not match clip", flush=True)
            continue
        rows.append(f"| {label} | {overall:.1%} | "
                    + ", ".join(f"#{i} {per[i]:.0%}" for i in worst if per[i] > 0) + " |")
        details.append(f"### {label}\n")
        for i, what in FOCUS[lang].items():
            details.append(f"- **#{i} {what}** ({per[i]:.0%}): {hyps[i]}")
        details.append("")
        print(f"{label}: WER {overall:.1%}", flush=True)
    text = [
        "# Pronunciation check (automatic)",
        "",
        "Whisper large-v3-turbo transcribed every sentence of every bake-off clip; the table gives the",
        "word error rate against the passage. This is a proxy: Whisper forgives some mispronunciations",
        "and normalises numbers and abbreviations, and it struggles with Latin even when the reading is",
        "fine. Use it to know where to listen, not as a verdict. Regenerate with",
        "`.venv\\Scripts\\python bakeoff\\check_pronunciation.py`.",
        "",
        "| Engine / voice / lang | WER | Worst sentences |",
        "|---|---|---|",
        *rows,
        "",
        "## Focus sentences as heard by Whisper",
        "",
        *details,
    ]
    (BAKE / "PRONUNCIATION.md").write_text("\n".join(text), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
