"""Kokoro speed-ups: exact depthwise up-sampler, padding masks, split-back, batching, fallback.

The unmarked tests run on CPU with small random layers and a fake engine (no weights). The
`gpu` test compares batched with single synthesis of ~20 real sentences."""

from __future__ import annotations

import logging
import sys
import time

import numpy as np
import pytest
import torch
from torch import nn

from anagnostes.tts import kokoro_batch as kb
from anagnostes.tts.base import TTSError
from anagnostes.tts.kokoro_engine import KokoroEngine, length_batches

SR = 24000


# ---- Fix A -------------------------------------------------------------------------------------
@pytest.mark.parametrize("bias", [True, False])
def test_depthwise_upsample_matches_conv_transpose(bias):
    torch.manual_seed(0)
    conv = nn.utils.weight_norm(
        nn.ConvTranspose1d(16, 16, 3, stride=2, groups=16, padding=1, output_padding=1, bias=bias)
    )
    x = torch.randn(3, 16, 37)
    with torch.no_grad():
        ref = conv(x)
        assert kb.patch_depthwise_upsample(conv) == 1
        assert kb.patch_depthwise_upsample(conv) == 0  # applied once
        got = conv(x)
    assert got.shape == ref.shape == (3, 16, 74)
    torch.testing.assert_close(got, ref, rtol=1e-6, atol=1e-6)


def test_depthwise_upsample_leaves_other_convs_alone():
    other = nn.Sequential(
        nn.ConvTranspose1d(8, 8, 3, stride=2, padding=1, output_padding=1),  # not depthwise
        nn.ConvTranspose1d(8, 8, 4, stride=2, groups=8, padding=1),  # other kernel
        nn.Conv1d(8, 8, 3, groups=8),
    )
    assert kb.patch_depthwise_upsample(other) == 0


# ---- masks and padding -------------------------------------------------------------------------
def test_valid_lengths_match_single_item_lengths_at_every_resolution():
    frames = torch.tensor([7, 3, 1])
    fmax = 7
    # Lengths an item of F frames has alone at Kokoro's decoder resolutions.
    for alone in (lambda f: f, lambda f: 2 * f, lambda f: 20 * f, lambda f: 120 * f + 1,
                  lambda f: 600 * f):  # fmt: skip
        got = kb.valid_lengths(frames, fmax, alone(fmax)).tolist()
        assert got == [alone(f) for f in frames.tolist()]


def test_length_mask():
    m = kb.length_mask(torch.tensor([3, 1]), 4)
    assert m.shape == (2, 1, 4)
    assert m[:, 0].tolist() == [[1, 1, 1, 0], [1, 0, 0, 0]]


def test_masked_instance_norm_equals_instance_norm_on_valid_part():
    torch.manual_seed(1)
    norm = nn.InstanceNorm1d(5, affine=True)
    nn.init.normal_(norm.weight)
    nn.init.normal_(norm.bias)
    x = torch.randn(2, 5, 12)
    x[1, :, 7:] = 1e3  # garbage padding must not leak into the statistics
    valid = torch.tensor([12, 7])
    y = kb.masked_instance_norm(x, kb.length_mask(valid, 12), valid, norm)
    torch.testing.assert_close(y[0:1], norm(x[0:1]), rtol=1e-5, atol=1e-5)
    torch.testing.assert_close(y[1:2, :, :7], norm(x[1:2, :, :7]), rtol=1e-5, atol=1e-5)
    assert torch.all(y[1, :, 7:] == 0)


class _AdaIN(nn.Module):
    """Same shape as kokoro.istftnet.AdaIN1d."""

    def __init__(self, style_dim: int, ch: int) -> None:
        super().__init__()
        self.norm = nn.InstanceNorm1d(ch, affine=True)
        self.fc = nn.Linear(style_dim, ch * 2)

    def forward(self, x, s):
        gamma, beta = torch.chunk(self.fc(s).unsqueeze(-1), 2, dim=1)
        return (1 + gamma) * self.norm(x) + beta


class _UpBlock(nn.Module):
    """A small AdainResBlk1d-like residual block with Kokoro's depthwise 2x up-sampler."""

    def __init__(self, ch: int = 6, style_dim: int = 4) -> None:
        super().__init__()
        self.norm1, self.norm2 = _AdaIN(style_dim, ch), _AdaIN(style_dim, ch)
        self.pool = nn.utils.weight_norm(
            nn.ConvTranspose1d(ch, ch, 3, stride=2, groups=ch, padding=1, output_padding=1)
        )
        self.conv1 = nn.Conv1d(ch, ch, 5, padding=2)
        self.conv2 = nn.Conv1d(ch, ch, 3, padding=1)

    def forward(self, x, s):
        r = self.conv1(
            nn.functional.leaky_relu(self.pool(nn.functional.leaky_relu(self.norm1(x, s))))
        )
        r = self.conv2(nn.functional.leaky_relu(self.norm2(r, s)))
        return r + nn.functional.interpolate(x, scale_factor=2, mode="nearest")


def test_masked_batch_matches_each_item_alone():
    torch.manual_seed(2)
    block = _UpBlock().eval()
    kb.patch_depthwise_upsample(block)
    st = kb.PaddingState()
    kb.mask_padding(block, st)
    frames = [9, 4, 6]
    s = torch.randn(3, 4)
    items = [torch.randn(1, 6, f) for f in frames]
    batch = torch.zeros(3, 6, 9)
    for b, it in enumerate(items):
        batch[b, :, : frames[b]] = it[0]
        batch[b, :, frames[b] :] = 5.0  # padding garbage
    with torch.no_grad():
        alone = [block(it, s[b : b + 1]) for b, it in enumerate(items)]
        with st.use(torch.tensor(frames), 9):
            y = block(batch, s)
            y = block(y, s)  # second resolution (2x)
        alone = [block(a, s[b : b + 1]) for b, a in enumerate(alone)]
    for b, f in enumerate(frames):
        torch.testing.assert_close(y[b : b + 1, :, : 4 * f], alone[b], rtol=1e-5, atol=1e-5)
    assert not st.active


def test_masks_are_pass_through_outside_a_batch():
    torch.manual_seed(3)
    block = _UpBlock().eval()
    x, s = torch.randn(2, 6, 5), torch.randn(2, 4)
    with torch.no_grad():
        ref = block(x, s)
        kb.mask_padding(block, kb.PaddingState())
        torch.testing.assert_close(block(x, s), ref)


class _Stft:
    """Kokoro's TorchSTFT (center=True, so the right edge is reflect-padded)."""

    def __init__(self) -> None:
        self.window = torch.hann_window(20)

    def transform(self, x):
        z = torch.stft(x, 20, 5, 20, window=self.window, return_complex=True)
        return z.abs(), z.angle()

    def inverse(self, mag, phase):
        return torch.istft(mag * torch.exp(phase * 1j), 20, 5, 20, window=self.window).unsqueeze(-2)


def test_per_item_stft_matches_each_item_alone():
    torch.manual_seed(4)
    stft, st = _Stft(), kb.PaddingState()
    ref = _Stft()
    kb.per_item_stft(stft, st)
    frames = [3, 2]
    x = torch.randn(2, 600 * 3)
    x[1, 1200:] = 0.5  # padding garbage
    with st.use(torch.tensor(frames), 3):
        mag, phase = stft.transform(x)
        out = stft.inverse(mag, phase)
    assert mag.shape[-1] == 120 * 3 + 1 and out.shape == (2, 1, 1800)
    m1, p1 = ref.transform(x[1:2, :1200])
    torch.testing.assert_close(mag[1:2, :, : m1.shape[-1]], m1)
    assert torch.all(mag[1, :, m1.shape[-1] :] == 0)
    torch.testing.assert_close(out[1:2, :, :1200], ref.inverse(m1, p1))


_TINY_KOKORO = {
    # Kokoro-82M's config, shrunk where the graph allows: the decoder hardcodes hidden_dim=512 and
    # the up-sampling rates/STFT give HOP = 600; BERT, depth and resblocks are minimal.
    "istftnet": {
        "upsample_kernel_sizes": [20, 12],
        "upsample_rates": [10, 6],
        "gen_istft_hop_size": 5,
        "gen_istft_n_fft": 20,
        "resblock_dilation_sizes": [[1, 3, 5]],
        "resblock_kernel_sizes": [3],
        "upsample_initial_channel": 512,
    },
    "dim_in": 64,
    "dropout": 0.2,
    "hidden_dim": 512,
    "max_conv_dim": 512,
    "max_dur": 50,
    "multispeaker": True,
    "n_layer": 1,
    "n_mels": 80,
    "n_token": 178,
    "style_dim": 128,
    "text_encoder_kernel_size": 5,
    "plbert": {
        "hidden_size": 32,
        "num_attention_heads": 2,
        "intermediate_size": 64,
        "max_position_embeddings": 512,
        "num_hidden_layers": 1,
        "dropout": 0.1,
    },
    "vocab": {chr(65 + i): i + 1 for i in range(40)},
}


@pytest.mark.slow  # ~10 s: importing kokoro (~5 s) and a float64 decoder on CPU
def test_forward_batch_matches_single_on_kokoro_graph(tmp_path, monkeypatch):
    """Real KModel graph (random weights, nothing downloaded): install_batching + forward_batch
    give each item of a padded batch the durations and waveform of its own single run."""
    from kokoro.model import KModel

    # No noise in the source generator, so both paths are deterministic. float64 because the
    # harmonic source's phase amplifies float32 rounding (~1e-7) into ~1e-3 output differences.
    monkeypatch.setattr(torch, "randn_like", lambda x, *a, **k: torch.zeros_like(x))
    monkeypatch.setattr(
        torch, "rand", lambda *size, **k: torch.zeros(*size, device=k.get("device"))
    )
    default_dtype = torch.get_default_dtype()
    torch.set_default_dtype(torch.float64)
    try:
        weights = tmp_path / "empty.pth"
        torch.save({}, weights)
        torch.manual_seed(0)
        model = KModel(repo_id="hexgrad/Kokoro-82M", config=_TINY_KOKORO, model=str(weights))
        model = model.eval()
        stft = model.decoder.generator.stft
        stft.window = stft.window.double()
        kb.install_batching(model)

        g = torch.Generator().manual_seed(1)
        ids = [torch.randint(1, 41, (n,), generator=g).tolist() for n in (11, 4, 7)]
        refs = torch.randn(3, 256, generator=g)
        speed = 20.0  # ~1-2 frames per token keeps the CPU decoder quick
        waves, durs = kb.forward_batch(model, ids, refs, speed)
        frames = [int(d.sum()) for d in durs]
        assert len(set(frames)) == 3  # really padded against each other
        for b, item in enumerate(ids):
            with torch.no_grad():
                audio, dur = model.forward_with_tokens(
                    torch.LongTensor([[0, *item, 0]]), refs[b : b + 1], speed
                )
            alone = audio.reshape(-1).numpy()
            np.testing.assert_array_equal(dur.reshape(-1).numpy(), durs[b])
            assert waves[b].size == alone.size == frames[b] * kb.HOP
            scale = np.abs(alone).max()
            # The tail is where padding used to leak in (the 0.6 s outlier).
            tail = slice(-2 * kb.HOP, None)
            assert np.abs(waves[b][tail] - alone[tail]).max() <= 1e-6 * scale
            assert np.abs(waves[b] - alone).max() <= 1e-6 * scale
    finally:
        torch.set_default_dtype(default_dtype)


def test_pad_tokens_alignment_and_split():
    ids, lengths = kb.pad_tokens([[5, 6, 7], [8]])
    assert ids.tolist() == [[0, 5, 6, 7, 0], [0, 8, 0, 0, 0]]
    assert lengths.tolist() == [5, 3]
    dur = torch.tensor([[1, 2, 1, 3, 1], [2, 1, 1, 0, 0]])
    aln = kb.alignment(dur)
    assert aln.shape == (2, 5, 8)
    for b in range(2):
        tokens = torch.repeat_interleave(torch.arange(5), dur[b])
        expect = torch.zeros(5, 8)
        expect[tokens, torch.arange(tokens.numel())] = 1
        torch.testing.assert_close(aln[b], expect)
    audio = np.arange(2 * 8 * kb.HOP, dtype=np.float32).reshape(2, -1)
    a, b = kb.split_audio(audio, [8, 4])
    assert a.size == 8 * kb.HOP and b.size == 4 * kb.HOP
    assert b[0] == audio[1, 0] and b[-1] == audio[1, 4 * kb.HOP - 1]


def test_length_batches_sorted_and_complete():
    lengths = [50, 3, 20, 3, 400, 7, 90, 12, 60, 8]
    batches = length_batches(lengths, 4)
    assert sorted(i for b in batches for i in b) == list(range(10))
    assert all(len(b) <= 4 for b in batches)
    flat = [lengths[i] for b in batches for i in b]
    assert flat == sorted(lengths)
    assert length_batches(lengths, 1) == [[i] for i in sorted(range(10), key=lambda i: lengths[i])]
    assert length_batches([], 8) == []


# ---- engine orchestration with a fake model ----------------------------------------------------
class FakeKokoro(KokoroEngine):
    """Pieces are '|'-separated; a piece's audio is len(piece) * 0.1 s of a level unique to it."""

    def __init__(self, batch=8, fail_batches=None, oom_above=None):
        super().__init__(batch=batch)
        self.fail_batches = fail_batches  # exception class every batched call raises
        self.oom_above = oom_above  # batches larger than this run out of memory
        self.many_calls: list[list[str]] = []
        self.one_calls: list[str] = []
        self.cache_frees_in_except = 0

    def _free_cache(self):
        self.cache_frees_in_except += sys.exc_info()[0] is not None

    def load(self):
        self._model = object()

    def _phonemes(self, text, lang):
        return [p for p in text.split("|") if p.strip()]

    def _voice_pack(self, voice, lang):
        return None

    @staticmethod
    def _clip(ps):
        level = 0.01 + (sum(map(ord, ps)) % 97) / 200
        return np.full(round(len(ps) * 0.1 * SR), level, np.float32)

    def _forward_one(self, ps, pack, speed):
        if ps.startswith("bad"):
            raise RuntimeError("kernel exploded")
        self.one_calls.append(ps)
        return self._clip(ps)

    def _forward_many(self, pss, pack, speed):
        self.many_calls.append(list(pss))
        if self.oom_above is not None and len(pss) > self.oom_above:
            raise torch.OutOfMemoryError("HIP out of memory")
        if self.fail_batches:
            raise self.fail_batches("batched kernel broke")
        return [self._clip(ps) for ps in pss]


TEXTS = [
    "a long first sentence",
    "hi",
    "mid size|second piece",
    "x" * 9,
    "yo",
    "longest of them all!",
]


def _expected(text):
    return np.concatenate([FakeKokoro._clip(p) for p in text.split("|")])


def test_batch_output_in_input_order_with_pieces_joined():
    e = FakeKokoro(batch=3)
    out = e.synthesize_batch(TEXTS, "bm_lewis", "en")
    assert len(out) == len(TEXTS)
    for t, a in zip(TEXTS, out, strict=True):
        np.testing.assert_array_equal(a, _expected(t))
    assert all(len(c) <= 3 for c in e.many_calls)
    lens = [len(p) for c in e.many_calls for p in c]
    assert lens == sorted(lens)  # length-sorted batches
    # 7 pieces in batches of 3: the longest is left over and runs alone
    assert e.one_calls == ["a long first sentence"] and e.batch_fallbacks == 0


def test_batch_size_one_never_batches():
    e = FakeKokoro(batch=1)
    out = e.synthesize_batch(TEXTS, "bm_lewis", "en")
    assert e.many_calls == [] and len(e.one_calls) == 7
    for t, a in zip(TEXTS, out, strict=True):
        np.testing.assert_array_equal(a, _expected(t))
    np.testing.assert_array_equal(e.synthesize("solo", "bm_lewis", "en"), _expected("solo"))


def test_oom_splits_batch_in_half_and_lowers_batch_once(caplog):
    e = FakeKokoro(batch=4, oom_above=2)
    with caplog.at_level(logging.DEBUG, logger="anagnostes.tts.kokoro_engine"):
        out = e.synthesize_batch(TEXTS, "bm_lewis", "en")  # 7 pieces: batches of 4 and 3
    for t, a in zip(TEXTS, out, strict=True):
        np.testing.assert_array_equal(a, _expected(t))
    assert [len(c) for c in e.many_calls] == [4, 2, 2, 3, 2]  # the 3 splits into 1 + 2
    assert e.one_calls == ["second piece"]  # shortest of the longest three
    assert e.batch_ooms == 2 and e.batch_fallbacks == 0
    assert e.batch == 2  # the second OOM lowered it for the rest of the session
    assert e.cache_frees_in_except == 0
    e.synthesize_batch(TEXTS, "bm_lewis", "en")
    assert e.batch_ooms == 2
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1 and "lowered from 4 to 2" in warnings[0]


def test_oom_detection():
    from anagnostes.tts.kokoro_engine import _is_oom

    assert _is_oom(torch.OutOfMemoryError("CUDA out of memory"))
    assert _is_oom(RuntimeError("HIP error: hipErrorOutOfMemory"))
    assert _is_oom(RuntimeError("HIP out of memory. Tried to allocate 2.00 GiB"))
    assert not _is_oom(RuntimeError("HIP error: invalid argument"))
    assert not _is_oom(ValueError("out of memory"))


def test_other_batch_failure_falls_back_to_singles_rate_limited(caplog):
    e = FakeKokoro(batch=2, fail_batches=ValueError)
    texts = [f"text number {i:02d}" for i in range(42)]  # 21 failing batches
    with caplog.at_level(logging.DEBUG, logger="anagnostes.tts.kokoro_engine"):
        out = e.synthesize_batch(texts, "bm_lewis", "en")
    for t, a in zip(texts, out, strict=True):
        np.testing.assert_array_equal(a, _expected(t))
    assert e.batch_fallbacks == 21 and e.batch_ooms == 0 and e.batch == 2
    assert sorted(e.one_calls) == texts
    assert e.cache_frees_in_except == 0
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 2  # the 1st and the 20th
    assert all("ValueError" in w and "one piece at a time" in w for w in warnings)


def test_wrong_clip_count_also_falls_back():
    e = FakeKokoro(batch=4)
    e._forward_many = lambda pss, pack, speed: [FakeKokoro._clip(pss[0])]
    out = e.synthesize_batch(TEXTS[:3], "bm_lewis", "en")
    for t, a in zip(TEXTS[:3], out, strict=True):
        np.testing.assert_array_equal(a, _expected(t))
    assert e.batch_fallbacks == 1


def test_single_failure_names_the_text():
    e = FakeKokoro(batch=4, oom_above=1)
    with pytest.raises(TTSError, match="bad apple"):
        e.synthesize_batch(["fine text", "bad apple"], "bm_lewis", "en")


def test_engine_validation_before_loading():
    e = FakeKokoro()
    with pytest.raises(ValueError):
        e.synthesize_batch(["ok", " "], "bm_lewis", "en")
    with pytest.raises(TTSError, match="voice"):
        e.synthesize_batch(["ok"], "ff_siwis", "en")
    with pytest.raises(TTSError, match="no audio"):
        e.synthesize_batch(["ok", "|"], "bm_lewis", "en")
    assert e.synthesize_batch([], "bm_lewis", "en") == []
    assert KokoroEngine(batch=0).batch == 1


# ---- GPU: batched vs single on real sentences --------------------------------------------------
GPU_SENTENCES = [
    "It was a bright cold day in April, and the clocks were striking thirteen.",
    "Nothing moved.",
    "She closed the book and listened to the rain against the window.",
    "Heliopolis is the second-wealthiest city of Mercury, rich with architecture,",
    "famous for its chariot races, and the gateway to the coastal mines,",
    "but it is strategically insignificant for my aims.",
    "To the north is where I will break the enemy.",
    "I lament the waste of firepower.",
    "Yes.",
    "The guns are only there to satisfy the demands of the city's inhabitants.",
    "Far below, the sea turned silver, then grey, then black.",
    "Why would anyone build a tower so tall, so far from everything?",
    "He laughed.",
    "We marched for three days without rest, and on the fourth we saw the walls.",
    "The letter arrived on a Tuesday; it was unsigned.",
    "Every soldier knows the sound of a shell that will land close.",
    "Count them again, slowly, and tell me the number.",
    "In the morning, the fog lifted, and the harbour lay open before us.",
    "Silence.",
    "There are worse things than defeat, she said, and losing your nerve is one of them.",
]


def _envelope(a: np.ndarray) -> np.ndarray:
    n = a.size // 480 * 480
    return np.sqrt((a[:n].reshape(-1, 480) ** 2).mean(1))


@pytest.mark.gpu
def test_gpu_batched_matches_single(capfd, monkeypatch):
    e = KokoroEngine(batch=8)
    try:
        e.synthesize_batch(["Warm up, please.", "Again."], "bm_lewis", "en")
        pack = e._voice_pack("bm_lewis", "en")
        pss = [p for t in GPU_SENTENCES for p in e._phonemes(t, "en")]

        # Model level: same predicted durations (so identical lengths) and the same sound.
        raw_single = [e._forward_one(p, pack, 1.0) for p in pss]
        raw_batched: list[np.ndarray] = [np.zeros(0)] * len(pss)
        for group in length_batches([len(p) for p in pss], 8):
            for k, a in zip(group, e._forward_many([pss[k] for k in group], pack, 1.0)):
                raw_batched[k] = a
        assert [a.size for a in raw_batched] == [a.size for a in raw_single]
        cors = [
            np.corrcoef(_envelope(a), _envelope(b))[0, 1] for a, b in zip(raw_single, raw_batched)
        ]

        # Engine level (edge silence trimmed). Kokoro's unvoiced source noise is random, and with
        # it even two single runs trim some sentences up to ~20 ms differently, so the timing
        # comparison silences that noise source in both paths (it is then deterministic).
        # A few sentences end in a tail that sits right at trim_silence's -50 dB threshold:
        # there, scaling F0 by (1 + 1e-7) in the *single* path already moves the trim by one
        # 15.7 ms step, so float rounding alone can do it. Hence: 95% within 10 ms, all within
        # one duration frame (25 ms); the untrimmed lengths above are identical.
        monkeypatch.setattr(torch, "randn_like", lambda x, *a, **k: torch.zeros_like(x))
        monkeypatch.setattr(
            torch, "rand", lambda *size, **k: torch.zeros(*size, device=k.get("device"))
        )
        e.batch = 1
        t0 = time.perf_counter()
        ref = e.synthesize_batch(GPU_SENTENCES, "bm_lewis", "en")
        t1 = time.perf_counter()
        e.batch = 8
        got = e.synthesize_batch(GPU_SENTENCES, "bm_lewis", "en")
        t2 = time.perf_counter()
        monkeypatch.undo()
        assert e.batch_fallbacks == 0
        diffs = [abs(r.size - g.size) / SR for r, g in zip(ref, got, strict=True)]
        secs = sum(a.size for a in ref) / SR
        with capfd.disabled():
            print(
                f"\nKOKORO {len(ref)} sentences, {secs:.1f}s audio: single {secs / (t1 - t0):.1f}x"
                f" RT, batched {secs / (t2 - t1):.1f}x RT; max length diff"
                f" {1000 * max(diffs):.1f} ms ({sum(d > 0.010 for d in diffs)} over 10 ms), min envelope corr {min(cors):.4f}"
            )
        assert sum(d <= 0.010 for d in diffs) >= 0.95 * len(diffs)
        assert max(diffs) <= 0.025
        assert min(cors) >= 0.99
    finally:
        e.unload()
