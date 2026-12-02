# Anagnostes

Personal text-to-speech reader: a Windows PC converts books and articles to audio with local TTS; an iPhone PWA plays them with synced sentence highlighting; Google Drive connects the two.

- What: [SPEC.md](SPEC.md)
- How: [ARCHITECTURE.md](ARCHITECTURE.md)
- Conventions: [CLAUDE.md](CLAUDE.md)

All commands below run from the repo folder, so start with:

```powershell
cd C:\Users\const\Documents\Anagnostes
```

## Converting by hand (until the Drive worker exists)

```powershell
$env:PATH = "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-9.1-full_build\bin;$env:PATH"
.venv\Scripts\python -m anagnostes convert <file> [--engine simple|expressive] [--lang en|fr] [--no-dialogue]
.venv\Scripts\python -m anagnostes reconvert <item id>      # re-run after editing pronunciations.toml
```

Inputs: `.txt`, `.md`, `.epub`, `.pdf` (scanned pages use Tesseract OCR, installed in `C:\Program Files\Tesseract-OCR` with English and French data), `.html`, and `.url` shortcuts or a `.txt` holding only a URL.
Output goes to `library_local/<item id>/` (or `--out <folder>`) (MP3 per part, timing JSON, `manifest.json`).
Books (EPUB, PDFs of 30 pages or more) and multi-chapter files default to the expressive engine (your voice, with the dialogue voice for quoted speech); articles default to Kokoro (`bm_lewis`, or `ff_siwis` in French).
Pronunciations: see [docs/pronunciations.md](docs/pronunciations.md); `.venv\Scripts\python -m anagnostes.text.pronounce "word"` shows how Kokoro reads a word now.

## Trying the web app on the PC

```powershell
powershell -ExecutionPolicy Bypass -File scripts\serve-testlib.ps1
```

Then open <http://localhost:8000/app/?lib=../testdata/library/>. The server only serves `app/` and `testdata/library/`. Rebuild the five test items with `.venv\Scripts\python scripts\make-testlib.py`.

## Run the worker automatically

Once the worker is signed in (`.venv\Scripts\python -m anagnostes auth`, [docs/google-setup.md](docs/google-setup.md) step H), let Windows start it at every logon, in the background with no window:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Start     # install, and start it now
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -WhatIf    # dry run: show the task, change nothing
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Uninstall # stop it and remove the task
```

This adds a Task Scheduler task "Anagnostes Worker" for your account only: at logon it runs `.venv\Scripts\pythonw.exe -m anagnostes run` from the repo folder, and retries up to 3 times if Windows fails to start it (a worker that crashes later is not restarted until the next logon; `.venv\Scripts\python -m anagnostes status` says whether it is running). Running the script again replaces the task. If Windows answers that administrator rights are needed, run the same command from a PowerShell opened with **Run as administrator**; the worker itself still runs as you, unelevated.

See what it is doing with `.venv\Scripts\python -m anagnostes status`; the log is `logs\worker.log`. Only one worker runs at a time: starting `python -m anagnostes run` by hand while the task's worker runs just prints "already running" and exits. To stop it for now, use **End** on the task in Task Scheduler (a half-converted book resumes next time).
