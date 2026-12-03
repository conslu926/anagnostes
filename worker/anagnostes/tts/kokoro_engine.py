"""Kokoro-82M engine ("simple").

One KModel is shared by every language; the KPipelines are used for text-to-phonemes only, so the
engine decides how phoneme pieces reach the model: up to `batch` pieces of similar length per
forward pass (kokoro_batch.forward_batch), or one at a time exactly as KPipeline would run them.
"""

from __future__ import annotations

import gc
import logging
import math
from collections.abc import Sequence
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


def length_batches(lengths: Sequence[int], max_batch: int) -> list[list[int]]:
    """Indices grouped into batches of <= max_batch items of similar length (shortest first), so
    little of each batch is padding. Every index appears exactly once."""
    order = sorted(range(len(lengths)), key=lambda i: (lengths[i], i))
    size = max(1, max_batch)
    return [order[i : i + size] for i in range(0, len(order), size)]


class KokoroEngine:
    name: EngineName = "simple"
    sample_rate = 24000

    def __init__(self, repo_id: str = "hexgrad/Kokoro-82M", batch: int = 8) -> None:
        self.model_id = repo_id
        self.batch = max(1, int(batch))
        self._model: Any = None
        self._device: str | None = None
        self._g2ps: dict[str, Any] = {}
        self._packs: dict[str, Any] = {}
        self.batch_fallbacks = 0  # batches that failed (not OOM) and were redone piece by piece
        self.batch_ooms = 0  # batches that ran out of memory and were split in half
        self._batch_lowered = False

    # ---- lifecycle -----------------------------------------------------------------------------
    def load(self) -> None:
        if self._model is not None:
            return
        from kokoro import KModel

        from anagnostes.gpu import setup_gpu
        from anagnostes.tts import kokoro_batch

        self._device = setup_gpu()
        model = KModel(repo_id=self.model_id).to(self._device).eval()
        n = kokoro_batch.patch_depthwise_upsample(model)
        kokoro_batch.install_batching(model)
        log.info("Kokoro loaded on %s (%d depthwise up-samplers replaced)", self._device, n)
        self._model = model

    def unload(self) -> None:
        self._model = None
        self._device = None
        self._g2ps.clear()
        self._packs.clear()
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

    # ---- model access (replaced by fakes in tests) ---------------------------------------------
    def _g2p(self, lang: Lang) -> Any:
        code = _LANG_CODE[lang]
        if code not in self._g2ps:
            from kokoro import KPipeline

            self._g2ps[code] = KPipeline(lang_code=code, repo_id=self.model_id, model=False)
        return self._g2ps[code]

    def _phonemes(self, text: str, lang: Lang) -> list[str]:
        """KPipeline's own split of `text` into phoneme strings (each <= 510), without inference."""
        return [r.phonemes for r in self._g2p(lang)(text, voice=None) if r.phonemes]

    def _voice_pack(self, voice: str, lang: Lang) -> Any:
        if voice not in self._packs:
            self._packs[voice] = self._g2p(lang).load_voice(voice).to(self._model.device)
        return self._packs[voice]

    def _forward_one(self, ps: str, pack: Any, speed: float) -> np.ndarray:
        # Exactly KPipeline.infer: the style vector is chosen by phoneme count.
        audio = self._model(ps, pack[len(ps) - 1], speed)
        return audio.detach().cpu().numpy().reshape(-1)

    def _forward_many(self, pss: list[str], pack: Any, speed: float) -> list[np.ndarray]:
        import torch

        from anagnostes.tts import kokoro_batch

        vocab = self._model.vocab
        ids = [[t for t in map(vocab.get, ps) if t is not None] for ps in pss]
        refs = torch.cat([pack[len(ps) - 1] for ps in pss]).to(self._model.device)
        waves, _ = kokoro_batch.forward_batch(self._model, ids, refs, speed)
        return waves

    def _free_cache(self) -> None:
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except ImportError:  # pragma: no cover
            pass

    # ---- synthesis -----------------------------------------------------------------------------
    def _check(self, voice: str, lang: Lang, speed: float) -> None:
        if voice not in self.voices(lang):
            raise TTSError(f"voice {voice!r} is not a Kokoro voice for language {lang!r}")
        if not math.isfinite(speed) or not 0.5 <= speed <= 2.0:
            raise TTSError(f"speed {speed!r} must be finite and within 0.5..2.0")

    def synthesize(self, text: str, voice: str, lang: Lang, speed: float = 1.0) -> np.ndarray:
        return self.synthesize_batch([text], voice, lang, speed)[0]

    def synthesize_batch(
        self, texts: list[str], voice: str, lang: Lang, speed: float = 1.0
    ) -> list[np.ndarray]:
        for t in texts:
            check_text(t)
        self._check(voice, lang, speed)
        if not texts:
            return []
        self.load()
        pieces: list[tuple[int, str]] = []  # (text index, phonemes), in reading order
        for i, t in enumerate(texts):
            try:
                pss = self._phonemes(t, lang)
            except Exception as e:
                raise TTSError(f"Kokoro failed on {t[:60]!r}: {e}") from e
            if not pss:
                raise TTSError(f"Kokoro produced no audio for {t[:60]!r}")
            pieces.extend((i, ps) for ps in pss)
        pack = self._voice_pack(voice, lang)

        audio: list[np.ndarray | None] = [None] * len(pieces)
        for group in length_batches([len(ps) for _, ps in pieces], self.batch):
            outs = self._run_group([pieces[k] for k in group], texts, pack, speed)
            for k, a in zip(group, outs, strict=True):
                audio[k] = a

        result: list[np.ndarray] = []
        for i, t in enumerate(texts):
            chunks = [a for (ti, _), a in zip(pieces, audio, strict=True) if ti == i]
            out = finalize(np.concatenate(chunks), self.sample_rate)  # type: ignore[arg-type]
            if out.size == 0:
                raise TTSError(f"Kokoro produced only silence for {t[:60]!r}")
            result.append(out)
        return result

    def _run_group(
        self, group: list[tuple[int, str]], texts: list[str], pack: Any, speed: float
    ) -> list[np.ndarray]:
        """Audio for each piece of one length-sorted batch; a batch failure never fails the book.

        Out of memory: the batch is split in half and each half retried (down to single pieces).
        Any other error: the batch is redone one piece at a time."""
        if len(group) > 1:
            failure: str | None = None
            oom = False
            try:
                outs = self._forward_many([ps for _, ps in group], pack, speed)
                if len(outs) != len(group):
                    raise RuntimeError(f"{len(outs)} clips for {len(group)} pieces")
                return outs
            except Exception as e:  # noqa: BLE001 - any batch failure falls back
                oom = _is_oom(e)
                failure = f"{type(e).__name__}: {str(e)[:200]}"
            # Freed only here: inside the except block the traceback still holds the failed
            # forward pass's frames, and with them its GPU tensors.
            self._free_cache()
            if oom:
                self._on_oom(len(group), failure)
                half = len(group) // 2
                return self._run_group(group[:half], texts, pack, speed) + self._run_group(
                    group[half:], texts, pack, speed
                )
            self.batch_fallbacks += 1
            n = self.batch_fallbacks
            log.log(
                logging.WARNING if n == 1 or n % 20 == 0 else logging.DEBUG,
                "Kokoro batch of %d failed (%s); synthesizing it one piece at a time"
                " (%d such batches so far)",
                len(group), failure, n,
            )  # fmt: skip
        outs = []
        for ti, ps in group:
            try:
                outs.append(self._forward_one(ps, pack, speed))
            except Exception as e:
                raise TTSError(f"Kokoro failed on {texts[ti][:60]!r}: {e}") from e
        return outs

    def _on_oom(self, size: int, failure: str | None) -> None:
        """Count an out-of-memory batch; from the second one on, cap the batch at the larger half
        of the failing size for the rest of this engine's life (logged once)."""
        self.batch_ooms += 1
        log.debug("Kokoro batch of %d ran out of memory (%s); splitting it", size, failure)
        new = max(1, (size + 1) // 2)
        if self.batch_ooms >= 2 and new < self.batch:
            if not self._batch_lowered:
                log.warning(
                    "Kokoro keeps running out of memory (%s); batch lowered from %d to %d"
                    " for this session",
                    failure, self.batch, new,
                )  # fmt: skip
                self._batch_lowered = True
            self.batch = new


def _is_oom(e: BaseException) -> bool:
    try:
        import torch

        if isinstance(e, torch.OutOfMemoryError):
            return True
    except (ImportError, AttributeError):  # pragma: no cover
        pass
    # ROCm/HIP may raise a plain RuntimeError ("HIP out of memory", "hipErrorOutOfMemory").
    text = str(e).lower()
    return isinstance(e, RuntimeError) and ("out of memory" in text or "outofmemory" in text)
