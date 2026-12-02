"""Document -> ItemPlan: choose engine/voice, split into parts, build sentence units and the TOC."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

from anagnostes import ids
from anagnostes.config import Config
from anagnostes.models import (
    Block,
    Chapter,
    Document,
    Footnote,
    FootnoteUnit,
    Heading,
    ItemHints,
    ItemPlan,
    Lang,
    Paragraph,
    PartPlan,
    Segment,
    SentenceUnit,
    TocEntry,
    Unit,
)
from anagnostes.scheduler import PDF_BOOK_PAGES
from anagnostes.text import clean
from anagnostes.text.dialogue import split_dialogue
from anagnostes.text.language import detect_language
from anagnostes.text.sentences import split_sentences

log = logging.getLogger(__name__)

CHARS_PER_SECOND = 15.0  # rough speaking rate, for estimating part length before synthesis


class PlanError(Exception):
    """The item cannot be planned (no text, unknown voice, ...). The message is user-readable."""


# ---- engine and voice ----------------------------------------------------------------------------
def _prepared_voices(cfg: Config) -> list[str]:
    d = cfg.voices_dir
    if not d.is_dir():
        return []
    return sorted(
        p.stem
        for p in d.glob("*.wav")
        if not p.stem.startswith("_") and p.with_suffix(".txt").is_file()
    )


def _voice_exists(cfg: Config, name: str) -> bool:
    return (cfg.voices_dir / f"{name}.wav").is_file() and (cfg.voices_dir / f"{name}.txt").is_file()


def _choose_voices(
    cfg: Config, hints: ItemHints, engine: str, lang: Lang
) -> tuple[str, str | None]:
    if engine == "simple":
        return (cfg.simple.voice_fr if lang == "fr" else cfg.simple.voice_en), None
    voice = hints.voice or cfg.expressive.default_voice
    if not _voice_exists(cfg, voice):
        avail = ", ".join(_prepared_voices(cfg)) or "none"
        raise PlanError(
            f"Expressive voice '{voice}' is not prepared in {cfg.voices_dir} "
            f"(needs {voice}.wav and {voice}.txt). Available voices: {avail}"
        )
    dialogue = f"{voice}{cfg.expressive.dialogue_suffix}"
    if cfg.expressive.dialogue and hints.dialogue and _voice_exists(cfg, dialogue):
        return voice, dialogue
    return voice, None


# ---- splitting into parts ----------------------------------------------------------------------
def _weight(blocks: list[Block]) -> int:
    n = 0
    for b in blocks:
        if isinstance(b, Heading):
            n += len(b.title)
        elif isinstance(b, Paragraph):
            n += len(b.text)
    return n


def _has_text(blocks: list[Block]) -> bool:
    return any(isinstance(b, Paragraph) and any(c.isalnum() for c in b.text) for b in blocks)


def _sections(blocks: list[Block]) -> list[list[Block]]:
    """Runs of blocks that each start at a heading; consecutive headings stay with the content
    that follows them, and a trailing heading-only run joins the previous section."""
    out: list[list[Block]] = []
    cur: list[Block] = []
    for b in blocks:
        if isinstance(b, Heading) and any(not isinstance(x, Heading) for x in cur):
            out.append(cur)
            cur = []
        cur.append(b)
    if cur:
        if out and all(isinstance(x, Heading) for x in cur):
            out[-1].extend(cur)
        else:
            out.append(cur)
    return out


def _split_at_paragraphs(blocks: list[Block], limit: int) -> list[list[Block]]:
    """Greedy cut before Paragraph blocks; footnotes stay with the paragraph they follow."""
    atoms: list[list[Block]] = []
    for b in blocks:
        if isinstance(b, Paragraph) or not atoms:
            atoms.append([b])
        else:
            atoms[-1].append(b)
    if len(atoms) > 1 and not _has_text(atoms[0]):
        atoms[1][:0] = atoms.pop(0)  # leading headings join the first paragraph
    groups: list[list[Block]] = []
    cur: list[Block] = []
    for atom in atoms:
        if cur and _weight(cur) + _weight(atom) > limit:
            groups.append(cur)
            cur = []
        cur += atom
    if cur:
        groups.append(cur)
    return groups


def _split_blocks(blocks: list[Block], limit: int) -> list[list[Block]]:
    """Split one chapter's blocks so each group's estimated duration stays under the limit:
    at headings first (greedy), and inside an oversized section at paragraph boundaries."""
    if _weight(blocks) <= limit:
        return [blocks]
    groups: list[list[Block]] = []
    cur: list[Block] = []
    for sec in _sections(blocks):
        if _weight(sec) > limit:
            if cur:
                groups.append(cur)
            pieces = _split_at_paragraphs(sec, limit)
            groups.extend(pieces[:-1])
            cur = pieces[-1]
        elif cur and _weight(cur) + _weight(sec) > limit:
            groups.append(cur)
            cur = list(sec)
        else:
            cur = cur + sec
    if cur:
        groups.append(cur)
    return groups


# ---- language and reference sections -------------------------------------------------------------
LANG_SAMPLE_MIN_CHARS = 2000  # below this, a language tag from the file beats detection


def _choose_language(doc: Document, hints: ItemHints) -> Lang:
    if hints.language:
        return hints.language
    text = " ".join(b.text for c in doc.chapters for b in c.blocks if isinstance(b, Paragraph))
    if doc.language and len(text) < LANG_SAMPLE_MIN_CHARS:
        return doc.language
    detected = detect_language(text)
    if doc.language and doc.language != detected:
        log.info("File says language %r but the text reads as %r; using %r",
                 doc.language, detected, detected)  # fmt: skip
    return detected


def _drop_reference_sections(blocks: list[Block]) -> list[Block]:
    """Bibliographies, reference lists, 'External links' etc. are not read: drop each such
    heading and everything under it, up to the next heading at the same or a higher level."""
    out: list[Block] = []
    skip_level: int | None = None
    for b in blocks:
        if isinstance(b, Heading):
            if skip_level is not None and b.level <= skip_level:
                skip_level = None
            if skip_level is None and clean.is_reference_section(b.title):
                skip_level = b.level
        if skip_level is None:
            out.append(b)
    return out


def _without_reference_sections(doc: Document) -> list[Chapter]:
    chapters = []
    for c in doc.chapters:
        if c.title and clean.is_reference_section(c.title):
            log.info("Not reading reference section %r", c.title)
            continue
        chapters.append(Chapter(c.title, c.level, _drop_reference_sections(c.blocks)))
    return chapters


# ---- units ---------------------------------------------------------------------------------------
def _speakable(text: str) -> bool:
    return any(ch.isalnum() for ch in clean.spoken_text(text))


def _spoken(text: str, lang: Lang, engine: str, pron: Any) -> str:
    """What the engine is given for one piece of a sentence: no citations or note markers,
    plain spaces (French narrow no-break spaces are for display), then the dictionary."""
    out = clean.spoken_text(text).replace("\u202f", " ").replace("\u00a0", " ")
    if pron is not None:
        out = pron.apply(out, lang, engine)
    return out.strip()


def _voice_segments(
    plan_parts: list[PartPlan], lang: Lang, engine: str, dialogue: bool, pron: Any
) -> None:
    """Fill in each sentence's spoken segments once the engine and voices are known: quoted
    speech becomes 'dialogue' pieces only when a dialogue voice will read them."""
    for part in plan_parts:
        carry: str | None = None
        para = -1
        for u in part.units:
            if not isinstance(u, SentenceUnit):
                continue
            if u.paragraph != para:  # an open quotation never runs past its paragraph
                para, carry = u.paragraph, None
            if u.kind == "heading" or not dialogue:
                pieces = [Segment(u.display, "narration")]
            else:
                pieces, carry = split_dialogue(u.display, lang, carry)
            segs = []
            for seg in pieces:
                text = _spoken(seg.text, lang, engine, pron)
                if any(ch.isalnum() for ch in text):
                    segs.append(Segment(text, seg.role))
            u.segments = segs or [Segment(_spoken(u.display, lang, engine, pron) or u.display)]


def _build_units(blocks: list[Block], lang: Lang) -> tuple[list[Unit], list[tuple[Heading, int]]]:
    """Units for one part, plus (heading, sentence index) for each heading kept. Segments are
    placeholders here; _voice_segments fills them once the engine is chosen."""
    units: list[Unit] = []
    heads: list[tuple[Heading, int]] = []
    para = -1  # index of the most recent paragraph or heading
    n_sent = 0
    for b in blocks:
        if isinstance(b, Heading):
            title = " ".join(b.title.split())
            if not any(c.isalnum() for c in title):
                continue
            para += 1
            heads.append((Heading(title, b.level), n_sent))
            units.append(SentenceUnit(
                display=title,
                segments=[Segment(title, "narration")],
                paragraph=para,
                kind="heading",
            ))  # fmt: skip
            n_sent += 1
        elif isinstance(b, Paragraph):
            sentences = split_sentences(b.text, lang)
            if not sentences:
                continue
            para += 1
            for s in sentences:
                if not _speakable(s):  # e.g. a stray "[12]": shown, never played
                    units.append(FootnoteUnit(text=s, paragraph=para))
                    continue
                units.append(SentenceUnit(
                    display=s,
                    segments=[Segment(s, "narration")],
                    paragraph=para,
                ))  # fmt: skip
                n_sent += 1
        elif isinstance(b, Footnote) and b.text.strip():
            units.append(FootnoteUnit(text=b.text.strip(), paragraph=max(para, 0)))
    return units, heads


@dataclass
class _Built:
    part: PartPlan
    own: tuple[str, int] | None  # (title, level) of the chapter/part this part starts, if any
    heads: list[tuple[Heading, int]]
    starts_with_heading: bool
    carried: list[tuple[str, int]]  # headings of heading-only chapters before this chapter


def _carried_headings(chapter: Chapter) -> list[tuple[str, int]]:
    heads = [(" ".join(b.title.split()), b.level) for b in chapter.blocks if isinstance(b, Heading)]
    heads = [h for h in heads if any(c.isalnum() for c in h[0])]
    if not heads and chapter.title:
        heads = [(chapter.title, chapter.level)]
    return heads


def plan_item(
    doc: Document,
    hints: ItemHints,
    cfg: Config,
    *,
    source_name: str,
    source_sha256: str,
    pron: Any = None,
    page_count: int | None = None,
) -> ItemPlan:
    """`page_count` is the source PDF's page count when known (Document carries none): a PDF of
    PDF_BOOK_PAGES pages or more is a book even when it fits in one part."""
    lang = _choose_language(doc, hints)
    all_chapters = _without_reference_sections(doc)
    chapters = [c for c in all_chapters if _has_text(c.blocks)]
    if not chapters:
        raise PlanError("No readable text found")

    # Part size is estimated from spoken characters only: it ignores pauses and the speaking
    # speed, so real parts run a little longer than parts_max_minutes. That is fine for a cap.
    limit = int(cfg.parts_max_minutes * 60 * CHARS_PER_SECOND)
    per_chapter = doc.source_type == "epub" or len(chapters) >= 2
    # (part title, level, chapter blocks); heading-only chapters are carried to the next one
    groups_in: list[tuple[str, int, list[Block], list[tuple[str, int]]]] = []
    if per_chapter:
        carry: list[tuple[str, int]] = []
        untitled = "Partie" if lang == "fr" else "Part"
        for c in all_chapters:
            if _has_text(c.blocks):
                title = c.title or f"{untitled} {len(groups_in) + 1}"
                groups_in.append((title, c.level, c.blocks, carry))
                carry = []
            else:
                carry = carry + _carried_headings(c)
        if carry:  # heading-only chapters after the last text have nothing to point at
            log.info("Dropping trailing headings with no text: %s", [t for t, _ in carry])
    else:
        groups_in.append((doc.title, 0, [b for c in all_chapters for b in c.blocks], []))

    built: list[_Built] = []
    for title, level, blocks, carried in groups_in:
        first = True
        for group in _split_blocks(blocks, limit):
            units, heads = _build_units(group, lang)
            if not any(isinstance(u, SentenceUnit) for u in units):
                continue
            sentences = [u for u in units if isinstance(u, SentenceUnit)]
            built.append(_Built(
                part=PartPlan(
                    index=len(built) + 1,
                    title=title if first else f"{title} (continued)",
                    units=units,
                ),
                own=(title if first else f"{title} (continued)", level),
                heads=heads,
                starts_with_heading=sentences[0].kind == "heading",
                carried=carried if first else [],
            ))  # fmt: skip
            first = False
    if not built:
        raise PlanError("No readable text found")

    # An item that splits into several parts is a book, whatever its source; so is a long PDF.
    long_pdf = doc.source_type == "pdf" and page_count is not None and page_count >= PDF_BOOK_PAGES
    is_book = doc.source_type == "epub" or len(built) >= 2 or long_pdf
    engine = hints.engine or (cfg.book_engine if is_book else cfg.article_engine)
    if engine == "expressive" and lang not in cfg.expressive.languages:
        log.info("Expressive engine does not support language %r; using the simple engine", lang)
        engine = "simple"
    if engine == "simple" and hints.voice:
        log.warning("Voice %r ignored: the simple engine uses the configured voice", hints.voice)
    voice, dialogue_voice = _choose_voices(cfg, hints, engine, lang)
    _voice_segments([b.part for b in built], lang, engine, dialogue_voice is not None, pron)

    toc: list[TocEntry] = []
    for b in built:
        i = b.part.index
        toc.extend(TocEntry(t, lv, i, 0) for t, lv in b.carried)
        # Every part of a book starts with a TOC entry at sentence 0.
        if is_book and b.own and not b.starts_with_heading:
            toc.append(TocEntry(b.own[0], b.own[1], i, 0))
        toc.extend(TocEntry(h.title, h.level, i, s) for h, s in b.heads)
    parts = [b.part for b in built]
    return ItemPlan(
        id=ids.make_id(doc.title, source_sha256),
        title=doc.title,
        author=doc.author,
        type="book" if is_book else "article",
        language=lang,
        engine=engine,
        voice=voice,
        dialogue_voice=dialogue_voice,
        parts=parts,
        toc=toc,
        source_name=source_name,
        source_sha256=source_sha256,
    )
