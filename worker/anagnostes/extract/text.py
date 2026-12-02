"""Plain-text and Markdown extractor."""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from anagnostes.extract import ExtractError
from anagnostes.inputs import detect_input
from anagnostes.models import Block, Chapter, Document, Footnote, Heading, Paragraph

_ZERO_WIDTH = dict.fromkeys(map(ord, "\u200b‌‍⁠﻿­"))

_EN_NUM = (
    "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen "
    "sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety "
    "hundred first second third fourth fifth sixth seventh eighth ninth tenth"
)
_FR_NUM = (
    "un une deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze "
    "seize vingt trente quarante cinquante soixante premier première deuxième troisième "
    "quatrième cinquième sixième septième huitième neuvième dixième"
)
_NUMWORD = "|".join(sorted(set((_EN_NUM + " " + _FR_NUM).split()), key=len, reverse=True))
_NUM = rf"(?:(?-i:[IVXLCDM]+)|\d+|(?:{_NUMWORD})(?:[- ](?:{_NUMWORD}))?)"
_CHAPTER_RE = re.compile(rf"^(?:chapter|chapitre)\s+{_NUM}\b\s*[.:\-—–]?\s*(.*)$", re.IGNORECASE)
_PART_RE = re.compile(rf"^(?:part|partie)\s+{_NUM}\b\s*[.:\-—–]?\s*(.*)$", re.IGNORECASE)
_SPECIAL_RE = re.compile(
    r"^(?:prologue|epilogue|épilogue|preface|préface|foreword|afterword|introduction|"
    r"conclusion|avant-propos)\s*[.:]?$",
    re.IGNORECASE,
)
_BY_RE = re.compile(r"^by\s+(\S.*)$", re.IGNORECASE)


@dataclass
class _Raw:
    kind: str  # "para" | "heading" | "footnote"
    text: str
    level: int = 0
    nlines: int = 1
    flavour: str = ""  # plain-text headings: "part" | "chapter" | "caps"


# ---- decoding and line joining ------------------------------------------------------------------
def _decode(data: bytes) -> str:
    for enc in ("utf-8-sig", "utf-8"):
        try:
            text = data.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:
        text = data.decode("cp1252", errors="replace")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return text.translate(_ZERO_WIDTH).replace(" ", " ")


def _join_lines(lines: list[str]) -> str:
    # Collect pieces and join once: repeated string concatenation is quadratic on long blocks.
    pieces: list[str] = []
    for ln in lines:
        ln = ln.strip()
        if not ln:
            continue
        last = pieces[-1] if pieces else ""
        if len(last) >= 2 and last[-1] == "-" and last[-2].islower() and ln[0].islower():
            pieces[-1] = last[:-1] + ln  # exam-\nple -> example
        else:
            pieces.append(ln)
    return re.sub(r"[ \t]+", " ", " ".join(pieces))


# ---- Markdown -----------------------------------------------------------------------------------
_ATX = re.compile(r"^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$")
_HR = re.compile(r"^\s{0,3}([-*_])(?:\s*\1){2,}\s*$")
_LIST = re.compile(r"^\s*(?:[-*+]|\d{1,9}[.)])\s+(.*)$")
_FENCE = re.compile(r"^\s{0,3}(`{3,}|~{3,})")
_SETEXT = re.compile(r"^\s{0,3}(=+|-+)\s*$")
_TABLE_SEP = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$")
_FN_DEF = re.compile(r"^\s{0,3}\[\^[^\]]+\]:\s*(.*)$")


def _clean_inline(t: str) -> str:
    t = re.sub(r"<!--.*?-->", "", t)
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", t)
    t = re.sub(r"!\[[^\]]*\]\[[^\]]*\]", "", t)
    t = re.sub(r"\[\^[^\]]+\]", "", t)
    t = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"\[([^\]]+)\]\[[^\]]*\]", r"\1", t)
    t = re.sub(r"<(?:https?://|mailto:)[^>]*>", "", t)
    t = re.sub(r"</?[A-Za-z][^>]*>", "", t)
    t = re.sub(r"`+([^`]*)`+", r"\1", t)
    t = re.sub(r"\*+", "", t)
    t = re.sub(r"~~", "", t)
    t = re.sub(r"(?<!\w)_+(\S(?:.*?\S)?)_+(?!\w)", r"\1", t)
    t = re.sub(r"\\([\\`*_{}\[\]()#+\-.!>~|])", r"\1", t)
    return re.sub(r"\s+", " ", t).strip()


def _parse_markdown(text: str) -> list[_Raw]:
    lines = text.split("\n")
    raws: list[_Raw] = []
    buf: list[str] = []
    fence: str | None = None

    def flush() -> None:
        if buf:
            raws.append(_Raw("para", _join_lines(buf), nlines=len(buf)))
            buf.clear()

    i, n = 0, len(lines)
    while i < n:
        line = lines[i]
        i += 1
        fm = _FENCE.match(line)
        if fence is not None:
            if fm and fm.group(1)[0] == fence[0] and len(fm.group(1)) >= len(fence):
                fence = None
            continue
        if fm:
            flush()
            fence = fm.group(1)
            continue
        line = re.sub(r"^\s{0,3}(?:>\s?)+", "", line)
        stripped = line.strip()
        if not stripped:
            flush()
            continue
        nxt = lines[i] if i < n else ""
        if "|" in line and (stripped.startswith("|") or _TABLE_SEP.match(nxt) and "|" in nxt):
            flush()
            while i < n and "|" in lines[i] and lines[i].strip():
                i += 1
            continue
        m = _ATX.match(line)
        if m:
            flush()
            raws.append(_Raw("heading", m.group(2) or "", level=len(m.group(1)) - 1))
            continue
        if _HR.match(line):
            flush()
            continue
        m = _FN_DEF.match(line)
        if m:
            flush()
            raws.append(_Raw("footnote", m.group(1)))
            continue
        m = _LIST.match(line)
        if m:
            flush()
            item = re.sub(r"^\[[ xX]\]\s+", "", m.group(1))
            buf.append(item)
            continue
        um = _SETEXT.match(nxt)
        if um and "|" not in nxt:
            buf.append(stripped)
            raws.append(_Raw("heading", _join_lines(buf), level=0 if um.group(1)[0] == "=" else 1))
            buf.clear()
            i += 1
            continue
        buf.append(stripped)
    flush()

    out: list[_Raw] = []
    for r in raws:
        r.text = _clean_inline(r.text)
        if r.text:
            out.append(r)
    return out


# ---- plain text ---------------------------------------------------------------------------------
def _parse_plain(text: str) -> list[_Raw]:
    raws: list[_Raw] = []
    for block in re.split(r"\n\s*\n", text):
        lines = [ln.strip() for ln in block.split("\n") if ln.strip()]
        if lines:
            raws.append(_Raw("para", _join_lines(lines), nlines=len(lines)))
    return raws


def _is_shouted(t: str) -> bool:
    """All-caps line with ! or ?: dialogue, not a heading or title."""
    return t.isupper() and ("!" in t or "?" in t)


def _plain_heading_kind(r: _Raw) -> str | None:
    t = r.text
    if r.nlines != 1 or len(t) > 120:
        return None
    for regex, kind in ((_PART_RE, "part"), (_CHAPTER_RE, "chapter")):
        m = regex.match(t)
        if m:
            rest = m.group(1).strip()
            if not rest or (len(rest.split()) <= 10 and not rest.endswith(".")):
                return kind
    if _SPECIAL_RE.match(t):
        return "chapter"
    letters = [c for c in t if c.isalpha()]
    if (
        len(letters) >= 3
        and t.isupper()
        and len(t.split()) <= 8
        and not t.endswith(",")
        and not _is_shouted(t)
        and ". " not in t  # a sentence, not a heading
    ):
        return "caps"
    return None


def _classify_plain(raws: list[_Raw]) -> list[_Raw]:
    out: list[_Raw] = []
    for idx, r in enumerate(raws):
        kind = _plain_heading_kind(r)
        if kind == "caps" and idx == len(raws) - 1:
            kind = None  # "THE END" closes the book; it is not a section
        if kind is None:
            out.append(r)
            continue
        prev = out[-1] if out else None
        if (
            kind == "caps"
            and prev
            and prev.kind == "heading"
            and prev.flavour in ("part", "chapter")
        ):
            prev.text = prev.text.rstrip(".:") + ". " + r.text  # "CHAPTER I." + "THE START"
            continue
        r.kind, r.flavour = "heading", kind
        out.append(r)
    has_part = any(r.flavour == "part" for r in out)
    has_chapter = any(r.kind == "heading" and r.flavour != "part" for r in out)
    for r in out:
        if r.kind == "heading":
            r.level = 0 if (r.flavour == "part" or not has_part or not has_chapter) else 1
    return out


# ---- Project Gutenberg boilerplate ---------------------------------------------------------------
_PG_START = re.compile(
    r"^[ \t]*\*+[ \t]*START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK\b[^\n]*$",
    re.IGNORECASE | re.MULTILINE,
)
_PG_END = re.compile(
    r"^[ \t]*\*+[ \t]*END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK\b[^\n]*$",
    re.IGNORECASE | re.MULTILINE,
)
_PG_TITLE = re.compile(r"^Title:[ \t]*(\S[^\n]*)$", re.MULTILINE)
_PG_AUTHOR = re.compile(r"^Author:[ \t]*(\S[^\n]*)$", re.MULTILINE)
_PG_PRODUCED = re.compile(r"\A\s*Produced by\b.*?(?:\n[ \t]*\n|\Z)", re.IGNORECASE | re.DOTALL)


def _strip_gutenberg(text: str) -> tuple[str, str | None, str | None]:
    """Cut Gutenberg header/footer; return (body, title, author) read from the header."""
    start = _PG_START.search(text)
    if not start:
        return text, None, None
    head = text[: start.start()]
    tm, am = _PG_TITLE.search(head), _PG_AUTHOR.search(head)
    body = text[start.end() :]
    end = _PG_END.search(body)
    if end:
        body = body[: end.start()]
    body = _PG_PRODUCED.sub("", body, count=1)
    return body, tm.group(1).strip() if tm else None, am.group(1).strip() if am else None


# ---- title / author -----------------------------------------------------------------------------
def _looks_like_title(r: _Raw) -> bool:
    t = r.text
    return (
        r.kind == "para"
        and r.nlines == 1
        and len(t.split()) <= 12
        and not t.endswith(".")
        and not _is_shouted(t)
        and _plain_heading_kind(r) in (None, "caps")
    )


def _take_author(raws: list[_Raw], idx: int) -> str | None:
    """If raws[idx] is a 'by <Name>' paragraph, remove it and return the name."""
    if idx < len(raws) and raws[idx].kind == "para" and raws[idx].nlines == 1:
        m = _BY_RE.match(raws[idx].text)
        if m and len(m.group(1).split()) <= 8 and not m.group(1).endswith("."):
            del raws[idx]
            return m.group(1).strip()
    return None


# ---- assembly -----------------------------------------------------------------------------------
def _to_blocks(raws: list[_Raw]) -> list[Block]:
    levels = [r.level for r in raws if r.kind == "heading"]
    base = min(levels) if levels else 0
    blocks: list[Block] = []
    for r in raws:
        if r.kind == "heading":
            blocks.append(Heading(r.text, r.level - base))
        elif r.kind == "footnote":
            blocks.append(Footnote(r.text))
        else:
            blocks.append(Paragraph(r.text))
    return blocks


def _chapters(blocks: list[Block]) -> list[Chapter]:
    levels = sorted({b.level for b in blocks if isinstance(b, Heading)})
    if not levels:
        return [Chapter(None, 0, blocks)]
    heads = [b for b in blocks if isinstance(b, Heading)]
    top = levels[0]
    # A lone top heading that opens the document is its title: split one level lower instead.
    if (
        sum(h.level == top for h in heads) == 1
        and isinstance(blocks[0], Heading)
        and blocks[0].level == top
        and len(levels) > 1
    ):
        top = levels[1]
        keep_lead = True
    else:
        keep_lead = False
    if sum(h.level == top for h in heads) < 2:
        return [Chapter(None, 0, blocks)]
    chapters: list[Chapter] = []
    pre: list[Block] = []
    cur: Chapter | None = None
    for b in blocks:
        if isinstance(b, Heading) and b.level == top:
            cur = Chapter(b.title, b.level, [b])
            chapters.append(cur)
        elif cur is None:
            pre.append(b)
        else:
            cur.blocks.append(b)
    if any(isinstance(b, Paragraph) for b in pre):
        chapters.insert(0, Chapter(None, top, pre))
    elif keep_lead:
        chapters[0].blocks[:0] = pre  # keep the Part/title heading for the TOC
    return chapters


chapters_from_blocks = _chapters  # public name for the HTML extractor


def _same_title(a: str, b: str) -> bool:
    def norm(t: str) -> str:
        return "".join(ch for ch in t.casefold() if ch.isalnum())

    return norm(a) == norm(b)


def extract_text(path: Path, title_hint: str | None = None) -> Document:
    path = Path(path)
    kind = detect_input(path)
    if kind not in ("txt", "md"):
        raise ExtractError(f"{path.name} is not a text or Markdown file")
    text = _decode(path.read_bytes())
    pg_title = pg_author = None
    if kind == "txt":
        text, pg_title, pg_author = _strip_gutenberg(text)

    title: str | None = None
    author: str | None = None
    if kind == "md":
        raws = _parse_markdown(text)
        h0 = [i for i, r in enumerate(raws) if r.kind == "heading" and r.level == 0]
        if len(h0) == 1:
            title = raws[h0[0]].text
            author = _take_author(raws, h0[0] + 1)
        elif raws and _looks_like_title(raws[0]) and len(raws) > 1:
            title = raws.pop(0).text
            author = _take_author(raws, 0)
    else:
        raws = _parse_plain(text)
        # A Gutenberg header already names the book; then only drop a first line that repeats
        # that title, so a short opening line of the text itself is never lost.
        if (
            len(raws) > 1
            and _looks_like_title(raws[0])
            and (pg_title is None or _same_title(raws[0].text, pg_title))
        ):
            title = raws.pop(0).text
            author = _take_author(raws, 0)
        raws = _classify_plain(raws)

    if not any(r.kind == "para" for r in raws):
        raise ExtractError(f"{path.name} contains no readable text")
    # Metadata found in the file wins over the hint (the hint is usually just a file name).
    title = pg_title or title
    author = pg_author or author
    if title is None:
        title = (title_hint or "").strip() or path.stem
    return Document(
        title=title,
        author=author,
        source_type=kind,
        chapters=_chapters(_to_blocks(raws)),
    )
