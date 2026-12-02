"""Build the local test Library at testdata/library/ by running the real worker CLI.

Usage (from the repo root):
    .venv\\Scripts\\python scripts\\make-testlib.py [--force] [--only NAME]

Each input is converted with `python -m anagnostes convert`; EPUBs are zipped at run time from the
text fixtures in testdata/library-src/. An input is skipped when its item already exists and the
input bytes have not changed (tracked in testdata/library/.made.json). Afterwards every item in
the Library is validated against ARCHITECTURE.md §2 and index.json is rewritten, because a static
web server cannot list folders (ARCHITECTURE.md §4.4).
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[1]
SRC = REPO / "testdata" / "library-src"
OUT = REPO / "testdata" / "library"
MADE = OUT / ".made.json"
PYTHON = REPO / ".venv" / "Scripts" / "python.exe"
_ID_RE = re.compile(r"[a-z0-9-]+")
APP_URL = "http://localhost:8000/app/?lib=../testdata/library/"

# A fixed zip timestamp keeps EPUB bytes (and so the item id) identical between runs.
_ZIP_TIME = (2026, 1, 1, 0, 0, 0)


# ---- inputs -------------------------------------------------------------------------------------
@dataclass
class Input:
    name: str
    build: Callable[[Path], Path]  # writes or locates the input file inside a temp dir
    args: list[str] = field(default_factory=list)
    # Draws this item's cover (a PIL image). The sources carry no cover image, so the script
    # adds one after converting; items without one keep exercising the app's Endpaper fallback.
    cover: Callable[[], Any] | None = None


def _zip_epub(dest: Path, files: dict[str, str]) -> Path:
    def add(zf: zipfile.ZipFile, name: str, data: str, method: int) -> None:
        info = zipfile.ZipInfo(name, date_time=_ZIP_TIME)
        info.compress_type = method
        zf.writestr(info, data.encode("utf-8"))

    with zipfile.ZipFile(dest, "w") as zf:
        add(zf, "mimetype", "application/epub+zip", zipfile.ZIP_STORED)  # must be first, stored
        add(zf, "META-INF/container.xml", _CONTAINER, zipfile.ZIP_DEFLATED)
        for name, data in files.items():
            add(zf, name, data, zipfile.ZIP_DEFLATED)
    return dest


_CONTAINER = """<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
"""


def _opf(uid: str, title: str, author: str, chapters: list[str]) -> str:
    items = "\n".join(
        f'    <item id="c{n}" href="{c}" media-type="application/xhtml+xml"/>'
        for n, c in enumerate(chapters, 1)
    )
    spine = "\n".join(f'    <itemref idref="c{n}"/>' for n in range(1, len(chapters) + 1))
    return f"""<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="en">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">{uid}</dc:identifier>
    <dc:title>{html.escape(title)}</dc:title>
    <dc:creator>{html.escape(author)}</dc:creator>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
{items}
  </manifest>
  <spine>
{spine}
  </spine>
</package>
"""


def _nav(title: str, entries: list[tuple[str, str, list[tuple[str, str]]]]) -> str:
    """entries: (href, label, [(child href, child label), ...])."""
    lis = []
    for href, label, kids in entries:
        sub = ""
        if kids:
            inner = "".join(f'<li><a href="{h}">{html.escape(t)}</a></li>' for h, t in kids)
            sub = f"<ol>{inner}</ol>"
        lis.append(f'      <li><a href="{href}">{html.escape(label)}</a>{sub}</li>')
    body = "\n".join(lis)
    return f"""<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en">
<head><title>{html.escape(title)}</title></head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Contents</h1>
    <ol>
{body}
    </ol>
  </nav>
</body>
</html>
"""


def _chapter_xhtml(title: str, paragraphs: list[str]) -> str:
    ps = "\n".join(f"<p>{html.escape(p)}</p>" for p in paragraphs)
    return f"""<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
<head><title>{html.escape(title)}</title></head>
<body>
<h1>{html.escape(title)}</h1>
{ps}
</body>
</html>
"""


def build_clockmaker(tmp: Path) -> Path:
    title, author = "The Clockmaker's Daughter", "Imogen Vale"
    src = SRC / "clockmakers-daughter"
    chapters = ["chapter-1.xhtml", "chapter-2.xhtml", "chapter-3.xhtml"]
    files = {f"OEBPS/{c}": (src / c).read_text(encoding="utf-8") for c in chapters}
    files["OEBPS/nav.xhtml"] = _nav(
        title,
        [
            ("chapter-1.xhtml", "Chapter One: The Shop on Tanner's Row", []),
            (
                "chapter-2.xhtml",
                "Chapter Two: The Commission",
                [
                    ("chapter-2.xhtml#visitor", "A Visitor at Closing Time"),
                    ("chapter-2.xhtml#drawing", "The Drawing on the Table"),
                ],
            ),
            ("chapter-3.xhtml", "Chapter Three: The First of March", []),
        ],
    )
    files["OEBPS/content.opf"] = _opf("urn:anagnostes:test:clockmaker", title, author, chapters)
    return _zip_epub(tmp / "The Clockmaker's Daughter.epub", files)


def build_short_parts(tmp: Path) -> Path:
    title, author = "Six Small Hours", "Tomas Ferrand"
    text = (SRC / "six-small-hours.md").read_text(encoding="utf-8")
    chapters: list[tuple[str, list[str]]] = []
    for chunk in text.split("\n# "):
        head, _, body = chunk.lstrip("# ").partition("\n")
        paras = [p.strip().replace("\n", " ") for p in body.split("\n\n") if p.strip()]
        chapters.append((head.strip(), paras))
    names = [f"hour-{n}.xhtml" for n in range(1, len(chapters) + 1)]
    files = {f"OEBPS/{n}": _chapter_xhtml(t, ps) for n, (t, ps) in zip(names, chapters)}
    files["OEBPS/nav.xhtml"] = _nav(title, [(n, t, []) for n, (t, _) in zip(names, chapters)])
    files["OEBPS/content.opf"] = _opf("urn:anagnostes:test:six-hours", title, author, names)
    return _zip_epub(tmp / "Six Small Hours.epub", files)


def _copy(name: str) -> Callable[[Path], Path]:
    def build(tmp: Path) -> Path:
        return Path(shutil.copy2(SRC / name, tmp / name))

    return build


# ---- covers -------------------------------------------------------------------------------------
# Simple drawn art; deterministic, so a rebuild writes identical bytes and the item is untouched.
_FALLBACK_TONES = {"clockmaker": "#1f3a2e", "article-headings": "#1d3a42"}  # bottle green, teal


def _font(size: int) -> Any:
    from PIL import ImageFont

    try:
        return ImageFont.load_default(size=size)  # FreeType build of Pillow >= 10.1
    except (TypeError, OSError, ImportError):
        return ImageFont.load_default()


def _vertical_gradient(size: tuple[int, int], top: tuple, bottom: tuple) -> Any:
    from PIL import Image

    w, h = size
    im = Image.new("RGB", size)
    px = im.load()
    for y in range(h):
        t = y / max(1, h - 1)
        c = tuple(round(a + (b - a) * t) for a, b in zip(top, bottom))
        for x in range(w):
            px[x, y] = c
    return im


def draw_clockmaker_cover() -> Any:
    """2:3 book cover: a brass-rimmed clock face on bottle green, hands at ten past ten."""
    import math

    from PIL import ImageDraw

    w, h = 600, 900
    im = _vertical_gradient((w, h), (38, 74, 58), (16, 34, 26))
    d = ImageDraw.Draw(im)
    brass, cream, ink = (184, 146, 70), (239, 230, 207), (40, 32, 24)
    d.rectangle((18, 18, w - 19, h - 19), outline=brass, width=4)
    d.rectangle((30, 30, w - 31, h - 31), outline=brass, width=1)
    for gx, gy, gr in ((110, 140, 40), (488, 152, 30), (468, 590, 22)):  # gears
        teeth = 12
        pts = []
        for k in range(teeth * 2):
            a = math.pi * k / teeth
            r = gr if k % 2 == 0 else gr * 0.78
            pts.append((gx + r * math.cos(a), gy + r * math.sin(a)))
        d.polygon(pts, fill=(120, 96, 46))
        d.ellipse((gx - gr * 0.3, gy - gr * 0.3, gx + gr * 0.3, gy + gr * 0.3), fill=(16, 34, 26))
    cx, cy, r = w // 2, 380, 190
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=cream, outline=brass, width=14)
    for k in range(60):
        a = math.radians(k * 6)
        outer = r - 18
        inner = outer - (22 if k % 5 == 0 else 9)
        d.line(
            (cx + inner * math.sin(a), cy - inner * math.cos(a),
             cx + outer * math.sin(a), cy - outer * math.cos(a)),
            fill=ink, width=5 if k % 5 == 0 else 2,
        )  # fmt: skip
    for angle, length, width in ((-55.0, 95, 9), (60.0, 140, 5)):  # hour 10, minute 2
        a = math.radians(angle)
        d.line(
            (cx, cy, cx + length * math.sin(a), cy - length * math.cos(a)), fill=ink, width=width
        )
    d.ellipse((cx - 11, cy - 11, cx + 11, cy + 11), fill=brass)
    for text, y, size in (
        ("The Clockmaker's", 650, 50),
        ("Daughter", 712, 50),
        ("Imogen Vale", 800, 30),
    ):
        d.text((cx, y), text, fill=cream, font=_font(size), anchor="mm")
    return im


def draw_rivers_cover() -> Any:
    """4:3 article image: a river looping across a green floodplain towards low teal hills."""
    import math

    from PIL import ImageDraw

    w, h = 800, 600
    im = _vertical_gradient((w, h), (196, 222, 222), (232, 238, 226))
    d = ImageDraw.Draw(im)
    horizon = 250
    d.ellipse((600, 60, 680, 140), fill=(246, 226, 170))
    for base, amp, colour in ((215, 30, (86, 128, 132)), (240, 22, (52, 96, 100))):
        pts = [(0, h)] + [
            (x, base - amp * math.sin(x / 130 + base) - 10 * math.sin(x / 41))
            for x in range(0, w + 1, 10)
        ] + [(w, h)]  # fmt: skip
        d.polygon(pts, fill=colour)
    d.rectangle((0, horizon, w, h), fill=(104, 142, 84))
    for y in range(horizon, h, 18):  # faint field bands
        d.line((0, y, w, y), fill=(96, 134, 78), width=2)
    left, right = [], []
    steps = 80
    for k in range(steps + 1):
        t = k / steps  # 0 at the horizon, 1 at the bottom edge
        y = horizon + (h - horizon) * t
        x = w * 0.5 + (60 + 260 * t) * math.sin(3.2 * math.pi * t + 0.6)
        half = 4 + 46 * t
        left.append((x - half, y))
        right.append((x + half, y))
    d.polygon(left + right[::-1], fill=(74, 132, 168))
    d.line(left, fill=(214, 200, 150), width=4)  # sandy point bars
    d.line(right, fill=(214, 200, 150), width=4)
    d.text((36, 30), "Why Rivers Meander", fill=(28, 58, 66), font=_font(44))
    return im


def _cover_jpeg(im: Any, name: str) -> tuple[bytes, str]:
    """(JPEG bytes, colour) the way the worker makes them (ARCHITECTURE.md §2.1)."""
    import io

    buf = io.BytesIO()
    im.save(buf, "PNG")
    try:
        from anagnostes import cover
    except ImportError:  # run without the worker installed: plain JPEG, fixed palette tone
        im.thumbnail((1000, 1000))
        out = io.BytesIO()
        im.convert("RGB").save(out, "JPEG", quality=82, optimize=True)
        return out.getvalue(), _FALLBACK_TONES.get(name, "#2a2d34")
    jpeg = cover.normalize_cover(buf.getvalue())
    if jpeg is None:
        raise SystemExit(f"[{name}] the drawn cover was rejected by the worker's cover rules")
    return jpeg, cover.cover_color(jpeg)


def apply_cover(inp: Input, item_id: str) -> bool:
    """Write cover.jpg and the manifest's `cover`/`color` for `inp`. True if anything changed;
    unchanged files are not rewritten, so index.json's `updated` stays put."""
    if inp.cover is None:
        return False
    folder = OUT / item_id
    mf = folder / "manifest.json"
    m = json.loads(mf.read_text(encoding="utf-8"))
    jpeg, colour = _cover_jpeg(inp.cover(), inp.name)
    changed = False
    path = folder / "cover.jpg"
    if not path.is_file() or path.read_bytes() != jpeg:
        path.write_bytes(jpeg)
        changed = True
    if m.get("cover") != "cover.jpg" or m.get("color") != colour:
        m.pop("color", None)  # keep the worker's key order: ..., cover, color
        m["cover"] = "cover.jpg"
        m["color"] = colour
        text = json.dumps(m, ensure_ascii=False, indent=1) + "\n"
        mf.write_text(text, encoding="utf-8", newline="\n")
        changed = True
    if changed:
        print(f"[{inp.name}] cover.jpg written, color {colour}")
    return changed


INPUTS = [
    Input("clockmaker", build_clockmaker, ["--engine", "expressive"], cover=draw_clockmaker_cover),
    Input("short-parts", build_short_parts, ["--engine", "simple"]),
    Input(
        "article-headings",
        _copy("why-rivers-meander.html"),
        ["--engine", "simple"],
        cover=draw_rivers_cover,
    ),
    Input(
        "article-plain",
        _copy("On Keeping Bees in the City.txt"),
        ["--engine", "simple"],
    ),
    Input(
        "french",
        _copy("La boulangerie de la rue Haute.txt"),
        ["--engine", "simple", "--lang", "fr"],
    ),
]


# ---- running the worker -------------------------------------------------------------------------
def _child_env() -> dict[str, str]:
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    if shutil.which("ffmpeg") is None and (ffmpeg_dir := _winget_ffmpeg_dir()):
        env["PATH"] = str(ffmpeg_dir) + os.pathsep + env.get("PATH", "")
    return env


def _winget_ffmpeg_dir() -> Path | None:
    """winget installs ffmpeg without putting it on PATH for already-open shells."""
    local = os.environ.get("LOCALAPPDATA")
    if not local:
        return None
    packages = Path(local) / "Microsoft" / "WinGet" / "Packages"
    found = sorted(packages.glob("Gyan.FFmpeg*/*/bin/ffmpeg.exe"))
    return found[-1].parent if found else None


def _convert(source: Path, args: list[str]) -> tuple[str, list[str]]:
    """Run the worker on one file, echoing its output. Returns (item id, notable lines)."""
    cmd = [
        str(PYTHON),
        "-m",
        "anagnostes",
        "convert",
        str(source),
        "--out",
        str(OUT),
        *args,
    ]
    print(f"$ {' '.join(cmd)}", flush=True)
    proc = subprocess.Popen(
        cmd,
        cwd=REPO,
        env=_child_env(),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        encoding="utf-8",
        errors="replace",
    )
    item_id = ""
    notable: list[str] = []
    assert proc.stdout is not None
    for line in proc.stdout:
        print("    " + line.rstrip(), flush=True)
        if line.startswith("item id:"):
            item_id = line.split(":", 1)[1].strip()
        elif any(k in line for k in ("WARNING", "ERROR", "Traceback", "error:")):
            notable.append(line.strip())
    if proc.wait() != 0 or not item_id:
        raise SystemExit(f"worker failed on {source.name} (exit {proc.returncode})")
    return item_id, notable


def _load_made() -> dict[str, dict[str, str]]:
    try:
        return json.loads(MADE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _input_key(path: Path, args: list[str]) -> str:
    """Hash of the input bytes and the convert args, so an engine/lang change rebuilds."""
    h = hashlib.sha256(path.read_bytes())
    h.update("\0".join(args).encode("utf-8"))
    return h.hexdigest()


def _remove_item(item_id: str) -> None:
    """Delete one generated item folder, refusing anything but a plain id directly under OUT."""
    folder = OUT / item_id
    if not _ID_RE.fullmatch(item_id) or not folder.is_dir() or folder.parent != OUT:
        print(f"  (not deleting suspicious or missing item folder {item_id!r})")
        return
    shutil.rmtree(folder)


def make(inp: Input, made: dict[str, dict[str, str]], force: bool) -> list[str]:
    with tempfile.TemporaryDirectory(prefix="testlib-") as d:
        source = inp.build(Path(d))
        key = _input_key(source, inp.args)
        prev = made.get(inp.name)
        fresh = prev is not None and prev.get("key") == key
        if fresh and not force and (OUT / prev["id"] / "manifest.json").is_file():
            print(f"[{inp.name}] up to date: {prev['id']}")
            apply_cover(inp, prev["id"])
            return []
        if prev and isinstance(prev.get("id"), str):
            # The worker resumes finished parts from the output folder: clear it to rebuild.
            _remove_item(prev["id"])
        print(f"[{inp.name}] converting {source.name}")
        item_id, notable = _convert(source, inp.args)
    apply_cover(inp, item_id)
    made[inp.name] = {"id": item_id, "key": key}
    MADE.write_text(json.dumps(made, indent=1), encoding="utf-8")
    return [f"[{inp.name}] {n}" for n in notable]


# ---- validation (ARCHITECTURE.md §2.1, §2.2) ----------------------------------------------------
def _num(value: object) -> float | None:
    return float(value) if isinstance(value, (int, float)) else None


def validate_item(folder: Path) -> list[str]:
    errs: list[str] = []
    try:
        m = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        return [f"unreadable manifest: {e}"]
    for key in (
        "id",
        "title",
        "type",
        "language",
        "created",
        "engine",
        "voice",
        "parts",
        "toc",
    ):
        if key not in m:
            errs.append(f"manifest: missing {key!r}")
    if m.get("id") != folder.name:
        errs.append(f"manifest id {m.get('id')!r} != folder name")
    if m.get("type") not in ("book", "article"):
        errs.append(f"manifest type {m.get('type')!r}")
    parts = m.get("parts", [])
    if not parts:
        errs.append("manifest has no parts")
    if [p.get("index") for p in parts] != list(range(1, len(parts) + 1)):
        errs.append("part indices are not 1..n")
    durations = [_num(p.get("duration")) for p in parts]
    for p, d in zip(parts, durations):
        if d is None:
            errs.append(f"part {p.get('index')}: missing or non-numeric duration")
    total = sum(d for d in durations if d is not None)
    declared = _num(m.get("totalDuration"))
    if declared is None:
        errs.append("manifest: missing or non-numeric totalDuration")
    elif abs(total - declared) > 0.15:
        errs.append(f"totalDuration {declared} != sum of parts {total:.2f}")

    sentence_counts: dict[int, int] = {}
    for p, duration in zip(parts, durations):
        idx = p.get("index")
        for key in ("audio", "timing"):
            if not (folder / str(p.get(key))).is_file():
                errs.append(f"part {idx}: {key} file {p.get(key)!r} missing")
        try:
            blocks = json.loads((folder / p["timing"]).read_text(encoding="utf-8"))["blocks"]
        except (OSError, ValueError, KeyError) as e:
            errs.append(f"part {idx}: unreadable timing: {e}")
            continue
        errs += [f"part {idx}: {e}" for e in _validate_blocks(blocks, duration)]
        sentence_counts[idx] = sum(1 for b in blocks if b.get("type") == "sentence")

    toc = m.get("toc", [])
    keys = [(t.get("part"), t.get("sentence")) for t in toc]
    if keys != sorted(keys):
        errs.append("toc is not ordered by (part, sentence)")
    for t in toc:
        n = sentence_counts.get(t.get("part"))
        if n is None or not (0 <= t.get("sentence", -1) < n):
            errs.append(f"toc entry {t.get('title')!r} points at a missing sentence")
        if not isinstance(t.get("level"), int) or t["level"] < 0:
            errs.append(f"toc entry {t.get('title')!r} has a bad level")
    return errs


def _validate_blocks(blocks: list[dict], duration: float | None) -> list[str]:
    errs: list[str] = []
    expect_i = 0
    prev_end = 0.0
    prev_par = 0
    for b in blocks:
        par = b.get("paragraph")
        if not isinstance(par, int) or par < prev_par:
            errs.append(f"block {b.get('text', '')[:30]!r}: paragraph {par} out of order")
        else:
            prev_par = par
        if b.get("type") == "footnote":
            if {"i", "start", "end"} & b.keys():
                errs.append("footnote block carries i/start/end")
            continue
        if b.get("type") != "sentence":
            errs.append(f"unknown block type {b.get('type')!r}")
            continue
        if b.get("i") != expect_i:
            errs.append(f"sentence i {b.get('i')} where {expect_i} was expected")
        expect_i += 1
        start, end = b.get("start"), b.get("end")
        if not isinstance(start, (int, float)) or not isinstance(end, (int, float)):
            errs.append(f"sentence {b.get('i')}: missing times")
            continue
        if start > end:
            errs.append(f"sentence {b.get('i')}: start {start} > end {end}")
        if start < prev_end:
            errs.append(f"sentence {b.get('i')}: start {start} < previous end {prev_end}")
        if round(start, 2) != start or round(end, 2) != end:
            errs.append(f"sentence {b.get('i')}: times not rounded to 2 decimals")
        prev_end = end
    if expect_i == 0:
        errs.append("no sentences")
    if duration is not None and prev_end > duration + 0.1:
        errs.append(f"last sentence ends at {prev_end}, after the part duration {duration}")
    return errs


def write_index() -> list[dict[str, str]]:
    items = []
    for folder in sorted(OUT.iterdir()):
        mf = folder / "manifest.json"
        if folder.is_dir() and mf.is_file():
            mtime = datetime.fromtimestamp(mf.stat().st_mtime, UTC)
            updated = mtime.strftime("%Y-%m-%dT%H:%M:%S.") + f"{mtime.microsecond // 1000:03d}Z"
            items.append({"id": folder.name, "updated": updated})
    (OUT / "index.json").write_text(json.dumps({"items": items}, indent=1), encoding="utf-8")
    return items


# ---- main ---------------------------------------------------------------------------------------
def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
    names = [i.name for i in INPUTS]
    ap = argparse.ArgumentParser(description="Build the local test Library (testdata/library/).")
    ap.add_argument("--force", action="store_true", help="regenerate even if up to date")
    ap.add_argument("--only", choices=names, help="build only this input")
    args = ap.parse_args()

    if not PYTHON.is_file():
        print(f"error: {PYTHON} not found; create the venv first", file=sys.stderr)
        return 1
    OUT.mkdir(parents=True, exist_ok=True)
    made = _load_made()
    notable: list[str] = []
    for inp in INPUTS:
        if args.only in (None, inp.name):
            notable += make(inp, made, args.force)

    items = write_index()
    failures = 0
    print("\nLibrary:")
    for it in items:
        folder = OUT / it["id"]
        errs = validate_item(folder)
        status = "ok" if not errs else f"{len(errs)} PROBLEM(S)"
        try:
            m = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            m = {}
        print(
            f"  {it['id']}: {m.get('type')}, {m.get('language')}, {m.get('engine')}, "
            f"{len(m.get('parts', []))} parts, {m.get('totalDuration')} s, "
            f"{len(m.get('toc', []))} toc entries [{status}]"
        )
        for e in errs:
            print(f"      - {e}")
        failures += bool(errs)
    if notable:
        print("\nWorker warnings:")
        for n in notable:
            print(f"  {n}")
    print(
        f"\nindex.json lists {len(items)} items. Serve with scripts\\serve-testlib.ps1, then open"
    )
    print(f"  {APP_URL}")
    if failures:
        print(f"\nVALIDATION FAILED for {failures} item(s): a worker bug; report it.")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
