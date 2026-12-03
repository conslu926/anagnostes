"""GPU setup for the AMD RX 9070 XT on PyTorch-ROCm for Windows.

Call `setup_gpu()` once, before any model is built. Every TTS engine goes through it.

Workarounds found on torch 2.11.0+rocm7.14.1 (gfx1201, Windows 11, Dec 2026):
- The memory-efficient SDPA kernel raises "CUDA error: invalid argument" and flash SDPA has no
  kernel, so only the math SDPA backend is enabled.
- MIOpen (ROCm's cuDNN) raises miopenStatusUnknownError on LSTM and instance_norm, so it is
  disabled; PyTorch falls back to its native HIP kernels. Unpatched Kokoro ran ~8.5x real time;
  with the depthwise up-sampler fix ~17x, and batched 8 at a time ~38x (tts/kokoro_batch.py).
Re-test these when torch/ROCm or the AMD driver is upgraded (`python -m anagnostes.gpu`).
"""

from __future__ import annotations

import logging

log = logging.getLogger(__name__)

_done = False


def setup_gpu() -> str:
    """Apply ROCm workarounds and return the torch device string ("cuda" or "cpu")."""
    global _done
    import torch

    if not torch.cuda.is_available():
        log.warning("No GPU visible to PyTorch; falling back to CPU")
        return "cpu"
    if not _done:
        torch.backends.cuda.enable_flash_sdp(False)
        torch.backends.cuda.enable_mem_efficient_sdp(False)
        torch.backends.cuda.enable_math_sdp(True)
        torch.backends.cudnn.enabled = False  # MIOpen on ROCm
        _done = True
        log.info("GPU: %s (HIP %s)", torch.cuda.get_device_name(0), torch.version.hip)
    return "cuda"


def vram_peak_gb() -> float:
    import torch

    return torch.cuda.max_memory_allocated() / 1e9 if torch.cuda.is_available() else 0.0


def reset_vram_peak() -> None:
    import torch

    if torch.cuda.is_available():
        torch.cuda.synchronize()
        torch.cuda.reset_peak_memory_stats()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    print(setup_gpu())
