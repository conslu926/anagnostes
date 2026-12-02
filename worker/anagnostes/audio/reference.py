"""Reference voice clip import: decode, QC, best-window cut, normalise, transcribe.

`prepare_reference` turns a human-supplied clip (voices/reference/) into a cloning reference
(voices/prepared/<name>.wav + .qc.json + .txt). All QC checks are heuristics: they say what is
*probably* wrong and what to do about it, they never prove it.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import shutil
import subprocess
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Literal

import librosa
import numpy as np
import soundfile as sf
from scipy.ndimage import median_filter

log = logging.getLogger(__name__)

# ---- thresholds (all QC is heuristic; tune against real clips) --------------------------------
HOP_S = 0.010  # analysis hop for energy frames
FRAME_S = 0.025  # analysis frame length
MIN_SEG_S = 0.12  # speech bursts shorter than this are treated as clicks, not speech
BRIDGE_S = 0.25  # pauses shorter than this stay inside speech (hangover; covers stops/breaths)
CLIP_LEVEL = 0.99  # |sample| at or above this counts as clipped
CLIP_RUN = 3  # consecutive clipped samples that make a "run" (a flat-topped peak)
CLIP_WARN_FRAC = 0.0005  # fraction of clipped samples that warns
CLIP_FAIL_FRAC = 0.01  # ... and fails
SNR_WARN_DB = 25.0  # speech-to-pause energy ratio below this warns
SNR_FAIL_DB = 12.0  # ... below this fails (cloning copies the noise)
TONAL_PROMINENCE_DB = 7.0  # Welch-averaged peak above local floor in pauses: noise ~4, music ~10+
TONAL_BAND_HZ = (40.0, 4000.0)  # judge tones only here (hum to upper speech band)
TONAL_GLOBAL_OFFSET_DB = 2.0  # one average over all pauses is smoother (noise ~1-2), so lift it
TONAL_MAX_REL_DB = -40.0  # only judge pauses louder than speech by at least this (dB re speech)
ECHO_TAIL_RATIO = 0.45  # fraction of level still left 0.2 s after a speech end -> reverberant
ECHO_MIN_OFFSETS = 4  # need at least this many clean speech ends to judge
PITCH_GAP_SEMITONES = 4.5  # gap between two groups of segment pitches suggesting two voices
PITCH_MIN_SEGMENTS = 6  # need this many voiced segments to judge speakers
BANDWIDTH_WARN_HZ = 6500.0  # top frequency with real energy (measured at 16 kHz, so max ~7.7k)
ANALYSIS_SR = 16000  # QC and window search run at this rate; output is re-read at target_sr
MAX_ANALYSIS_S = 1200.0  # only the first 20 minutes of a source are analysed
SILENCE_DB = -65.0  # if even the loudest frames are below this, there is no speech at all
PYIN_SLICE_S = 10.0  # pyin runs on slices this long (it is slow on long input)
PYIN_BUDGET_S = 90.0  # ... and on at most this much audio in total, spread over the source
FFMPEG_TIMEOUT_S = 600  # decoding a 20 minute analysis copy, generous
MEDIA_EXTS = {".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".mp4", ".mov",
              ".mkv", ".webm"}  # fmt: skip
MIN_USABLE_SPEECH_S = 10.0  # fail below
WARN_SPEECH_S = 30.0  # warn below (little room to choose the cleanest stretch)
WINDOW_MIN_S = 10.0
WINDOW_MAX_S = 30.0
WINDOW_PREF_LO_S = 20.0  # preferred length range
WINDOW_PREF_HI_S = 25.0
EDGE_PAD_S = 0.2  # silence left before/after the speech in the cut
DENOISE_AUTO = -1.0  # sentinel strength: denoise only when the chosen window is noisy
DENOISE_AUTO_BELOW_DB = 35.0  # ... i.e. speech less than this far above the background
DENOISE_AUTO_STRENGTH = 0.9  # chosen by ear on the outdoor Caine clip (0.75 left audible hiss)
DENOISE_DEFAULT = DENOISE_AUTO  # see _denoise
DENOISE_CONTEXT_S = 60.0  # learn the noise from pauses up to this far either side of the window
DENOISE_MIN_PROFILE_S = 2.0  # need at least this much pause audio to model the noise
TARGET_LUFS = -20.0
PEAK_LIMIT_DB = -1.0
WHISPER_MODEL = "openai/whisper-large-v3-turbo"
WHISPER_MIN_FREE_GB = 3.0
DEFAULT_FFMPEG = (
    r"C:\Users\const\AppData\Local\Microsoft\WinGet\Packages"
    r"\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-9.1-full_build\bin\ffmpeg.exe"
)


@dataclass
class QcFinding:
    code: str
    severity: Literal["info", "warn", "fail"]
    message: str


@dataclass
class ReferenceReport:
    name: str
    source: Path
    wav: Path | None
    transcript: Path | None
    source_seconds: float
    chosen_start: float
    chosen_seconds: float
    language: str | None
    findings: list[QcFinding] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not any(f.severity == "fail" for f in self.findings)

    def to_json(self) -> dict:
        d = asdict(self)
        d["source"] = str(self.source)
        d["wav"] = str(self.wav) if self.wav else None
        d["transcript"] = str(self.transcript) if self.transcript else None
        d["ok"] = self.ok
        return d


# ---- decoding ---------------------------------------------------------------------------------
def _ffmpeg() -> str:
    found = shutil.which("ffmpeg")
    if found:
        return found
    if Path(DEFAULT_FFMPEG).exists():
        return DEFAULT_FFMPEG
    raise RuntimeError("ffmpeg not found on PATH")


def decode_audio(
    src: Path, sr: int, start: float | None = None, seconds: float | None = None
) -> np.ndarray:
    """Decode any audio/video file to mono float32 at `sr` via ffmpeg (optionally one slice)."""
    cmd = [_ffmpeg(), "-v", "error", "-nostdin"]
    if start:
        cmd += ["-ss", f"{start:.3f}"]
    cmd += ["-i", str(src)]
    if seconds is not None:
        cmd += ["-t", f"{seconds:.3f}"]
    cmd += ["-vn", "-ac", "1", "-ar", str(sr), "-f", "f32le", "-"]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=FFMPEG_TIMEOUT_S, check=False)
    except subprocess.TimeoutExpired as e:
        raise RuntimeError("ffmpeg timed out") from e
    if proc.returncode != 0 or not proc.stdout:
        err = proc.stderr.decode("utf-8", "replace").strip().splitlines()
        raise RuntimeError(err[-1] if err else "ffmpeg produced no audio")
    return np.frombuffer(proc.stdout, dtype="<f4").astype(np.float32)


def sanitize_name(stem: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "_", stem) or "voice"


# ---- analysis ---------------------------------------------------------------------------------
def _runs(mask: np.ndarray) -> list[tuple[int, int]]:
    """[start, end) index pairs of True runs."""
    if not mask.size:
        return []
    d = np.diff(np.concatenate(([0], mask.astype(np.int8), [0])))
    return list(zip(np.flatnonzero(d == 1), np.flatnonzero(d == -1), strict=True))


@dataclass
class _Analysis:
    sr: int
    hop: int
    db: np.ndarray  # per-frame level, dBFS
    speech: np.ndarray  # bool per frame
    floor_db: float


def _analyse(y: np.ndarray, sr: int) -> _Analysis:
    hop = int(sr * HOP_S)
    rms = librosa.feature.rms(y=y, frame_length=int(sr * FRAME_S), hop_length=hop)[0]
    db = 20 * np.log10(rms + 1e-9)
    hi = float(np.percentile(db, 95))
    if hi < SILENCE_DB:  # silence or near-silence: nothing to call speech
        return _Analysis(sr, hop, db, np.zeros(len(db), dtype=bool), float(db.min()))
    # Floor is clamped so digital silence (-180 dB) does not push the threshold to nonsense.
    floor = max(float(np.percentile(db, 10)), hi - 60.0)
    thr = min(floor + max(6.0, 0.4 * (hi - floor)), hi - 6.0)
    sp = db > thr
    # Hangover: bridge short pauses, then drop tiny bursts.
    for lo, hi_i in _runs(~sp):
        if lo > 0 and hi_i < len(sp) and (hi_i - lo) * HOP_S < BRIDGE_S:
            sp[lo:hi_i] = True
    for lo, hi_i in _runs(sp):
        if (hi_i - lo) * HOP_S < MIN_SEG_S:
            sp[lo:hi_i] = False
    return _Analysis(sr, hop, db, sp, floor)


def _pause_mask(speech: np.ndarray) -> np.ndarray:
    """Non-speech frames, eroded so speech decay/onset does not count as 'pause'."""
    k = int(0.08 / HOP_S)
    pad = np.pad(~speech, k, constant_values=False)
    m = np.ones_like(speech)
    for s in range(2 * k + 1):
        m &= pad[s : s + len(speech)]
    return m


def _frame_spectra(y: np.ndarray, centers: np.ndarray, n_fft: int = 2048) -> np.ndarray:
    half = n_fft // 2
    padded = np.pad(y, half)
    win = np.hanning(n_fft).astype(np.float32)
    frames = np.stack([padded[c : c + n_fft] * win for c in centers])
    return np.abs(np.fft.rfft(frames, axis=1)) ** 2


def _subsample(idx: np.ndarray, n: int) -> np.ndarray:
    if len(idx) <= n:
        return idx
    return idx[np.linspace(0, len(idx) - 1, n).astype(int)]


def _clip_finding(y: np.ndarray, scope: str) -> QcFinding | None:
    clipped = np.abs(y) >= CLIP_LEVEL
    frac = float(clipped.mean()) if y.size else 0.0
    runs = sum(1 for a, b in _runs(clipped) if b - a >= CLIP_RUN)
    if frac >= CLIP_FAIL_FRAC:
        return QcFinding("clipping", "fail", f"Heavy clipping in the {scope} ({frac:.2%} of "
                         f"samples, {runs} flat-topped peaks). The cloned voice will sound "
                         "distorted. Use an undistorted recording or re-record with the input "
                         "level lower.")  # fmt: skip
    if frac >= CLIP_WARN_FRAC or runs >= 5:
        return QcFinding("clipping", "warn", f"Some clipping in the {scope} ({frac:.3%} of "
                         f"samples, {runs} peaks hit full scale). Prefer a clip without it.")  # fmt: skip
    return None


def _snr_db(db: np.ndarray, speech: np.ndarray) -> tuple[float, bool] | None:
    """Speech-vs-pause energy (dB) of the given frames, and whether it is rough (few pauses)."""
    if speech.sum() < 10:
        return None
    power = 10 ** (db / 10)
    pm = _pause_mask(speech)
    rough = pm.sum() < 20
    if rough:  # no real pauses: fall back to the quietest frames
        pm = db <= np.percentile(db, 10)
    snr = 10 * np.log10(power[speech].mean() / max(power[pm].mean(), 1e-12))
    return float(min(snr, 80.0)), bool(rough)


def _snr_finding(db: np.ndarray, speech: np.ndarray, scope: str) -> QcFinding | None:
    """Speech-vs-pause energy of the given frames, as a finding."""
    measured = _snr_db(db, speech)
    if measured is None:
        return None
    snr, rough = measured
    note = " (rough: almost no pauses to measure)" if rough else ""
    if snr < SNR_FAIL_DB:
        return QcFinding("noise", "fail", f"Very noisy {scope}: speech is only {snr:.0f} dB "
                         f"above the background{note}. Find a quieter recording.")  # fmt: skip
    if snr < SNR_WARN_DB:
        return QcFinding("noise", "warn", f"Noticeable background noise in the {scope}: speech "
                         f"is {snr:.0f} dB above it{note}. A quieter recording clones better.")  # fmt: skip
    return QcFinding("noise", "info", f"Noise level fine in the {scope} (speech {snr:.0f} dB "
                     f"above background){note}.")  # fmt: skip


def _tonal_prominence(y: np.ndarray, an: _Analysis) -> float:
    """How far (dB) the strongest narrow spectral peak in the pauses stands above its local floor.

    Spectra are averaged within each pause (Welch), which shrinks the random bin-to-bin spread of
    noise (~4 dB peak excess) while sustained tones keep their peaks; music under noise of equal
    level still scores ~10 dB, a pure chord or mains hum 40+ dB. Measured only in 40-4000 Hz so
    codec lowpass edges and spectral tilt cannot decide the result (the old flatness measure did).
    Returns the median over pauses, or a single average over all pause frames when there are few.
    """
    pm = _pause_mask(an.speech)
    bin_hz = an.sr / 2048
    lo, hi = int(TONAL_BAND_HZ[0] / bin_hz), int(TONAL_BAND_HZ[1] / bin_hz)

    def prominence(frames: np.ndarray) -> float:
        spec = _frame_spectra(y, frames * an.hop).mean(0)[lo:hi]
        level = 10 * np.log10(spec + 1e-20)
        return float((level - median_filter(level, size=41, mode="nearest")).max())

    runs = [(a, b) for a, b in _runs(pm) if (b - a) * HOP_S >= 0.3][:60]
    if len(runs) >= 4:
        return float(np.median([prominence(np.arange(a, b, 3)[:40]) for a, b in runs]))
    return prominence(_subsample(np.flatnonzero(pm), 300)) + TONAL_GLOBAL_OFFSET_DB


def _qc(y: np.ndarray, an: _Analysis) -> tuple[list[QcFinding], float]:
    """Whole-source checks on the analysis copy. Returns (findings, speech_seconds)."""
    out: list[QcFinding] = []
    hop = an.hop
    sr = an.sr
    speech_s = float(an.speech.sum() * HOP_S)
    power = 10 ** (an.db / 10)

    # Tonal sound in pauses (music, hum)
    pidx = np.flatnonzero(_pause_mask(an.speech))
    if len(pidx) >= 20 and an.speech.sum() >= 10:
        speech_db = 10 * np.log10(power[an.speech].mean())
        pause_db = 10 * np.log10(power[pidx].mean() + 1e-12)
        if pause_db - speech_db > TONAL_MAX_REL_DB:
            prom = _tonal_prominence(y, an)
            if prom >= TONAL_PROMINENCE_DB:
                out.append(QcFinding("background_sound", "warn", "Tonal sound in the pauses "
                                     f"(peaks {prom:.0f} dB above the background: music, a hum, "
                                     "a held note, or steady outdoor or machine sound). The "
                                     "clone may reproduce it. Prefer a clip recorded indoors "
                                     "with nothing playing."))  # fmt: skip

    # Echo / reverb (heuristic): level left 0.2 s after a clear speech end
    ratios = []
    f200 = int(0.2 / HOP_S)
    for _lo, hi_i in _runs(an.speech):
        if hi_i + f200 + 5 >= len(an.db) or not (~an.speech[hi_i : hi_i + f200 + 5]).all():
            continue
        top = float(an.db[max(hi_i - 5, 0) : hi_i].max()) - an.floor_db
        if top < 15:
            continue
        tail = float(an.db[hi_i + f200 - 2 : hi_i + f200 + 3].mean()) - an.floor_db
        ratios.append(max(tail, 0.0) / top)
    if len(ratios) >= ECHO_MIN_OFFSETS and float(np.median(ratios)) > ECHO_TAIL_RATIO:
        out.append(QcFinding("echo", "warn", "Possible echo or room reverb (heuristic: sound dies "
                             "away slowly after phrases). Look for a close-mic, dry recording."))  # fmt: skip

    # More than one speaker (heuristic): groups of per-slice median pitch. pyin is slow, so it
    # runs on <=10 s slices, spread evenly over the source, ~90 s in total.
    slices = []
    step = int(PYIN_SLICE_S / HOP_S)
    for lo, hi_i in _runs(an.speech):
        for a in range(lo, hi_i, step):
            b = min(a + step, hi_i)
            if (b - a) * HOP_S >= 0.5:
                slices.append((a, b))
    total = sum(b - a for a, b in slices) * HOP_S
    stride = max(1, int(np.ceil(total / PYIN_BUDGET_S)))
    meds = []
    for a, b in slices[::stride]:
        seg = y[a * hop : b * hop]
        f0, vf, _ = librosa.pyin(seg, fmin=65, fmax=400, sr=sr, frame_length=1024)
        f0 = f0[vf & np.isfinite(f0)]
        if len(f0) >= 10:
            meds.append(12 * np.log2(np.median(f0)))
    if len(meds) >= PITCH_MIN_SEGMENTS:
        m = np.sort(np.array(meds))
        gaps = np.diff(m)
        k = int(np.argmax(gaps))
        small = min(k + 1, len(m) - k - 1)
        if gaps[k] > PITCH_GAP_SEMITONES and small >= max(2, int(0.2 * len(m))):
            out.append(QcFinding("multiple_speakers", "warn", "Possibly more than one speaker "
                                 "(heuristic: the voice pitch falls into two separate groups). "
                                 "Use a clip with a single speaker."))  # fmt: skip

    # Bandwidth: highest frequency with real energy in speech
    if an.speech.sum() >= 10:
        sel = _subsample(np.flatnonzero(an.speech), 400)
        mean_spec = _frame_spectra(y, sel * hop).mean(0)
        sm = np.convolve(10 * np.log10(mean_spec + 1e-20), np.ones(9) / 9, mode="same")
        freqs = np.fft.rfftfreq(2048, 1 / sr)
        above = np.flatnonzero(sm > sm.max() - 60)
        top_hz = float(freqs[above.max()])
        if top_hz < BANDWIDTH_WARN_HZ:
            out.append(QcFinding("low_bandwidth", "warn", f"Limited bandwidth (little energy above "
                                 f"{top_hz / 1000:.1f} kHz): sounds like a phone call or a heavily "
                                 "compressed file. Use a higher-quality source."))  # fmt: skip

    # Amount of speech
    if speech_s < MIN_USABLE_SPEECH_S:
        out.append(QcFinding("too_little_speech", "fail", f"Only {speech_s:.1f} s of speech; need "
                             f"at least {MIN_USABLE_SPEECH_S:.0f} s of clean speech. Supply a longer "
                             "clip (30 s or more is ideal)."))  # fmt: skip
    elif speech_s < WARN_SPEECH_S:
        out.append(QcFinding("little_speech", "warn", f"Only {speech_s:.0f} s of speech; "
                             f"{WARN_SPEECH_S:.0f} s or more leaves room to pick the cleanest "
                             "stretch."))  # fmt: skip
    return out, speech_s


# ---- window selection -------------------------------------------------------------------------
def _choose_window(y: np.ndarray, an: _Analysis) -> tuple[int, int]:
    """Best continuous window as frame indices, cut inside pauses, edges trimmed to ~0.2 s."""
    n = len(an.db)
    hop = an.hop
    pad = int(EDGE_PAD_S / HOP_S)
    sp_idx = np.flatnonzero(an.speech)

    if len(sp_idx) == 0:
        return 0, min(n, int(WINDOW_MAX_S / HOP_S))

    # Cut candidates: edges, midpoints of pauses, and the quietest frame of every 2 s bin
    # (so unbroken speech can still be cut somewhere).
    cuts = {0, n}
    for lo, hi_i in _runs(~an.speech):
        cuts.add((lo + hi_i) // 2)
    step = int(2.0 / HOP_S)
    for b in range(0, n, step):
        cuts.add(b + int(np.argmin(an.db[b : b + step])))
    cuts_a = np.array(sorted(cuts))

    power = 10 ** (an.db / 10)
    pm = _pause_mask(an.speech)
    clipped = np.pad(np.abs(y) >= CLIP_LEVEL, (0, max(0, n * hop - len(y))))[: n * hop]
    cf = clipped.reshape(n, hop).any(1)

    def pre(a: np.ndarray) -> np.ndarray:
        return np.concatenate(([0.0], np.cumsum(a, dtype=np.float64)))

    c_sp, c_pm, c_clip = pre(an.speech), pre(pm), pre(cf)
    c_psp, c_ppm = pre(power * an.speech), pre(power * pm)

    max_span = int((WINDOW_MAX_S + 2 * EDGE_PAD_S + 2.0) / HOP_S)
    best, best_score = None, -1e9
    # One vectorised pass over every end cut per start cut (not a Python double loop).
    for a_pos, a in enumerate(cuts_a):
        hi_pos = int(np.searchsorted(cuts_a, a + max_span, side="right"))
        bs = cuts_a[a_pos + 1 : hi_pos]
        if not bs.size:
            continue
        i0 = int(np.searchsorted(sp_idx, a))
        if i0 >= len(sp_idx):
            break
        i1 = np.searchsorted(sp_idx, bs) - 1
        ok = i1 >= i0
        s = max(int(a), int(sp_idx[i0]) - pad)
        e = np.minimum(bs, sp_idx[np.clip(i1, 0, len(sp_idx) - 1)] + 1 + pad)
        length = (e - s) * HOP_S
        ok &= (length >= WINDOW_MIN_S) & (length <= WINDOW_MAX_S)
        if not ok.any():
            continue
        e = e[ok]
        end_bad = (bs[ok] < sp_idx[i1[ok]] + 1 + pad) & (bs[ok] != n)
        length = length[ok]
        nsp = c_sp[e] - c_sp[s]
        npm = c_pm[e] - c_pm[s]
        ratio = nsp / (e - s)
        with np.errstate(divide="ignore", invalid="ignore"):
            snr = 10 * np.log10(
                ((c_psp[e] - c_psp[s]) / np.maximum(nsp, 1))
                / np.maximum((c_ppm[e] - c_ppm[s]) / np.maximum(npm, 1), 1e-12)
            )
        snr = np.where(npm >= 5, np.minimum(snr, 40.0), 20.0)
        clip_frac = (c_clip[e] - c_clip[s]) / (e - s)
        miss = np.maximum(np.maximum(WINDOW_PREF_LO_S - length, length - WINDOW_PREF_HI_S), 0.0)
        # A cut closer than the edge pad to speech clips a word; only use one when no pause cut works.
        score = snr / 40.0 + ratio - 20 * clip_frac - 0.03 * miss
        start_bad = a != 0 and a > sp_idx[i0] - pad
        score = score - 2.0 * (end_bad + start_bad)
        j = int(np.argmax(score))
        if score[j] > best_score:
            best, best_score = (s, int(e[j])), float(score[j])
    if best is None:  # no window of 10-30 s fits: take the speech span (capped at 30 s)
        s = max(0, int(sp_idx[0]) - pad)
        e = min(n, int(sp_idx[-1]) + 1 + pad)
        if (e - s) * HOP_S > WINDOW_MAX_S:
            e = s + int(WINDOW_MAX_S / HOP_S)
        return s, e
    return best


# ---- loudness ---------------------------------------------------------------------------------
def _normalise(x: np.ndarray, sr: int) -> tuple[np.ndarray, str | None]:
    import pyloudnorm as pyln

    x = x.astype(np.float64)
    note = None
    try:
        loud = pyln.Meter(sr).integrated_loudness(x)
        gain_db = TARGET_LUFS - loud if np.isfinite(loud) else 0.0
    except Exception:  # too short or silent  # noqa: BLE001
        rms = float(np.sqrt(np.mean(x**2))) + 1e-9
        gain_db = TARGET_LUFS - (20 * np.log10(rms) - 0.7)
    peak = float(np.max(np.abs(x))) + 1e-12
    max_gain = PEAK_LIMIT_DB - 20 * np.log10(peak)
    if gain_db > max_gain:
        note = (f"Loudness held {gain_db - max_gain:.1f} dB below the {TARGET_LUFS:.0f} LUFS "
                "target to keep peaks under -1 dBFS.")  # fmt: skip
        gain_db = max_gain
    return (x * 10 ** (gain_db / 20)).astype(np.float32), note


# ---- transcription ----------------------------------------------------------------------------
_ASR: dict = {}


def release_asr() -> None:
    if not _ASR:
        return
    _ASR.clear()
    try:
        import gc

        import torch

        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:  # noqa: BLE001, S110
        pass


def _get_asr():
    if "pipe" in _ASR:
        return _ASR["pipe"]
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
    import torch
    from transformers import pipeline

    from anagnostes.gpu import setup_gpu

    device = setup_gpu()
    if device == "cuda" and torch.cuda.mem_get_info()[0] / 1e9 < WHISPER_MIN_FREE_GB:
        log.warning("Less than %.0f GB VRAM free; running Whisper on CPU", WHISPER_MIN_FREE_GB)
        device = "cpu"
    dtype = torch.float16 if device == "cuda" else torch.float32
    pipe = pipeline("automatic-speech-recognition", model=WHISPER_MODEL, torch_dtype=dtype,
                    device=device)  # fmt: skip
    _ASR["pipe"] = pipe
    return pipe


def transcribe_audio(x: np.ndarray, sr: int) -> tuple[str, str | None]:
    """Whisper transcript and detected language code of a <=30 s clip."""
    import torch

    pipe = _get_asr()
    a16 = librosa.resample(x.astype(np.float32), orig_sr=sr, target_sr=16000)
    lang = None
    try:
        feats = pipe.feature_extractor(a16, sampling_rate=16000, return_tensors="pt")
        feats = feats.input_features.to(pipe.model.device, pipe.model.dtype)
        with torch.no_grad():
            ids = pipe.model.detect_language(input_features=feats)
        tok = pipe.tokenizer.decode(ids.reshape(-1)[:1].tolist())
        lang = tok.strip("<|>") or None
    except Exception as e:  # noqa: BLE001
        log.warning("Language detection failed: %s", e)
    kwargs = {"task": "transcribe"}
    if lang:
        kwargs["language"] = lang
    res = pipe({"raw": a16, "sampling_rate": 16000}, generate_kwargs=kwargs)
    return res["text"].strip(), lang


# ---- main entry points ------------------------------------------------------------------------
def _atomic_write(path: Path, write) -> None:
    """Write via a temp name in the same folder, then os.replace, so a crash leaves no half file."""
    tmp = path.with_name(f".{path.name}.tmp")
    try:
        write(tmp)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _write_report(report: ReferenceReport, out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    text = json.dumps(report.to_json(), indent=2, ensure_ascii=False)
    _atomic_write(
        out_dir / f"{report.name}.qc.json", lambda p: p.write_text(text, encoding="utf-8")
    )


def prepare_reference(
    src: Path,
    out_dir: Path,
    target_sr: int = 44100,
    transcribe: bool = True,
    *,
    name: str | None = None,
    extra_findings: list[QcFinding] | None = None,
    denoise: float = DENOISE_DEFAULT,
) -> ReferenceReport:
    """Prepare one clip. Never raises: problems become findings in the report.

    A clip with any "fail" finding gets only its .qc.json; no .wav/.txt is published, so a
    bad reference cannot be picked up by accident. The .qc.json is always written, last.
    """
    src, out_dir = Path(src), Path(out_dir)
    name = name or sanitize_name(src.stem)
    report = ReferenceReport(name, src, None, None, 0.0, 0.0, 0.0, None)
    report.findings.extend(extra_findings or [])
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        for ext in (".wav", ".txt", ".qc.json"):  # stale results of an earlier run
            (out_dir / f"{name}{ext}").unlink(missing_ok=True)
        _prepare(report, out_dir, target_sr, transcribe, denoise)
    except Exception as e:
        log.exception("Reference preparation failed for %s", src)
        report.wav = report.transcript = None
        report.findings.append(QcFinding("internal_error", "fail", f"Unexpected error: {e}"))
    try:
        _write_report(report, out_dir)
    except OSError as e:
        log.error("Could not write qc.json: %s", e)
    return report


def _denoise(seg: np.ndarray, src: Path, sr: int, an: _Analysis, start_s: float, dur_s: float,
             strength: float, fnd: list[QcFinding]) -> np.ndarray:  # fmt: skip
    """Remove steady background noise (hiss, outdoor air) from the chosen window.

    The noise profile comes from the source's own pauses within a minute either side of the
    window. Stationary spectral gating suits steady noise; `strength` is the fraction of noise
    removed (0.75 keeps the voice natural; 0.9 is stronger but risks a metallic edge).
    Cloning models copy background noise, so a cleaner reference gives cleaner clones.
    """
    import noisereduce as nr

    lo = max(0.0, start_s - DENOISE_CONTEXT_S)
    region = decode_audio(src, sr, start=lo, seconds=dur_s + 2 * DENOISE_CONTEXT_S)
    runs = [
        (a, b)
        for a, b in _runs(_pause_mask(an.speech))
        if (b - a) * HOP_S >= 0.3 and lo <= a * HOP_S and b * HOP_S <= lo + len(region) / sr
    ]
    noise = [region[int((a * HOP_S - lo) * sr) : int((b * HOP_S - lo) * sr)] for a, b in runs]
    noise_s = sum(len(n) for n in noise) / sr
    if noise_s < DENOISE_MIN_PROFILE_S:
        fnd.append(QcFinding("denoise_skipped", "info", f"Noise removal skipped: only "
                             f"{noise_s:.1f} s of pauses to learn the noise from."))  # fmt: skip
        return seg
    out = nr.reduce_noise(y=seg, sr=sr, y_noise=np.concatenate(noise), stationary=True,
                          prop_decrease=strength, n_fft=2048).astype(np.float32)  # fmt: skip
    fnd.append(QcFinding("denoised", "info", f"Steady background noise reduced (strength "
                         f"{strength:.2f}, profile from {noise_s:.0f} s of pauses)."))  # fmt: skip
    return out


def _prepare(report: ReferenceReport, out_dir: Path, target_sr: int, transcribe: bool,
             denoise: float = 0.0) -> None:  # fmt: skip
    src, name, fnd = report.source, report.name, report.findings
    try:
        y = decode_audio(src, ANALYSIS_SR, seconds=MAX_ANALYSIS_S + 1.0)
    except RuntimeError as e:
        fnd.append(QcFinding("decode_failed", "fail", f"Could not read this file ({e}). Check it "
                             "plays, or convert it to WAV or MP3."))  # fmt: skip
        return
    if len(y) > MAX_ANALYSIS_S * ANALYSIS_SR:
        y = y[: int(MAX_ANALYSIS_S * ANALYSIS_SR)]
        fnd.append(QcFinding("analysis_truncated", "info", f"Long file: only the first "
                             f"{MAX_ANALYSIS_S / 60:.0f} minutes were analysed."))  # fmt: skip
    report.source_seconds = len(y) / ANALYSIS_SR
    if len(y) < ANALYSIS_SR // 2:
        fnd.append(QcFinding("too_little_speech", "fail", "The file is under half a second "
                             "long. Supply a longer clip."))  # fmt: skip
        return

    an = _analyse(y, ANALYSIS_SR)
    qc, speech_s = _qc(y, an)
    fnd.extend(qc)
    src_clip = _clip_finding(y, "source")  # approximate: measured on the 16 kHz copy

    s, e = _choose_window(y, an)
    start_s = s * HOP_S
    dur_s = min((e - s) * HOP_S, report.source_seconds - start_s)
    report.chosen_start = start_s
    # Re-read only the chosen window at the output rate.
    seg = decode_audio(src, target_sr, start=start_s, seconds=dur_s).copy()
    report.chosen_seconds = len(seg) / target_sr

    # Judge the window itself, not the whole source.
    win_clip = _clip_finding(seg, "chosen window")
    if win_clip:
        fnd.append(win_clip)
    elif src_clip:
        fnd.append(QcFinding("clipping", "warn", src_clip.message + " The chosen window is "
                             "clean, so the clip can still be used."))  # fmt: skip
    noise = _snr_finding(an.db[s:e], an.speech[s:e], "chosen window")
    if noise:
        fnd.append(noise)
    win_speech = float(an.speech[s:e].sum() * HOP_S)
    if win_speech < MIN_USABLE_SPEECH_S and speech_s >= MIN_USABLE_SPEECH_S:
        fnd.append(QcFinding("too_little_speech", "fail", f"The best stretch holds only "
                             f"{win_speech:.1f} s of speech (need {MIN_USABLE_SPEECH_S:.0f} s). "
                             "Speech is too scattered; supply a more continuous clip."))  # fmt: skip

    if any(f.severity == "fail" for f in fnd):
        return

    strength = denoise
    if denoise == DENOISE_AUTO:  # only clean up clips that need it
        measured = _snr_db(an.db[s:e], an.speech[s:e])
        strength = DENOISE_AUTO_STRENGTH if measured and measured[0] < DENOISE_AUTO_BELOW_DB else 0
    if strength > 0:
        seg = _denoise(seg, src, target_sr, an, start_s, dur_s, strength, fnd)

    fade = min(int(0.01 * target_sr), len(seg) // 2)
    if fade:
        ramp = np.linspace(0, 1, fade, dtype=np.float32)
        seg[:fade] *= ramp
        seg[-fade:] *= ramp[::-1]
    seg, note = _normalise(seg, target_sr)
    if note:
        fnd.append(QcFinding("loudness_limited", "info", note))

    text = None
    if transcribe:
        try:
            text, report.language = transcribe_audio(seg, target_sr)
        except Exception as ex:
            log.exception("Transcription failed")
            fnd.append(QcFinding("transcription_failed", "fail", f"Could not transcribe the clip "
                                 f"({ex}). Cloning needs the transcript; re-run when the speech "
                                 "model is available."))  # fmt: skip
            return

    # Transcript first: a .wav on disk must never lack the .txt that cloning needs with it.
    if text is not None:
        txt = out_dir / f"{name}.txt"
        _atomic_write(txt, lambda p: p.write_text(text, encoding="utf-8"))
        report.transcript = txt
    wav = out_dir / f"{name}.wav"
    _atomic_write(wav, lambda p: sf.write(str(p), seg, target_sr, subtype="PCM_16", format="WAV"))
    report.wav = wav


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def _unique_names(files: list[Path]) -> dict[Path, tuple[str, list[QcFinding]]]:
    """Sanitized names, suffixed _2, _3 when two inputs would collide (case-insensitive)."""
    taken: set[str] = set()
    out: dict[Path, tuple[str, list[QcFinding]]] = {}
    for f in files:
        base = sanitize_name(f.stem)
        name, i, notes = base, 1, []
        while name.lower() in taken:
            i += 1
            name = f"{base}_{i}"
        if name != base:
            notes.append(QcFinding("name_collision", "info", f"Another clip is already called "
                                   f"'{base}'; this one was saved as '{name}'."))  # fmt: skip
        taken.add(name.lower())
        out[f] = (name, notes)
    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Prepare reference voice clips for cloning.")
    ap.add_argument("files", nargs="*", type=Path, help="default: all of voices/reference/")
    ap.add_argument("--out", type=Path, default=None, help="default: voices/prepared/")
    ap.add_argument("--no-transcribe", action="store_true")
    ap.add_argument(
        "--denoise",
        default="auto",
        metavar="STRENGTH",
        help="remove steady background noise: 'auto' (default: strength "
        f"{DENOISE_AUTO_STRENGTH} when speech is under {DENOISE_AUTO_BELOW_DB:.0f} "
        "dB above the noise), 'off', or 0-1 (0.75 natural, 0.9 strong)",
    )
    args = ap.parse_args(argv)
    if args.denoise == "auto":
        args.denoise = DENOISE_AUTO
    elif args.denoise == "off":
        args.denoise = 0.0
    else:
        try:
            args.denoise = float(args.denoise)
        except ValueError:
            ap.error("--denoise must be auto, off, or a number from 0 to 1")
        if not 0.0 <= args.denoise <= 1.0:
            ap.error("--denoise must be auto, off, or a number from 0 to 1")
    root = _repo_root()
    ref_dir = root / "voices" / "reference"
    files = args.files or sorted(
        p for p in ref_dir.glob("*") if p.is_file() and p.suffix.lower() in MEDIA_EXTS
    )
    out_dir = args.out or root / "voices" / "prepared"
    if not files:
        print("No reference clips found. Drop one into voices/reference/.")
        return 1
    order = {"fail": 0, "warn": 1, "info": 2}
    names = _unique_names(list(files))
    bad = False
    for f in files:
        name, notes = names[f]
        r = prepare_reference(
            f,
            out_dir,
            transcribe=not args.no_transcribe,
            name=name,
            extra_findings=notes,
            denoise=args.denoise,
        )
        lang = f", language {r.language}" if r.language else ""
        print(f"{r.name}: chose {r.chosen_seconds:.1f} s from {r.chosen_start:.1f} s of "
              f"{r.source_seconds:.1f} s{lang}")  # fmt: skip
        for fd in sorted(r.findings, key=lambda x: order[x.severity]):
            print(f"  [{fd.severity.upper():4}] {fd.code}: {fd.message}")
        if not r.ok:
            bad = True
    release_asr()
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
