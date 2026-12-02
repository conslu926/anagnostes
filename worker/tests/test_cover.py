"""Cover normalisation and item colours. Every image is generated with Pillow at test time."""

from __future__ import annotations

import colorsys
import hashlib
import io
import random

import pytest
from PIL import Image, ImageCms

from anagnostes import cover as C


def png(im: Image.Image, fmt: str = "PNG", **kw) -> bytes:
    buf = io.BytesIO()
    im.save(buf, fmt, **kw)
    return buf.getvalue()


def solid(size=(600, 900), color=(255, 120, 20), mode="RGB") -> bytes:
    return png(Image.new(mode, size, color))


def opened(data: bytes) -> Image.Image:
    im = Image.open(io.BytesIO(data))
    im.load()
    return im


def hsl(hex_color: str) -> tuple[float, float, float]:
    """(hue degrees, saturation, lightness)."""
    r, g, b = (int(hex_color[i : i + 2], 16) / 255 for i in (1, 3, 5))
    h, light, s = colorsys.rgb_to_hls(r, g, b)
    return h * 360, s, light


# ---- normalize_cover ----------------------------------------------------------------------------
def test_normalizes_png_to_small_progressive_jpeg():
    out = C.normalize_cover(solid())
    assert out is not None and out[:3] == b"\xff\xd8\xff"
    im = opened(out)
    assert im.format == "JPEG" and im.mode == "RGB" and im.size == (600, 900)
    assert im.info.get("progressive") or im.info.get("progression")
    assert "exif" not in im.info and "icc_profile" not in im.info
    assert len(out) <= C.MAX_BYTES


def test_downscales_longest_side_to_1000():
    out = C.normalize_cover(solid((3000, 2000)))
    assert opened(out).size == (1000, 667)
    out = C.normalize_cover(solid((800, 2400)))  # exactly 3:1 is still accepted
    assert opened(out).size == (333, 1000)


@pytest.mark.parametrize("size", [(150, 400), (199, 199), (400, 150), (1000, 300), (300, 1000)])
def test_rejects_small_or_extreme_aspect(size):
    assert C.normalize_cover(solid(size)) is None


@pytest.mark.parametrize(
    "data", [b"", None, b"not an image at all", b"\x89PNG\r\n\x1a\n" + b"0" * 50]
)
def test_rejects_undecodable(data):
    assert C.normalize_cover(data) is None


def test_noisy_image_shrinks_under_300kb():
    rnd = random.Random(1)
    noise = Image.frombytes("RGB", (1600, 1600), rnd.randbytes(1600 * 1600 * 3))
    raw = png(noise)
    assert len(raw) > 3 * C.MAX_BYTES
    out = C.normalize_cover(raw)
    assert out is not None and len(out) <= C.MAX_BYTES
    assert max(opened(out).size) <= 1000


def test_metadata_stripped_and_exif_orientation_applied():
    exif = Image.Exif()
    exif[0x0112] = 6  # rotate 90 degrees on display
    exif[0x010E] = "secret description"
    icc = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    raw = png(Image.new("RGB", (300, 600), (20, 60, 200)), "JPEG", exif=exif, icc_profile=icc)
    out = C.normalize_cover(raw)
    im = opened(out)
    assert im.size == (600, 300)
    assert "exif" not in im.info and "icc_profile" not in im.info
    assert b"secret" not in out


def test_cmyk_becomes_rgb():
    raw = png(Image.new("CMYK", (400, 400), (0, 200, 255, 0)), "JPEG")
    im = opened(C.normalize_cover(raw))
    assert im.mode == "RGB"
    r, _g, b = im.getpixel((200, 200))
    assert r > 200 and b < 60  # red-orange, not inverted


def _alpha_image(content: tuple[int, int, int]) -> Image.Image:
    im = Image.new("RGBA", (400, 400), (0, 0, 0, 0))
    im.paste(Image.new("RGBA", (200, 200), (*content, 255)), (100, 100))
    return im


def test_alpha_dark_content_goes_over_white():
    im = opened(C.normalize_cover(png(_alpha_image((10, 10, 10)))))
    assert min(im.getpixel((5, 5))) > 240
    assert max(im.getpixel((200, 200))) < 30


def test_alpha_light_content_goes_over_black():
    im = opened(C.normalize_cover(png(_alpha_image((240, 240, 200)))))
    assert max(im.getpixel((5, 5))) < 15


@pytest.mark.parametrize("mode", ["P", "L", "LA", "1", "I;16"])
def test_other_modes_convert(mode):
    base = _alpha_image((200, 30, 30)) if mode in ("P", "LA") else Image.new("RGB", (300, 300))
    out = C.normalize_cover(png(base.convert(mode)))
    assert out is not None and opened(out).mode == "RGB"


def test_webp_and_gif_sources():
    for fmt in ("WEBP", "GIF"):
        out = C.normalize_cover(png(Image.new("RGB", (300, 400), (30, 90, 60)), fmt))
        assert out is not None and opened(out).size == (300, 400)


def _png_header_only(width: int, height: int) -> bytes:
    """A PNG signature + IHDR + IEND: claims a huge image without any pixel data."""
    import struct
    import zlib

    def chunk(kind: bytes, body: bytes) -> bytes:
        return (
            struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))
        )

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IEND", b"")


@pytest.mark.parametrize("size", [(8000, 6000), (30000, 30000)])  # over our cap / Pillow's bomb cap
def test_decompression_bomb_rejected_without_decoding(size, monkeypatch):
    data = _png_header_only(*size)
    assert C.image_size(data) in (size, None)  # header parses (or Pillow refuses outright)
    loads = []
    monkeypatch.setattr(Image.Image, "load", lambda self, *a: loads.append(1))
    assert C.normalize_cover(data) is None
    assert loads == []


@pytest.mark.parametrize("fmt", ["PPM", "TGA", "ICO"])
def test_only_expected_formats_are_decoded(fmt):
    raw = png(Image.new("RGB", (256, 256), (200, 30, 30)), fmt)
    assert C.normalize_cover(raw) is None
    assert C.image_size(raw) is None


def test_image_size():
    assert C.image_size(solid((321, 456))) == (321, 456)
    assert C.image_size(b"junk") is None


# ---- cover_color --------------------------------------------------------------------------------
def color_of(rgb, size=(400, 600)) -> str:
    return C.cover_color(C.normalize_cover(solid(size, rgb)))


def test_bright_orange_becomes_muted_mahogany():
    c = color_of((255, 120, 20))
    h, s, light = hsl(c)
    assert 12 <= h <= 40, c  # mahogany / umber family
    assert 0.215 <= s <= 0.425 and 0.175 <= light <= 0.265, c


@pytest.mark.parametrize(
    ("rgb", "lo", "hi"),
    [((30, 60, 230), 205, 240), ((20, 160, 60), 120, 150), ((200, 20, 60), 335, 360)],
)
def test_hue_is_kept_and_muted(rgb, lo, hi):
    h, s, light = hsl(color_of(rgb))
    assert lo <= h <= hi
    assert 0.215 <= s <= 0.425 and 0.175 <= light <= 0.265


@pytest.mark.parametrize("grey", [(128, 128, 128), (240, 240, 240), (15, 15, 15), (120, 125, 118)])
def test_grey_cover_gets_palette_graphite(grey):
    assert color_of(grey) == "#2a2d34" == C.GRAPHITE
    assert C.GRAPHITE in C.PALETTE


def test_ignores_white_background_when_colourful_part_is_enough():
    im = Image.new("RGB", (400, 600), (250, 250, 250))
    im.paste(Image.new("RGB", (400, 150), (30, 60, 230)), (0, 200))  # a blue band, 25 %
    h, s, _light = hsl(C.cover_color(C.normalize_cover(png(im))))
    assert 205 <= h <= 240 and 0.215 <= s <= 0.425


def test_tiny_colour_speck_is_not_enough():
    im = Image.new("RGB", (400, 600), (90, 90, 90))
    im.paste(Image.new("RGB", (20, 20), (255, 0, 0)), (10, 10))
    assert C.cover_color(C.normalize_cover(png(im))) == C.GRAPHITE


def test_color_format():
    c = color_of((10, 200, 200))
    assert len(c) == 7 and c.startswith("#") and c == c.lower()
    int(c[1:], 16)


# ---- fallback_color -----------------------------------------------------------------------------
def test_fallback_is_stable_and_from_palette():
    ids = [f"some-book-{i:08x}" for i in range(200)]
    colors = [C.fallback_color(i) for i in ids]
    assert colors == [C.fallback_color(i) for i in ids]
    assert set(colors) <= set(C.PALETTE)
    assert len(set(colors)) == 8  # spread over all tones
    assert len(C.PALETTE) == 8 and "#2a2d34" in C.PALETTE and "#5b1e2d" in C.PALETTE


def test_fallback_uses_sha256_not_hash():
    item = "on-memory-1a2b3c4d"
    n = int.from_bytes(hashlib.sha256(item.encode()).digest()[:4], "big")
    assert C.fallback_color(item) == C.PALETTE[n % 8]
