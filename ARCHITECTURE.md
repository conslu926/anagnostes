# Anagnostes: Architecture

Companion to `SPEC.md` (what) and `CLAUDE.md` (conventions). This file fixes module boundaries, interfaces, and the shared formats' precise rules so tasks can run in parallel. Changing anything in §2 or a `models.py`/`formats.js` interface requires the lead's sign-off.

```
            ┌──────────────── Google Drive: Anagnostes/ ────────────────┐
 phone ──►  │ Inbox/   Library/<id>/…   Failed/   state/progress.json  │  ◄── phone/PC browser
 upload     └────▲─────────────┬──────────────────────────────▲────────┘      (PWA: sync, play)
                 │ local folder│ API upload (drive.file)      │ API read/write
          File Explorer drop   │                              │
                 │      ┌──────┴──────────────────────────────┴──┐
                 └──────┤ PC worker (Python, GPU)                 │
                        │ inbox → extract → clean → partition →   │
                        │ sentences → pronounce → TTS → MP3+JSON  │
                        │ → manifest → upload → remove Inbox file │
                        └─────────────────────────────────────────┘
```

---

## 1. Repository layout

```
worker/
  pyproject.toml
  anagnostes/
    __init__.py
    __main__.py          CLI: run | convert <file> | reconvert <id> | status | bakeoff
    config.py            load config.toml (+ config.local.toml) -> Config dataclass
    models.py            shared dataclasses (§3.1)               [LEAD OWNS]
    formats.py           manifest/timing (de)serialization + validation (§2)   [LEAD OWNS]
    ids.py               item id generation
    inputs.py            filename prefix parsing ([fr] [simple] …), input type detection
    extract/
      __init__.py        extract(path, hints) -> Document; dispatch by type
      epub.py            EPUB -> Document (chapters, TOC nesting, footnotes)
      pdf.py             PDF -> Document (header/footer/page-number strip, outline, OCR)
      html.py            saved HTML -> Document (also used by url.py)
      text.py            .txt / .md -> Document
      url.py             fetch URL, extract article body -> Document
    text/
      clean.py           shared cleanup: citations, footnote markers, reference-section detection
      language.py        detect_language(text) -> "en" | "fr"
      sentences.py       split_sentences(text, lang) -> list[str]
      partition.py       Document -> list[PartPlan] (+ toc)
      pronounce.py       load dictionary, apply(text, lang) -> spoken text
    tts/
      base.py            TTSEngine protocol (§3.3)
      registry.py        get_engine(name) -> TTSEngine; lazy load/unload, VRAM policy
      kokoro_engine.py   Simple engine
      expressive_*.py    one module per expressive candidate (bake-off), winner kept
      subproc.py         optional: run an engine in its own venv over stdin/stdout JSON
    audio/
      assemble.py        sentence arrays -> part PCM + timing (pauses, sample counts)
      encode.py          PCM -> MP3 via ffmpeg (mono, 64 kbps)
      reference.py       reference clip import: convert, trim, normalize, best-window, QC
    pipeline.py          convert one item end to end, resumable (§3.4)
    scheduler.py         queue ordering (articles before books, part-granular)
    drive/
      auth.py            installed-app OAuth, token storage in secrets/
      client.py          thin Drive v3 wrapper (list, upload resumable, download, delete, move)
      layout.py          ensure Anagnostes/ tree; cache folder ids
      inbox.py           scan local folder + API Inbox, dedupe, stability check
      library.py         upload a finished item; list library ids
    service.py           polling loop (every ~30 s), error isolation, Failed/ handling
    status.py            status file (logs/status.json) + optional tray icon
  tests/
    fixtures/            tiny EPUB/PDF/HTML/TXT samples (text only, no audio)
    test_*.py
app/
  index.html
  manifest.webmanifest
  sw.js                  app-shell cache only (audio lives in IndexedDB)
  icons/                 icon.svg + generated PNGs (180, 192, 512, maskable)
  css/app.css            typography, light/dark via prefers-color-scheme + override
  js/
    main.js              boot, routing (library / player / upload / settings), visibility hooks  [LEAD OWNS]
    formats.js           parse + validate manifest / timing / progress           [LEAD OWNS]
    timeline.js          global time <-> (part, sentence) math, pure               [LEAD OWNS]
    player.js            multi-part audio engine, preload, rate, Media Session     [LEAD OWNS]
    progress.js          local progress store + merge rules (§2.4)                  [LEAD OWNS]
    sync.js              library sync + progress sync protocol (§5)                 [LEAD OWNS]
    source.js            LibrarySource interface: LocalFolderSource, DriveSource
    drive.js             Drive REST calls used by DriveSource and upload
    auth.js              Google sign-in / token lifecycle (approach decided in Step 5)
    store.js             IndexedDB: items, manifests, timings, audio blobs; storage estimate; cleanup
    shelves.js           custom shelves: parse, merge (§2.5), changes; pure
    ui/library.js        home (Continue, PC status, Waiting for PC, shelf cards) and shelf tile grids
    ui/shelves.js        shelf sheets: add to shelf, new/rename, menu, delete
    ui/reader.js         text view, sentence highlight, auto-scroll, tap-to-seek, footnotes dimmed
    ui/toc.js            slide-up TOC panel
    ui/controls.js       transport, speed sheet, sleep timer
    ui/upload.js         file / URL upload, voice picker
    ui/settings.js       storage used, theme, sign-in state
  tests/                 node --test for pure modules (formats, timeline, progress, sync merge)
bakeoff/                 passage.md, run_bakeoff.py, RESULTS.md
scripts/                 install-autostart.ps1, uninstall-autostart.ps1, serve-testlib.ps1
docs/                    google-setup.md, pronunciations.md, voice-clips.md
testdata/                sample inputs; testdata/library/ = generated local Library for Step 4
```

---

## 2. Shared formats: precise rules

### 2.1 `manifest.json`
Exactly the SPEC shape. Additional rules:
- `id`: `<slug>-<8 hex>` where slug is ≤ 40 chars of the ASCII-folded title and the hex is the first 8 of SHA-256 of the source file bytes. Stable across reconversions, so position and Drive folder survive.
- `type`: `"book"` or `"article"`. EPUB → book; PDF → book if ≥ 2 parts or ≥ 30 pages, else article; HTML/TXT/MD/URL → article unless they produce ≥ 2 parts.
- `created`: ISO 8601 UTC with `Z`. Reconversion keeps `created`, and sets an extra field `"converted"` (ISO) — the only addition to the SPEC shape, optional for readers.
- `totalDuration` = sum of `parts[].duration`, seconds, 1 decimal.
- `parts[].index` 1-based, contiguous; file names `part-%03d.mp3` / `part-%03d.json` (4 digits if > 999 parts).
- `toc`: ordered by (part, sentence). `level` 0 is the top. Each part's first entry should point at sentence 0. Empty list ⇒ the app hides the TOC button.
- The app treats a Library folder as an item **only once `manifest.json` exists**; the worker uploads it last.
- **Voice versions (added after Step 6):** an item can exist in several voices. The item's own folder `Library/<id>/` holds its **main version** (exactly as before). Each extra voice is a complete second item in `Library/<id>/voices/<vkey>/` (its own `manifest.json`, parts, timings and cover copy), where `vkey` = `<engine>-<voice>` lowercased with anything outside `[a-z0-9_-]` replaced by `_` (e.g. `simple-af_heart`, `expressive-me`). A version's manifest has the same `id`, `title`, `type` and `language` as the main one, its own `engine`, `voice`, `created`/`converted`, `parts`, `toc`, and an extra field `"variant": "<vkey>"`. The main version has no `variant` field; readers derive its key from its `engine` and `voice`. A version whose voice equals the main version's is never made. Text, parts and sentence numbering are the same in every version (same source, same text pipeline), so a position (`part`, `sentence`) carries over between voices; `offset` does not. Versions have no partial uploads: a version appears once its manifest is uploaded, last, as usual. **Removing one version everywhere** deletes its `voices/<vkey>/` folder; a device whose successful listing of `voices/` no longer shows a stored version deletes that version locally (no tombstone needed). The main version cannot be removed on its own (only the whole item, §2.4).
- **Part hash (added after Step 6, optional for readers):** `parts[].hash` is an opaque string (16 hex) the worker computes from everything that decides that part's audio and timing: engine, voice, language, the spoken text of every sentence after the pronunciation dictionary, and the synthesis settings (speed, pauses, model). Equal hash ⇒ the worker produced the same audio and timing in `part-NNN.mp3` and `part-NNN.json` (byte-identical for the same encoder build) (it reuses the old files instead of re-synthesising). Items converted before this field existed have no `hash`; readers treat a missing hash as "different".
- **Cover (added in Step 5, optional for readers):** `"cover": "cover.jpg"` names an image file in the item folder, and `"color": "#rrggbb"` is the item's muted tone (used for the cover fallback plate and to tint its player screen). The worker writes `cover` only when it found an image; it always writes `color`. Cover image: JPEG, sRGB, longest side ≤ 1000 px, quality ~82, ≤ 300 KB (PNG/WebP sources are converted). Sources: EPUB cover image (OPF `properties="cover-image"`, else `<meta name="cover">`, else a first spine page that is a single image); URL articles `og:image` / `twitter:image` (trafilatura metadata `image`), downloaded with the same polite fetch and a 5 MB cap; HTML files `og:image` if it is a local/data image, else the first `<img>` inside the article ≥ 300 px wide when sizes are known; PDF books render page 1 at ~1000 px tall (only for `type: book`; the pipeline does this after the book/article decision, so the PDF extractor leaves `Document.cover` empty); TXT/MD: none. Images smaller than 200×200 or extremely wide/tall (aspect > 3) are rejected. `color`: from the cover, the dominant hue pushed into the muted palette (HSL saturation 22–42%, lightness 18–26%), except a grey cover (no dominant hue), which gets exactly graphite `#2a2d34`; without a cover, one of the eight palette tones (burgundy `#5b1e2d`, mahogany `#5a2c1f`, navy `#1c2b4a`, bottle green `#1f3a2e`, plum `#3f2443`, deep teal `#1d3a42`, umber `#4a3a22`, graphite `#2a2d34`) chosen by the id hash.

- **Converting items (added after Step 6; listen while the PC works):** a book is uploaded chapter by chapter. After each finished part the worker uploads that part's `part-NNN.mp3/json`, then (re)writes `manifest.json` with `"status": "converting"` and `"partsTotal": <N>`; `parts` lists only the finished parts, always a prefix `1..k` in order, `toc` only entries whose `part` ≤ k, `totalDuration` the sum of the listed parts. The finished manifest has no `status` (or `"status": "complete"`) and no `partsTotal`. Readers must treat a manifest whose `parts` extend the stored one (same `created`/`converted`, and every stored part identical in `audio` and `duration`) as **the same conversion growing**: keep the downloaded media and fetch only the new parts. `cover`/`color` are written with the first partial manifest. While converting, the Inbox original stays in the Inbox (deleted only after the complete manifest is uploaded); the app hides an Inbox entry once `state/worker-status.json` maps it to an `item` that exists in the Library. Articles (one part) are not affected.

### 2.2 `part-NNN.json`
- `blocks` in reading order. Sentence blocks: `i` 0-based contiguous; `start < end`; `start[i+1] ≥ end[i]`; times in seconds from the start of this part's audio, 2 decimals.
- A **heading is exactly one sentence block** (never split) and is spoken. The app styles a sentence as a heading when a `toc` entry points at it.
- `paragraph`: 0-based paragraph index within the part; a heading has its own paragraph index. Several sentences share one paragraph index.
- Footnote blocks: `{type, text, paragraph}` only; displayed dimmed after the paragraph they belong to (endnotes: at the end of their chapter), never highlighted, never played.
- The silence after a sentence (pause) belongs to the gap between `end[i]` and `start[i+1]`.

### 2.3 Inbox request files (phone → PC)
- **Upload:** the original file, name optionally prefixed with tags: `[fr]`, `[en]`, `[simple]`, `[expressive]`, `[expressive:<voice>]`, `[nodialogue]`. Tags may be combined: `[fr][expressive] Title.epub`. The phone's voice picker writes the same prefixes.
- **URL:** a `.url` file (`[InternetShortcut]\nURL=https://…`) or a `.txt` whose only non-blank line is a URL.
- **Reconvert:** `Inbox/<id>.reconvert.json` = `{"action":"reconvert","id":"<id>","engine":"simple|expressive","voice":"optional"}`. The worker re-runs the item from its cached source (`Library/<id>/source/<original name>` in Drive, also cached locally) and replaces the item in place.
- **Add a voice (added after Step 6):** `Inbox/<id>.voice.json` = `{"action":"voice","id":"<id>","engine":"simple|expressive","voice":"<voice>"}`. The worker converts the item again from its cached source (as a reconvert does) with that engine and voice and the item's original hints (language, `[nodialogue]`), and uploads the result as a voice version (§2.1) to `Library/<id>/voices/<vkey>/`. If that version already exists it is replaced like a reconvert (reusing unchanged parts by hash). If the voice is the main version's voice, or not one the worker offers (§2.6 `voices`), or the item does not exist, the request is deleted with a log line and no Failed/ entry. A reconvert request may name a version: `{"action":"reconvert","id":"<id>","variant":"<vkey>",...}` re-reads that version only; without `variant` it re-reads the main version.
  - **Reusing unchanged parts (added after Step 6):** on a reconvert, a part whose new `hash` equals the old manifest's `hash` for the same index is not synthesised again: the worker reuses the old part files (local cache, else downloaded from `Library/<id>/`), so only the parts a pronunciation fix (or other change) touches are re-read. The new manifest gets a new `converted` as before. **App rule:** when `converted` changes, the app keeps a stored part's audio and timing only if the old and new part both have a `hash`, the hashes are equal, and `audio`, `timing` and `duration` are equal; every other part is deleted locally and downloaded again.

### 2.4 `state/progress-<deviceId>.json` (decided in Step 5)
Drive v3 has no compare-and-swap (`If-Match` is not supported), so a single shared file would lose updates when two devices write at once. Instead **each device owns one file**, `state/progress-<deviceId>.json`, and is the only writer of it. `deviceId` is a random id made once per browser (`<kind>-<8 hex>`, e.g. `iphone-3fa9c1d2`, kept in localStorage). Readers list `state/progress-*.json`, parse each (tolerantly), and merge them all with the local copy; a device then writes the merged result to its own file. The worker never reads or writes progress. Each file has this shape:
```json
{
  "version": 1,
  "items": {
    "<id>": {
      "part": 3, "sentence": 41, "offset": 812.37,
      "speed": 1.3,
      "finishedAt": null,
      "updated": "2026-12-01T20:15:03.120Z",
      "device": "iphone"
    }
  }
}
```
- `offset` = seconds into that part. `sentence` lets a position survive reconversion in another voice (re-seek by sentence when the item's `converted` differs from what the device last saw).
- Merge rule: **per item, newest `updated` wins**; items are never deleted by a merge. Writing your own file is a plain overwrite: nobody else writes it, so nothing is lost.
- **Chosen voice (added after Step 6):** an item entry may carry `"variant": "<vkey>"` (absent or null = the main version): the voice version the listener last played, which every device opens by default if it has that version. `offset` belongs to that version; a device opening a different version re-seeks by `part` and `sentence`.
- **Removed items (added after Step 6):** an item entry may carry `"removed": "<ISO>"` (absent or null = not removed). A device that deletes an item **everywhere** (Library folder deleted from Drive, voice versions included) writes its entry with `removed` = now and `updated` = now; the normal merge spreads it. Every device whose merged entry has `removed` deletes its local copy of that item (manifest, media, cover) and hides it, **unless** the item's manifest in the Library has `converted` (or `created`) later than `removed`: the same file added again gets the same id, and a newer conversion means it is wanted again (the device then writes the entry with `removed: null`). Removing from *this device only* does not touch progress: it deletes local media, keeps the manifest, and the item re-downloads when opened.


### 2.5 `state/shelves-<deviceId>.json` (custom shelves, synced)
Shelves are collections. **Books** and **Articles** are built-in shelves (every item of that `type`, computed, never stored). Custom shelves are tags: an item can be on any number of them and stays on Books/Articles too. Same one-writer-per-device scheme as progress (§2.4): each device owns `state/shelves-<deviceId>.json`, readers merge all of them with the local copy, then write the merged result to their own file. Shape:
```json
{
  "version": 1,
  "shelves": {
    "s-3fa9c1d2": { "name": "Sci-fi", "order": 1, "updated": "2026-12-03T02:15:03.120Z", "deleted": false }
  },
  "members": {
    "s-3fa9c1d2/dark-age-3503e678": { "in": true, "updated": "2026-12-03T02:16:00.000Z" }
  }
}
```
- Shelf ids: `s-<8 hex>` random, never reused. `name` 1–60 chars, shown with `textContent` only. `order`: number (may be fractional), ascending; ties by name.
- Merge rule, per key (each shelf id, each `shelf/item` membership):
  - **Shelves:** a deleted shelf (`deleted: true`) always wins over a live copy, whatever the timestamps (a tombstone is permanent). Otherwise the newest `updated` wins.
  - **Members:** newest `updated` wins (removing an item sets `in: false`; it can be added again). Members of a deleted shelf are ignored.
  - **Equal `updated`:** a deleted shelf wins, then the entry whose canonical JSON (keys sorted) is the larger string, so every device picks the same winner. A device writes its own file when the merge changes something relative to what it read by this same rule.
- Reordering touches only the moved shelf: it gets an `order` between its new neighbours (midpoint; one below the first / above the last at the ends). Only when the neighbours share an `order` does the device renumber the shelves 1..n.
- Items that no longer exist in the Library are ignored, not deleted.
- The worker never reads or writes shelves.

### 2.6 `state/worker-status.json` (PC → app, progress)
Written only by the worker: on every state change and at most every 20 s while converting (skipped when nothing changed). The app reads it on each sync and every 30 s while the library is visible. Shape:
```json
{
  "version": 1,
  "state": "idle | converting | error",
  "message": "",
  "updated": "2026-12-03T02:15:03Z",
  "current": { "inbox": "Dark Age.epub", "item": "dark-age-3503e678", "title": "Dark Age",
               "part": 12, "partsTotal": 56, "progress": 0.21, "etaSeconds": 9800 },
  "queue": [ { "inbox": "Short.txt", "kind": "article" } ]
}
```
- **Voices on offer (added after Step 6):** a top-level `"voices"` list, written whenever the status is written: `[{"engine": "simple", "voice": "af_heart", "label": "Heart (American)", "languages": ["en"]}, {"engine": "expressive", "voice": "me", "label": "Me", "languages": ["en"]}]`. Simple voices come from `config.toml` (`[engines.simple] voices_en` / `voices_fr`, each `{voice, label}`, the defaults always included); expressive voices are the prepared voices in `voices/prepared/` (dialogue variants left out). The app offers only these. `current` may carry `"variant": "<vkey>"` when the job is a voice version.
- `progress` 0–1 over the whole item; `etaSeconds` optional (from the running speed). `current` is null when idle. `queue` lists waiting jobs in the order they will run.
- The app treats a file older than 3 minutes while `state` is `converting` as "PC not responding" (the PC is off or asleep), and shows the status otherwise.
- **Start-up grace (added after Step 6):** for the first 2 minutes after the worker starts, a failure to reach Google (network not up yet after boot) is logged but not published as `error`; the status shows `idle` (or the job) until Drive answers or the 2 minutes pass.

### 2.7 `state/pronunciations-<deviceId>.json` (pronunciation fixes from the app, added after Step 6)
The app's word fixes. Same one-writer-per-device scheme as §2.4/§2.5: each device owns its file; readers merge all of them with the local copy. Shape:
```json
{
  "version": 1,
  "entries": {
    "en:Mustang": { "say": "mustang", "updated": "2026-12-08T12:00:00.000Z", "deleted": false },
    "fr:Pléiade": { "say": "play ad", "updated": "2026-12-08T12:01:00.000Z", "deleted": false }
  }
}
```
- Key: `<lang>:<written form>`, `lang` `en` or `fr`, written form 1–60 chars as the user typed it (a word or a short phrase). Matching follows `pronunciations.toml` exactly: whole words, ignoring capitals, except acronyms and capitalised abbreviations ending in a full stop, which match exactly. Two keys that differ only in capitals are the same entry for matching; the newest wins. Among such spellings the newest entry, tombstones included, decides: if it is deleted there is no app fix for that word and the `pronunciations.toml` entry (if any) applies.
- `say`: 1–200 chars, a respelling in plain words, used by every engine (the app never writes `ipa`).
- Merge per key: newest `updated` wins; on a tie, `deleted: true` wins, then the larger canonical JSON (keys sorted). Deleting sets `deleted: true` (a tombstone; the same key can be written again later with a newer `updated`).
- **Worker:** reads and merges every `state/pronunciations-*.json` at the start of each job (never mid-job), keeps the last good merge in `worker/state/pronunciations-app.json` for when Drive is unreachable, and layers it over `pronunciations.toml`: a live app entry replaces the TOML entry with the same language and key (matched ignoring capitals); a deleted app entry only removes the app layer. The worker never writes these files.
- **Re-reading with fixes:** the app sends a normal reconvert request (§2.3) with the item's current engine and voice; unchanged parts are reused by hash, so only the chapters containing a fixed word are synthesised again.

### 2.8 `state/bookmarks-<deviceId>.json` (bookmarks and highlights, added after Step 6)
Bookmarks the listener makes in the app: a highlighted sentence, or a chosen word, phrase or passage within one part, with a colour and an optional note. Same one-writer-per-device scheme as §2.4/§2.5/§2.7. Shape:
```json
{
  "version": 1,
  "bookmarks": {
    "b-3fa9c1d2": { "item": "dark-age-3503e678", "part": 12, "sentence": 41, "color": "amber",
                    "note": "", "text": "First words of the sentence…",
                    "created": "2026-12-16T13:00:00.000Z", "updated": "2026-12-16T13:00:00.000Z", "deleted": false }
  }
}
```
- Ids `b-<8 hex>`, random, never reused. `part` 1-based, `sentence` the sentence `i` in that part (§2.2): the same in every voice version (§2.1), so a bookmark shows in all of them. `color` one of `amber`, `green`, `blue`, `rose`, `violet` (the app maps them to theme colours; an unknown value shows as `amber`). `note` 0–2000 chars, plain text shown with `textContent`. `text` the first ≤ 120 characters of the sentence, kept so a list can show the bookmark without loading the part.
- **Ranges** (a word, a phrase or a passage). Optional fields, all three or none:
  `"from": 12, "endSentence": 43, "to": 57`. The bookmark covers the text from character `from` of sentence `sentence` up to, not including, character `to` of sentence `endSentence`, all in the same `part`. Offsets count UTF-16 code units (JavaScript string indices) in that sentence's `text` from `part-NNN.json` (§2.2), the same text the reader shows. Rules: `sentence ≤ endSentence`; `0 ≤ from ≤ len(start text)`, `0 ≤ to ≤ len(end text)`; when `sentence == endSentence`, `from < to`. A bookmark without them covers the whole sentence `sentence` (every bookmark made before ranges, and the dock button's). A reader that does not know ranges shows the bookmark on its start sentence, which is still right. Ranges may overlap other bookmarks; where they do, the newer `created` is drawn on top. With a range, `text` is the first ≤ 120 characters of the covered text (not of the sentence). An app that finds the fields malformed or out of bounds for the loaded part ignores them and shows the whole start sentence.
- Merge per id: newest `updated` wins; on a tie `deleted: true` wins, then the larger canonical JSON (keys sorted). Deleting sets `deleted: true`.
- Bookmarks of items that are not in the Library are kept but not shown; an item deleted everywhere (§2.4) takes its bookmarks with it on the device that deletes it (it writes them as deleted).
- The worker never reads or writes bookmarks.

---

## 3. PC worker

### 3.1 Data classes (`models.py`)
```python
Lang = Literal["en", "fr"]
EngineName = Literal["simple", "expressive"]

@dataclass
class Heading:   title: str; level: int                 # level 0 = top
@dataclass
class Paragraph: text: str                              # display text; footnote markers already removed
@dataclass
class Footnote:  text: str                              # display only, never spoken
Block = Heading | Paragraph | Footnote

@dataclass
class Chapter:
    title: str | None
    level: int
    blocks: list[Block]           # first block is usually the chapter Heading

@dataclass
class Document:
    title: str
    author: str | None
    source_type: Literal["epub", "pdf", "html", "txt", "md", "url"]
    chapters: list[Chapter]       # an article is one Chapter
    language: Lang | None = None  # extractor may set it; else detected

@dataclass
class ItemHints:                  # from filename prefixes / reconvert request
    language: Lang | None
    engine: EngineName | None
    voice: str | None
    dialogue: bool = True         # [nodialogue] prefix sets False

Role = Literal["narration", "dialogue"]

@dataclass
class Segment:                    # one piece of a sentence, spoken in one voice
    text: str                     # spoken text (pronunciation dictionary already applied)
    role: Role

@dataclass
class SentenceUnit:                # + kind: "text" | "heading" (longer pause after headings)
    display: str                  # exactly what the reader shows and highlights
    segments: list[Segment]       # what is spoken, in order; joined without a sentence pause
    paragraph: int
@dataclass
class FootnoteUnit:  text: str; paragraph: int
Unit = SentenceUnit | FootnoteUnit

@dataclass
class TocEntry:  title: str; level: int; part: int; sentence: int

@dataclass
class PartPlan:  index: int; title: str; units: list[Unit]

@dataclass
class ItemPlan:
    id: str; title: str; author: str | None
    type: Literal["book", "article"]; language: Lang
    engine: EngineName; voice: str
    dialogue_voice: str | None    # "<voice>_dialogue" if prepared and enabled, else None
    parts: list[PartPlan]; toc: list[TocEntry]
    source_name: str; source_sha256: str

@dataclass
class PartResult:  index: int; title: str; mp3: Path; timing: Path; duration: float
                   hash: str | None = None     # manifest parts[].hash (§2.1), written when set
```

### 3.2 Module functions
```python
# extract/__init__.py
def extract(path: Path) -> Document                     # raises ExtractError(msg) on failure
# each extractor: def extract_<type>(path: Path) -> Document
# url.py:         def extract_url(url: str) -> Document

# inputs.py
def parse_hints(filename: str) -> tuple[ItemHints, str]  # (hints, filename without tags)
def detect_input(path: Path) -> Literal["epub","pdf","html","txt","md","url"]  # .txt with only a URL → "url"

# text/clean.py
def strip_citations(text: str) -> str                   # (Smith 2019, 45), (ibid.), (ibid., 12), (cf. …)
def is_reference_section(title: str) -> bool            # Bibliography, References, Works Cited, Bibliographie, …
def normalize_whitespace(text: str) -> str
def strip_footnote_markers(text: str) -> str            # ¹² † [3] 'end.12' — never real numbers
def spoken_text(text: str) -> str                      # markers + citations removed; display keeps them

# text/language.py
def detect_language(text: str) -> Lang                  # en | fr, default en

# text/sentences.py
def split_sentences(text: str, lang: Lang) -> list[str] # abbreviation-safe: St. cf. e.g. i.e. Mr. Dr. p. pp. vol. M. Mme …

# text/dialogue.py
def split_dialogue(sentence: str, lang: Lang, open_quote: str | None = None
                   ) -> tuple[list[Segment], str | None]   # (segments, quote still open)
# quoted speech -> role "dialogue", the rest -> "narration"; quote marks themselves are dropped
# from the spoken text. Handles " " ' ' « » and French em-dash dialogue; never treats an
# apostrophe (don't, l'abbaye, the Joneses') as a quote; a quote left open at the end of a
# sentence carries over to the next sentence of the same paragraph. Returns one narration
# segment when there are no quotes.

# text/chunking.py
def chunk_for_synthesis(seg: Segment, max_chars: int) -> list[Segment]
# splits a long segment at clause punctuation (then word boundaries); same role on every chunk.
# Autoregressive TTS time grows with the longest item in a batch (bake-off: 1.05x -> 3.5x).

# text/pronounce.py
class Pronouncer:
    @classmethod
    def load(cls, path: Path) -> "Pronouncer"
    def apply(self, text: str, lang: Lang, engine: EngineName) -> str  # whole-word; returns spoken text
    # Kokoro English gets misaki `[word](/phonemes/)` markup when an entry has `ipa`; French and the
    # expressive engine get the plain respelling (`say`). fingerprint() hashes the entries.
    def with_app(self, fixes: dict[Lang, dict[str, str]]) -> "Pronouncer"
    # the app's fixes (§2.7) layered over the TOML: a fix replaces the TOML entry with the same
    # language and key (ignoring capitals); same matching rules; respelling only, no ipa.

# text/app_pronounce.py — state/pronunciations-*.json (§2.7), pure + the local cache
PREFIX = "pronunciations-"; Entries = dict[str, dict]     # "<lang>:<word>" -> {say, updated, deleted}
def parse_bytes(data: bytes, where: str) -> Entries     # tolerant: bad file/entry logged, skipped
def merge(*sources: Entries) -> Entries                 # per key newest wins; tie: deleted, then
                                                        # the larger canonical JSON (keys sorted)
def layer(entries: Entries) -> dict[Lang, dict[str, str]]  # live fixes; keys differing only in
                                                        # capitals: the newest (tombstones too)
                                                        # decides; a deleted winner = no fix
def load_cache(path) -> Entries;  def save_cache(path, entries) -> None

# parthash.py — parts[].hash (§2.1 "Part hash")
ENGINE_REV: int                                         # bump when synthesis/assembly/encoding changes
def part_hashes(plan: ItemPlan, cfg: Config) -> dict[int, str]   # 16 hex: SHA-256 of canonical JSON
# of: ENGINE_REV, engine, model, voice, dialogue voice (+ sha256 of a cloned voice's .wav/.txt),
# language, speed, max_chunk_chars, bitrate, all pauses/gaps, author and part title (MP3 tags),
# and every unit as written and spoken (display, kind, paragraph, segments' spoken text + role,
# footnotes). Not included: index/file names (not in the files), Kokoro `batch` and the
# checkpoint block size (output equal within float rounding).

# text/partition.py
def plan_item(doc: Document, hints: ItemHints, cfg: Config, *,
              source_name: str, source_sha256: str, pron: Pronouncer | None = None,
              page_count: int | None = None) -> ItemPlan
# splits chapters > ~45 min (estimated from char count × engine chars/sec) at section breaks;
# type is decided after splitting (TXT/MD/HTML/URL become a book when they produce >= 2 parts;
# a PDF also when page_count >= scheduler.PDF_BOOK_PAGES (30), counted by the pipeline)
# Language: hint, else detection over the text (file tag only for very short text). Reference
# sections are dropped. After the engine is chosen, each sentence's segments are filled:
# split_dialogue (only when a dialogue voice exists; carry reset per paragraph) ->
# clean.spoken_text -> narrow/no-break spaces to plain -> Pronouncer.apply(engine).
# A sentence with nothing speakable (e.g. a stray "[12]") becomes a FootnoteUnit.

# audio/assemble.py
def assemble_part(sentences: list[np.ndarray], sample_rate: int,
                  paragraph_breaks: list[bool], cfg: AudioConfig) -> tuple[np.ndarray, list[tuple[float, float]]]
# audio/encode.py
def encode_mp3(pcm: np.ndarray, sample_rate: int, out: Path, cfg: AudioConfig) -> float  # returns duration
# audio/reference.py
def prepare_reference(src: Path, out_dir: Path, target_sr: int) -> ReferenceReport  # wav + QC findings

# formats.py
def write_timing(path: Path, units: list[Unit], times: list[tuple[float, float]]) -> None
def write_manifest(path: Path, plan: ItemPlan, parts: list[PartResult], created: str) -> None
def validate_manifest(obj: dict) -> list[str]           # error strings; [] = valid
def validate_timing(obj: dict) -> list[str]

# pipeline.py
def convert_item(source: Path, hints: ItemHints, cfg: Config, out_dir: Path,
                 should_yield: Callable[[], bool] = lambda: False, ...,
                 app_pronunciations: Entries | None = None,   # None: read cfg.app_pronunciations
                 old_files: OldFiles | None = None) -> ConvertResult
# ConvertResult.status: "done" | "yielded" (paused between parts for a higher-priority item);
# ConvertResult.parts_reused. OldFiles (protocol): part(index, hash) -> manifest part | None,
# matches(name, path) / fetch(name, dest) -> bool: the published item being reconverted, which
# decides what may be reused (the service's LibraryParts over Library/<id>/ and its manifest).

# drive/*.py
class Drive:  # client.py
    def ensure_layout(self) -> Layout                    # folder ids for root, Inbox, Library, Failed, state
    def list_inbox(self) -> list[DriveFile]
    def download(self, file_id: str, dest: Path) -> Path
    def upload_item(self, item_dir: Path, item_id: str) -> None   # parts first, manifest last; idempotent
    def move_to_failed(self, ...) -> None
    def delete(self, file_id: str) -> None
    def list_state_files(self, prefix: str) -> list[DriveFile]   # state/<prefix>*, oldest first
    def read_file(self, file_id: str) -> bytes                   # a small file, in memory
```

### 3.3 TTS engine interface (`tts/base.py`)
```python
class TTSEngine(Protocol):
    name: EngineName                    # "simple" | "expressive"
    model_id: str                       # e.g. "kokoro-82m", "chatterbox"
    sample_rate: int
    def load(self) -> None              # move weights to GPU
    def unload(self) -> None            # free VRAM
    def voices(self, lang: Lang) -> list[str]
    def synthesize(self, text: str, voice: str, lang: Lang, speed: float = 1.0) -> np.ndarray
        # mono float32 in [-1, 1] at self.sample_rate, no leading/trailing silence beyond ~50 ms
    def synthesize_batch(self, texts: list[str], voice: str, lang: Lang,
                         speed: float = 1.0) -> list[np.ndarray]
        # same output contract per text; both batch length-aware (Qwen3 §7; Kokoro below)
```
**Kokoro batching (`tts/kokoro_batch.py`).** Kokoro splits each text into phoneme pieces (KPipeline's own split, g2p only), sorts the call's pieces by length and runs up to `[engines.simple] batch` (8) of them per forward pass; outputs are split back per piece by its own predicted durations (600 samples per frame) and returned in input order. Padding is masked everywhere it could leak (attention masks, packed LSTMs, instance norms over each item's valid frames, zero-padded convolution inputs, per-item STFT/iSTFT), so each piece has the same durations as when run alone (except rare float rounding, at most one frame = 25 ms) and the same sound. A batch that runs out of memory is split in half and retried (repeated OOMs lower `batch` for the session); any other failure redoes the batch one piece at a time (warning logged, rate-limited); `batch = 1` is the unbatched path. Kokoro's depthwise up-samplers are replaced once at load by an exact element-wise equivalent (with MIOpen off they ran as ~2,100 per-channel calls per sentence). The pipeline needs no change: it already calls `synthesize_batch` per voice per 50-sentence checkpoint block, so batching and sorting stay inside a block and checkpoints/resume are unchanged.
Both engines feed the same `assemble_part` → `encode_mp3` path, so output format is identical by construction. Timing comes from sample counts, never from the MP3.

**Synthesis units.** The pipeline flattens a part into synthesis units: every segment of every sentence, after `chunk_for_synthesis`, tagged with (sentence index, role). Units are batched per voice (narration units with `voice`, dialogue units with `dialogue_voice`), synthesized, then reassembled in order: the pieces of one sentence are joined with a short gap (~0.08 s within a role, ~0.15 s at a narration/dialogue switch), and the sentence's `start`/`end` span all its pieces. The Simple engine (Kokoro) ignores roles and reads everything with its one voice. Nothing in the timing or manifest formats changes.

### 3.4 Pipeline, resumability, queue
- Work dir: `work/<id>/` holds `plan.json` (serialized ItemPlan), `source/<original>`, finished `part-NNN.mp3/json`, and `part-NNN.chunks/NNNN.npy` checkpoints every ~50 sentences. On restart, finished parts are skipped and a partial part resumes from its last chunk.
- A part counts as finished only after its MP3 and JSON are written to temp names and atomically renamed.
- Upload is idempotent (skips files already in Drive with the same size); manifest last; then the Inbox file is deleted and `work/<id>/` is pruned except `source/`.
- **Part hashes and reuse (§2.1, §2.3; after Step 6).** `convert_item` computes `parthash.item_settings` and `part_hashes` once. `meta.json` stores `settings` (`parthash.settings_digest`: other settings, `ENGINE_REV` or voice files ⇒ the work dir is started over, not resumed; a meta without it, from an older worker, is resumed) and, the moment each part finishes, `hashes[k]`: the manifest (complete and partial, via `PartResult.hash`) always carries the recorded hash, i.e. what the files were made from (a part without one gets no `hash`). Before synthesising part k the pipeline looks for the earlier conversion's part k with an equal hash: with `old_files` (the service, reconvert jobs only) the **published** item decides (`old_files.part(k, hash)`, from the Library manifest), because `out/<id>/` may hold a newer conversion that was published locally but never uploaded; without it (the CLI) `out/<id>/manifest.json` decides. A match is copied into `staging/` under this conversion's names (from `out/<id>/` when present and, with `old_files`, equal to the Library file by size + md5; else `old_files.fetch` downloads and verifies it), the timing is checked (valid, same sentence count), MP3 then JSON are renamed into place and the old `duration` goes into `meta.json`. The part is then simply finished, so resume, partial reports and the manifest work unchanged; a failed fetch or check only means the part is synthesised. Reused parts are reported as progress (`part k/N: n/n sentences (unchanged, reused)`; the service only moves its ETA baseline for them), do not count for `should_yield`, and the run logs "reused R unchanged part(s), synthesized S". The service's `LibraryParts` is built in `_prepare_reconvert` from the `Library/<id>/` listing and the Library manifest, which is downloaded again on every attempt; it stops trying Drive after its first failure. Upload's name + size + md5 skip then sends only the changed parts.
- **Pronunciation fixes from the app (§2.7; after Step 6).** When a job first needs converting, `Service._app_fixes` lists `state/pronunciations-*.json` (`Drive.list_state_files`, `read_file`), parses them tolerantly, merges them with the last good merge in `worker/state/pronunciations-app.json` (`Config.app_pronunciations`; rewritten when it changes), and keeps that merge in the job folder (`work/inbox/<slug>/pronunciations-app.json`), so a book paused for an article or deferred by a Drive error resumes with the same text (a different plan would start it over). Drive unreadable ⇒ the cached merge, not kept for the job (the next attempt reads Drive again); a reconvert job is deferred instead (Drive trouble), since it is usually sent because of a new fix. `convert_item(app_pronunciations=...)` layers it over `pronunciations.toml` with `Pronouncer.with_app`; the CLI (no argument) uses the cached merge. Nothing writes the device files.
- **A reconvert request sent again (after Step 6).** The app rewrites `Inbox/<id>.reconvert.json` in place (same file id) when the user asks again. Each scan keeps every API Inbox file's version (`drive.inbox.request_version`: modifiedTime + md5); a reconvert job records the version it read as `request_version` in `job.json`. A queued job whose request changed since is started over at the next scan (job folder with the request copy, fixes snapshot and stage removed; queued again as it is now); the running job is checked against a fresh Inbox listing after its upload and, if changed, is started over instead of deleting the request. Reuse by hash makes the repeat cheap. A request modified after it was read is never deleted.
- **Scheduler:** queue ordered by (priority, arrival). Articles priority 0, books priority 1. Between parts, `should_yield()` returns true if a higher-priority item is waiting; the book's state stays in `work/` and it resumes afterwards.
- **Errors:** any exception in one item ⇒ copy the source to `Failed/<name>/`, write `error.txt` (what failed, the stage, the short traceback, and a hint), remove from Inbox, continue.

### 3.5 Inbox scanning and the drive.file rules
- API Inbox (files the PWA uploaded; same Cloud project ⇒ visible) is authoritative, keyed by Drive file id.
- Local Inbox = the Drive for Desktop mirror (auto-detected `G:\My Drive\Anagnostes\Inbox`, overridable in config). Phone uploads also appear here, so local files whose (name, size) match an API-visible Inbox file are ignored. A local file is processed only after its size is unchanged across two polls.
- Library output is **only ever written through the API**, never into the local mirror.
- The worker creates `Anagnostes/` via the API on first run and stores folder ids in `worker/state/layout.json`. A manually created `Anagnostes` folder would be invisible to it, so docs tell the human not to make one.
- Files someone adds to Inbox through drive.google.com or the Drive phone app are invisible to the API (drive.file). Added through the Drive for Desktop folder they are still processed (local scan); added through the web they are not. Docs say: add through the PC folder or the Anagnostes app.
- **Worker auth (decided in Step 5):** a "Desktop app" OAuth client in the same Cloud project as the web client (drive.file access is shared per project). Client file `secrets/client_secret_desktop.json`, token `secrets/token.json` (both gitignored). `python -m anagnostes auth` runs `InstalledAppFlow.run_local_server(port=0)` once; later runs load the token and refresh it. A missing or revoked token never crashes `run`: it logs "run `python -m anagnostes auth`", writes the error to `logs/status.json`, keeps polling the local Inbox for nothing, and retries the token every poll. The consent screen is "In production" so the refresh token does not expire after 7 days (it still expires after 6 months unused).
- **Worker uploads:** `MediaFileUpload(path, resumable=True, chunksize=8 MiB)`, `next_chunk(num_retries=5)`; every other call `.execute(num_retries=5)`. Upload into `Library/<id>/` with parts first and `manifest.json` last (the app ignores folders without a manifest). Re-uploads compare name + size and skip matches; a reconversion that changes parts replaces changed files, deletes extra old part files, and uploads the manifest last. `appProperties: {anagnostes: "1"}` on every created file and folder. Decided while building: when an existing item's parts change, the old `manifest.json` is deleted **first** (so the app never pairs an old manifest with new parts; the app keeps its local copy meanwhile, since a sync never deletes stored items); the skip check is name + size + md5 when Drive reports one; uploads use `MediaIoBaseUpload` over handles the worker closes itself (Windows file locks), and the HTTP client has a 120 s timeout.
- **Job state:** each Inbox job keeps `work/inbox/<slug>/job.json` with its stage (`converted`, `uploaded`, `failed`), so a restart or network failure re-uploads or only removes the original instead of re-synthesising. The local mirror copy of an API upload that was just converted is ignored for 24 hours (`work/inbox/recent.json`: name, size, sha256, so a different file with the same name is still converted).
- **Partial uploads (listen while converting, §2.1; `[drive] upload_partial = true`, default on):** `convert_item(on_partial=...)` reports a book after each finished part that leaves it unfinished, and once at the start of a resumed run: a `PartialItem` with every finished part file (any order), `work/<id>/cover.jpg`, and a `status: "converting"` manifest for the contiguous prefix 1..k (file names sized by `partsTotal`; `None` while part 1 is unfinished). `on_plan` reports id/title/part sizes. The service hard-links (else copies) the files once each into `work/inbox/<slug>/partial/<conversion>/` (the pipeline deletes its staging dir when done; a conversion is identified by `created|converted`), records `partial_item` in `job.json`, and hands the upload to a `SideWorker` thread with **its own Drive connection** (httplib2 is not thread-safe); a newer partial replaces one still waiting. `Drive.upload_partial` sends files not already present (md5/size skip, md5 cached per file), never deletes part files, then writes the manifest; with no manifest yet (part 1 unfinished) and one already published it does nothing. The old manifest stays when the new one *extends* it (same `created`/`converted`, old parts a prefix with equal `audio`/`timing`/`duration`, every file it names unchanged); a partial of another conversion is deleted first; a **finished item of another conversion is never touched** (returns False), so the same file converted again keeps the old book playable until the complete upload. **Reconversions get no partial uploads (decided after Step 6): the old version stays in the Library, playable, until the new one is complete**; the service skips partials for reconvert requests altogether. `upload_item` uses the same "extends" test before its delete-old-manifest-first rule, so a growing conversion never loses its manifest while a real reconversion still does. A failed partial is only logged: a transient error waits for the next part (which re-sends everything missing), a permanent 4xx stops partials for that job, and the complete upload then applies the usual classification/deferral. Before the complete upload (and before `_finish` removes the job folder) the service discards a waiting partial and waits for one in flight. A job that fails after partials, or whose Inbox original disappears (removed mid-book, a 404 when downloading it again, or gone while the worker was off and found by the startup cleanup), has its waiting partials discarded and a cleanup task queued on the partial-upload thread under the job's key, so it runs after any upload still in flight and the main loop never waits for Drive: it deletes the remote manifest if it is still `converting` (`Drive.retract_partial`; the part files stay, invisible) and the work folder including the partial copies. Until it has run the key is marked dropped: no later partial can be queued after it and the same Inbox key is not queued again. Without a live upload thread nothing can be in flight, so the cleanup runs at once. The startup cleanup never retracts an item id that a live job's `job.json` names (`item_id` or `partial_item`). Copies of an earlier conversion of the same job are removed by the next upload task, not by the main loop. Only the complete upload waits for an in-flight partial (`wait_idle` never hangs on a dead thread). The three Drive connections share `token.json` and `layout.json`: loading/refreshing/saving the token and finding/creating the layout each run under a module lock, and the layout cache is written through a unique temp file.
- **Failures:** a transient Drive error (5xx, 401, 408, 429, 403 rate limit) defers only that job (not-before time, doubling up to 5 min) while others proceed; any other 4xx is permanent and sends the item to `Failed/`. A URL `FetchError` is retried at 5, 10, 20, 40 min and fails only after 5 attempts spanning at least an hour. Downloaded Inbox files get a Windows-safe local name (`drive.inbox.safe_filename`); the Drive name still drives tags and title. A reconvert request's id must match the item-id pattern before it is used anywhere.

### 3.6 Engine isolation
If an expressive model's dependencies conflict with Kokoro's, it runs in `.venv-<model>` as `python -m anagnostes.tts.subproc <module>`; `subproc.py` exposes the same `TTSEngine` protocol over stdin/stdout JSON lines with PCM in temp `.npy` files. Decided per model during Step 1.

### 3.7 Config (`config.toml`)
Sections: `[paths]` (local inbox, work dir, log dir), `[poll]` (interval_s = 30), `[engines.simple]` (model, voice_en, voice_fr, speed, batch = 8), `[engines.expressive]` (model, default_voice, speed, languages), `[defaults]` (book_engine = "expressive", article_engine = "simple"), `[audio]` (bitrate = "64k", sentence_pause_s, paragraph_pause_s, heading_pause_s), `[parts]` (max_minutes = 45), `[gpu]` (unload_idle_s). `config.local.toml` overrides any key. Not configurable: `Config.app_pronunciations` = `worker/state/pronunciations-app.json` (§2.7 cache).

### 3.8 Autostart and status
Task Scheduler entry "Anagnostes Worker" at logon, running `pythonw -m anagnostes run` from the repo (no console window). Installed per user, unelevated, by `scripts/install-autostart.ps1` (`-Uninstall`, `-Start`, `-WhatIf`); 30 s logon delay, no time limit, 3 retries a minute apart if the task fails to launch (Task Scheduler does not restart a program that exits or crashes), one instance. `anagnostes status` probes the lock and says "not running" when no worker holds it, since a killed worker leaves a stale `status.json`. **Single instance (decided in Step 5):** `run` holds an OS lock on `logs/worker.lock` for its lifetime (released by the OS when the process dies, so no stale locks); a second `run` logs "already running" and exits 0. Under pythonw, missing stdout/stderr are pointed at `os.devnull` after logging is set up. Logs to `logs/worker.log` (rotating). `logs/status.json` = `{state: idle|converting|error, item, part ("2/5"), progress, message, updated}`; optional tray icon (pystray) reads the same state. **`state/worker-status.json` (§2.6):** every local status write also feeds `worker_status.WorkerStatus` (one daemon thread, own Drive connection; `Drive.put_state_file` creates the file once in `state/` and then updates it in place by cached id, recreating it on 404). State, message, `current.inbox/item/title/partsTotal` and queue changes are written at once; progress-only changes (`part`, `progress`, `etaSeconds`) at most every 20 s; when every queued job is deferred (waiting to retry) the state is `idle` with message `waiting to retry`, `current` null and the queue still listed; unchanged status is skipped, except that while `converting` it is rewritten every 60 s so `updated` never looks older than 3 minutes during a long synthesis block. A failed write is logged at info (then debug) and retried after 20 s; on stop, `flush` waits until the file holds that last update (sequence numbers); it never touches conversion or backoff. `current.item` comes from `job.json` or `on_plan`; `progress` is weighted by characters per part; `etaSeconds` comes from the progress rate over at least 60 s of real work in this run (instant checkpoint restores are ignored) and is omitted until then. `queue` is the scheduler order minus the running job, `kind` from its priority. **Start-up grace (§2.6):** for `STARTUP_GRACE_S` (120 s, from `Service` creation, on its injectable clock) a Drive failure while connecting or checking the folders is logged as usual (and backs off as usual) but sets `idle` instead of `error` / "Google Drive unreachable"; the grace ends early once `_ensure_drive` succeeds. The sleep between polls never runs past the end of the grace, so a Drive still unreachable then shows `error` about 120 s after the start. Sign-in problems (missing/revoked token) are not connectivity and still show `error` at once; a failed status write never publishes anything.

---

## 4. Web app

### 4.1 Pure-logic interfaces (lead-owned, tested with `node --test`)
```js
// formats.js
export function parseManifest(json) -> Manifest            // throws FormatError with a message
export function parseTiming(json) -> Timing
export function parseProgress(json) -> ProgressFile
export function parseWorkerStatus(json) -> WorkerStatus     // §2.6; throws FormatError (unknown state); odd fields -> null
// Manifest also carries status: 'converting'|'complete' and partsTotal: int|null (§2.1)

// shelves.js — §2.5, pure
// BUILTIN_SHELVES, parseShelves(json), mergeShelves(local, remote), hasNewer(a, b),
// createShelf(state, name, {now, id}) -> {state, id}|null, renameShelf, deleteShelf (tombstone),
// moveShelf(state, id, ±1, now), setMember(state, shelfId, itemId, in, now),
// customShelves, allShelves, findShelf, shelfMembers, itemShelves,
// shelfItems(shelfId, items, state)        // built-ins by type, custom by membership

// timeline.js — one continuous timeline across parts
export class Timeline {
  constructor(manifest, timingsByPart)                     // timings may load lazily; durations from manifest
  totalDuration
  toGlobal(part, offset) -> seconds
  fromGlobal(seconds) -> { part, offset }
  sentenceAt(part, offset) -> i | -1                       // binary search over starts
  sentencePosition(part, i) -> offset
  tocWithDurations() -> [{ ...entry, start, duration, finished(globalPos) }]
}

// progress.js
export function mergeProgress(local, remote) -> ProgressFile   // per item, newest `updated` wins
```

### 4.2 Player (`player.js`)
- **One `<audio>` element** for every part, and `main.js` reuses the same element for every item (`createAudio` returns it; `destroy()` removes the Player's listeners and clears its `src`). iOS lets script start playback without a tap only on an element a tap has started before, and with the screen locked it will not start a different element, so an element per part would stop the book at the first part boundary.
- **Part boundaries.** The next part's blob URL is fetched as soon as a part starts (its data is then on the device). Every part but the last (and any part under 3 s) plays with `loop = true`, because WebKit closes the page's audio session when an element reaches its natural end and a locked phone cannot reopen it. The wrap back to 0 is the end of the part: a backward jump the Player did not make (all its own jumps set the last-known time first), from the second half of the part to its first 3 s, seen on `seeking`, `timeupdate`, or any read of `part`/`offset`. In that same task the element is paused, gets the next part's `src` and `play()`. `ended` advances the same way (last part, short parts, browsers that ignore `loop`). If the URL is not ready yet it falls back to an ordinary `seek(next, 0)`; if that fails, the reported (and saved) position is the start of the next part and `play()` retries it there. The gap is one source switch from memory. The rate is re-applied on `playing`, since older iOS drops a rate set before the new source has data.
- **Unlock.** `unlockAudio(el)` must run synchronously inside a tap when playback starts only after async work (the library's Continue card: `main.js` calls it in `onOpen` before the hash change). An idle element plays a 0.5 s silent WAV (`data:` URL) and pauses once it starts; a paused element with a source is played and paused in the same task. If iOS still refuses the later `play()`, the item stays paused without a toast.
- `playbackRate` = chosen speed, with `preservesPitch = true` (plus `webkitPreservesPitch` fallback); re-applied after every source change.
- Highlighting is driven by `requestAnimationFrame` while visible and `timeupdate` while hidden; it reads `currentTime` and asks `Timeline.sentenceAt`, so it stays in sync at any rate.
- **Media Session**: title = item title, artist = author, album = current TOC chapter (part title without a TOC), artwork = the item's cover as a blob: URL with its real `sizes` (alone, because WebKit ranks candidates by size and squareness and would pick the square icon), else `icons/icon-512.png?v=2` / `icon-192.png?v=2`; `main.js` revokes the cover URL on close. Handlers: play, pause, stop (= pause), seekbackward/forward (15 s, or `details.seekOffset`), seekto (`fastSeek` within the part when the OS asks for it). previoustrack/nexttrack (= previous/next chapter) only when `trackButtons` is true: iOS shows track buttons *instead of* the ±skip buttons when they exist, so `main.js` passes false on iPhone/iPad. Handlers are registered again on every `playing` event (iOS can ignore ones set before the element is Now Playing) and cleared on `destroy()`, with `metadata = null`, `playbackState = 'none'`. `setPositionState` uses the **global** duration/position, is sent on seek, rate change, part change, play/pause and every 10 s while playing, skipped unless duration > 0, rate > 0 and all values finite, and wrapped in try/catch.
- `navigator.audioSession.type = 'playback'` when available (Safari 16.4+), so the silent switch does not mute the book.
- Events out: `position(part, offset, sentence)`, `partchange`, `ended`, `error`. The UI never touches the audio elements directly.

### 4.3 Storage (`store.js`)
IndexedDB `anagnostes` (version 3) with stores `items` (manifest + local state), `timings`, `audio` (Blob per part), `covers` (Blob per item, added in v2), `meta`, `versions` (voice versions, added in v3, empty while they are off); upgrades only create missing stores, so earlier data stays. Calls `navigator.storage.persist()` on first sync. Cleanup: delete audio/timings for items whose `finishedAt` is more than 7 days old; keep the manifest so the item still shows and re-downloads on open.
After Step 6: `deleteParts(id, parts)` (a reconversion's changed parts, §2.3 App rule via `sync.js` `keptParts`), `mediaBytes(id)` (stored audio size), `getPronunciations()/putPronunciations()` (meta `"pronunciations"`, §2.7), and `StoredItem.offloaded` (the listener removed its downloads: sync skips it and keeps the flag, re-reading the item just before it writes a new manifest; only `ensureMedia(..., {opened: true})` from `openItem` clears it).

### 4.4 Library sources (`source.js`)
```js
interface LibrarySource {
  listItems() -> [{ id, manifestUpdated }]
  getManifest(id) -> Manifest
  getTiming(id, part) -> Timing
  getAudio(id, part) -> Blob
  getCover(id) -> Blob | null                     // null when the manifest names no cover
  readProgress() -> { file: ProgressFile, etag }  // merged over every device's file; etag unused by DriveSource
  writeProgress(ProgressFile, etag?)                // DriveSource: overwrite this device's own file
  readShelves() -> ShelvesFile                    // §2.5: every state/shelves-*.json merged
  writeShelves(ShelvesFile)                       // this device's own file (Local: localStorage)
  readWorkerStatus() -> WorkerStatus | null       // §2.6; Local: optional worker-status.json next to index.json
  listInbox() -> [{ name, created }]               // "Waiting for PC"
  upload(file | url, { engine, voice, language }) // writes Inbox with prefixes (§2.3)
  requestReconvert(id, engine, voice?)
  readPronunciations() / writePronunciations(file) // §2.7, like shelves (Local: localStorage)
  canDeleteItems                                   // Drive: true; Local: false (read-only folder)
  deleteItem(id) -> { alreadyGone }               // Drive: files.delete on Library/<id>/ (404 = gone)
}
```
`LocalFolderSource` reads a static `testdata/library/` served by a local web server (Step 4). `DriveSource` uses `drive.js` (Step 5).
A static server cannot list folders, so a local Library has `index.json` = `{"items":[{"id","updated"}]}` (written by `scripts/make-testlib.py`); `updated` plays the role of the Drive manifest `modifiedTime`.

### 4.5 Auth (`auth.js`), decided in Step 5
A static site gets **no refresh tokens** from Google (a Web client's code exchange needs the client secret; Desktop clients allow only loopback redirects), and iOS blocks every tap-free renewal (popups need a user gesture; hidden-iframe `prompt=none` dies on third-party-cookie blocking; full-page redirects out of a home-screen app escape to Safari). So:
- **Google Identity Services token client** (`google.accounts.oauth2.initTokenClient`, scope `drive.file`), script `https://accounts.google.com/gsi/client` loaded on demand. The popup is always opened **synchronously inside a tap handler** (nothing awaited before `requestAccessToken`).
- The access token (about 1 h) and its expiry are kept in localStorage with the account email (used as `login_hint`). `getAccessToken({interactive:false})` returns the cached token if it has ≥ 2 min left, else null. `getAccessToken({interactive:true})` must be called from a tap; it uses `prompt: ''` (no consent screen after the first grant).
- **Quiet renewal on the next tap.** `main.js` installs one capture-phase `click` listener on `document`. When `shouldRenew()` says so (a known account, the client ready, no token or < 10 min left, at most one attempt per 5 min), it calls `renewQuietly()` synchronously in the gesture: a second token client (own callbacks and waiters) with `requestAccessToken({prompt: 'none', login_hint})`. Never `preventDefault`. Skipped offline, while audio plays, and for taps in `#controls`, `#reader`, `#sheet-host` (Settings, Upload), on `#btn-signin` or `button.lib-play`, so no quiet popup shares a tap with an interactive one or with starting audio. Success stores the token and emits, so the normal sync runs. Failure (incl. `interaction_required`, or no answer in 60 s) sets reason `quiet-failed` and stores `renewFailed` in the record, with no toast; no quiet attempt runs again until a token arrives. An interactive request supersedes a quiet one still out. `signOut()` bumps an epoch, so answers to requests made before it are ignored.
- **The "Sign in to sync" chip** shows only when no account is known (or it signed out), a quiet renewal failed, or the Google script failed to load (`needsSignInChip()`); a merely expired token shows nothing at launch. One tap on the chip gets a token and runs the queued sync. Playback and local data never need a token.
- A 401 from Drive clears the cached token (the account stays), so the next tap renews it quietly.
- `signOut()` clears the token, keeps the email marked `signedOut` only as the next `login_hint` (`account()` is null, no quiet renewal), and does not revoke (that would kill the PC worker's refresh token).
- Exposed API: `initAuth({clientId})`, `getAccessToken({interactive})`, `renewQuietly()`, `renewalState()`, `shouldRenew()`, `needsSignInChip()`, `signOut()`, `onAuthChange(fn)`, `account()` → `{email}|null`. Nothing else knows how tokens are obtained, so a token service can replace this later.
- Unconfirmed until a real iPhone test (Step 6, do it first): that the GIS popup returns its token to a standalone home-screen PWA. If it does not, fall back to opening the app in Safari to sign in.

**Drive layout lookup (app).** The app never creates folders. It finds `Anagnostes` with `name='Anagnostes' and mimeType='application/vnd.google-apps.folder' and 'root' in parents and trashed=false` (drive.file returns only folders this Cloud project created, i.e. the worker's), then its children by name. Not found ⇒ "Start the PC worker once to create the Drive folders." Ids are cached in localStorage.

**Drive calls (app, `drive.js`).** `fetch` with `Authorization: Bearer`. Downloads: `files.get?alt=media`. Uploads to Inbox: multipart for ≤ 5 MB, resumable (8 MiB chunks, multiples of 256 KiB) above that. Retry 429/5xx with backoff (3 tries). All Drive file names from the API are data: render with `textContent` only.

### 4.6 Step 4 UI contracts (lead-owned; implementers build against these)
**Modules already written** (do not edit; report problems): `formats.js`, `timeline.js`, `player.js`, `progress.js`, `sync.js`, `source.js`. Read their header comments for the full API. Key points:
- `Timeline`: `totalDuration`, `toGlobal`, `fromGlobal`, `sentenceAt`, `sentencePosition`, `sentenceCount(part)`, `timing(part)`, `setTiming`, `tocWithDurations()` → `[{title, level, part, sentence, index, start, duration, finished(globalPos)}]`, `tocIndexAt(global)`.
- `Player` (an `EventTarget`): `open({part, offset, rate})`, `play()`, `pause()`, `toggle()`, `seek(part, offset)`, `seekGlobal(s)`, `seekSentence(part, i)`, `skip(±s)`, `nextSentence()`, `prevSentence()`, `nextChapter()`, `prevChapter()`, `setRate(r)`, `destroy()`; getters `part`, `offset`, `global`, `sentence`, `playing`, `rate`, `duration`. Events: `position {part, offset, sentence, global, duration}`, `partchange {part}`, `chapterchange {index, entry}`, `statechange {playing}`, `ratechange {rate}`, `seek {part, offset, global}` (every landed seek, including the one in `open`; natural playback never emits it), `ended`, `error {error, part}`.
- Speeds: `MIN_RATE` 0.5, `MAX_RATE` 2, `clampRate(r)` snaps to a 0.05 grid (so the 0.75/1.25 presets are exact); the speed buttons step to the next multiple of 0.1; `SKIP_SECONDS` 15.
- `sync.js`: `ensureMedia` and `fetchAudio(source, store, id, part) -> {blob, storeError}` share in-flight downloads (per item and per part), so the player and the background download never fetch a part twice; a failed store write still returns the blob. `isDownloading(id)`; `isQuotaError(e)`; `syncLibrary` returns `quotaExceeded` and stops all downloads when storage is full; `cleanup(..., {keep})` skips the open item and anything downloading. `source.writeProgress(file, etag)` throws an error with `conflict: true` when the file changed since it was read; `syncProgress` then re-reads, re-merges and retries.

**Store (`store.js`)**, IndexedDB database `anagnostes`, all methods async:
```js
export async function openStore(name = 'anagnostes') -> Store
// StoredItem = { id, manifest, manifestUpdated, addedAt, complete }  (manifest = parseManifest output)
store.listItems() -> StoredItem[]        store.getItem(id) -> StoredItem | undefined
store.putItem(item)                      // replaces the record
store.getTiming(id, part) / putTiming(id, part, timing)   // timing = parseTiming output (structured-clonable)
store.getAudio(id, part) -> Blob | undefined;  putAudio(id, part, blob);  hasAudio(id, part) -> bool
store.getCover(id) -> Blob | undefined;  putCover(id, blob);  hasCover(id) -> bool;  deleteCover(id)
store.deleteMedia(id)                    // timings + audio; item and cover stay, complete = false
store.deleteItem(id)                     // everything, cover included
store.getMeta(key) / setMeta(key, value)
store.getShelves() / putShelves(file)    // this device's shelves copy, meta key "shelves" (§2.5)
store.estimate() -> { usage, quota } | null;  store.persist() -> bool   // navigator.storage
```

**UI modules.** Each `ui/*.js` exports one `create*` function that builds its own DOM inside the element it is given, subscribes to player events, and returns an object with at least `destroy()` (removes listeners and DOM). No module touches another module's DOM, the `<audio>` elements, or global state; `main.js` wires them.
```js
createLibrary(root, { store, progress /* LocalProgress */, onOpen(id, opts? /* {play: true} from the Continue card */), getInbox() /* -> Promise<{name, created}[]> */, isDownloading(id) }) -> { refresh(), destroy() }
createReader(root, { manifest, timeline, player }) -> { destroy() }        // timings are already in the timeline
createToc(button, host, { manifest, timeline, player }) -> { open(), close(), destroy() }
createControls(root, host, { manifest, timeline, player }) -> { destroy() } // transport, progress bar, speed sheet, sleep timer
```
`host` is the shared overlay container for slide-up sheets (TOC panel, speed sheet, sleep sheet); one sheet open at a time, closed by a backdrop tap, Escape, or a swipe down. Built by `openSheet` in `ui/controls.js` with the classes `.sheet-backdrop .sheet .sheet-handle .sheet-header .sheet-title .sheet-body`, `.is-open`, and `body.sheet-open` (styled in `css/app.css`). Sheet openers carry `aria-haspopup` and `aria-expanded`.

**Page skeleton (`index.html`)**, ids that `main.js` uses:
`#view-library` (contains `#library`), `#view-player` (contains `#btn-back`, `#player-cover`, `#player-title`, `#player-author`, `#btn-toc`, `#reader`, `#controls`), `#sheet-host`, `#toast`. Views are switched with the `hidden` attribute. Routes: `#/` library home (shelves), `#/shelf/<id>` one shelf's tile grid (`books`, `articles` or a custom `s-<8 hex>`), `#/item/<id>` player (Back returns to the library route it came from). The player header also has `#player-status` ("Converting 12/56") and `#btn-item-more` (Add to shelf…).

**Shelves, converting items, PC status (after Step 6).** `createLibrary` also takes `shelves` ({read(), update(fn(state, now))}, kept by `main.js`: stored with `store.putShelves`, written to Drive ~2 s after the last change and on every sync via `sync.js` `syncShelves(source, getLocal)`), `getWorkerStatus()`, `onOpenShelf(id)`, `onHome()`, `host`, and returns `show({shelf})` besides `refresh()`. `ui/shelves.js` holds the shelf sheets (picker, name, menu, delete confirm, player "⋯" menu). `sync.js` `extendsConversion(stored, next)` keeps media when a converting book grows (§2.1); an item is `complete` only when its manifest is not converting. `main.js` reads the worker status on each sync and every 30 s while the library is visible (never asking to sign in), syncs again when the PC moves to another chapter, also syncs when the status says the PC is past a part this device lacks (`workerAhead`), and remembers which item an Inbox entry became (meta `inboxItems`) so the entry stays hidden. At the end of a converting item's parts (`endOfParts`): finished when the manifest lists `partsTotal` parts (or the stored one is complete); the next part already stored → reopen there and play; else a toast and, while waiting, a status read + sync every 30 s even in the player, resuming when the part is stored (a seek by the listener cancels the wait).

**Removing items and pronunciation fixes (after Step 6).** The tile "⋯"/long press (when `createLibrary` gets `onRemove`) and the player "⋯" open the item menu (Add to shelf…, Remove…). `ui/remove.js` is the Remove sheet: "Remove downloads from this phone" (`cancelDownload`, `deleteMedia`, `offloaded`; closes the player first) and "Delete everywhere…" with a confirm step, never offered while `deleteBlockedReason` (manifest converting, worker-status `current.item`, or `<id>.reconvert.json` in its `queue`); it asks for a token in the tap, and `DriveSource.deleteItem` checks the id (`^[a-z0-9-]{0,40}-[0-9a-f]{8}$`) before any call, deletes a waiting `Inbox/<id>.reconvert.json`, then every Library folder of that exact name (404 continues). `main.js` closes the player without saving (`closeItem({save: false})`, also when a sync removes the open item), writes the §2.4 tombstone (`progress.js` `removedEntry`) stamped with Drive's clock from the DELETE response's `Date` header (else the device's) and deletes the item locally. `syncLibrary` applies §2.4 on every sync (`removedVerdict`; returns `removed`/`revived`; `main.js` writes `revivedEntry` with `removed: null`). The reader calls `onWordPress(word)` on a long press while paused (`caretPositionFromPoint`/`caretRangeFromPoint`, `wordAt`); `ui/pronounce.js` is the Fix pronunciation sheet, `pronunciations.js` the pure §2.7 parse/merge/edit and `chaptersWith` (an estimate of the parts to re-read); `main.js` keeps the fixes like shelves (`syncPronunciations`, write ~2 s after a change, flushed before a re-read request, which is `requestReconvert(id, manifest.engine, manifest.voice)` and is not sent when that write fails). Among spellings that differ only in capitals the newest entry decides, tombstones included (`findPronunciation`; ties as in the merge); saving retires the other spellings 1 ms before the new entry. Settings lists the fixes.

**Bookmarks and voice versions (after Step 6).** `bookmarks.js` is the pure §2.8 parse/merge/edit (`addBookmark`, `updateBookmark`, `deleteBookmark`, `deleteItemBookmarks`, `listBookmarks`, `partBookmarks`, `groupByItem`, `chapterTitleAt`); `ui/bookmarks.js` holds the bookmark sheet and the all-bookmarks list; `ui/selection.js` the reader's own selection (draft highlight, two drag handles, the Bookmark / Fix pronunciation toolbar). `main.js` keeps them like the fixes (meta `"bookmarks"` via `store.getBookmarks/putBookmarks`, `sync.js` `syncBookmarks` on every sync and ~2 s after a change; `source.readBookmarks/writeBookmarks`, Local: localStorage) and writes an item's bookmarks as deleted on Delete everywhere. The reader takes `onBookmarkRange({part, range, text, bookmark})` (the toolbar's Bookmark / Edit bookmark after a long press while paused selects a word, an existing bookmark's range or the sentence), `onWordPress(text)` (Fix pronunciation on the selected text), `getBookmarks(part)` (the part's bookmarks; ranges drawn with the CSS Custom Highlight API, whole sentences without it), `onBookmarkOpen(id)` and returns `refreshBookmarks()`; `createToc` takes `bookmarks.list()` (a Contents | Bookmarks tab pair; without a TOC only bookmarks) and returns `refresh()`; `createControls` takes `onBookmark` (the dock button). Voice versions (§2.1/§2.3/§2.4/§2.6) are coded but **off**: `config.js` `VOICE_VERSIONS = false` hides all their UI (`onVoices`, the controls' `voice`, the tile mark), and `DriveSource({voiceVersions})` / `syncLibrary({voiceVersions})` (both default to the flag) then skip the `voices/` listing, never send `variant` and refuse `requestVoice`. The data layer they need stays: IndexedDB version 3 adds an empty `versions` store (the upgrade only creates it; items, audio, timings, covers and meta are kept), progress `variant` is parsed and kept, and the worker status `voices` list is parsed.

**CSS.** `css/app.css` (shell) defines the design tokens below, base typography, the page layout and the light/dark themes; every UI module has its own stylesheet `css/<module>.css` that uses only these tokens:
`--bg --surface --surface-2 --fg --muted --border --accent --accent-fg --highlight --highlight-fg --footnote --font-text --font-ui --radius --space --tap --safe-top --safe-bottom`, plus (Nocturne, Step 5) `--tone` (the item's muted colour, set by `main.js` on `#view-player` and on `.tone-scope` elements; `--highlight` is re-declared there so the band follows it), `--frost` and `--hairline`. The visual rules are in `docs/design.md`. `tone.js` `itemTone(manifest)` gives the tone (`manifest.color`, else a palette tone by id hash); `ui/cover.js` `renderCover`/`disposeCover` shows the stored cover or the Endpaper fallback and owns the object URLs.
Themes: `prefers-color-scheme`, overridden by `data-theme="light|dark"` on `<html>`. `--space` = 8px base unit; `--tap` = 44px minimum touch target; `--safe-*` = `env(safe-area-inset-*)`.

**Accessibility and phone rules.** Real `<button>`s with labels; visible focus; works one-handed at 375 px wide; no hover-only affordances; respect `prefers-reduced-motion`.

---

## 5. Sync protocol (app)
On launch and on `visibilitychange` → visible:
1. `getAccessToken({interactive:false})`; if none, use offline data and show a small "Sign in to sync" chip.
2. List `Library/` folders that have `manifest.json`; for new or changed items (manifest `modifiedTime`), fetch the manifest and timings, then audio parts in order (first part first so playback can start early).
3. Read every `state/progress-*.json`, merge with local (§2.4), write this device's own file if the merge has entries newer than that file.
4. List `Inbox/` for "Waiting for PC" entries (only phone uploads are visible to the app).
5. Run storage cleanup (§4.3).
Progress is merged **before** media downloads (step 3 runs between 1 and 2), since downloads can take minutes. If the open item is paused and the merge brings a newer entry from another device, the player moves there. The app saves a position only after the user has played, seeked or changed speed in this session (opening an item never overwrites a newer remote position). Local saves: every ~2 s while playing, and on pause, part change, speed change and `pagehide`. Remote writes: ~15 s after a pause or part change; at once when the item ends, the app is hidden, or the item is closed.

---

## 6. Parallel work map

Files owned by a task are not touched by any other task running at the same time. Lead-owned files (`models.py`, `formats.py`, `formats.js`, `timeline.js`, `player.js`, `progress.js`, `sync.js`) are written by the lead before dependent tasks start.

| Step | Task | Files | Runs in parallel with |
|---|---|---|---|
| 1 | Env check | none (report) | — |
| 1 | Kokoro engine | `tts/base.py`, `tts/kokoro_engine.py`, `tts/registry.py` | expressive engines |
| 1 | Expressive engine × N | `tts/expressive_<model>.py` (+ own venv) | Kokoro, each other |
| 1 | Reference clip prep + QC | `audio/reference.py` | engines |
| 1 | Bake-off runner | `bakeoff/*` | after engines |
| 2 | TXT end to end | `extract/text.py`, `text/sentences.py`, `text/chunking.py`, `text/partition.py`, `tts/*`, `audio/assemble.py`, `audio/encode.py`, `pipeline.py`, `__main__.py` | — (spine of the worker; segments are all "narration" until Step 3) |
| 3 | EPUB | `extract/epub.py`, `tests/test_epub.py` | PDF, URL/HTML, French, Pronounce |
| 3 | PDF + OCR | `extract/pdf.py`, `tests/test_pdf.py` | EPUB, URL/HTML, French, Pronounce |
| 3 | HTML + URL | `extract/html.py`, `extract/url.py`, tests | EPUB, PDF, French, Pronounce |
| 3 | Citations/footnote cleanup | `text/clean.py`, tests | all extractors (they call it) |
| 3 | French | `text/language.py`, French rules in `text/sentences.py`, engine voice mapping | EPUB, PDF, URL, Pronounce |
| 3 | Pronunciation | `text/pronounce.py`, `pronunciations.toml`, `docs/pronunciations.md` | all of the above |
| 3 | Dialogue voice | `text/dialogue.py`, tests; pipeline wiring of `dialogue_voice` | all of the above |
| 4 | Test library generator | `scripts/make-testlib.py`, `testdata/` | app UI tasks |
| 4 | Reader + highlight | `app/js/ui/reader.js`, CSS section | TOC, controls, library UI |
| 4 | TOC panel | `app/js/ui/toc.js` | reader, controls, library |
| 4 | Controls + speed + sleep | `app/js/ui/controls.js` | reader, TOC, library |
| 4 | Library shelves + store | `app/js/ui/library.js`, `app/js/store.js` | reader, TOC, controls |
| 4 | PWA shell + icon | `index.html`, `manifest.webmanifest`, `sw.js`, `icons/` | all UI |
| 5 | Worker Drive integration | `worker/anagnostes/drive/*`, `service.py`, `scheduler.py` | app Drive side |
| 5 | App Drive + auth + upload | `app/js/drive.js`, `auth.js`, `ui/upload.js`, `ui/settings.js` | worker Drive side |
| 5 | Google setup guide | `docs/google-setup.md` | everything |
| 6 | Autostart + status/tray | `scripts/*autostart*.ps1`, `status.py` | Pages deploy |

---

## 7. Step 1 bake-off and GPU notes
- `worker/anagnostes/gpu.py`: `setup_gpu()` must run before any model is built. On this AMD
  card it disables the broken fused-attention kernels and MIOpen (see the module docstring).
- Bake-off engines follow `bakeoff/engines/CONTRACT.md`: one subprocess script per engine,
  each in its own venv if needed, run serially by `bakeoff/run_bakeoff.py` -> `bakeoff/out/`
  (gitignored audio) and `bakeoff/RESULTS.md`.
- Expressive engines are batch-capable (Qwen3-TTS: ~0.65x real time at batch 1, ~3.8x at
  batch 8, ~7.7 GB), hence `synthesize_batch` in §3.3. Length-aware batching and clause
  chunking (`bakeoff/engines/qwen3.py`: `plan_batches`, `split_for_synthesis`) move into
  `tts/` and `text/chunking.py` in Step 2.
- Prepared reference voices live in `voices/prepared/<name>.wav` + `<name>.txt` (transcript,
  needed by Qwen3-TTS's in-context cloning) + `<name>.qc.json`. A voice's dialogue variant is
  `<name>_dialogue.*`. Reference prep removes steady noise automatically (`--denoise auto`).
- Decisions: Simple = Kokoro `bm_lewis`; French = Kokoro `ff_siwis`; Expressive = Qwen3-TTS
  1.7B Base (English only).
