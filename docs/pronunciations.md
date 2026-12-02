# Fixing pronunciations

The voices sometimes get words wrong: Latin phrases, medieval names, abbreviations such as
"cf." (read as the letters C F). The pronunciation dictionary fixes this. It is the file
`pronunciations.toml` in the main Anagnostes folder. Open it in Notepad and, when you save, use
Save as > Encoding: UTF-8 (the sound symbols below are not plain ASCII).

## Adding a word

Each line says "when you see this, say that":

```toml
[en]
"cf." = "compare"
"quidditas" = { say = "kwiditahs", ipa = "kwˈɪdɪtˌɑːs" }

[fr]
"M." = "Monsieur"
```

- `[en]` lines apply to English books and `[fr]` lines to French ones.
- The left side is the word or phrase as written in the book, in quotes. It matches whole words
  only (an entry for "Rome" leaves "Romeo" alone) and ignores capitals, so "Deo gratias" also
  matches "DEO GRATIAS". Two exceptions match exactly: acronyms such as "US" (so "us" is left
  alone) and capitalised abbreviations ending in a full stop such as "M.".
- Possessives work: an entry for "Aquinas" also fixes "Aquinas's".
- Text shown in the app is never changed, only what the voice says.
- A typo in the file shows an error with the line number.

## Two ways to write the right side

**`say`: a respelling in plain words.** Every voice uses it, and it is the only form the French
voice and the expressive (cloned) voice understand. Write the word as real-word-like chunks
with no hyphens: "kwiditahs", "tolly leggy", "essay", "pahter noster". Hyphens and tiny chunks
("ay", "eh", "ih") tend to be misread. Listen to the result and adjust.

**`ipa`: exact sounds, English only.** The simple (Kokoro) voice uses it, and for English it is
the better choice. Write `{ say = "...", ipa = "..." }`; always keep `say` too, for the other
voices. For a phrase give one item per word: `ipa = ["ˈQpəs", "sɪtˈɑːtəm"]`.

Kokoro writes sounds with these symbols (British voices):

| Symbol | Sound | Example |
|---|---|---|
| A | ay as in day | `dˈA` (day) |
| I | eye as in my | `mˈI` (my) |
| Q | oh as in go (British) | `ɡˈQ` (go) |
| W | ow as in now | `nˈW` (now) |
| Y | oy as in boy | `bˈY` (boy) |
| ɑː | ah as in father | `fˈɑːðə` |
| ɒ | o as in hot | `hˈɒt` |
| ɛ | e as in bed | `bˈɛd` |
| ɪ | i as in sit | `sˈɪt` |
| iː | ee as in see | `sˈiː` |
| uː | oo as in food | `fˈuːd` |
| ʌ | u as in cup | `kˈʌp` |
| ʊ | oo as in book | `bˈʊk` |
| ə | the weak vowel in "about" | `əbˈWt` |
| θ / ð | th in thin / this | `θˈɪn` / `ðˈɪs` |
| ʃ / ʒ | sh / the s in vision | `ʃˈɪp` |
| ʧ / ʤ | ch / j | `ʧˈɪp` / `ʤˈɛt` |
| ŋ | ng | `sˈɪŋ` |
| ɹ | r | `ɹˈɛd` |
| ˈ | stress mark, placed before the stressed vowel | `əbˈWt` |
| ˌ | weaker secondary stress | |
| ː | long vowel | |

The easy way to write one is to start from what the voice does now. Open PowerShell in the
Anagnostes folder and run the lookup:

```powershell
.venv\Scripts\python -m anagnostes.text.pronounce "Aquinas"
```

It prints the sounds Kokoro currently uses for the word (`phonemes now`), then what each voice
would be given after the dictionary is applied. Copy the phonemes into `ipa`, fix the part that
is wrong (move the `ˈ`, change a vowel), and run it again. It needs the Kokoro packages
installed, as the worker already has; it does not need the GPU. Symbols Kokoro does not know
are reported as a warning in the worker log.

## Trying a change

1. Save `pronunciations.toml`.
2. Put a short `.txt` file with a sentence containing the word in the Inbox as usual, or run
   `.venv\Scripts\python -m anagnostes convert` on it from PowerShell in the Anagnostes folder.
3. Listen and adjust.

## Applying a change to a book you already converted

In PowerShell, in the Anagnostes folder:

```powershell
.venv\Scripts\python -m anagnostes reconvert <item id>
```

The item id is the book's folder name. The whole book is converted again, so it takes as long
as the first time.

## Left out on purpose

"St." is not in the starter file: it can mean Saint or Street. "p." is not either: it is a page
but also an initial. If your books use only one meaning, add it yourself.
