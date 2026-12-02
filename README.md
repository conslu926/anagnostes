# Anagnostes

Personal text-to-speech reader: a Windows PC converts books and articles to audio with local TTS; an iPhone PWA plays them with synced sentence highlighting; Google Drive connects the two.

- What: [SPEC.md](SPEC.md)
- How: [ARCHITECTURE.md](ARCHITECTURE.md)
- Conventions: [CLAUDE.md](CLAUDE.md)

## Converting by hand (until the Drive worker exists)

```powershell
$env:PATH = "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-9.1-full_build\bin;$env:PATH"
.venv\Scripts\python -m anagnostes convert <file> [--engine simple|expressive] [--lang en|fr] [--no-dialogue]
.venv\Scripts\python -m anagnostes reconvert <item id>      # re-run after editing pronunciations.toml
```

Inputs: `.txt`, `.md`, `.epub`, `.pdf` (scanned pages need Tesseract), `.html`, and `.url` shortcuts or a `.txt` holding only a URL.
Output goes to `library_local/<item id>/` (or `--out <folder>`) (MP3 per part, timing JSON, `manifest.json`).
Books and multi-chapter files default to the expressive engine (your voice, with the dialogue voice for quoted speech); articles default to Kokoro (`bm_lewis`, or `ff_siwis` in French).
Pronunciations: see [docs/pronunciations.md](docs/pronunciations.md); `.venv\Scripts\python -m anagnostes.text.pronounce "word"` shows how Kokoro reads a word now.
