"""Shared data classes for the worker (ARCHITECTURE.md §3.1). Lead-owned: do not change shapes
without the lead's sign-off; the on-disk formats in formats.py depend on them."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

Lang = Literal["en", "fr"]
EngineName = Literal["simple", "expressive"]
ItemType = Literal["book", "article"]
SourceType = Literal["epub", "pdf", "html", "txt", "md", "url"]
Role = Literal["narration", "dialogue"]


# ---- extraction output ------------------------------------------------------------------------
@dataclass
class Heading:
    title: str
    level: int  # 0 = top


@dataclass
class Paragraph:
    text: str  # display text; footnote markers already removed by the extractor


@dataclass
class Footnote:
    text: str  # display only, never spoken


Block = Heading | Paragraph | Footnote


@dataclass
class Chapter:
    title: str | None
    level: int
    blocks: list[Block] = field(default_factory=list)  # usually starts with the chapter Heading


@dataclass
class Document:
    title: str
    author: str | None
    source_type: SourceType
    chapters: list[Chapter]  # an article is one Chapter
    language: Lang | None = None  # extractor may set it; otherwise detected
    cover: bytes | None = None  # raw image bytes as found; cover.normalize_cover() cleans them


# ---- hints from the filename / reconvert request ------------------------------------------------
@dataclass
class ItemHints:
    language: Lang | None = None
    engine: EngineName | None = None
    voice: str | None = None
    dialogue: bool = True  # [nodialogue] sets False


# ---- planning ----------------------------------------------------------------------------------
@dataclass
class Segment:
    """One piece of a sentence, spoken in one voice."""

    text: str  # spoken text (pronunciation dictionary already applied)
    role: Role = "narration"


@dataclass
class SentenceUnit:
    display: str  # exactly what the reader shows and highlights
    segments: list[Segment]  # what is spoken, in order
    paragraph: int  # 0-based paragraph index within the part
    kind: Literal["text", "heading"] = "text"  # headings get a longer pause after them


@dataclass
class FootnoteUnit:
    text: str
    paragraph: int


Unit = SentenceUnit | FootnoteUnit


@dataclass
class TocEntry:
    title: str
    level: int
    part: int  # 1-based part index
    sentence: int  # sentence index i within that part


@dataclass
class PartPlan:
    index: int  # 1-based
    title: str
    units: list[Unit]

    @property
    def sentences(self) -> list[SentenceUnit]:
        return [u for u in self.units if isinstance(u, SentenceUnit)]


@dataclass
class ItemPlan:
    id: str
    title: str
    author: str | None
    type: ItemType
    language: Lang
    engine: EngineName
    voice: str
    dialogue_voice: str | None  # "<voice>_dialogue" if prepared and enabled, else None
    parts: list[PartPlan]
    toc: list[TocEntry]
    source_name: str
    source_sha256: str


# ---- results -----------------------------------------------------------------------------------
@dataclass
class PartResult:
    index: int
    title: str
    mp3: Path
    timing: Path
    duration: float  # seconds, from sample counts
    hash: str | None = None  # manifest parts[].hash (ARCHITECTURE §2.1 "Part hash")
