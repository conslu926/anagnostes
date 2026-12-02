"""Render app/icons/icon.svg to the PNG sizes the PWA needs.

Usage (from the repo root):
    .venv\\Scripts\\python scripts\\make-icons.py

Outputs into app/icons/: icon-180.png (apple-touch-icon), icon-192.png, icon-512.png,
icon-maskable-512.png (artwork shrunk into the maskable safe zone on a full-bleed background)
and favicon-32.png. Needs PyMuPDF (installed in .venv).
"""

from __future__ import annotations

import logging
from pathlib import Path

import pymupdf

ICON_DIR = Path(__file__).resolve().parent.parent / "app" / "icons"
SOURCE = ICON_DIR / "icon.svg"
SOURCE_SIZE = 512  # the SVG viewBox is 512 x 512

# Paper colour of the light theme (--bg in app/css/app.css), as 0..1 RGB for PyMuPDF.
PAPER = (0xF5 / 255, 0xEF / 255, 0xE3 / 255)

# Maskable icons may be cropped to a circle of 80 % of the width; keeping the artwork at 76 %
# leaves ~20 % padding overall, so nothing important is ever clipped.
MASKABLE_SCALE = 0.76

SQUARE_SIZES = {
    "icon-180.png": 180,
    "icon-192.png": 192,
    "icon-512.png": 512,
    "favicon-32.png": 32,
}

log = logging.getLogger("make-icons")


def _svg_as_pdf() -> pymupdf.Document:
    """Open the SVG and convert it to a one-page PDF so it can be placed onto other pages."""
    svg = pymupdf.open(SOURCE)
    try:
        return pymupdf.open("pdf", svg.convert_to_pdf())
    finally:
        svg.close()


def render_square(size: int, out: Path) -> None:
    """Render the icon edge to edge at `size` x `size` pixels."""
    svg = pymupdf.open(SOURCE)
    try:
        page = svg[0]
        scale = size / page.rect.width
        pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
        pix.save(out)
    finally:
        svg.close()


def render_maskable(size: int, out: Path) -> None:
    """Render the artwork shrunk into the safe zone, on a full-bleed paper background."""
    art = _svg_as_pdf()
    canvas = pymupdf.open()
    try:
        page = canvas.new_page(width=SOURCE_SIZE, height=SOURCE_SIZE)
        page.draw_rect(page.rect, color=None, fill=PAPER, width=0)
        inset = SOURCE_SIZE * (1 - MASKABLE_SCALE) / 2
        target = pymupdf.Rect(inset, inset, SOURCE_SIZE - inset, SOURCE_SIZE - inset)
        page.show_pdf_page(target, art, 0)
        scale = size / SOURCE_SIZE
        pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
        pix.save(out)
    finally:
        canvas.close()
        art.close()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    for name, size in SQUARE_SIZES.items():
        render_square(size, ICON_DIR / name)
        log.info("wrote %s (%d px)", name, size)
    render_maskable(512, ICON_DIR / "icon-maskable-512.png")
    log.info("wrote icon-maskable-512.png (512 px, maskable)")


if __name__ == "__main__":
    main()
