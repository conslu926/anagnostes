"""Speed-ups for Kokoro-82M on ROCm for Windows: an exact depthwise up-sampler and a batched forward.

Both patch one loaded `kokoro.KModel` instance in place; nothing here touches the library's classes.

1. `patch_depthwise_upsample` ("Fix A"). With MIOpen disabled (gpu.py), PyTorch runs a grouped
   ConvTranspose1d as one tiny call per channel, ~2,100 calls per sentence. Kokoro's three
   depthwise up-samplers (kernel 3, stride 2, padding 1, output_padding 1) are replaced by the
   same arithmetic written as two element-wise products, which is exact and ~2x faster end to end.

2. `forward_batch` runs several token sequences through one forward pass. Kokoro was written for
   batch size 1, so every place where the padding of a shorter item could leak into its own
   output is masked so that each item sees exactly what it would see alone:
   - the duration/text side uses attention masks and packed LSTMs;
   - each item's frames come from its own predicted durations;
   - in the F0/N predictor and the decoder, every instance norm uses only the item's valid
     frames, and every convolution reads zeros past the item's end (as zero padding does when
     the item runs alone). Without that, noise from padded unvoiced frames leaked ~50 ms into
     the end of shorter items and made trim_silence keep up to 0.6 s of trailing silence;
   - the STFT and inverse STFT run per item on the item's own length (their reflect padding
     and overlap-add would otherwise see the padding).
   At every resolution the decoder works on, an item with F frames out of a batch maximum of
   Fmax has ceil(F * L / Fmax) valid positions out of L (2F, 20F, 120F + 1, 600F samples...).
"""

from __future__ import annotations

import threading
import types
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from typing import Any

import numpy as np
import torch
import torch.nn.functional as F
from torch import nn

HOP = 600  # output samples per predicted duration frame at 24 kHz
_PATCHED = "_anagnostes_batching"


# ---- Fix A -------------------------------------------------------------------------------------
def _depthwise_upsample(self: nn.ConvTranspose1d, x: torch.Tensor) -> torch.Tensor:
    """ConvTranspose1d(C, C, k=3, stride=2, padding=1, output_padding=1, groups=C), output 2L.

    y[2t] = x[t] * w1 and y[2t+1] = x[t] * w2 + x[t+1] * w0 (x[L] = 0).
    """
    w = self.weight[:, 0, :]  # (C, 3); a weight_norm pre-hook has already recomputed it
    w0, w1, w2 = (w[:, k].view(1, -1, 1) for k in range(3))
    even = x * w1
    odd = x * w2 + F.pad(x[:, :, 1:], (0, 1)) * w0
    y = torch.stack((even, odd), dim=-1).flatten(-2)
    if self.bias is not None:
        y = y + self.bias.view(1, -1, 1)
    return y


def is_depthwise_upsample(m: nn.Module) -> bool:
    return (
        isinstance(m, nn.ConvTranspose1d)
        and m.groups > 1
        and m.groups == m.in_channels == m.out_channels
        and m.kernel_size == (3,)
        and m.stride == (2,)
        and m.padding == (1,)
        and m.output_padding == (1,)
        and m.dilation == (1,)
        and m.padding_mode == "zeros"
    )


def patch_depthwise_upsample(model: nn.Module) -> int:
    """Replace the forward of every matching depthwise ConvTranspose1d. Returns how many."""
    n = 0
    for m in model.modules():
        if is_depthwise_upsample(m) and not getattr(m, "_anagnostes_fix_a", False):
            m.forward = types.MethodType(_depthwise_upsample, m)
            m._anagnostes_fix_a = True
            n += 1
    return n


# ---- padding masks -----------------------------------------------------------------------------
def valid_lengths(frames: torch.Tensor, fmax: int, length: int) -> torch.Tensor:
    """Valid positions per item at a resolution of `length` positions for `fmax` frames."""
    return (frames.long() * length + fmax - 1) // fmax


def length_mask(valid: torch.Tensor, length: int) -> torch.Tensor:
    """(B, 1, length) float mask, 1 on each item's first valid[b] positions."""
    pos = torch.arange(length, device=valid.device)
    return (pos[None, :] < valid[:, None]).unsqueeze(1).float()


def masked_instance_norm(
    x: torch.Tensor, mask: torch.Tensor, valid: torch.Tensor, norm: nn.InstanceNorm1d
) -> torch.Tensor:
    """InstanceNorm1d over each item's valid positions only; zero past them."""
    n = valid.clamp(min=1).to(x.dtype).view(-1, 1, 1)
    mean = (x * mask).sum(-1, keepdim=True) / n
    var = (((x - mean) * mask) ** 2).sum(-1, keepdim=True) / n  # biased, like InstanceNorm
    y = (x - mean) * torch.rsqrt(var + norm.eps)
    if norm.affine:
        y = y * norm.weight.view(1, -1, 1) + norm.bias.view(1, -1, 1)
    return y * mask


class PaddingState:
    """Per-forward padding state shared by the patched modules of one model.

    The patched modules are shared by every caller of the model and read this state, so two
    batched forwards on one model must not overlap: the second would overwrite the first one's
    frame counts and mask the first batch with the wrong lengths. `use` therefore holds `lock`
    for the whole batched forward. The state is also only active for the thread that set it, so
    a plain single-item forward on another thread meanwhile runs unmasked, as it should.
    """

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.frames: torch.Tensor | None = None
        self.fmax = 0
        self._owner: int | None = None
        self._cache: dict[int, tuple[torch.Tensor, torch.Tensor]] = {}

    @property
    def active(self) -> bool:
        return self.frames is not None and self._owner == threading.get_ident()

    def at(self, length: int) -> tuple[torch.Tensor, torch.Tensor]:
        """(valid lengths, mask) at a resolution of `length` positions."""
        if length not in self._cache:
            assert self.frames is not None
            v = valid_lengths(self.frames, self.fmax, length)
            self._cache[length] = (v, length_mask(v, length))
        return self._cache[length]

    @contextmanager
    def use(self, frames: torch.Tensor, fmax: int) -> Iterator[None]:
        with self.lock:
            self.frames, self.fmax, self._cache = frames, fmax, {}
            self._owner = threading.get_ident()
            try:
                yield
            finally:
                self.frames, self.fmax, self._cache, self._owner = None, 0, {}, None


def _wrap_conv(conv: nn.Module, st: PaddingState) -> None:
    inner = conv.forward

    def forward(x: torch.Tensor) -> torch.Tensor:
        if st.active:
            x = x * st.at(x.shape[-1])[1]
        return inner(x)

    conv.forward = forward


def _wrap_adain(adain: nn.Module, st: PaddingState) -> None:
    inner = adain.forward

    def forward(x: torch.Tensor, s: torch.Tensor) -> torch.Tensor:
        if not st.active:
            return inner(x, s)
        gamma, beta = torch.chunk(adain.fc(s).unsqueeze(-1), chunks=2, dim=1)
        valid, mask = st.at(x.shape[-1])
        return ((1 + gamma) * masked_instance_norm(x, mask, valid, adain.norm) + beta) * mask

    adain.forward = forward


def per_item_stft(stft: Any, st: PaddingState) -> None:
    transform, inverse = stft.transform, stft.inverse

    def per_item_transform(x: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        if not st.active:
            return transform(x)
        valid = st.at(x.shape[-1])[0].tolist()
        outs = [transform(x[b : b + 1, :n]) for b, n in enumerate(valid)]
        width = max(o[0].shape[-1] for o in outs)
        mag = torch.cat([F.pad(m, (0, width - m.shape[-1])) for m, _ in outs])
        phase = torch.cat([F.pad(p, (0, width - p.shape[-1])) for _, p in outs])
        return mag, phase

    def per_item_inverse(mag: torch.Tensor, phase: torch.Tensor) -> torch.Tensor:
        if not st.active:
            return inverse(mag, phase)
        valid = st.at(mag.shape[-1])[0].tolist()
        outs = [
            inverse(mag[b : b + 1, :, :n], phase[b : b + 1, :, :n]) for b, n in enumerate(valid)
        ]
        width = max(o.shape[-1] for o in outs)
        return torch.cat([F.pad(o, (0, width - o.shape[-1])) for o in outs])

    stft.transform, stft.inverse = per_item_transform, per_item_inverse


def _is_adain(m: nn.Module) -> bool:
    # kokoro.istftnet.AdaIN1d, recognised by shape so this module does not import kokoro.
    norm = getattr(m, "norm", None)
    if not (isinstance(norm, nn.InstanceNorm1d) and isinstance(getattr(m, "fc", None), nn.Linear)):
        return False
    # masked_instance_norm always uses per-item statistics, so running stats would change results.
    assert not norm.track_running_stats, f"{type(m).__name__} tracks running stats"
    return True


def mask_padding(root: nn.Module, st: PaddingState) -> None:
    """Make every convolution and AdaIN under `root` padding-aware while `st` is active."""
    for m in root.modules():
        if isinstance(m, (nn.Conv1d, nn.ConvTranspose1d)):
            _wrap_conv(m, st)
        elif _is_adain(m):
            _wrap_adain(m, st)


def install_batching(model: nn.Module) -> None:
    """Make `forward_batch` possible on this KModel. Idempotent; single-item calls are unchanged
    (every patch is a pass-through outside forward_batch)."""
    if getattr(model, _PATCHED, None) is not None:
        return
    # Fix A first: it replaces `forward`, so it must sit inside the mask wrappers, not over them.
    patch_depthwise_upsample(model)
    st = PaddingState()
    p = model.predictor
    for root in (p.F0, p.N, p.F0_proj, p.N_proj, model.decoder):
        mask_padding(root, st)
    per_item_stft(model.decoder.generator.stft, st)
    setattr(model, _PATCHED, st)


# ---- batched forward ---------------------------------------------------------------------------
def pad_tokens(ids_list: Sequence[Sequence[int]]) -> tuple[torch.Tensor, torch.Tensor]:
    """(B, T) ids with Kokoro's 0 boundary token on both sides of each item, zero-padded, and the
    (B,) lengths including the two boundary tokens."""
    lengths = torch.tensor([len(i) + 2 for i in ids_list], dtype=torch.long)
    ids = torch.zeros(len(ids_list), int(lengths.max()), dtype=torch.long)
    for b, i in enumerate(ids_list):
        ids[b, 1 : 1 + len(i)] = torch.tensor(list(i), dtype=torch.long)
    return ids, lengths


def alignment(durations: torch.Tensor, dtype: torch.dtype = torch.float32) -> torch.Tensor:
    """(B, T) frames per token (0 on padding) -> (B, T, Fmax) one-hot token-to-frame alignment."""
    end = durations.cumsum(1)
    start = end - durations
    fr = torch.arange(int(end[:, -1].max()), device=durations.device)
    return ((fr[None, None] >= start[..., None]) & (fr[None, None] < end[..., None])).to(dtype)


def split_audio(audio: np.ndarray, frames: Sequence[int]) -> list[np.ndarray]:
    """(B, >= Fmax*HOP) batched waveform -> one waveform per item, HOP samples per frame."""
    return [np.array(audio[b, : int(f) * HOP], dtype=np.float32) for b, f in enumerate(frames)]


def _packed_lstm(lstm: nn.LSTM, x: torch.Tensor, lengths: torch.Tensor) -> torch.Tensor:
    packed = nn.utils.rnn.pack_padded_sequence(
        x, lengths.cpu(), batch_first=True, enforce_sorted=False
    )
    y, _ = lstm(packed)
    y, _ = nn.utils.rnn.pad_packed_sequence(y, batch_first=True, total_length=x.shape[1])
    return y


@torch.no_grad()
def forward_batch(
    model: Any, ids_list: Sequence[Sequence[int]], refs: torch.Tensor, speed: float = 1.0
) -> tuple[list[np.ndarray], list[np.ndarray]]:
    """Batched `KModel.forward_with_tokens`.

    ids_list: token ids per item, without the boundary tokens. refs: (B, 256) style vectors.
    Returns each item's waveform (float32, frames * HOP samples) and its predicted durations.
    """
    st: PaddingState = getattr(model, _PATCHED)  # st.use() below holds its lock (see PaddingState)
    dev = model.device
    ids, lengths = pad_tokens(ids_list)
    ids = ids.to(dev)
    text_mask = torch.arange(ids.shape[1], device=dev)[None] >= lengths.to(dev)[:, None]

    bert_dur = model.bert(ids, attention_mask=(~text_mask).int())
    d_en = model.bert_encoder(bert_dur).transpose(-1, -2)
    s = refs[:, 128:]
    d = model.predictor.text_encoder(d_en, s, lengths, text_mask)
    x = _packed_lstm(model.predictor.lstm, d, lengths)
    duration = torch.sigmoid(model.predictor.duration_proj(x)).sum(-1) / speed
    pred = torch.round(duration).clamp(min=1).long().masked_fill(text_mask, 0)
    aln = alignment(pred, d.dtype)
    frames = pred.sum(1)
    fmax = int(frames.max())
    en = d.transpose(-1, -2) @ aln
    asr = model.text_encoder(ids, lengths, text_mask) @ aln

    with st.use(frames, fmax):
        shared = _packed_lstm(model.predictor.shared, en.transpose(-1, -2), frames)
        f0 = n = shared.transpose(-1, -2)
        for block in model.predictor.F0:
            f0 = block(f0, s)
        for block in model.predictor.N:
            n = block(n, s)
        # The projections leave their bias on padded frames; the source generator must see
        # F0 = 0 there so its phase stays flat past the item's end.
        f0_mask = st.at(f0.shape[-1])[1][:, 0]
        f0 = model.predictor.F0_proj(f0).squeeze(1) * f0_mask
        n = model.predictor.N_proj(n).squeeze(1) * f0_mask
        audio = model.decoder(asr, f0, n, refs[:, :128])

    frames_c = frames.cpu().tolist()
    pred_c = pred.cpu().numpy()
    waves = split_audio(audio.reshape(len(ids_list), -1).cpu().numpy(), frames_c)
    durs = [pred_c[b, : int(lengths[b])] for b in range(len(ids_list))]
    return waves, durs
