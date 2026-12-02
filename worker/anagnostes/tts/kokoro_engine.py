"""Kokoro-82M engine ("simple")."""

from __future__ import annotations

import gc
import logging
import math
from typing import Any

import numpy as np

from anagnostes.models import EngineName, Lang
from anagnostes.tts.base import TTSError, check_text, finalize

log = logging.getLogger(__name__)

_VOICES: dict[str, list[str]] = {
    "en": [
        "bm_george",
        "bm_lewis",
        "bm_daniel",
        "bm_fable",
        "bf_emma",
        "bf_isabella",
        "bf_alice",
        "bf_lily",
    ],
    "fr": ["ff_siwis"],
}
_LANG_CODE = {"en": "b", "fr": "f"}


class KokoroEngine:
    name: EngineName = "simple"
    sample_rate = 24000

    def __init__(self, repo_id: str = "hexgrad/Kokoro-82M") -> None:
        self.model_id = repo_id
        self._pipes: dict[str, Any] = {}
        self._device: str | None = None

    def load(self) -> None:
        if self._device is None:
            from anagnostes.gpu import setup_gpu

            self._device = setup_gpu()

    def unload(self) -> None:
        self._pipes.clear()
        self._device = None
        gc.collect()
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except ImportError:  # pragma: no cover
            pass

    def voices(self, lang: Lang) -> list[str]:
        if lang not in _VOICES:
            raise TTSError(f"unsupported language {lang!r}")
        return list(_VOICES[lang])

    def _pipeline(self, lang: Lang) -> Any:
        self.load()
        code = _LANG_CODE[lang]
        if code not in self._pipes:
            from kokoro import KPipeline

            self._pipes[code] = KPipeline(
                lang_code=code, device=self._device, repo_id=self.model_id
            )
        return self._pipes[code]

    def synthesize(self, text: str, voice: str, lang: Lang, speed: float = 1.0) -> np.ndarray:
        check_text(text)
        if voice not in self.voices(lang):
            raise TTSError(f"voice {voice!r} is not a Kokoro voice for language {lang!r}")
        if not math.isfinite(speed) or not 0.5 <= speed <= 2.0:
            raise TTSError(f"speed {speed!r} must be finite and within 0.5..2.0")
        pipe = self._pipeline(lang)
        try:
            chunks = [
                c.detach().cpu().numpy().reshape(-1)
                for _, _, c in pipe(text, voice=voice, speed=speed)
                if c is not None
            ]
        except Exception as e:
            raise TTSError(f"Kokoro failed on {text[:60]!r}: {e}") from e
        if not chunks:
            raise TTSError(f"Kokoro produced no audio for {text[:60]!r}")
        audio = finalize(np.concatenate(chunks), self.sample_rate)
        if audio.size == 0:
            raise TTSError(f"Kokoro produced only silence for {text[:60]!r}")
        return audio

    def synthesize_batch(
        self, texts: list[str], voice: str, lang: Lang, speed: float = 1.0
    ) -> list[np.ndarray]:
        return [self.synthesize(t, voice, lang, speed) for t in texts]
