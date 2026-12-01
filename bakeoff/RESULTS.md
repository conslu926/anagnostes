# Voice bake-off results

## How to listen

Each job writes `bakeoff\out\<engine>-<voice>-<lang>\clip.mp3` (and the full-quality `clip.wav`). Open the MP3s in any player and compare engines on the same voice and language. Speed numbers come from `stats.json` next to each clip.

<!-- results:start -->
| Engine | Model | Voice | Lang | Audio s | Compute s | x real time | VRAM peak GB | Load s | Status/notes |
|---|---|---|---|---|---|---|---|---|---|
| chatterbox | ResembleAI/chatterbox (ChatterboxMultilingualTTS) | _standin | en | 110.0 | 172.8 | 0.64 | 4.8 | 10.8 | exaggeration=0.5, cfg_weight=0.5, language_id=en; patched perceiver AttentionQKV.flash_attention to math SDPA |
| chatterbox | ResembleAI/chatterbox (ChatterboxMultilingualTTS) | _standin | fr | 33.5 | 57.6 | 0.58 | 3.9 | 11.1 | exaggeration=0.5, cfg_weight=0.5, language_id=fr; patched perceiver AttentionQKV.flash_attention to math SDPA |
| chatterbox | ResembleAI/chatterbox (ChatterboxMultilingualTTS) | Sir_Michael_Caine | en | 97.8 | 121.9 | 0.8 | 4.5 | 8.9 | seed=0, exaggeration=0.5, cfg_weight=0.5, language_id=en; patched perceiver AttentionQKV.flash_attention to math SDPA |
| chatterbox | ResembleAI/chatterbox (ChatterboxMultilingualTTS) | Sir_Michael_Caine | fr | 27.2 | 32.7 | 0.83 | 3.9 | 8.6 | seed=0, exaggeration=0.5, cfg_weight=0.5, language_id=fr; patched perceiver AttentionQKV.flash_attention to math SDPA |
| kokoro | hexgrad/Kokoro-82M | bm_daniel | en | 94.38 | 7.42 | 12.71 | 1.7 | 1.83 | ok |
| kokoro | hexgrad/Kokoro-82M | bm_fable | en | 98.62 | 7.71 | 12.79 | 1.73 | 1.85 | ok |
| kokoro | hexgrad/Kokoro-82M | bm_george | en | 110.0 | 7.6 | 14.47 | 1.88 | 2.08 | ok |
| kokoro | hexgrad/Kokoro-82M | bm_lewis | en | 113.0 | 7.76 | 14.56 | 1.98 | 1.74 | ok |
| kokoro | hexgrad/Kokoro-82M | ff_siwis | fr | 26.2 | 2.26 | 11.58 | 1.05 | 1.37 | ok |
| qwen3-0.6b | Qwen/Qwen3-TTS-12Hz-0.6B-Base | _standin | en | 95.24 | 26.33 | 3.62 | 6.44 | 8.41 | batch plan [8, 8, 2]; 18 synthesis units; 2 long sentences split at clauses (max 160 chars, 0.08s joins) |
| qwen3-0.6b | Qwen/Qwen3-TTS-12Hz-0.6B-Base | _standin | fr | 25.26 | 18.71 | 1.35 | 5.01 | 12.14 | ok |
| qwen3-0.6b | Qwen/Qwen3-TTS-12Hz-0.6B-Base | Sir_Michael_Caine | en | 117.48 | 32.88 | 3.57 | 7.21 | 8.35 | batch plan [8, 8, 2]; 18 synthesis units; 2 long sentences split at clauses (max 160 chars, 0.08s joins) |
| qwen3-0.6b | Qwen/Qwen3-TTS-12Hz-0.6B-Base | Sir_Michael_Caine | fr | 32.22 | 16.14 | 2.0 | 5.66 | 8.67 | batch plan [5]; 5 synthesis units; 0 long sentences split at clauses (max 160 chars, 0.08s joins) |
| qwen3-1.7b | Qwen/Qwen3-TTS-12Hz-1.7B-Base | _caine_dn75 | en | 105.8 | 30.55 | 3.46 | 9.24 | 9.95 | batch plan [8, 8, 2]; 18 synthesis units; 2 long sentences split at clauses (max 160 chars, 0.08s joins) |
| qwen3-1.7b | Qwen/Qwen3-TTS-12Hz-1.7B-Base | _caine_dn90 | en | 107.72 | 32.23 | 3.34 | 9.24 | 9.51 | batch plan [8, 8, 2]; 18 synthesis units; 2 long sentences split at clauses (max 160 chars, 0.08s joins) |
| qwen3-1.7b | Qwen/Qwen3-TTS-12Hz-1.7B-Base | _standin | en | 99.08 | 28.29 | 3.5 | 8.62 | 9.44 | batch plan [8, 8, 2]; 18 synthesis units; 2 long sentences split at clauses (max 160 chars, 0.08s joins) |
| qwen3-1.7b | Qwen/Qwen3-TTS-12Hz-1.7B-Base | _standin | fr | 26.94 | 17.47 | 1.54 | 7.14 | 12.47 | ok |
| qwen3-1.7b | Qwen/Qwen3-TTS-12Hz-1.7B-Base | me | en | 101.08 | 29.74 | 3.4 | 9.24 | 9.35 | batch plan [8, 8, 2]; 18 synthesis units; 2 long sentences split at clauses (max 160 chars, 0.08s joins) |
| qwen3-1.7b | Qwen/Qwen3-TTS-12Hz-1.7B-Base | me_dialogue | en | 90.92 | 27.9 | 3.26 | 9.24 | 9.67 | batch plan [8, 8, 2]; 18 synthesis units; 2 long sentences split at clauses (max 160 chars, 0.08s joins) |
| qwen3-1.7b | Qwen/Qwen3-TTS-12Hz-1.7B-Base | Sir_Michael_Caine | en | 110.44 | 31.0 | 3.56 | 9.24 | 9.6 | batch plan [8, 8, 2]; 18 synthesis units; 2 long sentences split at clauses (max 160 chars, 0.08s joins) |
| qwen3-1.7b | Qwen/Qwen3-TTS-12Hz-1.7B-Base | Sir_Michael_Caine | fr | 31.02 | 16.16 | 1.92 | 7.69 | 9.49 | batch plan [5]; 5 synthesis units; 0 long sentences split at clauses (max 160 chars, 0.08s joins) |
<!-- results:end -->

## Notes

Run on 2026-12-01: AMD Radeon RX 9070 XT (16 GB), PyTorch 2.11 on ROCm 7.14 for Windows, one job
at a time. Reference voice: `Sir_Michael_Caine` (21.5 s cut from a recitation of Kipling's "If";
QC warned of a probable music bed under it). `_standin` rows are a Kokoro voice used only to test
the cloning engines before the real clip arrived; ignore them when choosing.

### Speed: time to convert a 10-hour book
| Engine | x real time (English passage) | 10-hour book | VRAM |
|---|---|---|---|
| Kokoro (any bm_ voice) | 12.7 to 14.6 | about 45 min | 2 GB |
| Qwen3-TTS 1.7B, batched, long sentences split at clauses | 3.6 | about 2 h 50 min | 9 GB |
| Qwen3-TTS 0.6B, same | 3.6 | about 2 h 50 min | 7 GB |
| Chatterbox Multilingual (no batching) | 0.8 | about 13 h | 4.5 GB |

The French passage is only five sentences (one batch), so its x-real-time understates long-form
speed. Qwen3 0.6B is no faster than 1.7B here: generation time is set by the number of sequential
decoding steps, not model size, so the smaller model buys nothing.

### Pronunciation (from `PRONUNCIATION.md`: Whisper transcripts, a proxy for listening)
Word error rate on the English passage: Kokoro 6 to 8%, Qwen3 1.7B 7%, Qwen3 0.6B 9%,
Chatterbox 9%. French: Kokoro ff_siwis 7%, Qwen3 1.7B 7%, Qwen3 0.6B 12%, Chatterbox 13%.

Shared by every engine (fix in the pipeline, not by choosing a model):
- `cf.` is read as the letters "C F". Expand it in text normalisation ("compare").
- The stray footnote marker `³` is read as "three" (all but Qwen3 0.6B). The real pipeline strips
  markers before synthesis, so this only confirms that stripping is required.
- Latin is approximated with English rules: "sine" becomes "sign", *tolle, lege* becomes
  "toll, liege" or similar. This is the job of `pronunciations.toml`.
- "complies" (French) is mangled by all four; a rare word for the dictionary.

Engine-specific:
- **Kokoro:** reads "Walafrid" correctly (all four voices); bm_lewis also got "uncial". bm_george
  had the lowest error rate. Differences between the four voices are timbre and pace: choose by ear.
- **Qwen3 1.7B (Caine clone):** clean on numbers, abbreviations and the long academic sentence;
  "Walafrid" came out as "Wallerfrid"; French is as accurate as Kokoro's and keeps the cloned
  male voice.
- **Qwen3 0.6B:** noticeably more slips ("Wilfred", French "l'abbé" for "l'abbaye", "cour" for
  "coule"). No speed advantage, so no reason to use it.
- **Chatterbox:** garbled sentence 8 ("in the year 800, 203 Siefre" for "830, cf.") and
  "Gost Gospels"; French "Lise-moi". Combined with 0.8x speed, it is the weakest candidate.

### Lead's provisional recommendation (the human decides by ear)
- **Expressive (books):** Qwen3-TTS 1.7B with clause-split batching.
- **French:** Qwen3-TTS 1.7B with the cloned voice (male, and as accurate as Kokoro's female
  `ff_siwis`); Kokoro `ff_siwis` as the fallback.
- **Simple (articles):** whichever Kokoro British male voice sounds best; all four are accurate.
- Drop Qwen3 0.6B and Chatterbox.

### Decisions (human, by ear, 2026-12-01)
- **Simple voice:** Kokoro `bm_lewis`.
- **French:** Kokoro `ff_siwis` (chosen over the cloned voice).
- **Expressive:** Qwen3-TTS 1.7B. The Caine reference was recorded outdoors and the clone
  carried its soft white noise. Steady-noise removal on the reference (`--denoise`) lowered
  the clone's quiet floor by 8 dB (strength 0.75) and 14 dB (0.9); the human chose **strong (0.9)**. Reference prep now applies it automatically when the
  voice is less than 35 dB above the noise (`--denoise auto`, the default).
- **Later the same day:** the Caine voice was retired from the build (clip moved to
  `voices/unused/`). The expressive voice is now the human's own recording, `me` (narration,
  45 dB above background) with `me_dialogue` as its dialogue voice: 3.4x real time, 9.2 GB.
