# CLAUDE.md: conventions for every agent on Anagnostes

Read this first, then the section of `ARCHITECTURE.md` your task touches. `SPEC.md` is the source of truth for *what* we build; `ARCHITECTURE.md` is the source of truth for *how the pieces fit*. If either seems wrong, stop and report it; do not silently diverge.

## Hard rules
1. **Never commit secrets or audio.** No OAuth client secrets, tokens, API keys, `.env` files, reference voice clips, generated MP3/WAV, or model weights. `.gitignore` covers the usual paths; check `git status` before every commit. Test fixtures that need audio must generate it at test time (e.g. a sine tone written to a temp dir).
2. **Do not change shared interfaces or file formats** (`manifest.json`, `part-NNN.json`, `progress.json`, Inbox request files, the Python dataclasses in `worker/anagnostes/models.py`, `app/js/formats.js`). If one seems wrong, report it to the lead.
3. **Touch only the files your brief names.** If you must touch another, stop and say why.
4. **Every feature ships with tests**, and you run them before reporting.
5. The worker must **never crash on one bad input**. Catch per-item, write `Failed/<name>/error.txt`, continue.
6. Cloned-voice output is for personal listening only. Do not add sharing/publishing features.

## Repo layout (summary; details in ARCHITECTURE.md)
```
SPEC.md  CLAUDE.md  ARCHITECTURE.md  README.md
config.toml              worker settings (committed defaults); config.local.toml overrides (gitignored)
pronunciations.toml      user-editable pronunciation dictionary
worker/                  Python package `anagnostes` + tests
app/                     static PWA (no build step) + tests
bakeoff/                 voice bake-off script, passage, RESULTS.md (audio gitignored)
voices/reference/        human-supplied clips (gitignored)
docs/                    human-facing guides (google-setup.md, pronunciations.md, ...)
scripts/                 Windows helpers (install-autostart.ps1, ...)
testdata/                small text fixtures + generated local test library (audio gitignored)
secrets/                 OAuth client + tokens (gitignored)
```

## Languages, versions, tools
- **Python 3.12** (64-bit, installed via winget; use `py -3.12`) in a repo-local venv at `.venv`. Dependencies are declared in `worker/pyproject.toml`; install with `.venv\Scripts\python -m pip install -e worker[dev]`. If an expressive TTS engine has dependencies that conflict with the main venv, it gets its own venv (`.venv-<engine>`) and runs as a subprocess server (see ARCHITECTURE.md §3.6).
- **PyTorch on ROCm for Windows** (AMD Radeon RX 9070 XT, gfx1201, 16 GB). The GPU is reached through `torch.cuda` / `device="cuda"` (ROCm's HIP backend reuses that API). There is no flash-attn and no Triton: always use SDPA or eager attention, and never add a dependency that needs CUDA-only kernels. If a package pins an old torch, install it with `--no-deps` and add its real dependencies by hand.
- **ffmpeg** on PATH for decoding/encoding. **espeak-ng** for Kokoro's phonemizer fallback. **Tesseract** for OCR.
- **Web app:** plain HTML/CSS/JavaScript ES modules (ES2022), no framework, no bundler, no npm runtime dependencies. It must run as static files on GitHub Pages. Third-party scripts only from Google's official endpoints (Google Identity Services).
- **Node.js 20+** only for running web-app unit tests (`node --test`).

## Code style
- Python: type hints on all public functions; `dataclasses` for data; `pathlib.Path` for paths; `logging` (never `print`) in library code; format and lint with `ruff` (`ruff format`, `ruff check`), line length 100.
- **Windows gotchas:** always pass `encoding="utf-8"` when opening text files; never assume `/` paths in shell strings; quote paths with spaces; use `subprocess.run([...])` lists, never `shell=True`.
- JS: ES modules, `const`/`let`, no globals except in `main.js`; JSDoc type comments on exported functions; pure logic (formats, timeline, progress merge, queue math) lives in modules with no DOM access so `node --test` can test it.
- Small modules with one job. Prefer a clear function over a clever one.
- Comments explain *why*, not *what*.

## Running tests
```powershell
# Python worker (fast, CPU-only; GPU/network tests are opt-in)
.venv\Scripts\python -m pytest worker\tests -q
.venv\Scripts\python -m pytest worker\tests -q -m gpu        # needs the GPU + models
.venv\Scripts\python -m pytest worker\tests -q -m network    # needs internet
.venv\Scripts\python -m ruff check worker

# Web app (pure-logic modules)
node --test "app/tests/*.test.js"
```
Pytest markers: `gpu`, `network`, `slow`. Unmarked tests must run offline on CPU in under ~30 s total.

## Shared file formats (copied from SPEC.md §4; ARCHITECTURE.md §2 adds the precise rules)
`manifest.json`
```json
{
  "id": "unique-id",
  "title": "Book or Article Title",
  "author": "Author if known",
  "type": "book | article",
  "language": "en | fr",
  "created": "ISO timestamp",
  "engine": "simple | expressive",
  "voice": "voice name or reference clip name",
  "totalDuration": 12345.6,
  "parts": [
    { "index": 1, "title": "Chapter 1", "audio": "part-001.mp3", "timing": "part-001.json", "duration": 1234.5 }
  ],
  "toc": [
    { "title": "Part I", "level": 0, "part": 1, "sentence": 0 },
    { "title": "Chapter 1", "level": 1, "part": 1, "sentence": 0 },
    { "title": "A section heading", "level": 2, "part": 1, "sentence": 37 }
  ]
}
```
`part-NNN.json`
```json
{
  "blocks": [
    { "type": "sentence", "i": 0, "text": "First sentence.", "start": 0.00, "end": 2.41, "paragraph": 0 },
    { "type": "footnote", "text": "1. See Augustine, Confessions X.", "paragraph": 0 }
  ]
}
```
Key rules (full list in ARCHITECTURE.md §2): part `index` is 1-based; sentence `i` is 0-based and contiguous within a part; times are seconds from the start of that part's MP3, rounded to 2 decimals; footnotes have no `i`/`start`/`end` and are never played; `toc[].sentence` is a sentence `i` in that part; `paragraph` is a 0-based paragraph index within the part.

## Git
- Commit after every completed, reviewed task with a clear message (`worker: add EPUB extractor`, `app: TOC panel`). One task per commit where practical.
- Never force-push, never rewrite published history, never commit to skip a failing test.

## Reporting
End every subagent task with the short report format your agent definition asks for. No pasted logs; quote only the key error line.
