# Voice bake-off results

## How to listen

Each job writes `bakeoff\out\<engine>-<voice>-<lang>\clip.mp3` (and the full-quality `clip.wav`). Open the MP3s in any player and compare engines on the same voice and language. Speed numbers come from `stats.json` next to each clip.

<!-- results:start -->
| Engine | Model | Voice | Lang | Audio s | Compute s | x real time | VRAM peak GB | Load s | Status/notes |
|---|---|---|---|---|---|---|---|---|---|
| chatterbox | ResembleAI/chatterbox (ChatterboxMultilingualTTS) | _standin | en | 110.0 | 172.8 | 0.64 | 4.8 | 10.8 | exaggeration=0.5, cfg_weight=0.5, language_id=en; patched perceiver AttentionQKV.flash_attention to math SDPA |
| chatterbox | ResembleAI/chatterbox (ChatterboxMultilingualTTS) | _standin | fr | 33.5 | 57.6 | 0.58 | 3.9 | 11.1 | exaggeration=0.5, cfg_weight=0.5, language_id=fr; patched perceiver AttentionQKV.flash_attention to math SDPA |
| kokoro | hexgrad/Kokoro-82M | bm_daniel | en | 94.38 | 8.71 | 10.84 | 1.7 | 2.2 | ok |
| kokoro | hexgrad/Kokoro-82M | bm_fable | en | 98.62 | 10.16 | 9.71 | 1.73 | 2.25 | ok |
| kokoro | hexgrad/Kokoro-82M | bm_george | en | 110.0 | 14.74 | 7.46 | 1.88 | 3.97 | ok |
| kokoro | hexgrad/Kokoro-82M | bm_lewis | en | 113.0 | 12.56 | 9.0 | 1.98 | 2.74 | ok |
| kokoro | hexgrad/Kokoro-82M | ff_siwis | fr | 26.2 | 3.81 | 6.88 | 1.05 | 1.64 | ok |
| qwen3-0.6b | Qwen/Qwen3-TTS-12Hz-0.6B-Base | _standin | en | 95.24 | 26.33 | 3.62 | 6.44 | 8.41 | batch plan [8, 8, 2]; 18 synthesis units; 2 long sentences split at clauses (max 160 chars, 0.08s joins) |
| qwen3-0.6b | Qwen/Qwen3-TTS-12Hz-0.6B-Base | _standin | fr | 25.26 | 18.71 | 1.35 | 5.01 | 12.14 | ok |
| qwen3-0.6b | Qwen/Qwen3-TTS-12Hz-0.6B-Base | Sir_Michael_Caine | en | 115.16 | 100.5 | 1.15 | 7.64 | 9.28 | ok |
| qwen3-0.6b | Qwen/Qwen3-TTS-12Hz-0.6B-Base | Sir_Michael_Caine | fr | 33.34 | 21.63 | 1.54 | 5.66 | 9.14 | ok |
| qwen3-1.7b | Qwen/Qwen3-TTS-12Hz-1.7B-Base | _standin | en | 99.08 | 28.29 | 3.5 | 8.62 | 9.44 | batch plan [8, 8, 2]; 18 synthesis units; 2 long sentences split at clauses (max 160 chars, 0.08s joins) |
| qwen3-1.7b | Qwen/Qwen3-TTS-12Hz-1.7B-Base | _standin | fr | 26.94 | 17.47 | 1.54 | 7.14 | 12.47 | ok |
| qwen3-1.7b | Qwen/Qwen3-TTS-12Hz-1.7B-Base | Sir_Michael_Caine | en | 98.84 | 82.1 | 1.2 | 9.67 | 10.45 | ok |
| qwen3-1.7b | Qwen/Qwen3-TTS-12Hz-1.7B-Base | Sir_Michael_Caine | fr | 29.34 | 19.82 | 1.48 | 7.69 | 9.84 | ok |
<!-- results:end -->

## Notes

