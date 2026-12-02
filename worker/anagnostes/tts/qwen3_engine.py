"""Qwen3-TTS 1.7B Base engine ("expressive"): voice cloning from prepared reference clips."""

from __future__ import annotations

import gc
import logging
from pathlib import Path
from typing import Any

import numpy as np

from anagnostes.models import EngineName, Lang
from anagnostes.tts.base import TTSError, check_text, finalize, plan_batches

log = logging.getLogger(__name__)

CHARS_PER_S = 15.0
LANG_NAMES = {"en": "English", "fr": "French"}


class Qwen3Engine:
    name: EngineName = "expressive"
    sample_rate = 24000

    def __init__(
        self,
        model_id: str = "Qwen/Qwen3-TTS-12Hz-1.7B-Base",
        voices_dir: Path | str = Path("voices/prepared"),
        batch: int = 8,
        char_budget: int = 1600,
    ) -> None:
        self.model_id = model_id
        self.voices_dir = Path(voices_dir)
        self.batch = batch
        self.char_budget = char_budget
        self._model: Any = None
        self._prompts: dict[str, Any] = {}
        self._warned_speed = False

    # ---- lifecycle ----------------------------------------------------------------------------
    def load(self) -> None:
        if self._model is not None:
            return
        from anagnostes.gpu import setup_gpu

        setup_gpu()
        import torch
        from qwen_tts import Qwen3TTSModel

        self._model = Qwen3TTSModel.from_pretrained(
            self.model_id, device_map="cuda:0", dtype=torch.bfloat16, attn_implementation="sdpa"
        )

    def unload(self) -> None:
        self._model = None
        self._prompts.clear()
        gc.collect()
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except ImportError:  # pragma: no cover
            pass

    # ---- voices -------------------------------------------------------------------------------
    def _voice_ok(self, name: str) -> bool:
        wav = self.voices_dir / f"{name}.wav"
        txt = self.voices_dir / f"{name}.txt"
        try:
            if not txt.read_text(encoding="utf-8").strip():
                return False
            import soundfile as sf

            return sf.info(str(wav)).frames > 0
        except Exception:  # noqa: BLE001 - unreadable file means not usable
            return False

    def voices(self, lang: Lang) -> list[str]:
        if lang not in LANG_NAMES:
            raise TTSError(f"unsupported language {lang!r}")
        if not self.voices_dir.is_dir():
            return []
        names = {
            p.stem
            for p in self.voices_dir.glob("*.wav")
            if not p.stem.startswith("_") and p.with_suffix(".txt").is_file()
        }
        return sorted(n for n in names if self._voice_ok(n))

    def _prompt(self, voice: str) -> Any:
        if voice not in self._prompts:
            wav = self.voices_dir / f"{voice}.wav"
            txt = self.voices_dir / f"{voice}.txt"
            ref_text = txt.read_text(encoding="utf-8").strip()
            self._prompts[voice] = self._model.create_voice_clone_prompt(
                ref_audio=str(wav), ref_text=ref_text
            )
        return self._prompts[voice]

    # ---- synthesis ----------------------------------------------------------------------------
    def _generate(self, texts: list[str], voice: str, lang: Lang) -> list[np.ndarray]:
        import torch

        n = len(texts)
        torch.manual_seed(0)
        if torch.cuda.is_available():
            torch.cuda.manual_seed_all(0)
        wavs, sr = self._model.generate_voice_clone(
            text=texts, language=[LANG_NAMES[lang]] * n, voice_clone_prompt=self._prompt(voice) * n
        )
        if int(sr) != self.sample_rate:
            raise TTSError(f"unexpected sample rate {sr}")
        return [np.asarray(w, dtype=np.float32).reshape(-1) for w in wavs]

    def _bad(self, text: str, audio: np.ndarray) -> bool:
        secs = len(audio) / self.sample_rate
        return secs < 0.2 or secs > 4 * len(text) / CHARS_PER_S + 1.0

    @staticmethod
    def _is_oom(e: BaseException) -> bool:
        import torch

        if isinstance(e, torch.OutOfMemoryError):
            return True
        msg = str(e).lower()
        return isinstance(e, RuntimeError) and (
            "out of memory" in msg or "hiperroroutofmemory" in msg
        )

    def _generate_split(self, texts: list[str], voice: str, lang: Lang) -> list[np.ndarray]:
        """Generate a batch; on out-of-memory halve it recursively. Other errors -> TTSError."""
        try:
            return [finalize(c, self.sample_rate) for c in self._generate(texts, voice, lang)]
        except TTSError:
            raise
        except Exception as e:
            if not self._is_oom(e):
                raise TTSError(f"Qwen3 failed on {texts[0][:80]!r}: {e}") from e
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            if len(texts) == 1:
                raise TTSError(f"Qwen3 out of memory on {texts[0][:80]!r}: {e}") from e
            log.warning("out of memory on batch of %d; splitting", len(texts))
            mid = len(texts) // 2
            return self._generate_split(texts[:mid], voice, lang) + self._generate_split(
                texts[mid:], voice, lang
            )

    def synthesize(self, text: str, voice: str, lang: Lang, speed: float = 1.0) -> np.ndarray:
        return self.synthesize_batch([text], voice, lang, speed)[0]

    def synthesize_batch(
        self, texts: list[str], voice: str, lang: Lang, speed: float = 1.0
    ) -> list[np.ndarray]:
        if not texts:
            return []
        for t in texts:
            check_text(t)
        if lang not in LANG_NAMES:
            raise TTSError(f"unsupported language {lang!r}")
        if voice not in self.voices(lang):
            raise TTSError(
                f"unknown or unusable Qwen3 voice {voice!r} in {self.voices_dir} "
                "(needs a readable .wav and a non-empty .txt)"
            )
        if speed != 1.0 and not self._warned_speed:
            log.warning("Qwen3Engine ignores speed=%s (the player changes speed)", speed)
            self._warned_speed = True
        self.load()
        out: list[np.ndarray] = [np.zeros(0, dtype=np.float32)] * len(texts)
        for b in plan_batches(texts, self.batch, self.char_budget):
            for k, c in zip(b, self._generate_split([texts[k] for k in b], voice, lang)):
                out[k] = c
        for k, text in enumerate(texts):
            if not self._bad(text, out[k]):
                continue
            log.warning("regenerating item alone: %r", text[:60])
            out[k] = self._generate_split([text], voice, lang)[0]
            if self._bad(text, out[k]):
                raise TTSError(f"Qwen3 produced bad audio after retry for {text[:80]!r}")
        return out
