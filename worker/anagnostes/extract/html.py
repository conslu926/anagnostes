"""HTML extractor (local .html files and fetched pages): trafilatura for the article body, lxml
for footnote pre-processing and the fallback walk."""

from __future__ import annotations

import base64
import binascii
import codecs
import logging
import os
import re
from pathlib import Path, PureWindowsPath
from urllib.parse import unquote, unquote_to_bytes, urlsplit

import lxml.html
import trafilatura
from lxml import etree

from anagnostes.extract import ExtractError
from anagnostes.extract.text import chapters_from_blocks  # same split rule as Markdown
from anagnostes.models import (
    Block,
    Chapter,
    Document,
    Footnote,
    Heading,
    Lang,
    Paragraph,
    SourceType,
)

log = logging.getLogger(__name__)

MIN_BODY_CHARS = 200
MAX_HTML_BYTES = 10 * 1024 * 1024
MAX_PARAGRAPH_CHARS = 5000
LONG_PAGE_CHARS = 25_000  # below this a page stays one chapter

_SYMBOLS = "*†‡§¶"
_MARK_TEXT = re.compile(r"^[\s\d\[\]()]*$")
_BACKLINKS = re.compile(r"[↩↵↑^]️?")
_NOTE_TYPES = ("footnote", "endnote", "rearnote")
_NOTE_ROLES = ("doc-footnote", "doc-endnote", "doc-endnotes", "doc-footnotes")
_DROP_FALLBACK = ("nav", "header", "footer", "aside", "script", "style", "form", "noscript")


def _ws(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace("\xa0", " ")).strip()


def _norm(text: str) -> str:
    return "".join(ch for ch in text.casefold() if ch.isalnum())


# ---- decoding -----------------------------------------------------------------------------------
_META_CHARSET = re.compile(rb"""charset\s*=\s*["']?\s*([A-Za-z0-9_\-:.]+)""", re.IGNORECASE)


def _decode(data: bytes) -> str:
    for bom, enc in (
        (codecs.BOM_UTF8, "utf-8-sig"),
        (codecs.BOM_UTF16_LE, "utf-16"),
        (codecs.BOM_UTF16_BE, "utf-16"),
    ):
        if data.startswith(bom):
            return data.decode(enc, errors="replace")
    m = _META_CHARSET.search(data[:4096])
    if m:
        try:
            return data.decode(m.group(1).decode("ascii"))
        except (LookupError, UnicodeDecodeError):
            pass
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("cp1252", errors="replace")


def _parse(html: str) -> lxml.html.HtmlElement:
    html = re.sub(r"^\s*<\?xml[^>]*\?>", "", html)  # lxml refuses str with an encoding declaration
    try:
        return lxml.html.fromstring(html)
    except (etree.ParserError, ValueError) as e:
        raise ExtractError("No article text found (paywalled or script-only page?)") from e


def _page_url(root: lxml.html.HtmlElement) -> str | None:
    for el in root.xpath("//link[@rel='canonical'][@href]"):
        return el.get("href")
    for el in root.xpath("//meta[@property='og:url'][@content]"):
        return el.get("content")
    return None


# ---- footnote pre-processing --------------------------------------------------------------------
def _is_marker(el: lxml.html.HtmlElement) -> bool:
    if el.tag == "a":
        cls = (el.get("class") or "").split()
        return el.get("role") == "doc-noteref" or "footnote-ref" in cls or "footnote" in cls
    if el.tag != "sup":
        return False
    if el.get("role") == "doc-noteref" or "reference" in (el.get("class") or "").split():
        return True
    text = _ws(el.text_content())
    links = el.xpath(".//a[@href]")
    if links:
        return bool(_MARK_TEXT.match(text)) or all(c in _SYMBOLS + " []()" for c in text)
    return bool(text) and all(c in _SYMBOLS + " " for c in text)  # bare *, †: not "10<sup>2</sup>"


def _marker_target(el: lxml.html.HtmlElement) -> str | None:
    link = el if el.tag == "a" else next(iter(el.xpath(".//a[@href]")), None)
    href = link.get("href") if link is not None else None
    if href and "#" in href:
        return href.rsplit("#", 1)[1] or None
    return None


def _is_container(el: lxml.html.HtmlElement) -> bool:
    cls = set((el.get("class") or "").split())
    if el.get("role") in ("doc-endnotes", "doc-footnotes"):
        return True
    if el.tag in ("ol", "ul", "div", "section", "aside"):
        return bool(cls & {"references", "footnotes", "endnotes"}) and not cls & {"reflist-hidden"}
    return False


def _is_note_body(el: lxml.html.HtmlElement) -> bool:
    if el.get("role") in ("doc-footnote", "doc-endnote"):
        return True
    return any(t in (el.get("epub:type") or "").split() for t in _NOTE_TYPES)


def _note_text(el: lxml.html.HtmlElement) -> str:
    return _ws(_BACKLINKS.sub("", el.text_content()))


def _labelled(label: str, text: str) -> str:
    text = re.sub(rf"^\[?{re.escape(label)}\]?[.):]?\s+", "", text)
    return f"{label}. {text}" if text else ""


def _strip_footnotes(root: lxml.html.HtmlElement) -> list[str]:
    """Remove note markers and bodies from the tree; return the bodies as 'N. text' strings."""
    markers = [el for el in root.iter("a", "sup") if _is_marker(el)]
    labels: dict[str, str] = {}
    for m in markers:
        target = _marker_target(m)
        label = re.sub(r"[\[\]()\s]", "", m.text_content())
        if target and label and target not in labels:
            labels[target] = label

    bodies: list[tuple[lxml.html.HtmlElement, bool]] = []  # (element, is_container)
    for el in root.iter():
        if not isinstance(el.tag, str):
            continue
        if _is_container(el):
            bodies.append((el, True))
        elif _is_note_body(el) or (
            el.get("id") in labels and el.tag in ("li", "div", "aside", "p")
        ):
            bodies.append((el, False))

    taken: list[lxml.html.HtmlElement] = []
    notes: list[str] = []
    for el, container in bodies:
        if any(a in taken for a in el.iterancestors()):
            continue
        taken.append(el)
        if container:
            items = el.xpath("./li") or el.xpath(".//li") or el.xpath("./p | ./div")
            for n, item in enumerate(items, 1):
                if txt := _labelled(str(n), _note_text(item)):
                    notes.append(txt)
        else:
            label = labels.get(el.get("id") or "") or str(len(notes) + 1)
            if txt := _labelled(label, _note_text(el)):
                notes.append(txt)
    for el in taken:
        if el.getparent() is not None:
            el.drop_tree()
    for m in markers:
        if m.getparent() is None:
            continue
        parent = m.getparent()
        # A link wrapped in a lone <sup> would leave an empty <sup> behind: drop the wrapper.
        if (
            m.tag == "a"
            and parent.tag == "sup"
            and _ws(parent.text_content()) == _ws(m.text_content())
        ):
            parent.drop_tree()
        else:
            m.drop_tree()
    return notes


# ---- pre-processing helpers ---------------------------------------------------------------------
_SUPER = str.maketrans(
    "0123456789+-\u2212n",
    "\u2070\u00b9\u00b2\u00b3\u2074\u2075\u2076\u2077\u2078\u2079\u207a\u207b\u207b\u207f",
)
_EXPONENT = re.compile(r"^[0-9+\-\u2212n]+$")
_BLOCK_TAGS = {
    "p",
    "div",
    "ul",
    "ol",
    "li",
    "blockquote",
    "table",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "pre",
    "section",
    "article",
    "hr",
    "dl",
    "figure",
}
_BR_PARENTS = {"body", "div", "td", "font", "article", "section", "main", "blockquote", "center"}


def _exponents_to_unicode(root: lxml.html.HtmlElement) -> None:
    """10<sup>2</sup> -> 10\u00b2, so the exponent survives text flattening."""
    for sup in list(root.iter("sup")):
        text = _ws(sup.text_content())
        parent = sup.getparent()
        if parent is None or sup.xpath(".//a") or not text or not _EXPONENT.match(text):
            continue
        prev = sup.getprevious()
        if prev is None:
            before = parent.text or ""
        else:
            before = prev.tail or prev.text_content()
        if not before or not before[-1].isalnum():
            continue
        new = text.translate(_SUPER) + (sup.tail or "")
        if prev is None:
            parent.text = (parent.text or "") + new
        else:
            prev.tail = (prev.tail or "") + new
        parent.remove(sup)


def _unwrap_heading_divs(root: lxml.html.HtmlElement) -> None:
    """<div class="mw-heading"><h2>..</h2><span>[edit]</span></div>: trafilatura treats such a
    wrapper as link-heavy boilerplate and drops the heading, so replace the wrapper by the heading."""
    for el in list(root.iter("span")):
        if "mw-editsection" in (el.get("class") or "") and el.getparent() is not None:
            el.drop_tree()
    for h in list(root.iter("h1", "h2", "h3", "h4", "h5", "h6")):
        parent = h.getparent()
        if parent is None or parent.tag != "div" or parent.getparent() is None:
            continue
        if any(k is not h and k.tag in _BLOCK_TAGS for k in parent):
            continue
        if _ws(parent.text_content()) != _ws(h.text_content()):
            continue
        h.tail = parent.tail
        parent.getparent().replace(parent, h)


def _is_br_run(kids: list, i: int) -> bool:
    k = kids[i]
    return k.tag == "br" and not _ws(k.tail or "") and i + 1 < len(kids) and kids[i + 1].tag == "br"


def _flush(out: list, text: str, seg: list) -> tuple[str, list]:
    if _ws(text) or any(_ws(e.text_content()) or e.tag == "img" for e in seg):
        p = lxml.html.Element("p")
        p.text = text
        for e in seg:
            p.append(e)
        out.append(p)
    return "", []


def _brs_to_paragraphs(root: lxml.html.HtmlElement) -> None:
    """Pages that separate paragraphs with <br><br> (no <p>): wrap each run of text in a <p>."""
    for parent in list(root.iter()):
        if not isinstance(parent.tag, str) or parent.tag not in _BR_PARENTS:
            continue
        kids = list(parent)
        if not any(_is_br_run(kids, i) for i in range(len(kids))):
            continue
        out: list = []
        seg_text = parent.text or ""
        seg: list = []

        i = 0
        while i < len(kids):
            k = kids[i]
            if _is_br_run(kids, i):
                while (
                    i < len(kids)
                    and kids[i].tag == "br"
                    and (_is_br_run(kids, i) or (i > 0 and kids[i - 1].tag == "br"))
                ):
                    last = kids[i]
                    i += 1
                    if not (i < len(kids) and kids[i].tag == "br" and not _ws(last.tail or "")):
                        break
                seg_text, seg = _flush(out, seg_text, seg)
                seg_text = last.tail or ""
                continue
            if isinstance(k.tag, str) and k.tag in _BLOCK_TAGS:
                seg_text, seg = _flush(out, seg_text, seg)
                tail, k.tail = k.tail, None
                out.append(k)
                seg_text = tail or ""
            else:
                seg.append(k)
            i += 1
        seg_text, seg = _flush(out, seg_text, seg)
        for k in kids:
            if k.getparent() is parent:
                parent.remove(k)
        parent.text = None
        for e in out:
            parent.append(e)


def _split_long(text: str) -> list[str]:
    if len(text) <= MAX_PARAGRAPH_CHARS:
        return [text]
    sentences = re.split(r"(?<=[.!?\u2026])\s+(?=[\"'\u201c(\[]?[A-Z\u00c0-\u00dd0-9])", text)
    pieces: list[str] = []
    cur = ""
    for s in sentences:
        while len(s) > MAX_PARAGRAPH_CHARS:  # no sentence boundary: cut at a space
            cut = s.rfind(" ", 0, MAX_PARAGRAPH_CHARS)
            cut = cut if cut > 0 else MAX_PARAGRAPH_CHARS
            if cur:
                pieces.append(cur)
                cur = ""
            pieces.append(s[:cut].strip())
            s = s[cut:].strip()
        if cur and len(cur) + len(s) + 1 > MAX_PARAGRAPH_CHARS // 2:
            pieces.append(cur)
            cur = s
        else:
            cur = f"{cur} {s}".strip()
    if cur:
        pieces.append(cur)
    return [p for p in pieces if p]


_BAD_AUTHOR = re.compile(
    r"control|database|contributor|wikipedia|wikimedia|staff|editor(?:s|ial)?\b|admin",
    re.IGNORECASE,
)


def _clean_author(author: str | None, url: str | None) -> str | None:
    if not author:
        return None
    if url and re.search(r"(?:wikipedia|wikimedia|wikisource|wikibooks)\.org", url, re.IGNORECASE):
        return None
    if (
        len(author.split()) > 6
        or not any(c.isalpha() for c in author)
        or _BAD_AUTHOR.search(author)
    ):
        return None
    return author


def _check_texty(raw: list[tuple[str, int, str]]) -> None:
    text = "".join(t for _, _, t in raw)
    chars = [c for c in text if not c.isspace()]
    if chars and sum(c.isalpha() for c in chars) / len(chars) < 0.5:
        raise ExtractError("This does not look like a text page")


# ---- trafilatura XML -> blocks ------------------------------------------------------------------
def _el_text(el: etree._Element) -> str:
    return _ws(" ".join(el.itertext()) if el.tag == "item" else "".join(el.itertext()))


def _walk_xml(el: etree._Element, out: list[tuple[str, int, str]]) -> None:
    """Append ('h', rank, text) / ('p', 0, text) in document order."""
    for child in el:
        tag = child.tag
        if not isinstance(tag, str):
            continue
        if tag == "head":
            rank = 2
            if m := re.fullmatch(r"h([1-6])", child.get("rend") or ""):
                rank = int(m.group(1))
            if text := _el_text(child):
                out.append(("h", rank, text))
        elif tag in ("list", "div", "main", "body", "article", "section"):
            _walk_xml(child, out)
        elif tag == "quote" and len(child) and any(c.tag in ("p", "quote", "list") for c in child):
            if child.text and _ws(child.text):
                out.append(("p", 0, _ws(child.text)))
            _walk_xml(child, out)
        elif tag == "table":
            continue
        elif text := _el_text(child):
            out.append(("p", 0, text))


def _blocks_from_raw(raw: list[tuple[str, int, str]], title: str | None) -> list[Block]:
    if title:
        for i, (kind, _, text) in enumerate(raw):
            if kind == "h":
                if _norm(text) == _norm(title):
                    del raw[i]
                break
            if kind == "p" and len(text) > 80:
                break  # only a heading at the very top can be the title
    ranks = [r for k, r, _ in raw if k == "h"]
    base = min(ranks) if ranks else 0
    blocks: list[Block] = []
    for k, r, t in raw:
        if k == "h":
            blocks.append(Heading(t, r - base))
        else:
            blocks.extend(Paragraph(piece) for piece in _split_long(t))
    return blocks


def _trafilatura_raw(html: str, url: str | None) -> tuple[list[tuple[str, int, str]], dict]:
    xml = trafilatura.extract(
        html,
        url=url,
        output_format="xml",
        include_formatting=True,
        with_metadata=True,
        include_comments=False,
        include_tables=False,
    )
    if not xml:
        return [], {}
    root = etree.fromstring(xml.encode("utf-8"))
    main = root.find("main")
    raw: list[tuple[str, int, str]] = []
    if main is not None:
        _walk_xml(main, raw)
    return raw, dict(root.attrib)


# ---- fallback walk ------------------------------------------------------------------------------
def _fallback_raw(root: lxml.html.HtmlElement) -> list[tuple[str, int, str]]:
    for tag in _DROP_FALLBACK:
        for el in list(root.iter(tag)):
            if el.getparent() is not None:
                el.drop_tree()
    holder = next(iter(root.xpath("//article")), None)
    if holder is None:
        holder = next(iter(root.xpath("//main")), None)
    if holder is None:
        holder = next(iter(root.xpath("//body")), root)
    raw: list[tuple[str, int, str]] = []
    for el in holder.iter("h1", "h2", "h3", "h4", "h5", "h6", "p", "li"):
        if el.tag == "li" and el.xpath(".//p"):
            continue
        text = _ws(el.text_content())
        if not text:
            continue
        if el.tag[0] == "h":
            raw.append(("h", int(el.tag[1]), text))
        else:
            raw.append(("p", 0, text))
    return raw


def _map_lang(code: str | None) -> Lang | None:
    c = (code or "").strip().lower().replace("_", "-")
    if c == "fr" or c.startswith("fr-"):
        return "fr"
    if c == "en" or c.startswith("en-"):
        return "en"
    return None


def _text_len(blocks: list[Block]) -> int:
    return sum(len(b.text) for b in blocks if isinstance(b, Paragraph))


def html_to_document(
    html: str,
    *,
    url: str | None,
    title_hint: str | None,
    source_type: SourceType = "html",
) -> Document:
    if len(html) > MAX_HTML_BYTES:
        raise ExtractError("The page is too large (over 10 MB of HTML)")
    root = _parse(html)
    html_lang = root.get("lang") or root.get("xml:lang")
    page_title = _ws(root.findtext(".//title") or "")
    notes = _strip_footnotes(root)
    _unwrap_heading_divs(root)
    _exponents_to_unicode(root)
    _brs_to_paragraphs(root)
    clean = lxml.html.tostring(root, encoding="unicode")

    raw, meta = _trafilatura_raw(clean, url)
    title = _ws(meta.get("title") or "") or None
    author = _clean_author(_ws(meta.get("author") or "") or None, url)
    lang = _map_lang(meta.get("language")) or _map_lang(html_lang)

    if sum(len(t) for k, _, t in raw if k == "p") < MIN_BODY_CHARS:
        log.info("trafilatura found no body; using the fallback walk")
        raw = _fallback_raw(_parse(clean))
        if title is None:
            h1 = next((t for k, r, t in raw if k == "h" and r == 1), None)
            title = h1 or page_title or None
        if sum(len(t) for k, _, t in raw if k == "p") < MIN_BODY_CHARS:
            raise ExtractError("No article text found (paywalled or script-only page?)")

    _check_texty(raw)
    title = title or (title_hint or "").strip() or "Untitled article"
    blocks = _blocks_from_raw(raw, title)
    if _text_len(blocks) >= LONG_PAGE_CHARS:
        chapters = chapters_from_blocks(blocks)
    else:
        chapters = [Chapter(None, 0, blocks)]
    chapters[-1].blocks.extend(Footnote(n) for n in notes)
    return Document(
        title=title,
        author=author,
        source_type=source_type,
        chapters=chapters,
        language=lang,
    )


# ---- cover --------------------------------------------------------------------------------------
MAX_COVER_BYTES = 5 * 1024 * 1024
MIN_COVER_WIDTH = 300
_META_IMAGE_KEYS = ("og:image", "og:image:url", "og:image:secure_url", "twitter:image",
                    "twitter:image:src")  # fmt: skip


def meta_image(root: lxml.html.HtmlElement) -> str | None:
    """The page's og:image / twitter:image value, as written (may be relative)."""
    found: dict[str, str] = {}
    for el in root.iter("meta"):
        key = (el.get("property") or el.get("name") or "").strip().lower()
        content = (el.get("content") or "").strip()
        if key in _META_IMAGE_KEYS and content and key not in found:
            found[key] = content
    return next((found[k] for k in _META_IMAGE_KEYS if k in found), None)


def decode_data_uri(uri: str) -> bytes | None:
    """Bytes of a data: URI (base64 or percent-encoded), or None."""
    m = re.match(r"data:([^,]*),(.*)$", uri.strip(), re.IGNORECASE | re.DOTALL)
    if not m or len(m.group(2)) > MAX_COVER_BYTES * 2:
        return None
    try:
        if m.group(1).lower().endswith(";base64"):
            data = base64.b64decode(re.sub(r"\s+", "", m.group(2)))
        else:
            data = unquote_to_bytes(m.group(2))
    except (binascii.Error, ValueError):
        return None
    return data if 0 < len(data) <= MAX_COVER_BYTES else None


def _safe_relative(rel: str) -> bool:
    """True only for a plain relative path that stays inside the folder. Checked on the DECODED
    path: "%5C%5Chost%5Cshare" is a UNC path, and resolving one opens an SMB connection."""
    if not rel or "\x00" in rel or ":" in rel or rel.startswith(("/", "\\")):
        return False
    win = PureWindowsPath(rel)
    if win.drive or win.root or win.anchor:
        return False
    return not os.path.normpath(rel).startswith("..")


def _local_image(src: str | None, base_dir: Path) -> bytes | None:
    """A data: URI or a relative path inside the HTML file's folder. Never the network."""
    src = (src or "").strip()
    if not src:
        return None
    if src.lower().startswith("data:"):
        return decode_data_uri(src)
    parts = urlsplit(src)
    if parts.scheme or parts.netloc:
        return None  # remote, protocol-relative or file:// - not "next to the HTML"
    rel = unquote(parts.path)
    if not _safe_relative(rel):
        return None
    try:
        base = base_dir.resolve()
        target = (base / rel).resolve()
        if not target.is_relative_to(base) or not target.is_file():
            return None
        if target.stat().st_size > MAX_COVER_BYTES:
            return None
        return target.read_bytes()
    except OSError:
        return None


def _declared_width(img: lxml.html.HtmlElement) -> int | None:
    m = re.match(r"\s*(\d+)\s*(?:px)?\s*$", img.get("width") or "")
    return int(m.group(1)) if m else None


def local_cover(html: str, base_dir: Path) -> bytes | None:
    """Cover for a local HTML file: og:image if it is local or data:, else the first <img> in the
    article body that is at least 300 px wide (when its width is known). Never raises."""
    from anagnostes.cover import image_size

    try:
        root = _parse(html)
        if data := _local_image(meta_image(root), base_dir):
            return data
        holder = next(iter(root.xpath("//article")), None)
        if holder is None:
            holder = next(iter(root.xpath("//main")), None)
        if holder is None:
            holder = next(iter(root.xpath("//body")), root)
        for img in holder.iter("img"):
            width = _declared_width(img)
            if width is not None and width < MIN_COVER_WIDTH:
                continue
            data = _local_image(img.get("src"), base_dir)
            if data is None:
                continue
            size = image_size(data)
            if size is not None and size[0] < MIN_COVER_WIDTH:
                continue
            return data
    except Exception as e:  # noqa: BLE001 - a cover is optional
        log.info("HTML cover lookup failed: %s", e)
    return None


def extract_html(path: Path, title_hint: str | None = None) -> Document:
    path = Path(path)
    if path.stat().st_size > MAX_HTML_BYTES:
        raise ExtractError("The page is too large (over 10 MB of HTML)")
    html = _decode(path.read_bytes())
    url = None
    try:
        url = _page_url(_parse(html))
    except ExtractError:
        pass
    if url and not re.match(r"^https?://", url, re.IGNORECASE):
        url = None
    doc = html_to_document(html, url=url, title_hint=title_hint or path.stem)
    doc.cover = local_cover(html, path.parent)
    return doc
