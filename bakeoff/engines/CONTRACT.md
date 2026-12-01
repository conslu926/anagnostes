# Bake-off engine runner contract

Each engine has one script `bakeoff/engines/<engine>.py`, run with that engine's own venv
(`.venv` for kokoro and qwen3; `.venv-<engine>` for engines with conflicting dependencies).
The orchestrator `bakeoff/run_bakeoff.py` calls them as subprocesses, one at a time, so speed and
VRAM numbers are never measured while another model holds the GPU.

## Command line
```
<venv>\Scripts\python bakeoff\engines\<engine>.py
    --passage bakeoff\passage.json
    --lang en|fr
    --voice <name>                 # Kokoro voice id, or a prepared reference name
    [--ref-wav <path> --ref-text <path>]   # expressive engines: prepared clip + its transcript
    --out <dir>                    # e.g. bakeoff\out\qwen3-<voice>-en
    [--batch <n>]                  # engines that support batching (default: engine's best)
```

## Behaviour
1. Import `anagnostes.gpu` (add `worker` to `sys.path`) and call `setup_gpu()` before loading any model.
2. Load the model; time the load separately.
3. Do one short warm-up generation (not counted).
4. Synthesize every sentence of `passage[lang]`, in order, one output array per sentence.
   Timing excludes model load and warm-up. Call `reset_vram_peak()` after warm-up.
5. Join sentences with 0.30 s silence (0.60 s after the first sentence, which is a heading) and write
   `<out>/clip.wav` (mono, the engine's native sample rate, 16-bit PCM).
6. Write `<out>/stats.json`:
```json
{
  "engine": "qwen3", "model": "Qwen/Qwen3-TTS-12Hz-1.7B-Base", "voice": "george-ref",
  "lang": "en", "sample_rate": 24000, "batch": 8,
  "audio_seconds": 121.4, "compute_seconds": 31.2, "realtime_factor": 3.89,
  "load_seconds": 14.0, "vram_peak_gb": 7.7,
  "sentences": [{"i": 0, "seconds": 2.1}],
  "notes": "free text: warnings, retries, patches applied"
}
```
`realtime_factor` = seconds of audio per second of compute (higher is faster).
7. Exit code 0 on success; non-zero with a one-line error on stderr otherwise.
