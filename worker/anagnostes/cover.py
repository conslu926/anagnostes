"""Item covers and the muted item colour (ARCHITECTURE.md §2.1, "Cover").

- normalize_cover: any image bytes -> a small sRGB progressive JPEG, or None when unusable.
- cover_color:     the cover's dominant hue, pushed into the muted range.
- fallback_color:  one of the eight palette tones, chosen by a stable hash of the item id.

Nothing here raises on bad input: a cover is decoration and must never fail a conversion.
"""

from __future__ import annotations

import colorsys
import hashlib
import io
import logging
import math
import warnings

from PIL import Image, ImageChops, ImageCms, ImageOps, ImageStat

log = logging.getLogger(__name__)

COVER_NAME = "cover.jpg"
MIN_SIDE = 200
MAX_ASPECT = 3.0
MAX_SIDE = 1000
MAX_BYTES = 300 * 1024
QUALITIES = (82, 74, 66, 58, 50, 42, 35)
MAX_INPUT_PIXELS = 40_000_000  # refuse decompression bombs before decoding

PALETTE = (
    "#5b1e2d",  # burgundy
    "#5a2c1f",  # mahogany
    "#1c2b4a",  # navy
    "#1f3a2e",  # bottle green
    "#3f2443",  # plum
    "#1d3a42",  # deep teal
    "#4a3a22",  # umber
    "#2a2d34",  # graphite
)

SAT_RANGE = (0.22, 0.42)
LIGHT_RANGE = (0.18, 0.26)
GRAPHITE = "#2a2d34"  # grey covers get exactly this palette tone
# Only decoders for formats covers actually come in: fewer exotic parsers on untrusted bytes.
_FORMATS = ("JPEG", "PNG", "WEBP", "GIF", "BMP", "TIFF")


# ---- normalisation -------------------------------------------------------------------------------
def _to_srgb(im: Image.Image, icc: bytes | None) -> Image.Image:
    """Convert through the embedded ICC profile when there is one (CMYK covers need it most)."""
    if not icc or im.mode not in ("RGB", "RGBA", "CMYK", "L"):
        return im
    try:
        src = ImageCms.ImageCmsProfile(io.BytesIO(icc))
        dst = ImageCms.createProfile("sRGB")
        mode = "RGBA" if im.mode == "RGBA" else "RGB"
        out = ImageCms.profileToProfile(im, src, dst, outputMode=mode)
        return out if out is not None else im
    except (ImageCms.PyCMSError, OSError, ValueError) as e:
        log.info("cover: ignoring unusable ICC profile (%s)", e)
        return im


def _flatten(im: Image.Image) -> Image.Image:
    """RGBA -> RGB. Transparent images go over white when their visible content is dark (a dark
    drawing meant for a light page) and over black otherwise."""
    if im.mode != "RGBA":
        return im if im.mode == "RGB" else im.convert("RGB")
    alpha = im.getchannel("A")
    if alpha.getextrema()[0] == 255:
        return im.convert("RGB")
    small = im.copy()
    small.thumbnail((64, 64))
    a = small.getchannel("A")
    weighted = ImageStat.Stat(ImageChops.multiply(small.convert("L"), a)).mean[0]
    mean_a = ImageStat.Stat(a).mean[0] or 1.0
    mean_lum = 255 * weighted / mean_a
    bg = (255, 255, 255) if mean_lum < 128 else (0, 0, 0)
    base = Image.new("RGB", im.size, bg)
    base.paste(im.convert("RGB"), mask=alpha)
    return base


def _encode(im: Image.Image) -> bytes:
    for q in QUALITIES:
        buf = io.BytesIO()
        # No exif/icc arguments: the output carries no metadata (and is plain sRGB).
        im.save(buf, "JPEG", quality=q, progressive=True, optimize=True)
        if buf.tell() <= MAX_BYTES:
            return buf.getvalue()
    # Very noisy images: shrink until even the lowest quality fits.
    w, h = im.size
    smaller = im.resize((max(1, w * 3 // 4), max(1, h * 3 // 4)), Image.Resampling.LANCZOS)
    return _encode(smaller)


def normalize_cover(data: bytes | None) -> bytes | None:
    """A JPEG (sRGB, longest side <= 1000 px, <= 300 KB, no metadata), or None if the image is
    undecodable, smaller than 200x200, or more than 3:1 in either direction."""
    if not data:
        return None
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(data), formats=_FORMATS) as src:
                w, h = src.size
                if w < MIN_SIDE or h < MIN_SIDE:
                    log.info("cover: rejected %dx%d image (too small)", w, h)
                    return None
                if max(w, h) / min(w, h) > MAX_ASPECT:
                    log.info("cover: rejected %dx%d image (aspect over %.0f)", w, h, MAX_ASPECT)
                    return None
                if w * h > MAX_INPUT_PIXELS:
                    log.info("cover: rejected %dx%d image (too many pixels)", w, h)
                    return None
                icc = src.info.get("icc_profile")
                src.draft(src.mode, (MAX_SIDE, MAX_SIDE))  # JPEG: decode at a reduced scale
                im = ImageOps.exif_transpose(src)  # also loads; first frame of animations
        if im.mode == "P":
            im = im.convert("RGBA" if "transparency" in im.info else "RGB")
        elif im.mode in ("LA", "La", "PA", "RGBa"):
            im = im.convert("RGBA")
        elif im.mode not in ("RGB", "RGBA", "CMYK", "L"):
            im = im.convert("RGB")
        im.thumbnail((MAX_SIDE, MAX_SIDE), Image.Resampling.LANCZOS, reducing_gap=3.0)
        im = _flatten(_to_srgb(im, icc))
        return _encode(im)
    except Exception as e:  # noqa: BLE001 - any decoder failure just means "no cover"
        log.info("cover: unusable image (%s: %s)", type(e).__name__, e)
        return None


def image_size(data: bytes) -> tuple[int, int] | None:
    """(width, height) from the image header without decoding the pixels; None if unreadable."""
    try:
        with Image.open(io.BytesIO(data), formats=_FORMATS) as im:
            return im.size
    except Exception:  # noqa: BLE001 - unreadable just means "unknown"
        return None


# ---- colour --------------------------------------------------------------------------------------
def _hex(h: float, light: float, sat: float) -> str:
    r, g, b = colorsys.hls_to_rgb(h % 1.0, light, sat)
    return "#" + "".join(f"{round(c * 255):02x}" for c in (r, g, b))


def _clamp(x: float, lo_hi: tuple[float, float]) -> float:
    return min(max(x, lo_hi[0]), lo_hi[1])


def _muted_lightness(mean_l: float) -> float:
    """Keep a hint of the cover's brightness inside the narrow lightness band."""
    lo, hi = LIGHT_RANGE
    return lo + (hi - lo) * _clamp(mean_l, (0.0, 1.0))


def cover_color(jpeg: bytes) -> str:
    """`#rrggbb`: the cover's dominant hue at HSL saturation 22-42 % and lightness 18-26 %.
    Covers without enough colourful pixels get the palette graphite, #2a2d34."""
    with Image.open(io.BytesIO(jpeg), formats=_FORMATS) as src:
        im = src.convert("RGB")
    im.thumbnail((48, 48), Image.Resampling.BILINEAR)
    raw = im.tobytes()
    pixels = list(zip(raw[0::3], raw[1::3], raw[2::3], strict=True))
    bins = [0.0] * 36  # 10-degree hue bins, weighted by chroma
    colourful: list[tuple[float, float, float, float]] = []  # (hue, light, sat, chroma)
    for r8, g8, b8 in pixels:
        r, g, b = r8 / 255, g8 / 255, b8 / 255
        h, light, sat = colorsys.rgb_to_hls(r, g, b)
        hi, lo = max(r, g, b), min(r, g, b)
        chroma = hi - lo
        if hi < 0.12 or lo > 0.92 or chroma < 0.15:
            continue  # near-black, near-white or greyish
        colourful.append((h, light, sat, chroma))
        bins[int(h * 36) % 36] += chroma
    if len(colourful) < max(12, len(pixels) // 20):
        return GRAPHITE

    # Winning bin plus its neighbours, so a hue on a bin edge is not split in two.
    scores = [bins[i - 1] + bins[i] + bins[(i + 1) % 36] for i in range(36)]
    best = max(range(36), key=scores.__getitem__)
    near = {(best - 1) % 36, best, (best + 1) % 36}
    xs = ys = wsum = lsum = ssum = 0.0
    for h, light, sat, chroma in colourful:
        if int(h * 36) % 36 in near:
            xs += chroma * math.cos(2 * math.pi * h)
            ys += chroma * math.sin(2 * math.pi * h)
            wsum += chroma
            lsum += chroma * light
            ssum += chroma * sat
    hue = (math.atan2(ys, xs) / (2 * math.pi)) % 1.0
    return _hex(hue, _muted_lightness(lsum / wsum), _clamp(ssum / wsum, SAT_RANGE))


def fallback_color(item_id: str) -> str:
    """One of the eight palette tones, stable for an id across runs and machines."""
    digest = hashlib.sha256(item_id.encode("utf-8")).digest()
    return PALETTE[int.from_bytes(digest[:4], "big") % len(PALETTE)]
