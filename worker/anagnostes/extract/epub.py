"""EPUB extractor: zipfile + lxml only (no ebooklib, no BeautifulSoup).

Pipeline: container.xml -> OPF (metadata, manifest, spine) -> every XHTML file is walked once into
a flat list of blocks (paragraphs and headings) plus an anchor index and the footnote bodies it
contains -> the TOC (EPUB 3 nav, else EPUB 2 NCX) is mapped onto positions in that flat list ->
chapters are cut at the top-level TOC entries.
"""

from __future__ import annotations

import logging
import posixpath
import re
import zipfile
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import unquote

from lxml import etree
from lxml import html as lxml_html

from anagnostes.extract import ExtractError
from anagnostes.models import Block, Chapter, Document, Footnote, Heading, Lang, Paragraph

log = logging.getLogger(__name__)

_EPUB_TYPE = "{http://www.idpf.org/2007/ops}type"
_MARKUP_TYPES = {"application/xhtml+xml", "text/html", "application/x-dtbook+xml"}
_FONT_OBFUSCATION = {"http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"}
_MAX_ENTRY_BYTES = 64 * 1024 * 1024
_FRONT_MATTER_MIN_CHARS = 200

_HEADINGS = {f"h{i}" for i in range(1, 7)}
_SKIP = {
    "head", "script", "style", "svg", "img", "image", "math", "audio", "video", "canvas",
    "object", "iframe", "noscript", "title", "meta", "link", "nav", "rt", "rp",
}  # fmt: skip
_BLOCKISH = _HEADINGS | {
    "p", "div", "li", "ul", "ol", "dl", "dd", "dt", "blockquote", "pre", "section", "article",
    "aside", "header", "footer", "main", "body", "table", "thead", "tbody", "tfoot", "tr", "td",
    "th", "figure", "figcaption", "caption", "hr", "address", "details", "summary", "center",
    "form", "fieldset",
}  # fmt: skip
_NOTE_TAGS = {"p", "li", "div", "dd", "dt", "aside", "blockquote", "td", "section", "article"}
_NOTE_TYPES = {"footnote", "endnote", "rearnote", "note"}
_NOTE_CONTAINERS = {"footnotes", "endnotes", "rearnotes"}
_NOTE_CLASSES = ("noteref", "footnote-ref", "footnoteref", "fnref", "fn-ref", "endnote-ref")
_BACKLINK_TEXT = {"↩", "↩︎", "↵", "↑", "^", "⏎", "↑↑"}

_WS = re.compile(r"[ \t\r\n\f\v\u00a0]+")
_ZW = dict.fromkeys(map(ord, "\u200b\u200c\u200d\u2060\ufeff\u00ad"))
_BRACKETED = re.compile(r"^[\[(]\s*(?:\d{1,4}|[a-z]|[*†‡§¶‖#]+)\s*[\])]$")
_MARKER = re.compile(r"^(?:\d{1,4}|[*†‡§¶‖#]{1,4}|[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,4})$")
_LEAD_MARKER = re.compile(r"^[\[(]?\s*(?:\d{1,4}|[a-z]|[*†‡§¶‖#]+)\s*[\])]?[.:]?$")
_NOTE_FRAG = re.compile(r"^(?:fn|ftn|note|footnote|endnote|en|nt|n|ref)[-_]?\d+", re.IGNORECASE)
_NOTES_TITLE = re.compile(
    r"^(?:(?:end|foot)?notes?|remarques|notes\s+(?:et|and|&)\s+(?:références|references|sources)"
    r"|notes\s+de\s+(?:fin|bas\s+de\s+page)"
    r"|notes\s+(?:de\s+l['’]\s*(?:éditeur|editeur|auteur)|du\s+traducteur))$",
    re.IGNORECASE,
)
# Whole-title matches only: "Copyright and the Public Domain" or "Contents of the Letter" are
# real chapters. The Gutenberg licence title is the one safe prefix.
_JUNK_TITLE = re.compile(
    r"^(?:(?:imprint|colophon|uncopyright|copyright(?:\s+(?:page|notice))?"
    r"|licen[sc]e|table\s+of\s+contents|contents|table\s+des\s+mati[eè]res|sommaire)$"
    r"|(?:the\s+)?full\s+project\s+gutenberg.*licen[cs]e\b)",
    re.IGNORECASE,
)
_CONTENTS_TITLE = re.compile(
    r"^(?:table\s+of\s+contents|contents|table\s+des\s+mati[eè]res|sommaire)$", re.IGNORECASE
)
_BOILER_TYPES = {
    "imprint", "colophon", "copyright-page", "titlepage", "halftitlepage", "halftitle",
    "license", "loi", "toc", "cover",
}  # fmt: skip
_PG_START = re.compile(r"\*\*\*\s*START OF (?:THE|THIS) PROJECT GUTENBERG", re.IGNORECASE)
_PG_END = re.compile(r"\*\*\*\s*END OF (?:THE|THIS) PROJECT GUTENBERG", re.IGNORECASE)
_TOC_RUN = re.compile(
    r"\b(?:chapter|chapitre|livre|book|part|partie|tome)\s+(?:[ivxlcdm]+|\d+|[a-zé]+)\b",
    re.IGNORECASE,
)


def _norm_title(title: str) -> str:
    return re.sub(r"[\s:.\-—–]+$", "", _clean(title))


def _is_notes_title(title: str) -> bool:
    return bool(_NOTES_TITLE.match(_norm_title(title)))


def _is_junk_title(title: str) -> bool:
    t = _norm_title(title)
    return len(t.split()) <= 8 and bool(_JUNK_TITLE.match(t))


def _is_toc_run(text: str) -> bool:
    n = len(_TOC_RUN.findall(text))
    return n >= 3 and len(text) / n < 120


# ---- small helpers ------------------------------------------------------------------------------
def _clean(text: str) -> str:
    """Collapse whitespace. U+202F (French narrow no-break space) is deliberately kept."""
    return _WS.sub(" ", text.translate(_ZW)).strip()


def _local(el: object) -> str:
    tag = getattr(el, "tag", None)
    return tag.rsplit("}", 1)[-1].lower() if isinstance(tag, str) else ""


def _plain(el) -> str:
    return _clean("".join(el.itertext()))


def _norm(text: str) -> str:
    return "".join(ch for ch in text.casefold() if ch.isalnum())


def _etype(el) -> set[str]:
    raw = el.get(_EPUB_TYPE) or el.get("epub:type") or ""
    toks = set(raw.lower().split())
    for role in (el.get("role") or "").lower().split():
        toks.add(role.removeprefix("doc-"))
    return toks


def _is_marker_text(text: str) -> bool:
    return bool(_BRACKETED.match(text) or _MARKER.match(text))


def _marker_label(text: str) -> str | None:
    label = text.strip().strip("[]() .:")
    return label if label and len(label) <= 6 else None


def _is_noteref(a) -> bool:
    if _local(a) != "a":
        return False
    if "noteref" in _etype(a):
        return True
    href = a.get("href") or ""
    if "#" not in href:
        return False
    cls = (a.get("class") or "").lower()
    if any(k in cls for k in _NOTE_CLASSES):
        return True
    text = _plain(a)
    if not _is_marker_text(text):
        return False
    frag = href.partition("#")[2]
    parent = a.getparent()
    return _local(parent) == "sup" or bool(_BRACKETED.match(text)) or bool(_NOTE_FRAG.match(frag))


def _is_backlink(a) -> bool:
    cls = (a.get("class") or "").lower()
    text = _plain(a)
    return (
        "backlink" in _etype(a)
        or any(k in cls for k in ("backref", "back-ref", "backlink", "fnback", "return"))
        or text in _BACKLINK_TEXT
        or (len(text) < 14 and text.strip("[]() ").lower() in {"retour", "back", "return"})
    )


def _find_lead_marker(el):
    """The element holding a note's leading label ('1', '[2]', '*'), if the note starts with one."""
    cur = el
    for _ in range(3):
        if (cur.text or "").strip():
            return None
        kids = [c for c in cur if isinstance(c.tag, str)]
        if not kids:
            return None
        first = kids[0]
        tag = _local(first)
        if tag in ("a", "sup", "span", "b", "strong", "i", "em"):
            return first if _LEAD_MARKER.match(_plain(first)) else None
        if tag in ("p", "div"):
            cur = first
            continue
        return None
    return None


def _in_note_region(el) -> bool:
    """True if el sits inside a note body or notes section (so its links are backlinks)."""
    cur = el.getparent()
    while cur is not None:
        if _local(cur) == "aside" or _etype(cur) & (_NOTE_TYPES | _NOTE_CONTAINERS):
            return True
        cls = set((cur.get("class") or "").lower().split())
        if cls & {"footnote", "footnotes", "endnote", "endnotes", "notes"}:
            return True
        cur = cur.getparent()
    return False


def _within(el, anc) -> bool:
    cur = el
    while cur is not None:
        if cur is anc:
            return True
        cur = cur.getparent()
    return False


def _block_of(el):
    cur = el
    while cur is not None and _local(cur) not in _NOTE_TAGS:
        cur = cur.getparent()
    return cur


def _note_block(elem, forward: set | None = None):
    """The block element that holds the note body a noteref points at, or None."""
    cur = elem
    while cur is not None and _local(cur) not in _NOTE_TAGS:
        if _local(cur) in ("body", "html", ""):
            return None
        cur = cur.getparent()
    if cur is None:
        return None
    if not _plain(cur):
        # Project Gutenberg style: the target anchor sits in an empty <p>, body is the next one.
        nxt = cur.getnext()
        while nxt is not None and not isinstance(nxt.tag, str):
            nxt = nxt.getnext()
        if nxt is None or _local(nxt) not in _NOTE_TAGS:
            return None
        cur = nxt
    if any(_local(d) in _HEADINGS for d in cur.iter()):
        return None  # a chapter-level container, not a note
    if len(_plain(cur)) > 5000:
        return None
    if forward and any(d in forward for d in cur.iter()):
        return None  # a paragraph that holds a forward noteref is story text, never a note
    return cur


def _is_lead_marker_of_block(a) -> bool:
    block = _block_of(a)
    if block is None:
        return False
    marker = _find_lead_marker(block)
    return marker is not None and (marker is a or _within(a, marker))


def _is_backlink_ref(a, elem, name: str, id_index: dict, z) -> bool:
    """A link back from a note to the text that cites it (looks like a noteref, is not one)."""
    if _in_note_region(a) or _is_lead_marker_of_block(a):
        return True
    if _is_noteref(elem) or (_local(elem) == "sup" and any(_is_noteref(d) for d in elem.iter())):
        return True  # the target is itself a forward reference
    src, tgt = _block_of(a), _block_of(elem)
    if src is None or tgt is None:
        return False
    for d in tgt.iter():
        href = d.get("href") if isinstance(d.tag, str) else None
        if d is a or not href or "#" not in href or not _is_noteref(d):
            continue
        if _is_lead_marker_of_block(d):
            continue
        dpath, dfrag = _resolve(name, href)
        back = id_index.get(z.find(dpath) or dpath, {}).get(dfrag or "")
        if back is not None and _within(back, src):
            return True
    return False


def _decode_markup(data: bytes) -> str:
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16")
    declared = None
    m = re.match(rb"\s*<\?xml[^>]*encoding=[\"']([\w.-]+)", data) or re.search(
        rb"<meta[^>]+charset=[\"']?([\w.-]+)", data[:2048], re.IGNORECASE
    )
    if m:
        declared = m.group(1).decode("ascii", "replace")
    for enc in (declared, "utf-8-sig", "cp1252"):
        if not enc:
            continue
        try:
            return data.decode(enc)
        except (UnicodeError, LookupError):
            continue
    return data.decode("latin-1")


def _parse_markup(data: bytes):
    """Strict XML first (proper XHTML namespaces); lxml.html as a tolerant fallback."""
    try:
        parser = etree.XMLParser(resolve_entities=False, no_network=True)
        return etree.fromstring(data, parser)
    except etree.XMLSyntaxError:
        pass
    text = re.sub(r"^\s*<\?xml[^>]*\?>", "", _decode_markup(data))
    # A corrupt or binary file decodes "successfully" as cp1252/latin-1 gibberish that would be
    # read aloud; real markup has almost no control characters.
    controls = sum(1 for c in text if ord(c) < 32 and c not in "\t\n\r" or 0x7F <= ord(c) < 0xA0)
    if "\x00" in text or controls > 0.02 * max(len(text), 1):
        raise ValueError("binary data, not markup")
    try:
        return lxml_html.document_fromstring(text)
    except (etree.ParserError, ValueError) as e:
        raise ValueError(f"unparseable markup: {e}") from e


def _map_language(raw: str | None) -> Lang | None:
    if not raw:
        return None
    head = re.split(r"[-_]", raw.strip().lower())[0]
    if head in ("fr", "fre", "fra"):
        return "fr"
    if head in ("en", "eng"):
        return "en"
    return None


# ---- per-document walk ----------------------------------------------------------------------------
@dataclass
class _Ref:
    path: str
    frag: str
    label: str | None


@dataclass
class _Item:
    kind: str  # "p" | "h"
    text: str
    rank: int = 0
    refs: list[_Ref] = field(default_factory=list)
    linkonly: bool = False


@dataclass
class _Note:
    text: str
    label: str | None


class _Buf:
    """Inline text accumulator for one block."""

    def __init__(self) -> None:
        self.parts: list[str] = []
        self.refs: list[_Ref] = []
        self.total = 0
        self.link = 0

    def add(self, s: str | None, link: bool = False) -> None:
        if not s:
            return
        self.parts.append(s)
        n = len(s.strip())
        self.total += n
        if link:
            self.link += n

    def last_char(self) -> str:
        for p in reversed(self.parts):
            p = p.rstrip()
            if p:
                return p[-1]
        return ""

    def text(self) -> str:
        return _clean("".join(self.parts))

    def reset(self) -> None:
        self.__init__()


def _resolve(base: str, href: str) -> tuple[str, str | None]:
    path, _, frag = href.strip().partition("#")
    path = unquote(path)
    target = posixpath.normpath(posixpath.join(posixpath.dirname(base), path)) if path else base
    return target, unquote(frag) or None


class _DocWalker:
    def __init__(self, path: str, root, note_elems: dict) -> None:
        self.path = path
        self.root = root
        self.note_elems = note_elems
        self.items: list[_Item] = []
        self.anchors: dict[str, int] = {}
        self.notes: dict[tuple[str, str], _Note] = {}
        self._markers: set = set()
        self.doc_title = ""
        self._in_heading = False

    def run(self) -> None:
        titles = self.root.xpath("//*[local-name()='title']")
        if titles:
            self.doc_title = _plain(titles[0])
        bodies = self.root.xpath("//*[local-name()='body']")
        body = bodies[0] if bodies else self.root
        tokens = _etype(body)
        if tokens & _BOILER_TYPES:
            return
        self._flow(body, bool(tokens & _NOTE_CONTAINERS))

    def _is_boiler(self, el) -> bool:
        cls = (el.get("class") or "").lower()
        boiler_type = bool(_etype(el) & _BOILER_TYPES) and _local(el) not in _HEADINGS
        return (
            el.get("id") in ("pg-header", "pg-footer")
            or "pg-boilerplate" in cls.split()
            or boiler_type
        )

    def _anchor(self, el) -> None:
        for attr in ("id", "name"):
            val = el.get(attr)
            if val and (attr == "id" or _local(el) == "a"):
                self.anchors.setdefault(val, len(self.items))

    def _is_note(self, el) -> bool:
        return el in self.note_elems or _local(el) == "aside" or bool(_etype(el) & _NOTE_TYPES)

    # -- block level
    def _flow(self, el, in_notes: bool) -> None:
        buf = _Buf()
        buf.add(el.text)

        def flush() -> None:
            if not in_notes:
                self._emit_paragraph(buf)
            buf.reset()

        last_note: tuple[object, _Note] | None = None
        for ch in el:
            tag = _local(ch)
            if not tag or tag in _SKIP or (tag in _BLOCKISH and self._is_boiler(ch)):
                buf.add(ch.tail)
                continue
            if self._is_note(ch):
                flush()
                note = self._take_note(ch)
                last_note = (ch, note) if note is not None else None
                buf.add(ch.tail)
                continue
            if last_note is not None and self._is_note_continuation(ch, last_note[0]):
                flush()
                more = self._note_text(ch)
                if more:
                    last_note[1].text += " " + more
                buf.add(ch.tail)
                continue
            last_note = None
            if tag in _BLOCKISH:
                flush()
                self._block(ch, in_notes)
            elif not in_notes:
                self._gather_el(ch, buf, False, False)
            buf.add(ch.tail)
        flush()

    def _emit_paragraph(self, buf: _Buf) -> None:
        text = buf.text()
        if any(c.isalnum() for c in text):
            linkonly = buf.total > 0 and buf.link >= 0.9 * buf.total
            self.items.append(_Item("p", text, refs=buf.refs, linkonly=linkonly))

    def _block(self, el, in_notes: bool) -> None:
        tag = _local(el)
        self._anchor(el)
        if tag in _HEADINGS:
            buf = _Buf()
            self._in_heading = True
            self._gather(el, buf, False, in_notes)
            self._in_heading = False
            text = buf.text()
            if any(c.isalnum() for c in text):
                self.items.append(_Item("h", text, rank=int(tag[1]), refs=buf.refs))
        elif _etype(el) & _NOTE_CONTAINERS:
            self._flow(el, True)
        elif in_notes and tag in _NOTE_TAGS and el.get("id"):
            self._take_note(el)
        else:
            self._flow(el, in_notes)

    @staticmethod
    def _is_note_continuation(el, note_el) -> bool:
        """A later paragraph of a multi-paragraph note: same tag and class as the note, but no
        id, number or heading of its own (Gutenberg's Odyssey: <p class="footnote"> runs)."""
        cls = (el.get("class") or "").strip()
        return (
            "note" in cls.lower()  # never swallow story paragraphs sharing a generic class
            and _local(el) == _local(note_el)
            and cls == (note_el.get("class") or "").strip()
            and not el.get("id")
            and _find_lead_marker(el) is None
            and not any(_local(d) in _HEADINGS for d in el.iter())
        )

    def _note_text(self, el) -> str:
        buf = _Buf()
        self._gather(el, buf, False, True)
        return buf.text()

    def _take_note(self, el) -> _Note | None:
        keys = list(self.note_elems.get(el, []))
        if el.get("id"):
            keys.append((self.path, el.get("id")))
        if not keys:
            return None
        marker = _find_lead_marker(el)
        label = None
        self._markers = set()
        if marker is not None:
            self._markers.add(marker)
            label = _marker_label(_plain(marker))
        buf = _Buf()
        self._gather(el, buf, False, True)
        text = buf.text()
        if marker is not None:
            text = text.lstrip(" .:)]")
        self._markers = set()
        if not text:
            return None
        note = _Note(text, label)
        for key in keys:
            self.notes.setdefault(key, note)
        return note

    # -- inline level
    def _gather(self, el, buf: _Buf, link: bool, note: bool) -> None:
        """el's own text, its children and their tails (not el.tail)."""
        buf.add(el.text, link)
        for ch in el:
            self._gather_el(ch, buf, link, note)
            buf.add(ch.tail, link)

    def _gather_el(self, ch, buf: _Buf, link: bool, note: bool) -> None:
        tag = _local(ch)
        if not tag or tag in _SKIP or ch in self._markers:
            return
        if self._in_heading and "caption" in (ch.get("class") or "").lower().split():
            return  # illustration caption inside a heading, not part of the title
        if not note:
            self._anchor(ch)
        if tag == "br":
            buf.add(" ")
            return
        if tag == "sup":
            text = _plain(ch)
            refa = next((a for a in ch.iter() if _is_noteref(a)), None)
            if refa is not None and _plain(refa) == text:
                self._record_ref(refa, buf, note)
                return
            last = buf.last_char()
            if refa is None and _is_marker_text(text) and last and not last.isdigit():
                return  # bare superscript marker with no link
        elif tag == "a":
            if note and _is_backlink(ch):
                return
            if _is_noteref(ch):
                self._record_ref(ch, buf, note)
                return
            link = link or bool(ch.get("href"))
        if tag in _BLOCKISH:
            buf.add(" ")
            self._gather(ch, buf, link, note)
            buf.add(" ")
        else:
            self._gather(ch, buf, link, note)

    def _record_ref(self, a, buf: _Buf, note: bool) -> None:
        href = a.get("href") or ""
        if note or "#" not in href:
            return
        path, frag = _resolve(self.path, href)
        if frag:
            buf.refs.append(_Ref(path, frag, _marker_label(_plain(a))))


# ---- package / TOC ------------------------------------------------------------------------------
@dataclass
class _Entry:
    title: str
    level: int
    path: str
    frag: str | None
    pos: int = 0


class _Zip:
    """Case-tolerant, size-guarded access to the archive."""

    def __init__(self, zf: zipfile.ZipFile) -> None:
        self.zf = zf
        self.exact = {n: n for n in zf.namelist()}
        self.folded = {n.casefold(): n for n in zf.namelist()}

    def find(self, name: str) -> str | None:
        return self.exact.get(name) or self.folded.get(name.casefold())

    def read(self, name: str) -> bytes | None:
        real = self.find(name)
        if real is None:
            return None
        if self.zf.getinfo(real).file_size > _MAX_ENTRY_BYTES:
            log.warning("skipping oversized EPUB entry %s", real)
            return None
        return self.zf.read(real)


def _check_drm(z: _Zip) -> None:
    data = z.read("META-INF/encryption.xml")
    if data is None:
        return
    try:
        root = etree.fromstring(data, etree.XMLParser(resolve_entities=False, no_network=True))
    except etree.XMLSyntaxError:
        raise ExtractError("This EPUB is DRM-protected and cannot be read") from None
    for method in root.xpath("//*[local-name()='EncryptionMethod']"):
        if (method.get("Algorithm") or "") not in _FONT_OBFUSCATION:
            raise ExtractError("This EPUB is DRM-protected and cannot be read")


def _nav_entries(root, base: str) -> list[_Entry]:
    navs = [n for n in root.iter() if _local(n) == "nav"]
    chosen = next((n for n in navs if "toc" in _etype(n)), None)
    if chosen is None:
        chosen = next((n for n in navs if not _etype(n) & {"landmarks", "page-list"}), None)
    if chosen is None:
        return []
    out: list[_Entry] = []

    def walk(ol, level: int) -> None:
        for li in ol:
            if _local(li) != "li":
                continue
            label = next((c for c in li if _local(c) in ("a", "span")), None)
            if label is not None:
                link = label if _local(label) == "a" else next(
                    (d for d in li.iter() if _local(d) == "a" and d.get("href")), None
                )  # fmt: skip
                title = _plain(label)
                if title and link is not None and link.get("href"):
                    path, frag = _resolve(base, link.get("href"))
                    out.append(_Entry(title, level, path, frag))
            for sub in li:
                if _local(sub) == "ol":
                    walk(sub, level + 1)

    top = next((c for c in chosen.iter() if _local(c) == "ol"), None)
    if top is not None:
        walk(top, 0)
    return out


def _ncx_entries(root, base: str) -> list[_Entry]:
    out: list[_Entry] = []

    def walk(parent, level: int) -> None:
        for np in parent:
            if _local(np) != "navpoint":
                continue
            label = next((d for d in np.iter() if _local(d) == "text"), None)
            content = next((c for c in np if _local(c) == "content"), None)
            title = _plain(label) if label is not None else ""
            src = content.get("src") if content is not None else None
            if title and src:
                path, frag = _resolve(base, src)
                out.append(_Entry(title, level, path, frag))
            walk(np, level + 1)

    navmap = next((n for n in root.iter() if _local(n) == "navmap"), None)
    if navmap is not None:
        walk(navmap, 0)
    return out


# ---- assembly -----------------------------------------------------------------------------------
def _dup_heading_count(flat: list[_Item], pos: int, title: str, end: int) -> tuple[int, str | None]:
    """How many HTML headings starting at pos just repeat the TOC title (and so are dropped).

    Also returns the in-document heading text when the TOC title is that heading plus an
    illustration caption in front of it ("I hope he will. CHAPTER II."), else None."""
    want = _norm(title)
    if not want:
        return 0, None
    acc = ""
    for n, item in enumerate(flat[pos : min(pos + 4, end)], start=1):
        if item.kind != "h":
            # Some books set the divider ("Livre premier") as a styled paragraph, not an <h>.
            return (1, None) if n == 1 and acc == "" and _norm(item.text) == want else (0, None)
        acc += _norm(item.text)
        if acc.startswith(want):
            return n, None
        if n == 1 and len(acc) >= 3 and want.endswith(acc):
            clean_title = _clean(title)
            prefix = clean_title[: -len(item.text)] if clean_title.endswith(item.text) else ""
            if prefix.rstrip().endswith((".", "!", "?", "”", '"', "’", "»", "…")):
                return 1, item.text
        if not want.startswith(acc):
            return 0, None
    return 0, None


def _range_blocks(
    flat: list[_Item],
    start: int,
    end: int,
    subs: list[_Entry],
    notes: dict[tuple[str, str], _Note],
    emitted: set[tuple[str, str]],
    ctx0: int,
    front: bool,
    lo: int,
    hi: int,
) -> tuple[list[Block], set[int]]:
    """Blocks for flat[start:end]; also the ids of TOC entries that matched a real heading."""
    by_pos: dict[int, list[_Entry]] = defaultdict(list)
    for e in subs:
        by_pos[e.pos].append(e)
    plan: list[tuple] = []
    skip: set[int] = set()
    matched: set[int] = set()
    junk: tuple[str, int] | None = None  # a printed table of contents being dropped
    ctx = ctx0
    ranks: set[int] = set()
    for i in range(start, end):
        for e in by_pos.get(i, ()):
            if junk is not None and (junk[0] == "rank" or e.level <= junk[1]):
                junk = None
            if junk is not None:
                continue
            if e.level > 0 and _CONTENTS_TITLE.match(_norm_title(e.title)):
                junk = ("toc", e.level)
                continue
            plan.append(("toc", e))
            ctx = e.level
            n, repl = _dup_heading_count(flat, i, e.title, end)
            if n:
                matched.add(id(e))
                skip.update(range(i, i + n))
            if repl:
                e.title = repl
        item = flat[i]
        if junk is not None:
            if junk[0] == "rank" and item.kind == "h" and item.rank <= junk[1]:
                junk = None
            else:
                continue
        if i < lo or i >= hi:
            continue
        if i in skip:
            plan.append(("refs", item))
        elif item.kind == "h":
            if _CONTENTS_TITLE.match(_norm_title(item.text)):
                junk = ("rank", item.rank)
                continue
            plan.append(("h", item, ctx))
            ranks.add(item.rank)
            plan.append(("refs", item))
        elif (front and (item.linkonly or _is_toc_run(item.text))) or (
            item.linkonly and _is_toc_run(item.text)
        ):
            continue
        else:
            plan.append(("p", item))
            plan.append(("refs", item))
    order = sorted(ranks)
    blocks: list[Block] = []
    for step in plan:
        kind = step[0]
        if kind == "toc":
            blocks.append(Heading(step[1].title, step[1].level))
        elif kind == "h":
            blocks.append(Heading(step[1].text, step[2] + 1 + order.index(step[1].rank)))
        elif kind == "p":
            blocks.append(Paragraph(step[1].text))
        else:
            for ref in step[1].refs:
                key = (ref.path, ref.frag)
                note = notes.get(key)
                if note is None or key in emitted:
                    continue
                emitted.add(key)
                label = ref.label or note.label
                body = note.text
                if label:
                    body = re.sub(rf"^[\[(]?{re.escape(label)}[\])]?[.:)]?\s+", "", body)
                    body = f"{label}. {body}"
                blocks.append(Footnote(body))
    return blocks, matched


def _prune_empty_notes_headings(blocks: list[Block]) -> list[Block]:
    """Drop 'Notes' sub-headings whose bodies were moved out (nothing left to read under them)."""
    out: list[Block] = []
    for idx, b in enumerate(blocks):
        if idx > 0 and isinstance(b, Heading) and _is_notes_title(b.title):
            has_text = False
            for nxt in blocks[idx + 1 :]:
                if isinstance(nxt, Heading) and nxt.level <= b.level:
                    break
                if isinstance(nxt, Paragraph):
                    has_text = True
                    break
            if not has_text:
                continue
        out.append(b)
    return out


def _has_prose(blocks: list[Block]) -> bool:
    return any(isinstance(b, Paragraph) for b in blocks)


def extract_epub(path: Path, title_hint: str | None = None) -> Document:
    path = Path(path)
    try:
        zf = zipfile.ZipFile(path)
    except zipfile.BadZipFile as e:
        raise ExtractError(f"{path.name} is not a valid EPUB (not a zip file)") from e
    with zf:
        z = _Zip(zf)
        _check_drm(z)
        return _extract(z, path, title_hint)


def _extract(z: _Zip, path: Path, title_hint: str | None) -> Document:
    # --- container + OPF
    container = z.read("META-INF/container.xml")
    if container is None:
        raise ExtractError(f"{path.name} has no META-INF/container.xml (not an EPUB)")
    try:
        croot = etree.fromstring(container, etree.XMLParser(resolve_entities=False))
    except etree.XMLSyntaxError as e:
        raise ExtractError(f"{path.name} has an unreadable container.xml") from e
    rootfile = croot.xpath("//*[local-name()='rootfile']/@full-path")
    opf_name = z.find(unquote(rootfile[0])) if rootfile else None
    opf_data = z.read(opf_name) if opf_name else None
    if opf_name is None or opf_data is None:
        raise ExtractError(f"{path.name} has no readable package (OPF) file")
    try:
        opf = etree.fromstring(opf_data, etree.XMLParser(resolve_entities=False))
    except etree.XMLSyntaxError as e:
        raise ExtractError(f"{path.name} has an unreadable package (OPF) file") from e

    def meta(name: str) -> str | None:
        found = opf.xpath(f"//*[local-name()='metadata']/*[local-name()='{name}']")
        text = _plain(found[0]) if found else ""
        return text or None

    title = meta("title") or (title_hint or "").strip() or path.stem
    author = meta("creator")
    language = _map_language(meta("language"))

    manifest: dict[str, tuple[str, str, set[str]]] = {}
    for item in opf.xpath("//*[local-name()='manifest']/*[local-name()='item']"):
        href, iid = item.get("href"), item.get("id")
        if href and iid:
            full = _resolve(opf_name, href)[0]
            props = set((item.get("properties") or "").split())
            mtype = (item.get("media-type") or "").lower()
            manifest[iid] = (z.find(full) or full, mtype, props)

    def is_markup(name: str, mtype: str) -> bool:
        return mtype in _MARKUP_TYPES or name.lower().endswith((".xhtml", ".html", ".htm"))

    linear: list[str] = []
    for ref in opf.xpath("//*[local-name()='spine']/*[local-name()='itemref']"):
        entry = manifest.get(ref.get("idref") or "")
        if (
            entry
            and ref.get("linear") != "no"
            and is_markup(entry[0], entry[1])
            and entry[0] not in linear
        ):
            linear.append(entry[0])
    if not linear:
        raise ExtractError(f"{path.name} contains no readable text")

    # --- parse every markup file (notes may live in non-linear files)
    docs: dict[str, object] = {}
    for name, mtype, _props in manifest.values():
        if is_markup(name, mtype) and name not in docs:
            data = z.read(name)
            if data is None:
                continue
            try:
                docs[name] = _parse_markup(data)
            except (ValueError, etree.LxmlError) as e:
                log.warning("skipping unreadable %s: %s", name, e)

    cover = _find_cover(z, opf, opf_name, manifest, docs)

    # --- noteref targets -> note body elements
    id_index: dict[str, dict[str, object]] = {}
    for name, root in docs.items():
        ids: dict[str, object] = {}
        for el in root.iter():
            if isinstance(el.tag, str):
                if el.get("id"):
                    ids.setdefault(el.get("id"), el)
                if _local(el) == "a" and el.get("name"):
                    ids.setdefault(el.get("name"), el)
        id_index[name] = ids
    cands = []  # forward references only: (anchor, target path, fragment, target element)
    for name, root in docs.items():
        for a in root.iter():
            if not isinstance(a.tag, str) or not _is_noteref(a) or "#" not in (a.get("href") or ""):
                continue
            tpath, frag = _resolve(name, a.get("href"))
            tpath = z.find(tpath) or tpath
            elem = id_index.get(tpath, {}).get(frag or "")
            if elem is not None and not _is_backlink_ref(a, elem, name, id_index, z):
                cands.append((a, tpath, frag, elem))
    forward = {c[0] for c in cands}
    note_elems: dict[object, list[tuple[str, str]]] = {}
    self_target: set[object] = set()
    for _a, tpath, frag, elem in cands:
        block = _note_block(elem, forward)
        if block is not None:
            keys = note_elems.setdefault(block, [])
            if (tpath, frag) not in keys:
                keys.append((tpath, frag))
            if block is elem:
                self_target.add(block)
    for block in [b for b, k in note_elems.items() if len(k) > 1 and b not in self_target]:
        del note_elems[block]  # ambiguous container: leave it in the flow

    # --- walk
    walkers: dict[str, _DocWalker] = {}
    notes: dict[tuple[str, str], _Note] = {}
    for name, root in docs.items():
        w = _DocWalker(name, root, note_elems)
        try:
            w.run()
        except RecursionError:
            log.warning("skipping %s: nesting too deep", name)
            continue
        walkers[name] = w
        for key, note in w.notes.items():
            notes.setdefault(key, note)
    spine = [n for n in linear if n in walkers]
    if not spine:
        raise ExtractError(f"{path.name} contains no readable text")
    flat: list[_Item] = []
    offset: dict[str, int] = {}
    for name in spine:
        offset[name] = len(flat)
        flat.extend(walkers[name].items)

    # --- TOC
    entries = _read_toc(z, opf, manifest, opf_name, docs)
    kept: list[_Entry] = []
    for e in entries:
        e.path = z.find(e.path) or e.path
        if e.path in offset:
            walker = walkers[e.path]
            e.pos = offset[e.path] + (walker.anchors.get(e.frag, 0) if e.frag else 0)
            kept.append(e)
    entries = sorted(kept, key=lambda e: e.pos)
    prev = -1
    for e in entries:
        e.level = max(0, min(e.level, prev + 1))
        prev = e.level
    tops = [e for e in entries if e.level == 0]
    if len(tops) == 1 and sum(e.level == 1 for e in entries) >= 2:
        entries = [e for e in entries if e is not tops[0]]  # a lone book-title wrapper
        for e in entries:
            e.level -= 1
    if not any(e.level == 0 for e in entries):
        entries = _fallback_entries(spine, walkers, offset)
    if not entries:
        raise ExtractError(f"{path.name} contains no readable text")

    # Project Gutenberg wraps the book in START/END markers; nothing outside them is the book.
    lo, hi = 0, len(flat)
    for i, it in enumerate(flat[: len(flat) // 2]):
        if _PG_START.search(it.text):
            lo = i + 1
            break
    for i in range(max(lo, len(flat) // 2), len(flat)):
        if _PG_END.search(flat[i].text):
            hi = i
            break
    chapters = _chapters(entries, flat, notes, lo, hi)
    if not any(_has_prose(c.blocks) for c in chapters):
        raise ExtractError(f"{path.name} contains no readable text")
    return Document(title=title, author=author, source_type="epub", chapters=chapters,
                    language=language, cover=cover)  # fmt: skip


# ---- cover ---------------------------------------------------------------------------------------
_XLINK_HREF = "{http://www.w3.org/1999/xlink}href"
_IMAGE_EXT = (".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tif", ".tiff")
_COVER_PAGE_MAX_TEXT = 40  # a cover page may carry a short alt-like caption, nothing more


def _is_image(name: str, mtype: str) -> bool:
    if mtype == "image/svg+xml":
        return False  # not decodable without a renderer
    return mtype.startswith("image/") or name.lower().endswith(_IMAGE_EXT)


def _page_images(root, base: str) -> list[str]:
    found: list[str] = []
    for el in root.iter():
        tag = _local(el)
        if tag == "img":
            src = el.get("src")
        elif tag == "image":  # <svg><image xlink:href=...> cover pages
            src = el.get(_XLINK_HREF) or el.get("href") or el.get("xlink:href")
        else:
            continue
        if src and not src.strip().lower().startswith("data:"):
            found.append(_resolve(base, src)[0])
    return found


def _page_body_text(root) -> str:
    body = next((el for el in root.iter() if _local(el) == "body"), root)
    return _plain(body)


def _cover_from_page(z: _Zip, name: str, docs: dict, single_only: bool) -> bytes | None:
    root = docs.get(z.find(name) or name)
    if root is None:
        return None
    imgs = _page_images(root, name)
    if not imgs or (single_only and len(imgs) != 1):
        return None
    if single_only and len(_page_body_text(root)) > _COVER_PAGE_MAX_TEXT:
        return None
    return z.read(imgs[0])


def _find_cover(z: _Zip, opf, opf_name: str, manifest: dict, docs: dict) -> bytes | None:
    """Raw cover image bytes (ARCHITECTURE.md §2.1), or None. Never raises."""
    try:
        return _find_cover_inner(z, opf, opf_name, manifest, docs)
    except Exception as e:  # noqa: BLE001 - a cover is optional; never fail the book over it
        log.info("EPUB cover lookup failed: %s", e)
        return None


def _find_cover_inner(z: _Zip, opf, opf_name: str, manifest: dict, docs: dict) -> bytes | None:
    # 1. EPUB 3: manifest item with properties="cover-image"
    for name, mtype, props in manifest.values():
        if "cover-image" in props and _is_image(name, mtype) and (data := z.read(name)):
            return data
    # 2. EPUB 2: <meta name="cover" content="<item id>"> (some books put the href there)
    for m in opf.xpath("//*[local-name()='metadata']/*[local-name()='meta'][@name='cover']"):
        ref = (m.get("content") or "").strip()
        entry = manifest.get(ref)
        name, mtype = (entry[0], entry[1]) if entry else (_resolve(opf_name, ref)[0], "")
        if ref and _is_image(name, mtype) and (data := z.read(name)):
            return data
    # 3. guide <reference type="cover"> / nav landmarks epub:type="cover": a page or an image
    pages: list[str] = []
    for r in opf.xpath("//*[local-name()='guide']/*[local-name()='reference']"):
        if (r.get("type") or "").strip().lower() == "cover" and r.get("href"):
            pages.append(_resolve(opf_name, r.get("href"))[0])
    for name, _mtype, props in manifest.values():
        root = docs.get(name)
        if "nav" not in props or root is None:
            continue
        for nav in (el for el in root.iter() if _local(el) == "nav"):
            if "landmarks" not in _etype(nav):
                continue
            for a in (el for el in nav.iter() if _local(el) == "a"):
                if "cover" in _etype(a) and a.get("href"):
                    pages.append(_resolve(name, a.get("href"))[0])
    for page in pages:
        if _is_image(page, ""):
            data = z.read(page)
        else:
            data = _cover_from_page(z, page, docs, single_only=False)
        if data:
            return data
    # 4. the first spine document, when its body is just one image
    for ref in opf.xpath("//*[local-name()='spine']/*[local-name()='itemref']")[:1]:
        entry = manifest.get(ref.get("idref") or "")
        if entry:
            return _cover_from_page(z, entry[0], docs, single_only=True)
    return None


def _read_toc(z: _Zip, opf, manifest, opf_name: str, docs: dict) -> list[_Entry]:
    entries: list[_Entry] = []
    for name, mtype, props in manifest.values():
        if "nav" in props and name in docs:
            entries = _nav_entries(docs[name], name)
            break
    if entries:
        return entries
    ncx = None
    toc_id = next(iter(opf.xpath("//*[local-name()='spine']/@toc")), None)
    if toc_id and toc_id in manifest:
        ncx = manifest[toc_id][0]
    else:
        ncx = next((n for n, m, _ in manifest.values() if m == "application/x-dtbncx+xml"), None)
    data = z.read(ncx) if ncx else None
    if data is None:
        return []
    try:
        return _ncx_entries(etree.fromstring(data, etree.XMLParser(resolve_entities=False)), ncx)
    except etree.XMLSyntaxError:
        return []


def _fallback_entries(
    spine: list[str], walkers: dict[str, _DocWalker], offset: dict[str, int]
) -> list[_Entry]:
    out: list[_Entry] = []
    for name in spine:
        w = walkers[name]
        head = next((i.text for i in w.items if i.kind == "h" and i.rank <= 2), None)
        title = head or w.doc_title or ""
        out.append(_Entry(title, 0, name, None, offset[name]))
    return out


def _chapters(
    entries: list[_Entry],
    flat: list[_Item],
    notes,
    lo: int,
    hi: int,
) -> list[Chapter]:
    total = len(flat)
    tops = [e for e in entries if e.level == 0]
    emitted: set[tuple[str, str]] = set()
    chapters: list[Chapter] = []
    if not tops:
        return chapters

    first = tops[0].pos
    if first > 0:
        blocks, _ = _range_blocks(flat, 0, first, [], notes, emitted, -1, True, lo, hi)
        prose = sum(len(b.text) for b in blocks if isinstance(b, Paragraph))
        if prose >= _FRONT_MATTER_MIN_CHARS:
            chapters.append(Chapter(None, 0, _prune_empty_notes_headings(blocks)))

    for k, top in enumerate(tops):
        end = tops[k + 1].pos if k + 1 < len(tops) else total
        if _is_notes_title(top.title) or _is_junk_title(top.title):
            # Endnote chapters (bodies were harvested via the references), contents pages,
            # imprints and licences are not read aloud.
            continue
        subs = [e for e in entries if top.pos <= e.pos < end and (e is top or e.level > 0)]
        if not top.title.strip():
            subs = [e for e in subs if e is not top]
        blocks, matched = _range_blocks(flat, top.pos, end, subs, notes, emitted, 0, False, lo, hi)
        title = _clean(top.title) or None
        if _has_prose(blocks):
            chapters.append(Chapter(title, 0, _prune_empty_notes_headings(blocks)))
        elif id(top) in matched and blocks:
            # A "Livre premier" style divider: keep it so the TOC keeps its level.
            chapters.append(Chapter(title, 0, blocks))
    return chapters
