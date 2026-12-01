# Chatterbox Multilingual setup (venv `.venv-chatterbox`)

chatterbox-tts 0.1.7 (MIT), weights `ResembleAI/chatterbox` (ungated, no token needed).

```powershell
py -3.12 -m venv .venv-chatterbox
.venv-chatterbox\Scripts\python -m pip install -U pip
.venv-chatterbox\Scripts\python -m pip install --index-url https://repo.amd.com/rocm/whl-multi-arch/ "rocm[libraries,device-gfx1201]==7.14.1"
.venv-chatterbox\Scripts\python -m pip install --index-url https://repo.amd.com/rocm/whl-multi-arch/ --extra-index-url https://pypi.org/simple "torch[device-gfx1201]==2.11.0+rocm7.14.1" "torchaudio==2.11.0+rocm7.14.1" "torchvision[device-gfx1201]==0.26.0+rocm7.14.1"
# Keeps the ROCm torch wheels (+rocm7.14.1) resolvable, so pip never swaps in a PyPI torch.
$env:PIP_EXTRA_INDEX_URL = "https://repo.amd.com/rocm/whl-multi-arch/"
.venv-chatterbox\Scripts\python -m pip install --no-deps chatterbox-tts==0.1.7
.venv-chatterbox\Scripts\python -m pip install -c worker\constraints-rocm.txt numpy==1.26.4 librosa==0.11.0 s3tokenizer==0.3.0 transformers==5.2.0 diffusers==0.29.0 resemble-perth==1.0.1 conformer==0.3.2 safetensors==0.5.3 pykakasi==2.3.0 pyloudnorm==0.2.0 omegaconf==2.4.0 soundfile==0.14.0 huggingface_hub==1.33.0 spacy-pkuseg==1.0.2
.venv-chatterbox\Scripts\python -m pip install --no-deps -e worker
```

Deliberately not installed: `gradio` (demo UI only). `pip check` complains about it, chatterbox's
torch==2.6.0 pin, and anagnostes' kokoro/qwen-tts requirements (expected: worker installed --no-deps).

## Workarounds (all in `bakeoff/engines/chatterbox.py`, nothing in site-packages edited)
- `anagnostes.gpu.setup_gpu()` before model build (math SDPA only, MIOpen off).
- Runner file is named `chatterbox.py`, so its own directory is removed from `sys.path` to let
  `import chatterbox` resolve to the package.
- Perth watermarker: `perth.PerthImplicitWatermarker` is replaced by a factory that tries the real
  one and falls back to a no-op if it raises (noted in stats.notes when it happens).
- `--ref-text` accepted but unused (Chatterbox needs no transcript). No batching (batch=1).
- Perceiver `AttentionQKV.flash_attention` is monkeypatched to plain SDPA: the stock code wraps it in `sdp_kernel(enable_mem_efficient=True)`, re-enabling the broken kernel ("CUDA error: invalid argument").
- Runs are seeded (seed 0, recorded in stats.notes).
