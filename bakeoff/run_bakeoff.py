"""Bake-off orchestrator: runs engine scripts serially, converts to MP3, writes RESULTS.md.

Run with the main venv:  .venv\\Scripts\\python bakeoff\\run_bakeoff.py --engines kokoro,...
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
BAKEOFF = REPO / "bakeoff"
FFMPEG_FALLBACK = Path(
    r"C:\Users\const\AppData\Local\Microsoft\WinGet\Packages"
    r"\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-9.1-full_build\bin\ffmpeg.exe"
)

MAIN_PY = REPO / ".venv" / "Scripts" / "python.exe"
# engine key -> (python exe, script, extra args)
ENGINES: dict[str, tuple[Path, Path, list[str]]] = {
    "kokoro": (MAIN_PY, BAKEOFF / "engines" / "kokoro.py", []),
    "qwen3-1.7b": (MAIN_PY, BAKEOFF / "engines" / "qwen3.py",
                   ["--model", "Qwen/Qwen3-TTS-12Hz-1.7B-Base"]),
    "qwen3-0.6b": (MAIN_PY, BAKEOFF / "engines" / "qwen3.py",
                   ["--model", "Qwen/Qwen3-TTS-12Hz-0.6B-Base"]),
    "chatterbox": (REPO / ".venv-chatterbox" / "Scripts" / "python.exe",
                   BAKEOFF / "engines" / "chatterbox.py", []),
}
KOKORO_VOICES = {"en": ["bm_george", "bm_lewis", "bm_daniel", "bm_fable"], "fr": ["ff_siwis"]}
LANGS = ["en", "fr"]
START, END = "<!-- results:start -->", "<!-- results:end -->"
RESULTS_HEADER = (
    "# Voice bake-off results\n\n"
    "## How to listen\n\n"
    "Each job writes `bakeoff\\out\\<engine>-<voice>-<lang>\\clip.mp3` (and the full-quality "
    "`clip.wav`). Open the MP3s in any player and compare engines on the same voice and "
    "language. Speed numbers come from `stats.json` next to each clip.\n\n"
)
RESULTS_FOOTER = "\n\n## Notes\n\n"
TABLE_HEAD = ("| Engine | Model | Voice | Lang | Audio s | Compute s | x real time | "
              "VRAM peak GB | Load s | Status/notes |\n|---|---|---|---|---|---|---|---|---|---|")


@dataclass
class Job:
    engine: str
    voice: str
    lang: str
    ref_wav: Path | None = None
    ref_text: Path | None = None
    out: Path = field(default=Path())


def prepared_voices(prep_dir: Path, include_standin: bool) -> list[tuple[str, Path, Path]]:
    found = []
    for wav in sorted(prep_dir.glob("*.wav")):
        txt = wav.with_suffix(".txt")
        if not txt.exists():
            print(f"warning: {wav.name} has no transcript ({txt.name}); skipped")
            continue
        if wav.stem.startswith("_") and not include_standin:
            continue
        found.append((wav.stem, wav, txt))
    return found


def list_jobs(engines: list[str], voices: list[str] | None, langs: list[str],
              include_standin: bool, out_root: Path, prep_dir: Path) -> list[Job]:
    jobs: list[Job] = []
    prepared = prepared_voices(prep_dir, include_standin)
    for eng in engines:
        for lang in langs:
            if eng == "kokoro":
                for v in KOKORO_VOICES[lang]:
                    if voices and v not in voices:
                        continue
                    jobs.append(Job(eng, v, lang, out=out_root / f"{eng}-{v}-{lang}"))
            else:
                for name, wav, txt in prepared:
                    if voices and name not in voices:
                        continue
                    jobs.append(Job(eng, name, lang, wav, txt,
                                    out=out_root / f"{eng}-{name}-{lang}"))
    return jobs


def find_ffmpeg() -> str | None:
    return shutil.which("ffmpeg") or (str(FFMPEG_FALLBACK) if FFMPEG_FALLBACK.exists() else None)


def convert_mp3(wav: Path) -> str:
    """Mono 64 kbps MP3 next to the wav. Returns '' or an error note."""
    ff = find_ffmpeg()
    if not ff:
        return "ffmpeg not found; no mp3"
    r = subprocess.run([ff, "-y", "-loglevel", "error", "-i", str(wav), "-ac", "1", "-b:a",
                        "64k", "-c:a", "libmp3lame", str(wav.with_suffix(".mp3"))],
                       capture_output=True, text=True, check=False)
    return "" if r.returncode == 0 else f"mp3 failed: {r.stderr.strip()[:200]}"


def _error_line(stderr: str, code: int) -> str:
    """Pick the real error from stderr: last line that looks like an exception, else the last."""
    lines = [ln.strip() for ln in stderr.strip().splitlines() if ln.strip()]
    for ln in reversed(lines):
        if re.match(r"^\w*(Error|Exception|Exit)\b", ln) or "Error:" in ln:
            return ln
    return lines[-1] if lines else f"exit code {code}"


def run_job(job: Job, passage: Path, timeout: float = 1800) -> str:
    """Run one job into a temp sibling dir; swap it in only on success.

    Returns '' on success, else an error string. On failure any previous good result in
    job.out is kept and an error.txt is written next to it.
    """
    py, script, extra = ENGINES[job.engine]
    tmp = job.out.with_name(job.out.name + ".tmp")
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    cmd = [str(py), str(script), "--passage", str(passage), "--lang", job.lang,
           "--voice", job.voice, "--out", str(tmp), *extra]
    if job.ref_wav:
        cmd += ["--ref-wav", str(job.ref_wav), "--ref-text", str(job.ref_text)]
    env = {**os.environ, "HF_HUB_DISABLE_SYMLINKS_WARNING": "1", "PYTHONIOENCODING": "utf-8"}
    try:
        r = subprocess.run(cmd, cwd=REPO, capture_output=True, text=True, encoding="utf-8",
                           errors="replace", env=env, timeout=timeout, check=False)
        err = "" if r.returncode == 0 else _error_line(r.stderr, r.returncode)
    except subprocess.TimeoutExpired:
        err = f"timed out after {timeout:g} s"
    except OSError as e:
        err = f"{type(e).__name__}: {e}"
    if not err and not (tmp / "stats.json").exists():
        err = "engine exited 0 but wrote no stats.json"
    if err:
        shutil.rmtree(tmp, ignore_errors=True)
        job.out.mkdir(parents=True, exist_ok=True)
        (job.out / "error.txt").write_text(err, encoding="utf-8")
        return err
    if (tmp / "clip.wav").exists():
        note = convert_mp3(tmp / "clip.wav")
        if note:
            _append_note(tmp / "stats.json", note)
    shutil.rmtree(job.out, ignore_errors=True)
    tmp.rename(job.out)
    return ""


def _append_note(stats_path: Path, note: str) -> None:
    s = json.loads(stats_path.read_text(encoding="utf-8"))
    s["notes"] = (s.get("notes", "") + "; " + note).lstrip("; ")
    stats_path.write_text(json.dumps(s, indent=2), encoding="utf-8")


def _cell(x: object) -> str:
    return str(x).replace("|", "\\|").replace("\n", " ")


def split_name(name: str) -> tuple[str, str, str]:
    """'<engine>-<voice>-<lang>' -> (engine, voice, lang), matching known engine keys."""
    m = re.match(r"^(.+)-(en|fr)$", name)
    stem, lang = (m.group(1), m.group(2)) if m else (name, "")
    for key in sorted(ENGINES, key=len, reverse=True):
        if stem.startswith(key + "-"):
            return key, stem[len(key) + 1:], lang
    eng, _, voice = stem.partition("-")
    return eng, voice, lang


def build_table(out_root: Path) -> str:
    rows = []
    for d in sorted(p for p in out_root.glob("*") if p.is_dir()) if out_root.exists() else []:
        eng, voice, lang = split_name(d.name)
        if d.name.endswith(".tmp"):
            continue
        s: dict = {}
        if (d / "stats.json").exists():
            try:
                loaded = json.loads((d / "stats.json").read_text(encoding="utf-8"))
                s = loaded if isinstance(loaded, dict) else {}
            except (OSError, ValueError):
                s = {}
        has_stats = (d / "stats.json").exists()
        err = ""
        if (d / "error.txt").exists():
            try:
                err = (d / "error.txt").read_text(encoding="utf-8").strip()
            except OSError:
                err = "?"
        if not has_stats and not err:
            continue
        keys = ["model", "voice", "lang", "audio_seconds", "compute_seconds", "realtime_factor",
                "vram_peak_gb", "load_seconds"]
        vals = [s.get(k, "?") if has_stats else "" for k in keys]
        if has_stats and vals[1] == "?":
            vals[1] = voice
        if has_stats and vals[2] == "?":
            vals[2] = lang
        if not has_stats:
            vals[1], vals[2] = voice, lang
        note = s.get("notes") or "ok"
        if err:
            note = f"FAILED: {err}" + ("; stale results from an earlier run kept"
                                       if has_stats else "")
        rows.append([eng, *vals, note])
    body = "\n".join("| " + " | ".join(_cell(c) for c in r) + " |" for r in rows)
    return TABLE_HEAD + ("\n" + body if body else "")


def update_results(results_path: Path, table: str) -> None:
    """Replace text between the markers; never touch anything outside them."""
    block = f"{START}\n{table}\n{END}"
    if results_path.exists():
        text = results_path.read_text(encoding="utf-8")
    else:
        text = RESULTS_HEADER + block + RESULTS_FOOTER
    if START in text and END in text and text.index(START) < text.index(END):
        a, b = text.index(START), text.index(END) + len(END)
        text = text[:a] + block + text[b:]
    else:
        text = text.rstrip("\n") + "\n\n" + block + RESULTS_FOOTER
    results_path.write_text(text, encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--engines", default="kokoro,qwen3-1.7b,qwen3-0.6b,chatterbox")
    p.add_argument("--voices")
    p.add_argument("--langs", default="en,fr")
    p.add_argument("--skip-existing", action="store_true")
    p.add_argument("--include-standin", action="store_true")
    p.add_argument("--job-timeout", type=float, default=1800)
    p.add_argument("--out-root", type=Path, default=BAKEOFF / "out")
    p.add_argument("--prepared-dir", type=Path, default=REPO / "voices" / "prepared")
    p.add_argument("--passage", type=Path, default=BAKEOFF / "passage.json")
    p.add_argument("--results", type=Path, default=BAKEOFF / "RESULTS.md")
    a = p.parse_args(argv)

    engines = [e.strip() for e in a.engines.split(",") if e.strip()]
    ok_engines = []
    for e in engines:
        if e not in ENGINES:
            print(f"skip {e}: unknown engine")
            continue
        py, script, _ = ENGINES[e]
        if not Path(py).exists() or not Path(script).exists():
            print(f"skip {e}: missing venv or script ({py}, {script})")
            continue
        ok_engines.append(e)
    voices = [v.strip() for v in a.voices.split(",")] if a.voices else None
    langs = [x.strip() for x in a.langs.split(",") if x.strip()]
    jobs = list_jobs(ok_engines, voices, langs, a.include_standin, a.out_root, a.prepared_dir)
    failed = 0
    for n, job in enumerate(jobs, 1):
        tag = f"[{n}/{len(jobs)}] {job.out.name}"
        if a.skip_existing and (job.out / "stats.json").exists():
            print(f"{tag}: exists, skipped")
            continue
        print(f"{tag}: running", flush=True)
        err = run_job(job, a.passage, a.job_timeout)
        if err:
            failed += 1
            print(f"{tag}: FAILED {err}")
        else:
            print(f"{tag}: done")
        update_results(a.results, build_table(a.out_root))
    update_results(a.results, build_table(a.out_root))
    print(f"{len(jobs)} jobs, {failed} failed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
