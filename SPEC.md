# Anagnostes: Project Spec

Anagnostes (the Roman household reader who read books aloud to his master) is a personal text-to-speech reader in the spirit of Speechify / ElevenReader. A Windows PC converts books and articles into audio with a local TTS model. An iPhone web app plays them with synced sentence highlighting. Google Drive is the always-available hub between the two, so either device can add content and the PC processes it whenever it is on.

## Hardware and accounts
- Windows gaming PC with an AMD Radeon RX 9070 XT, 16 GB VRAM (used for TTS via PyTorch on ROCm for Windows; amended 2026-12-01, the original spec assumed NVIDIA)
- iPhone (primary listening device), PC browser (secondary)
- Google account with Google Drive; Google Drive for Desktop installed on the PC
- GitHub account (for free hosting of the web app)

## Components

### 1. Google Drive layout
```
Anagnostes/
  Inbox/          <- new uploads from PC or phone wait here
  Library/
    <item-id>/
      manifest.json
      part-001.mp3
      part-001.json
      ...
  Failed/         <- items that could not be converted, with an error.txt
  state/
    progress-<device>.json <- listening position per item, one file per device, merged by readers
```

### 2. Google Drive access (important gotchas)
- Both the PC worker and the web app use **one Google Cloud project and the `drive.file` scope**. `drive.file` is a non-sensitive scope, so no Google verification is needed, but it only lets an app see files that the same Cloud project created or that the user explicitly picked. Therefore:
  - The PC worker must **upload Library output through the Drive API** (same Cloud project), not by writing into the Google Drive for Desktop sync folder. Files that Drive for Desktop uploads would be invisible to the web app.
  - The PC worker may *read* the Inbox through the local Drive for Desktop folder (files dropped in from File Explorer) and also through the API (files uploaded from the phone).
  - The worker creates the `Anagnostes` folder tree itself via the API on first run.
- Set the OAuth consent screen's publishing status to **In production** (allowed without verification for non-sensitive scopes). In "Testing" status, refresh tokens expire after 7 days and the worker would need re-login weekly.
- The web app should keep the user signed in as long as iOS allows and re-auth silently where possible; a sign-in prompt should be rare.
- Write a step-by-step `docs/google-setup.md` for the one-time Cloud project and OAuth client setup, since the human has to click through it.

### 3. PC worker (Python)
- Runs automatically at Windows login (Task Scheduler), in the background, with a log file and a small status indicator (tray icon or status file).
- Polls the Inbox every ~30 seconds (local folder + API).
- Accepted inputs:
  - EPUB (split by the book's own chapters)
  - PDF (strip running headers, footers, page numbers; OCR scanned PDFs)
  - Saved web pages (.html) and plain .txt / .md
  - A `.url` or `.txt` file containing only a URL: fetch the page and extract the article body (Trafilatura or similar). Paywalled pages are out of scope; the user saves those as HTML/PDF instead.
- **Footnotes and citations:** strip footnote/endnote markers, footnote bodies, and parenthetical citations such as `(Smith 2019, 45)` or `(ibid.)` from the *audio*. Keep footnotes visible in the text view (dimmed, never highlighted, skipped by playback). Reference lists and bibliographies are not read.
- **Languages:** English and French. Detect each item's language (allow an override, e.g. a `[fr]` prefix on the filename) and use a matching Kokoro voice. Evaluate Kokoro's French quality early; if it is poor, propose an alternative open model for French only.
- **Pronunciation dictionary:** a user-editable `pronunciations.toml` mapping words to how they should be spoken (phonetic respelling or IPA), applied before synthesis. Intended for Latin terms, medieval and historical names, and other words the model mangles. Ship it with a starter set and a short guide on adding entries. Reconverting an item after editing the dictionary should be one command.
- **Voices (two engines, chosen per upload):**
  - **Simple voice:** Kokoro, standard British male (candidates: Kokoro's British male voices such as `bm_george`, `bm_lewis`, `bm_daniel`, `bm_fable`; pick by ear). Fast; the default for articles.
  - **Expressive voice:** an expressive open model with **voice cloning**, imitating a voice from a reference recording the human supplies (`voices/reference/*.wav`, clean speech, roughly 10 to 30 seconds, no music or background noise). Candidates to evaluate: Qwen3-TTS, Fish Audio S2 Pro, Chatterbox Multilingual V3 (retired by its maintainers in August 2026; include only if it runs easily), and any newer open model that beats them on the TTS Arena / Speech Arena leaderboards at build time. Check each candidate's license allows personal use and that it runs on this GPU (AMD/ROCm on Windows: no CUDA, no flash-attn, no Triton). Output in the cloned voice is for personal listening only.
  - **Bake-off before building further:** render the same ~2 minute test passage (include dialogue, a Latin phrase, a long academic sentence, and a footnote marker) with each Kokoro British male voice and with each expressive candidate using the reference clip. Report conversion speed (seconds of audio per second of compute) and VRAM use for each. The human picks the winners by ear.
  - **Per-upload choice:** default engine is Simple for articles and Expressive for books. Override by filename prefix (`[simple]`, `[expressive]`) or a voice picker in the phone app's upload screen. The app can also request a reconversion of an existing item in the other voice.
  - **Dialogue voice (expressive engine; added 2026-12-01):** quoted speech in an item is read in a dialogue variant of the expressive voice, and everything else in the narrator voice. The dialogue variant is a second reference clip of the same speaker named `<voice>_dialogue` (for example `me` and `me_dialogue`); if it does not exist, the narrator voice reads everything. Dialogue is found by quotation marks (English " " and ' ', French « » and em-dash dialogue), taking care not to mistake apostrophes for quotes. A sentence that mixes narration and dialogue (`"Come down," her father called.`) is synthesized in pieces, one per voice, but remains one sentence for highlighting and timing; the file formats do not change. A `[nodialogue]` filename prefix turns it off for one item. Per-character voices are a possible later upgrade (see Non-goals).
  - **French:** use the expressive model's cloned voice if it supports French well; otherwise Kokoro's French voice. Decide during the bake-off.  Note: Kokoro's only French voice (`ff_siwis`) is female. **Decided 2026-12-01: French uses Kokoro `ff_siwis`.**
  - Both engines must produce identical output formats (MP3 + timing JSON), so the player never cares which engine made an item. Engine, voice, speed, and MP3 settings live in `config.toml`.
  - Expressive conversion is slower, so the worker processes the queue in order but lets articles jump ahead of long books.
- **Reference voice clip (the only file the human supplies):**
  - Claude Code creates `voices/reference/` and, when it reaches the bake-off, tells the human the exact full path to drop the clip into, then waits.
  - Accept any common format (WAV, MP3, M4A, MP4/MOV video). Claude Code converts it to the format the chosen model wants (typically mono WAV at the model's sample rate), trims silence, normalizes loudness, and cuts the best 10 to 30 seconds if the source is longer.
  - Run a quality check and report problems before cloning: background music, noise, echo, clipping, more than one speaker, or too little clean speech.
  - The human may supply several clips; each becomes a selectable expressive voice named after its filename.
  - Criteria the human uses when searching for a clip:
    - One speaker only, talking continuously for at least 30 seconds (so there is room to pick the cleanest stretch)
    - No music, sound effects, laughter, or audience noise under or around the voice
    - Recorded close to the mic in a quiet room: no echo, wind, or hum
    - Calm, steady reading or narration, not shouting, whispering, singing, or heavy emotion; the model copies the delivery as well as the timbre
    - The accent and pace wanted for the narrator
    - Highest quality available: avoid phone calls, heavily compressed video, or crackly archival recordings
  - Where to search, and the queries to use:
    - LibriVox (librivox.org, public-domain audiobook recordings, cleanest legal option): browse readers, filter to English, and listen to solo (not "dramatic reading" or collaborative) books. Web search: `LibriVox British male reader solo` or `LibriVox best narrators British`
    - Audiobook retailer samples (Audible, Libro.fm, Google Play Books each give a free sample of a few minutes): search the narrator or a book they read, then `<narrator name> audiobook sample`
    - YouTube, for a specific voice in mind: `<name> reading`, `<name> audiobook narration`, `<name> lecture`, or `<name> interview no music`. Prefer long-form readings or lectures over clips, trailers, or edited videos.
    - General discovery: `British male audiobook narrator sample`, `RP English narration sample`, `classic audiobook narrator British voice`
  - Output in a cloned voice is for personal listening only.
- Pipeline per item:
  1. Extract and clean text; keep chapter/section titles and their nesting (EPUB table of contents, PDF bookmarks/outline, or HTML headings) to build the `toc`.
  2. Split into parts (chapters for books; one part for short articles; split very long chapters at section breaks if over ~45 min).
  3. Split each part into sentences (language-aware; must not break on abbreviations like "St.", "cf.", "e.g.", "Mr.").
  4. Apply the pronunciation dictionary, then generate audio sentence by sentence with the item's engine (Kokoro or the expressive model) on the GPU. Record each sentence's start/end time from sample counts.
  5. Join each part into one MP3 (mono, ~64 kbps, speech-appropriate) plus a timing JSON.
  6. Write `manifest.json`, upload the item to `Library` via the API, remove the Inbox file.
- Resumable: if the PC shuts off mid-book, finished parts are kept and conversion resumes.
- Failures go to `Failed/` with a readable `error.txt`; the worker never crashes on one bad file.

### 4. File formats
`manifest.json` (one per uploaded item):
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
`part-NNN.json`:
```json
{
  "blocks": [
    { "type": "sentence", "i": 0, "text": "First sentence.", "start": 0.00, "end": 2.41, "paragraph": 0 },
    { "type": "footnote", "text": "1. See Augustine, Confessions X.", "paragraph": 0 }
  ]
}
```

### 5. iPhone web app (PWA)
- App name and home-screen title: **Anagnostes**. Design a simple, classical-looking icon to match.
- Static site hosted free on GitHub Pages, installable to the iPhone home screen. Also usable in a desktop browser.
- **Zero-touch sync:** on launch and when returning to the foreground, check `Library` for new items and download them into on-device storage for offline playback. No taps required.
- **Storage cleanup:** items finished more than 7 days ago are removed from the phone automatically (they stay in Drive and re-download if reopened). Show storage used in settings.
- **Upload from phone:** button to upload a file (EPUB, PDF, HTML, TXT) or paste a URL; it goes into `Anagnostes/Inbox`. Queued items show as "Waiting for PC" until they appear in Library.
- **Library view:** two shelves, Books and Articles. **Each upload appears as ONE item**, regardless of how many part files it was split into. Show progress per item.
- **Player:**
  - Treats the whole item as one continuous book: a single progress bar and total/remaining time across all parts.
  - **Auto-plays from part to part** with no gap and no user action; preload the next part before the current one ends.
  - **Table of contents** (like ElevenReader): a button opens a slide-up panel listing every chapter/section with its length, a marker on the one playing, and finished chapters dimmed. Tapping an entry jumps audio and text to that point. Nested sections are indented. Articles without headings hide the button.
  - Highlights the current sentence and auto-scrolls the text; tap any sentence to jump there.
  - Speed control from 0.5x to 2x in 0.1x steps, with quick presets (0.75x, 1x, 1.25x, 1.5x, 2x). Pitch stays natural at every speed (keep `preservesPitch` on), sentence highlighting stays in sync, and the chosen speed is remembered per item. Plus skip back/forward 15s, previous/next sentence, sleep timer.
  - Remembers position per item and syncs it to `state/progress-<device>.json` (one file per device, merged on read) so devices stay in step.
  - Lock-screen and background playback via the Media Session API (title, chapter, play/pause, skip). Test this early on a real iPhone.
- Clean, readable typography; light and dark mode.

## Build order (each step ends at a human checkpoint)
1. Environment check on the PC; Kokoro and the expressive candidates run on the GPU; voice bake-off clips and speed/VRAM numbers delivered for the human to choose.
2. TXT -> one part -> MP3 + timing JSON, run by hand.
3. EPUB chapters + TOC + footnote stripping; PDF cleanup + OCR; URL articles; French; pronunciation dictionary. (Parallelizable.)
4. Web app player against a local test folder: highlighting, TOC, multi-part auto-advance, single progress bar.
5. Google Cloud setup (human, guided), Drive API integration on both sides, phone uploads, progress sync, storage cleanup.
6. Deploy to GitHub Pages; install on iPhone; test lock-screen playback; worker auto-start at login.

## Non-goals (for now)
- Word-by-word highlighting
- A different voice per character (needs speaker attribution; possible later upgrade on top of the dialogue voice)
- Native iOS app
- Languages beyond English and French
