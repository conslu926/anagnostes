"""PDF extractor (PyMuPDF): running headers/footers stripped, footnotes kept but never read,
outline -> chapters, OCR for scanned pages."""

from __future__ import annotations

import itertools
import logging
import math
import os
import re
import statistics
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

from anagnostes.extract import ExtractError
from anagnostes.models import Block, Chapter, Document, Footnote, Heading, Paragraph

log = logging.getLogger(__name__)

_DEFAULT_TESSDATA = Path(r"C:\Program Files\Tesseract-OCR\tessdata")
_OCR_LANGS = ("eng+fra", "eng")
_BAND = 0.12  # top/bottom fraction searched for repeated running headers/footers
_NUM_BAND = 0.15  # top/bottom fraction where bare page numbers are dropped
_MIN_TEXT = 20  # fewer characters than this on a page that has images = scanned page

_LIGATURES = str.maketrans({"ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl", "\xa0": " "})
_ROMAN = r"m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})"
_PAGE_NUM_RE = re.compile(
    rf"^(?:page\s+|p\.\s*)?[-–—|\s]*(?:\d{{1,5}}|{_ROMAN})[-–—|\s]*$", re.IGNORECASE
)
_PAGE_NUM_TITLE_RE = re.compile(r"^\d{1,5}\s*[|•·]\s*\S.*$|^.*\S\s*[|•·]\s*\d{1,5}$")
_FN_MARK_RE = re.compile(r"^(\d{1,3}(?!\d)|[*†‡§])(?=[.)\]\s]|[^\W\d_])")
_MARKER_ONLY_RE = re.compile(r"^[\d\s,*†‡§]+$")
_SENTENCE_END_RE = re.compile(r"[.!?…][\"'”’»)\]]*$")
_JUNK_TITLE_RE = re.compile(
    r"^(?:untitled\b.*|document\d*|microsoft\s+(?:word|powerpoint|excel)\s*-.*|"
    r".*\.(?:docx?|pdf|indd|odt|rtf|txt|pages|pptx?|tex|qxd|xlsx?))$",
    re.IGNORECASE,
)
_NUMBER = rf"(?:\d+(?:\.\d+)*|[A-Z](?:\.\d+)+|{_ROMAN})"
_LABEL_RE = re.compile(
    rf"^(?:(?:chapter|chapitre|part|partie|section|appendix)\s+)?{_NUMBER}\b[.:\s\-–—]*",
    re.IGNORECASE,
)
_LABEL_ONLY_RE = re.compile(
    rf"^(?:(?:chapter|chapitre|part|partie|section)\s+)?(?:\d+(?:\.\d+)*\.?|{_ROMAN})$",
    re.IGNORECASE,
)
_BULLET_RE = re.compile(r"^(?:[•◦▪‣·●○*-]|\d{1,3}[.)]|\(?[a-z0-9]{1,2}\)|[a-z]\.)\s")
_LEADER_RE = re.compile(r"(?:\.\s?){4,}\s*\d*\s*$")
_BOLD_FONT_RE = re.compile(r"bold|black|heavy|semib|medi$")
_CONTENTS_RE = re.compile(
    r"^(?:table of contents|contents|table des matières|sommaire)$", re.IGNORECASE
)


@dataclass
class _Span:
    text: str
    size: float
    flags: int
    base: float  # baseline y
    bold: bool = False


@dataclass
class _Line:
    page: int  # 0-based
    x0: float
    y0: float
    x1: float
    y1: float
    spans: list[_Span]
    size: float = 0.0  # size of the span carrying most characters
    raw: str = ""
    text: str = ""  # body text with superscript markers removed
    markers: list[str] = field(default_factory=list)
    bold: bool = False
    block: int = 0
    block_n: int = 1  # lines in the PyMuPDF block this line came from
    rel: float = 0.5  # vertical centre as a fraction of page height
    right: float = 0.0  # right edge of its text column (set after ordering)

    @property
    def words(self) -> int:
        return len(self.text.split())


@dataclass
class _Note:
    marker: str
    text: str
    done: bool = False


@dataclass
class _Para:
    lines: list[_Line] = field(default_factory=list)
    markers: set[tuple[int, str]] = field(default_factory=set)
    end_pages: set[int] = field(default_factory=set)


# ---- helpers ------------------------------------------------------------------------------------
def _clean(t: str) -> str:
    return re.sub(r"\s+", " ", t.translate(_LIGATURES)).strip()


def _join_lines(lines: list[str]) -> str:
    pieces: list[str] = []
    for ln in lines:
        ln = ln.strip()
        if not ln:
            continue
        last = pieces[-1] if pieces else ""
        if last.endswith("\u00ad"):
            pieces[-1] = last[:-1] + ln
        elif len(last) >= 2 and last[-1] == "-" and last[-2].islower() and ln[0].islower():
            pieces[-1] = last[:-1] + ln  # exam-\nple -> example
        elif len(last) >= 2 and last[-1] == "-" and last[-2].isalpha() and ln[0].isupper():
            pieces[-1] = last + ln  # Berlin-\nBrandenburg: a real hyphen, no space
        else:
            pieces.append(ln)
    return re.sub(r"[ \t]+", " ", " ".join(pieces))


def _resolve_tessdata(explicit: Path | None) -> Path | None:
    """tessdata directory: argument, else TESSDATA_PREFIX, else the Windows default, else None."""
    if explicit is not None:
        return Path(explicit) if Path(explicit).is_dir() else None
    env = os.environ.get("TESSDATA_PREFIX")
    if env and Path(env).is_dir():
        return Path(env)
    return _DEFAULT_TESSDATA if _DEFAULT_TESSDATA.is_dir() else None


def _usable_title(t: str | None) -> bool:
    t = (t or "").strip()
    return len(t) >= 3 and not _JUNK_TITLE_RE.match(t)


def _norm_digits(t: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"\d+", "#", t.casefold())).strip()


def _title_keys(t: str) -> set[str]:
    def alnum(s: str) -> str:
        return "".join(ch for ch in s.casefold() if ch.isalnum())

    keys = {alnum(t)}
    stripped = _LABEL_RE.sub("", t.strip(), count=1)
    if stripped:
        keys.add(alnum(stripped))
    keys.discard("")
    return keys


# ---- page -> lines ------------------------------------------------------------------------------
def _page_lines(data: dict, index: int) -> list[_Line]:
    out: list[_Line] = []
    for bi, block in enumerate(data.get("blocks", [])):
        if block.get("type") != 0:
            continue
        for ln in block.get("lines", []):
            dx, dy = ln.get("dir", (1.0, 0.0))
            if dx < 0.9 or abs(dy) > 0.2:
                continue  # rotated text (arXiv sidebar, vertical labels)
            spans = [
                _Span(
                    s["text"],
                    float(s["size"]),
                    int(s["flags"]),
                    float(s["origin"][1]),
                    bool(int(s["flags"]) & 16)
                    or bool(_BOLD_FONT_RE.search(str(s.get("font", "")).lower())),
                )
                for s in ln.get("spans", [])
                if s.get("text")
            ]
            raw = _clean("".join(s.text for s in spans))
            if not raw:
                continue
            weights: Counter[float] = Counter()
            for s in spans:
                weights[round(s.size, 1)] += len(s.text.strip())
            x0, y0, x1, y1 = ln["bbox"]
            solid = [s for s in spans if s.text.strip()]
            out.append(
                _Line(
                    index,
                    x0,
                    y0,
                    x1,
                    y1,
                    spans,
                    size=weights.most_common(1)[0][0],
                    raw=raw,
                    bold=bool(solid) and all(s.bold for s in solid),
                    block=bi,
                    block_n=len(block.get("lines", [])),
                )
            )
    return out


def _body_size(lines: list[_Line]) -> float:
    counts: Counter[float] = Counter()
    for ln in lines:
        for s in ln.spans:
            counts[round(s.size, 1)] += len(s.text.strip())
    return counts.most_common(1)[0][0] if counts else 0.0


_GLUED_RE = re.compile(r"^\d{1,3}$")


def _is_super(span: _Span, line: _Line, base: float, prev: str, nxt: str) -> bool:
    txt = span.text.strip()
    if not txt:
        return False
    if _MARKER_ONLY_RE.match(txt):
        if span.flags & 1:
            return True
        if span.size < 0.75 * line.size and span.base < base - 0.1 * line.size:
            return True
    # Footnote markers set in a normal font: 1-3 digits glued to a word, smaller or raised.
    if _GLUED_RE.match(txt) and (
        span.size < 0.92 * line.size or span.base < base - 0.15 * line.size
    ):
        glued_before = bool(prev) and not prev[-1].isspace() and not span.text[:1].isspace()
        glued_after = bool(nxt) and not nxt[0].isspace() and not span.text[-1:].isspace()
        return glued_before or glued_after
    return False


def _strip_superscripts(line: _Line) -> None:
    base = max(s.base for s in line.spans)
    keep: list[str] = []
    for i, s in enumerate(line.spans):
        prev = line.spans[i - 1].text if i else ""
        nxt = line.spans[i + 1].text if i + 1 < len(line.spans) else ""
        if _is_super(s, line, base, prev, nxt):
            line.markers.extend(m for m in re.split(r"[\s,]+", s.text.strip()) if m)
        else:
            keep.append(s.text)
    line.text = _clean("".join(keep))


def _merge_drop_caps(lines: list[_Line], body: float) -> list[_Line]:
    """A lone big capital on its own line belongs to the start of the next line."""
    out: list[_Line] = []
    for i, ln in enumerate(lines):
        if (
            len(ln.text) == 1
            and ln.text.isalpha()
            and ln.text.isupper()
            and ln.size >= 1.5 * body
            and i + 1 < len(lines)
        ):
            nxt = lines[i + 1]
            if nxt.text and nxt.x0 >= ln.x0 and nxt.y0 <= ln.y1 + body:
                nxt.text = ln.text + nxt.text
                nxt.x0 = min(nxt.x0, ln.x0)
                continue
        out.append(ln)
    return out


# ---- headers / footers --------------------------------------------------------------------------
def _in_band(line: _Line, height: float, frac: float = _BAND) -> bool:
    cy = (line.y0 + line.y1) / 2
    return cy < frac * height or cy > (1 - frac) * height


def _running_key(text: str) -> str:
    key = _norm_digits(text)
    # "vi Preface" / "Preface 12": a page label glued to the head must not make keys differ.
    return re.sub(r"^(?:#|[ivxlcdm]{1,6})\s+(?=\D)|(?<=\D)\s+(?:#|[ivxlcdm]{1,6})$", "", key)


def _is_page_number(text: str) -> bool:
    return bool(_PAGE_NUM_RE.match(text) or _PAGE_NUM_TITLE_RE.match(text))


def _drop_running(pages: list[list[_Line]], heights: list[float], body_size: float) -> None:
    def candidates(p: int) -> list[_Line]:
        # The top/bottom band, plus a page's first/last lines when they are not set like body
        # text: a refrain ending several pages ("Nevermore.") is body text and must survive.
        lines = sorted(pages[p], key=lambda x: x.y0)
        edge = {id(x) for x in lines[:2] + lines[-2:] if abs(x.size - body_size) > 0.05 * body_size}
        return [x for x in lines if id(x) in edge or _in_band(x, heights[p])]

    seen: dict[str, dict[int, int]] = {}  # key -> page -> y bucket
    for p in range(len(pages)):
        for ln in candidates(p):
            seen.setdefault(_running_key(ln.raw), {})[p] = round(ln.y0 / 4)
    need = max(3, math.ceil(0.3 * len(pages)))
    repeated: set[str] = set()
    for key, per_page in seen.items():
        if len(per_page) >= need:
            repeated.add(key)
            continue
        # Alternating heads (odd/even pages, one per chapter) repeat less often but always at
        # the same height.
        buckets = Counter(per_page.values())
        if any(buckets[b] + buckets[b + 1] >= 3 for b in buckets):
            repeated.add(key)
    for p, lines in enumerate(pages):
        cand = {id(x) for x in candidates(p)}
        lines[:] = [
            ln
            for ln in lines
            if not (
                (id(ln) in cand and _running_key(ln.raw) in repeated)
                or (_in_band(ln, heights[p], _NUM_BAND) and _is_page_number(ln.raw))
            )
        ]


def _drop_contents(lines: list[_Line]) -> list[_Line]:
    """Printed tables of contents (dotted leaders / a Contents page) are not worth reading."""
    leaders = sum(bool(_LEADER_RE.search(x.raw)) for x in lines)
    if leaders >= 0.25 * max(1, len(lines)):
        return []  # the whole page is a table of contents
    lines = [x for x in lines if not _LEADER_RE.search(x.raw)]
    ordered = sorted(lines, key=lambda x: (x.y0, x.x0))
    if ordered and _CONTENTS_RE.match(ordered[0].raw):
        numbered = sum(bool(re.search(r"\d+$", x.raw)) for x in ordered[1:])
        if numbered >= 0.4 * max(1, len(ordered) - 1):
            return []
    return lines


# ---- footnotes ----------------------------------------------------------------------------------
def _split_footnotes(
    lines: list[_Line], height: float, body: float
) -> tuple[list[_Line], list[_Note]]:
    """Split a page into body lines and footnotes.

    A note starts with a small-font marker line at the text column's left margin, in the lower half
    of the page, and either its marker also appears in the page body or a gap separates it from
    the text above. Other small number-led lines (table rows) stay in the body.
    """
    ordered = sorted(lines, key=lambda x: (x.y0, x.x0))
    big = [x for x in ordered if x.size > 0.85 * body]
    margin = min((x.x0 for x in big), default=0.0)
    body_markers = {m for x in big for m in x.markers}
    notes: list[_Note] = []
    kept: list[_Line] = []
    cur: _Note | None = None
    cur_parts: list[str] = []
    prev_y1 = -1e9

    def close() -> None:
        if cur is not None:
            cur.text = _join_lines(cur_parts)

    for ln in ordered:
        small = ln.size <= 0.85 * body and ln.y0 >= 0.5 * height
        at_margin = ln.x0 <= margin + 1.5 * body
        m = _FN_MARK_RE.match(ln.raw) if small and at_margin else None
        gap = ln.y0 - prev_y1
        prev_y1 = ln.y1
        if m and (m.group(1) in body_markers or gap > 1.2 * body):
            close()
            rest = ln.raw[m.end() :].lstrip(" .)]")
            head = ln.raw[: m.end()] + ("." if m.group(1).isdigit() else "")
            cur = _Note(m.group(1), "")
            cur_parts = [f"{head} {rest}".strip()]
            notes.append(cur)
        elif small and cur is not None and ln.x0 <= margin + 4 * body and gap < 1.0 * body:
            cur_parts.append(ln.raw)
        else:
            close()
            cur = None
            kept.append(ln)
    close()
    return kept, notes


# ---- reading order ------------------------------------------------------------------------------
def _order(lines: list[_Line], width: float) -> list[_Line]:
    lines = sorted(lines, key=lambda x: (x.y0, x.x0))
    mid, tol = width / 2, 0.02 * width
    left = [x for x in lines if x.x1 <= mid + tol]
    right = [x for x in lines if x.x0 >= mid - tol]
    n = len(lines)
    spanning = n - len(left) - len(right)
    if not (
        len(left) >= 3
        and len(right) >= 3
        and len(left) >= 0.25 * n
        and len(right) >= 0.25 * n
        and spanning <= 0.2 * n
    ):
        return lines
    out: list[_Line] = []
    lbuf: list[_Line] = []
    rbuf: list[_Line] = []
    left_ids = {id(x) for x in left}
    right_ids = {id(x) for x in right}
    for ln in lines:
        if id(ln) in left_ids:
            lbuf.append(ln)
        elif id(ln) in right_ids:
            rbuf.append(ln)
        else:
            out += lbuf + rbuf + [ln]
            lbuf, rbuf = [], []
    return out + lbuf + rbuf


# ---- headings -----------------------------------------------------------------------------------
_Mark = tuple[int, int, Heading | None]  # (start index in page body, lines consumed, heading)


def _find_title(
    lines: list[_Line], title: str, start: int, body: float
) -> tuple[int, int, list[tuple[int, int]]] | None:
    """Locate an outline title in a page's lines: (index, line count, running-head copies).

    Several lines may match (a running head, a figure label, a caption); prefer one that looks
    like a heading: larger than body text, then bold or alone in its block. A bare label line
    ("3.1") just above the match is consumed with it. Matches in the top/bottom page margin that
    lose are running heads and are returned so the caller can drop them.
    """
    want = _title_keys(title)
    found: list[tuple[tuple[bool, bool, bool], int, int]] = []
    for i in range(len(lines)):
        text = ""
        for n in range(1, 5):
            if i + n > len(lines):
                break
            text = f"{text} {lines[i + n - 1].text}".strip()
            if _title_keys(text) & want:
                first = lines[i]
                alone = first.block_n == n and all(x.block == first.block for x in lines[i : i + n])
                found.append(((first.size > 1.05 * body, first.bold, alone), i, n))
                break
    # Margin copies are running heads, whatever they look like.
    found = [f for f in found if f[1] >= start or not 0.12 <= lines[f[1]].rel <= 0.88]
    if not any(f[1] >= start for f in found):
        return None
    ahead = [f for f in found if f[1] >= start]
    inner = [f for f in ahead if 0.12 <= lines[f[1]].rel <= 0.88] or ahead
    _, i, n = max(inner, key=lambda f: (f[0], -f[1]))
    extras = [(f[1], f[2]) for f in found if f[1] != i and f not in inner]
    if i > start and _LABEL_ONLY_RE.match(lines[i - 1].text.strip()):
        return i - 1, n + 1, extras
    return i, n, extras


def _outline_marks(
    toc: list[list], body: list[list[_Line]], body_size: float
) -> dict[int, list[_Mark]]:
    entries = [(int(lvl), str(t).strip(), int(pg)) for lvl, t, pg in toc if str(t).strip()]
    if not entries:
        return {}
    base = min(e[0] for e in entries)
    marks: dict[int, list[_Mark]] = {}
    cursor: dict[int, int] = {}
    last_page = 1
    for lvl, title, pg in entries:
        pg = last_page if pg < 1 else min(pg, len(body))
        last_page = pg
        p = pg - 1
        found = _find_title(body[p], title, cursor.get(p, 0), body_size)
        if found:
            start, n, extras = found
            cursor[p] = start + n
            marks.setdefault(p, []).extend((i, k, None) for i, k in extras)
        else:
            start, n = 0, 0
        marks.setdefault(p, []).append((start, n, Heading(title, lvl - base)))
    return marks


def _font_marks(body: list[list[_Line]], body_size: float) -> dict[int, list[_Mark]]:
    @dataclass
    class Group:
        page: int
        start: int
        n: int
        size: float
        text: str
        cls: int = 0

    groups: list[Group] = []
    for p, lines in enumerate(body):
        i = 0
        while i < len(lines):
            ln = lines[i]
            if not (ln.size >= 1.3 * body_size and 0 < ln.words < 12 and not ln.text.endswith(".")):
                i += 1
                continue
            j = i + 1
            while (
                j < len(lines)
                and abs(lines[j].size - ln.size) < 0.6
                and lines[j].words < 12
                and lines[j].y0 - lines[j - 1].y1 < 0.8 * ln.size
                and not lines[j].text.endswith(".")
            ):
                j += 1
            text = _join_lines([x.text for x in lines[i:j]])
            groups.append(Group(p, i, j - i, ln.size, text))
            i = j
    if not groups:
        return {}
    sizes: list[float] = []
    for s in sorted({g.size for g in groups}, reverse=True):
        if not sizes or sizes[-1] - s > 1.0:
            sizes.append(s)
    for g in groups:
        g.cls = min(range(len(sizes)), key=lambda k: abs(sizes[k] - g.size))
    top = [g for g in groups if g.cls == 0]
    drop: Group | None = None
    # A lone biggest heading on page 1 is the book title, not a chapter.
    if len(top) == 1 and top[0].page == 0 and len(sizes) > 1:
        drop = top[0]
        for g in groups:
            g.cls -= 1
    marks: dict[int, list[_Mark]] = {}
    for g in groups:
        heading = None if g is drop else Heading(g.text, min(g.cls, 1))
        marks.setdefault(g.page, []).append((g.start, g.n, heading))
    return marks


# ---- assembly -----------------------------------------------------------------------------------
def _tokens(body: list[list[_Line]], marks: dict[int, list[_Mark]]) -> list[tuple[str, object]]:
    out: list[tuple[str, object]] = []
    for p, lines in enumerate(body):
        pm = sorted(marks.get(p, []), key=lambda m: m[0])
        skip: set[int] = set()
        at: dict[int, list[Heading | None]] = {}
        for start, n, h in pm:
            skip.update(range(start, start + n))
            at.setdefault(start, []).append(h)
        for i, ln in enumerate(lines):
            for h in at.get(i, []):
                if h is not None:
                    out.append(("heading", h))
            if i not in skip:
                out.append(("line", ln))
        for h in at.get(len(lines), []):
            if h is not None:
                out.append(("heading", h))
        out.append(("pageend", p))
    return out


def _set_column_edges(lines: list[_Line], width: float) -> None:
    """Right edge of each column (90th percentile of line ends), used to tell short lines."""
    for side in (True, False):
        group = [x for x in lines if (x.x0 < width / 2) == side]
        if not group:
            continue
        ends = sorted(x.x1 for x in group)
        edge = ends[min(len(ends) - 1, int(0.9 * len(ends)))]
        for x in group:
            x.right = edge


def _continues(prev: _Line, ln: _Line, pitch: float, body: float) -> bool:
    jumped = ln.page != prev.page or ln.y0 < prev.y0 - 0.5 * prev.size
    if jumped:
        # Page or column break: only join when the sentence is clearly unfinished.
        return not _SENTENCE_END_RE.search(prev.text) and ln.text[:1].islower()
    # A sentence left open and resumed in lowercase survives the extra leading around maths
    # ("√n" pushes the next line down) and inline code set a little smaller.
    # Only one of the two may be off, so a code block set smaller *and* spaced apart from the
    # prose that introduces it stays separate; both lines must start in the same column.
    # A colon introduces a display (code, a list, a formula), which stays its own block.
    unfinished = (
        not _SENTENCE_END_RE.search(prev.text)
        and not prev.text.rstrip().endswith(":")
        and ln.text[:1].islower()
        and abs(ln.x0 - prev.x0) < 3 * body
    )
    size_off = abs(ln.size - prev.size) > 0.15 * body
    gap = ln.y0 - prev.y0
    gap_off = gap > 1.3 * pitch
    if size_off and not (unfinished and not gap_off and abs(ln.size - prev.size) <= 0.25 * body):
        return False
    if gap_off and not (unfinished and not size_off and gap <= 2.0 * pitch):
        return False
    if _BULLET_RE.match(ln.text):
        return False  # a new list item
    if ln.x0 - prev.x0 > 0.8 * body:
        # A first-line indent starts a paragraph only after a short line; hanging indents of
        # list items (prev starts with a bullet or number) are continuations.
        short = prev.x1 < (prev.right or prev.x1 + 3 * body) - 2 * body
        return not (short and ln.text[:1].isupper() and not _BULLET_RE.match(prev.text))
    return True


def _build_blocks(
    tokens: list[tuple[str, object]],
    notes: list[list[_Note]],
    pitch: float,
    body: float,
) -> list[Block]:
    blocks: list[Block] = []
    cur: _Para | None = None

    def emit_notes(page: int, markers: set[str] | None) -> None:
        for note in notes[page]:
            if not note.done and (markers is None or note.marker in markers):
                note.done = True
                blocks.append(Footnote(note.text))

    def finalize() -> None:
        nonlocal cur
        if cur is None:
            return
        text = _join_lines([x.text for x in cur.lines if x.text])
        if text:
            blocks.append(Paragraph(text))
        for page in sorted({pg for pg, _ in cur.markers}):
            emit_notes(page, {m for pg, m in cur.markers if pg == page})
        for page in sorted(cur.end_pages):
            emit_notes(page, None)
        cur = None

    for kind, val in tokens:
        if kind == "heading":
            finalize()
            blocks.append(val)  # type: ignore[arg-type]
        elif kind == "line":
            ln: _Line = val  # type: ignore[assignment]
            if cur is not None and not _continues(cur.lines[-1], ln, pitch, body):
                finalize()
            if cur is None:
                cur = _Para()
            cur.lines.append(ln)
            cur.markers.update((ln.page, m) for m in ln.markers)
        else:
            page: int = val  # type: ignore[assignment]
            if cur is not None:
                cur.end_pages.add(page)
            else:
                emit_notes(page, None)
    finalize()
    return blocks


def _is_noise(text: str) -> bool:
    """Formula debris, equation numbers and one-token fragments ("N", "(1)")."""
    letters = sum(c.isalpha() for c in text)
    solid = sum(not c.isspace() for c in text)
    if solid and letters < 0.5 * solid:
        return True
    # A lone single letter is a maths symbol ("N"); "A", "I", "O" and any two-letter word
    # ("No", "Oh", "II") may be real text in verse or dialogue, so they stay.
    return (
        len(text.split()) == 1
        and letters == 1
        and len(solid_text := text.strip()) == 1
        and (solid_text not in "AIOaio")
    )


def _is_cell(b: Block) -> bool:
    return (
        isinstance(b, Paragraph)
        and len(b.text.split()) <= 3
        and not _SENTENCE_END_RE.search(b.text)
    )


def _is_data_cell(b: Block) -> bool:
    """A cell that looks like table data rather than words: it holds digits or table symbols.
    Dashes and quotes do not count: "— Oui" is French dialogue."""
    return isinstance(b, Paragraph) and any(c.isdigit() or c in _TABLE_SYMBOLS for c in b.text)


_TABLE_SYMBOLS = frozenset(r"%$€£¥+=<>|/\*#@&~^_✓✔✗✘×±·•")


def _drop_noise(blocks: list[Block]) -> list[Block]:
    """Remove noise paragraphs and table-like runs (6+ consecutive tiny paragraphs)."""
    out: list[Block] = []
    i = 0
    while i < len(blocks):
        b = blocks[i]
        if isinstance(b, Paragraph) and _is_noise(b.text):
            i += 1
            continue
        if _is_cell(b):
            j = i
            while j < len(blocks) and (
                _is_cell(blocks[j])
                or (isinstance(blocks[j], Paragraph) and _is_noise(blocks[j].text))
            ):
                j += 1
            # Only a run that is mostly numbers/symbols is a table. Runs of short words (verse,
            # a list of names, "— Oui" / "— Non" exchanges) are text: reading a stray table is
            # better than losing words.
            run = blocks[i:j]
            if j - i >= 6 and 2 * sum(_is_data_cell(x) for x in run) > len(run):
                i = j
                continue
        out.append(b)
        i += 1
    return out


def _chapters(blocks: list[Block]) -> list[Chapter]:
    if not any(isinstance(b, Heading) and b.level == 0 for b in blocks):
        return [Chapter(None, 0, blocks)]
    chapters: list[Chapter] = []
    pre: list[Block] = []
    cur: Chapter | None = None
    for b in blocks:
        if isinstance(b, Heading) and b.level == 0:
            cur = Chapter(b.title, 0, [b])
            chapters.append(cur)
        elif cur is None:
            pre.append(b)
        else:
            cur.blocks.append(b)
    if any(isinstance(b, Paragraph) for b in pre):
        chapters.insert(0, Chapter(None, 0, pre))
    return chapters


def _font_title(first: list[_Line], body: float) -> str | None:
    if not first:
        return None
    top = max(x.size for x in first)
    if top < 1.15 * body:
        return None
    parts = [x for x in sorted(first, key=lambda x: (x.y0, x.x0)) if abs(x.size - top) < 0.6]
    text = _join_lines([x.text for x in parts])
    return text if 0 < len(text.split()) <= 12 else None


# ---- entry point --------------------------------------------------------------------------------
def extract_pdf(
    path: Path, title_hint: str | None = None, *, tessdata: Path | None = None
) -> Document:
    import pymupdf

    path = Path(path)
    try:
        doc = pymupdf.open(path)
    except Exception as e:
        raise ExtractError(f"{path.name} is not a readable PDF ({type(e).__name__})") from e
    with doc:
        if doc.needs_pass:
            raise ExtractError("This PDF is password-protected")
        if not doc.is_pdf or doc.page_count == 0:
            raise ExtractError(f"{path.name} is not a readable PDF")
        n = doc.page_count
        flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES

        scanned = [
            i
            for i in range(n)
            if len(doc[i].get_text().strip()) < _MIN_TEXT and doc[i].get_images()
        ]
        ocr_pages: dict[int, list[_Line]] = {}
        if scanned:
            td = _resolve_tessdata(tessdata)
            ok = td is not None
            for i in scanned if ok else []:
                got = None
                # The OCR text page only weakly references its page: keep one page object alive
                # (a fresh doc[i] per call is collected and the read fails).
                page = doc[i]
                for lang in _OCR_LANGS:
                    try:
                        tp = page.get_textpage_ocr(
                            language=lang, dpi=300, full=True, tessdata=str(td)
                        )
                        got = _page_lines(page.get_text("dict", textpage=tp, flags=flags), i)
                        break
                    except Exception as e:  # noqa: BLE001 - missing language data or no Tesseract
                        log.warning("OCR (%s) failed on page %d: %s", lang, i + 1, e)
                if got is None:
                    ok = False
                    break
                ocr_pages[i] = got
            if not ok:
                if 2 * len(scanned) > n:
                    raise ExtractError(
                        "This PDF is scanned and needs OCR: install Tesseract (see docs)"
                    )
                log.warning("skipping %d scanned page(s): OCR unavailable", len(scanned))

        raw: list[list[_Line]] = []
        heights: list[float] = []
        widths: list[float] = []
        for i in range(n):
            page = doc[i]
            heights.append(float(page.rect.height))
            widths.append(float(page.rect.width))
            if i in ocr_pages:
                raw.append(ocr_pages[i])
            elif i in scanned:
                raw.append([])
            else:
                raw.append(_page_lines(page.get_text("dict", flags=flags), i))

        for i, page_lines in enumerate(raw):
            for ln in page_lines:
                ln.rel = (ln.y0 + ln.y1) / 2 / heights[i]
        body_size = _body_size([ln for page in raw for ln in page])
        if body_size <= 0:
            raise ExtractError(f"{path.name} contains no readable text")

        _drop_running(raw, heights, body_size)

        body: list[list[_Line]] = []
        notes: list[list[_Note]] = []
        for i, lines in enumerate(raw):
            lines = _drop_contents(lines)
            for ln in lines:
                _strip_superscripts(ln)
            kept, page_notes = _split_footnotes(lines, heights[i], body_size)
            kept = [ln for ln in kept if ln.text]
            ordered = _merge_drop_caps(_order(kept, widths[i]), body_size)
            _set_column_edges(ordered, widths[i])
            body.append(ordered)
            notes.append(page_notes)

        toc = doc.get_toc(simple=True)
        marks = _outline_marks(toc, body, body_size)
        if not marks:
            marks = _font_marks(body, body_size)

        diffs = [
            b.y0 - a.y0
            for lines in body
            for a, b in itertools.pairwise(lines)
            if 0 < b.y0 - a.y0 < 2.5 * body_size and abs(a.size - body_size) < 0.1 * body_size
        ]
        pitch = statistics.median(diffs) if diffs else 1.2 * body_size

        blocks = _drop_noise(_build_blocks(_tokens(body, marks), notes, pitch, body_size))
        if not any(isinstance(b, Paragraph) for b in blocks):
            raise ExtractError(f"{path.name} contains no readable text")

        meta = doc.metadata or {}
        title: str | None = None
        font_title = _font_title(body[0], body_size)
        if _usable_title(meta.get("title")):
            title = str(meta["title"]).strip()
        elif _usable_title(font_title):
            title = font_title
        elif (title_hint or "").strip():
            title = title_hint.strip()  # type: ignore[union-attr]
        else:
            title = path.stem
        author = (meta.get("author") or "").strip() or None

    # No cover here: the pipeline calls render_cover() only once the plan makes this PDF a book.
    return Document(
        title=title,
        author=author,
        source_type="pdf",
        chapters=_chapters(blocks),
    )


COVER_HEIGHT = 1000  # px; the cover module downsizes further if needed
COVER_MAX_PIXELS = 4_000_000
COVER_MAX_ASPECT = 3.0


def render_cover(path: Path) -> bytes | None:
    """Page 1 rendered ~1000 px tall (at most ~4 Mpx), as PNG bytes; None for a page more than
    3:1 either way or on any error. Never raises."""
    import pymupdf

    try:
        with pymupdf.open(path) as doc:
            if doc.needs_pass or doc.page_count == 0:
                return None
            page = doc[0]
            w, h = float(page.rect.width), float(page.rect.height)
            if w <= 0 or h <= 0 or max(w, h) / min(w, h) > COVER_MAX_ASPECT:
                return None
            zoom = min(COVER_HEIGHT / h, math.sqrt(COVER_MAX_PIXELS / (w * h)))
            pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
            return pix.tobytes("png")
    except Exception as e:  # noqa: BLE001 - a cover is optional
        log.info("could not render PDF page 1 as a cover: %s", e)
        return None
