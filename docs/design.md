# Anagnostes design system: Nocturne

Source of truth for how the app looks. Chosen by the owner on 2026-12-02 from three directions; visual reference: the "Nocturne, refined" mock (Literata + Instrument Sans, muted item tones, real covers, Endpaper fallback). Every UI module follows this; `app/css/app.css` holds the tokens.

## Principles
1. **The text is the interface.** Reading comes first; controls sit below the text and never cover it.
2. **The item's tone is the only colour.** The interface itself is neutral (pearl on night, ink on day). Each item brings one deep muted tone, and only that tone adds colour.
3. **Space instead of boxes.** Group by spacing and alignment. Cards and borders only where they help you find your way.
4. **Made for the thumb.** Playback controls in the bottom third; every target ≥ 44 pt; works one-handed at 375 px.
5. **Calm motion.** The highlight glides, panels slide, nothing bounces. Reduce Motion turns it all off.

## Tokens (`app/css/app.css`)
Keep the existing token **names** (modules already use them); change the values.

| Token | Night (default) | Day | Use |
|---|---|---|---|
| `--bg` | `#0c0c0e` | `#f4f3f1` | page ground |
| `--surface` | `#16161a` | `#ffffff` | cards, dock, sheets (frosted at 88 %) |
| `--surface-2` | `#1e1e23` | `#e9e8e5` | pressed states, rails |
| `--fg` | `#f1f0ee` | `#121214` | text, icons, the play button |
| `--muted` | `#8d8c94` | `#66656c` | secondary text and the not-yet-read text (AA on `--bg`) |
| `--border` | `#24242a` | `#dcdbdf` | hairlines |
| `--accent` / `--accent-fg` | `#f1f0ee` / `#0c0c0e` | `#121214` / `#ffffff` | play button, progress fill, scrubber |
| `--tone` | set per item | set per item | the item's muted tone (see below) |
| `--highlight` | `color-mix(in srgb, var(--tone) 70%, transparent)` | `color-mix(in srgb, var(--tone) 18%, transparent)` | band behind the sentence being read |
| `--highlight-fg` | `--fg` | `--fg` | text of the sentence being read |
| `--footnote` | `#8b8a92` | `#66656b` | footnotes (AA on `--bg` and on the tinted player top; set apart by size and a rule) |
| `--backdrop` | `rgba(0,0,0,.55)` | `rgba(18,18,20,.35)` | behind sheets |
| `--font-text` | `Literata, Georgia, serif` | | titles and reading |
| `--font-ui` | `"Instrument Sans", system-ui, sans-serif` | | everything else |
| `--radius` | `12px` | | small controls; covers 6 px, thumbnails 8 px, dock 28 px, sheets 20 px |

Night is the default when the system has no preference (`prefers-color-scheme` light ⇒ Day; `data-theme` overrides). `theme-color` metas: `#0c0c0e` / `#f4f3f1`.

## Type
- Literata (variable, opsz + wght) for titles and reading; Instrument Sans for interface.
- Sizes: 13 (labels, metadata), 15 (list titles, body UI), 17 (section heads, card titles), 23 (chapter heading in the reader). Reading text 18 px / 1.62 on phones, 20 px / 1.6 from 768 px, max 68 characters a line.
- Sentence-case labels; tabular figures for times and percentages; no tracked capitals.
- Fonts ship with the app in `app/fonts/` (woff2, SIL Open Font License, licence files alongside) and are in the service worker's shell list; `font-display: swap`.

## Item tones
Eight muted tones (HSL saturation 22–42 %, lightness 18–26 %): burgundy `#5b1e2d`, mahogany `#5a2c1f`, navy `#1c2b4a`, bottle green `#1f3a2e`, plum `#3f2443`, deep teal `#1d3a42`, umber `#4a3a22`, graphite `#2a2d34`.
- The worker writes `manifest.color` (from the cover, muted into that range; or one of the eight by id hash).
- If an older manifest has no `color`, the app picks one of the eight by a stable hash of the id (same rule as the worker: first 8 hex of SHA-256 of the id mod 8; the app may use a simpler stable string hash as long as it is deterministic).
- The app keeps any other `color` inside the muted range (saturation 22–42 %, lightness 18–26 %, a little darker for the brightest hues) so the text on the player top and the Continue card stays at AA; the eight tones are used as they are.
- Where it appears: the Continue card gradient, the top 300 px of the player screen, the highlight band, the fallback cover. Nowhere else.

## Covers
- Tiles 2:3 for everything (articles with an image get the magazine cover, see Screens); the player header keeps the 4:3 article thumbnail; radius 6 / 8 px; a 1 px hairline (`rgba(255,255,255,.06)` at night, `rgba(0,0,0,.06)` by day) instead of a shadow. Real images are shown as they are (`object-fit: cover`), never tinted.
- Source: `manifest.cover` (downloaded and stored with the item). None ⇒ **Endpaper fallback**:
  - The item tone as the ground.
  - 26 concentric, slightly irregular ellipses in `#f1ece6` at 13 % opacity, centre at (30–70 % of width, 25–50 % of height), each radius step ≈ width/22, x/y ratio 1 : 0.82–0.92, each rotated −15…15°. All randomness from a seeded generator (FNV-1a of the title, then `s = s * 16807 % 2147483647`), so an item always looks the same.
  - A fade to the solid tone over the bottom 42 %.
  - Book covers ≥ 150 px wide: title in Literata at 10 % of the width, author in Instrument Sans at 5.5 %, `#f1ece6` (author at 70 %), left-aligned at 9 % from the left near the bottom. Smaller covers and article thumbnails: the title only (or nothing below 80 px). Long titles wrap to two lines and are clipped with an ellipsis.
  - Drawn as an inline SVG built with DOM APIs (text via `textContent`, never string-built markup with titles in it).

## Screens
- **Library header:** "Anagnostes" in Literata 21 px semibold on the left; Add and Settings icon buttons on the right; the "Sign in to sync" chip sits under the header when needed.
- **Continue card:** the most recently played unfinished item: cover (88 px wide) + title (Literata 17) + chapter + progress + time left + a small play button; ground is a gradient of the item tone. Tapping it opens the player; the play button opens and starts playing.
- **Home (shelves):** header, Continue card, the **PC status line**, "Waiting for PC", then **Shelves**, then a quiet outlined "New shelf" button.
  - PC status line (13 px, tabular figures): a small dot and "Converting Dark Age · chapter 12 of 56 · about 2 h 40 min left" in `--fg`, "2 more waiting" under it in `--muted`. "PC not responding" (hollow dot, muted) when the PC's status is older than 3 minutes while converting; the PC's error message when it reports one; nothing when idle.
  - Shelf cards: one per shelf, Books and Articles first (only when they have items), then custom shelves in their order. A `--surface` card (radius 16, hairline), a small fanned stack of up to 3 cover thumbnails (44 px wide, the newest added; outer ones rotated ±9°), the name in Literata 17 semibold, the count ("12 items", 13 muted), a chevron. One column on phones, two from ~640 px.
- **Shelf (`#/shelf/<id>`):** back button, the shelf name (Literata 21), count, a sort chip that cycles Recently added / Title / Author, and "⋯" (rename, move up/down, delete) on custom shelves; then the tile grid. Shelves are tags: an item can be on several; Books and Articles always list every item of their type.
- **Tiles (every item, books and articles alike):** a 2:3 cover in a grid (3 columns at 375 px, more on wider screens: `repeat(auto-fill, minmax(96px, 1fr))`); under it the title (13 px, one line, ellipsis), the author (12, muted), a 2 px progress line when started, "New" for unstarted, a check for finished. Badges sit in a row at the top-left of the cover: "FR", and "Converting 12/56" (10 px semibold on a dark chip) with a 3 px bar along the cover's bottom edge for items the PC is still converting. A "⋯" on the title line (44 px target) and a long press on the tile open the item menu (Add to shelf…, Remove…).
  - Book with a cover image: the image fills the tile.
  - **Magazine cover** (article with a cover image): the image fills the top 58 % (`object-fit: cover`), below it on the item tone the title in Literata (10 % of the width, semibold, up to 3 lines) and the author in Instrument Sans (6.8 %, `#f1ece6` at 72 %).
  - No image: the Endpaper at 2:3.
- **Waiting for PC:** muted rows with a small spinner-free status ("Waiting for PC · 2 min ago"); the entry the PC is converting reads "Converting · chapter 3 of 56 · 4%" in `--fg` and disappears once its item is in the Library (its tile takes over).
- **Shelf sheets:** "Add to shelf" lists the custom shelves as rows with a check on the ones the item is on (a tap toggles), then "+ New shelf" (an inline name field and Create). Delete asks first in its own sheet ("The items stay in your library").
- **Player:** header with back, small cover, title and author (plus "Converting 12/56" in muted 13 px while the PC is still converting it), contents button, and "⋯" (Add to shelf…, Remove…). Reaching the end of the converted chapters stops there with a toast ("Chapter 13 is still being converted."); when the next chapter arrives it goes on by itself. Text: not-yet-read and already-read text muted, the current sentence in `--fg` on the tone band (padding 1 px 3 px, radius 5 px, `box-decoration-break: clone`). Dock: frosted surface, radius 28, inset 10 px from the screen edges (plus safe area); scrubber 4 px with a 14 px thumb; times row (elapsed, chapter title, remaining); transport row: previous sentence, −15, play (62 px, the only filled button), +15, next sentence; below it a quiet utility row in `--muted`: speed ("1.25×") at the left, sleep timer (moon) at the right, 44 px tap targets.
- **Sheets** (contents, speed, sleep, add, settings): frosted surface, radius 20 top corners, grabber, title in Instrument Sans 17 semibold.
- **Item menu:** the tile "⋯" (and long press) and the player "⋯" open a short menu sheet titled with the item: "Add to shelf…", "Remove…".
- **Remove sheet:** the item title (Literata, muted), then two rows with a 13 px muted line under each: "Remove downloads from this phone" ("Frees 48 MB. …") and "Delete everywhere…" (semibold; disabled with its reason while the PC converts the item or has a re-read of it waiting, or with a read-only library), then "This phone: 1.2 GB used, 3.4 GB free" in muted tabular figures. No red anywhere: the destructive step gets its own confirm sheet ("Delete everywhere?", what it deletes and that it can't be undone, Cancel + a filled `--accent` "Delete everywhere"); a failure shows in `--fg` 13 px above the buttons and nothing is removed.
- **Pronunciation sheet** ("Fix pronunciation"): labelled fields "Written" and "Say it as" (16 px text so iOS does not zoom), the hint "Spell it the way it sounds: kwiditahs", English/French chips, Delete (left, only for an existing fix) and Save (filled). After saving, one sentence of what changed, a muted estimate note, Done and (from the player) a filled "Re-read N chapters with this fix". Opened by a long press on a word in the reader while paused (the iOS callout is off on the text only then); while playing, a long press is the browser's. Settings lists the fixes (written form semibold, respelling muted, "EN"/"FR"), a tap edits.
- **Bookmarks** (§2.8): a word, a phrase or a passage within one chapter. While paused (when the text is never natively selectable, so iOS cannot select the page), a long press on a word selects it with our own selection (on an existing bookmark: exactly its text; between words: the whole sentence): a neutral draft tint (`--accent` at 24 %), two handles (a 2 px `--accent` stem the height of the line and a 13 px knob under it, in a 44 px grip; dragging snaps to whole words, keeps to the chapter's sentences, swaps the handles when they cross, hit-tests on the line above the finger and auto-scrolls near the top and bottom edges) and a small toolbar (`--surface`, above the selection or below it when there is no room): *Bookmark* (*Edit bookmark* when the selection is exactly a bookmark's text), *Fix pronunciation* (one sentence, ≤ 60 characters; the selected text is the written form) and ×. A tap elsewhere in the text, Escape, playback or a chapter change clears it, without seeking. While playing a long press is left to the browser. The dock's bookmark button (left of the sleep timer) bookmarks the whole sentence playing now without pausing. The bookmark sheet: the selected text (Literata, muted, 3 lines), five 32 px swatches in 44 px targets (amber default, green, blue, rose, violet; `--bm-*` tokens, deeper in day), the chosen one ringed in `--fg`, an optional note (16 px), Delete (left, existing only) and Save. In the text a bookmark is a `--bm-mix` tint of its colour over exactly the text it covers (CSS Custom Highlight API; where bookmarks overlap the newest is on top; over the playing band the band shows through the tint), its text in `--fg`; without the API, a tint on every sentence it touches (under the playing band a 3 px line of its colour). A note adds a small filled marker after the bookmark's last sentence (28 px target kept inside its own margins, so it never covers neighbouring words) that opens the sheet. Lists: a *Bookmarks (n)* tab in the contents sheet and Settings › Bookmarks › *Show bookmarks* (grouped by item), each row a colour dot, two lines of text, the note's first line, the chapter (muted).
- **Voice versions** (Voices sheet, "Add a voice", the player's voice label, the tile "2 voices" mark) are built but hidden behind `VOICE_VERSIONS = false` in `app/js/config.js` until the PC worker supports them.

## Motion
200–300 ms `cubic-bezier(.2,.8,.2,1)` for the highlight colour/background, sheets and smooth scrolling. `@media (prefers-reduced-motion: reduce)`: no transitions, instant scroll.

## Accessibility
Real `<button>`s with labels; visible focus ring (2 px `--fg` outline, 2 px offset); text contrast AA in both themes (the current sentence AAA against its band); covers have `alt=""` with the title given as text next to them; the endpaper SVG is `aria-hidden`.
