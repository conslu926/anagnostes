"""Split a sentence into narration and dialogue pieces by its quotation marks.

The expressive engine reads quoted speech in a dialogue variant of the narrator's voice. The
sentence stays one unit for highlighting; only the spoken pieces differ. When unsure we prefer
narration: reading a quote in the narrator voice is a smaller error than the reverse.
"""

from __future__ import annotations

import re
from bisect import bisect_left
from typing import NamedTuple

from anagnostes.models import Lang, Role, Segment

# A raw piece: (text, role, complete). `complete` is True when the quote was both opened and
# closed inside this sentence, which is the only case the scare-quote heuristic may judge.
_Piece = tuple[str, Role, bool]

_DASHES = "—–"
# Marks that can follow an opening quote or precede one: whitespace, brackets, dashes, quotes.
_OPENING_CONTEXT = "([{—–-“\"«‹‘'"
# Which characters may close each kind of opening mark.
_CLOSERS = {"“": '”"', '"': '"”', "‘": "’'", "'": "’'", "«": "»", "‹": "›"}
_SINGLES = "‘’'"
# Words that follow a leading apostrophe ('tis, rock 'n' roll), so the mark is not a quote.
_ELISIONS = {
    "tis",
    "twas",
    "twill",
    "twere",
    "twould",
    "til",
    "cause",
    "course",
    "em",
    "n",
    "bout",
    "round",
    "neath",
    "kay",
    # dialect spellings of 'cos, 'ello, 'ave, ...
    "cos",
    "ello",
    "allo",
    "appen",
    "ave",
    "ere",
    "ow",
    "e",
    "er",
    "im",
    "ee",
    "cept",
}
_CONTINUING = ".,!?…"  # a sentence-initial quote with no closer must end like running speech
_OPENERS = "([{«“‘¿¡"
_CLOSING = ")]}.,;:!?…»›"
_WORD = re.compile(r"[^\W\d_]\w*")
_TERMINAL_PUNCT = ".,!?…"
_SCARE_MAX_WORDS = 3
# French inversion in a speech tag: dit-il, répondit-elle, demanda-t-il. The lookahead keeps
# "allons-nous-en" (a hyphenated imperative) from matching.
_INVERTED = re.compile(r"-(?:t-)?(?:il|elle|ils|elles|on|je|tu|nous|vous)\b(?!-)", re.IGNORECASE)
_INCISE_MAX_WORDS = 6


def split_dialogue(
    sentence: str, lang: Lang, open_quote: str | None = None
) -> tuple[list[Segment], str | None]:
    """Cut one sentence into narration/dialogue segments.

    `open_quote` is the mark of a quotation the previous sentence of the same paragraph left
    open. Returns the segments and the mark still open at the end of this sentence (or None).
    """
    if open_quote == "—" and lang != "fr":
        open_quote = None  # em-dash dialogue is only a French convention

    em_dash = lang == "fr" and (open_quote == "—" or sentence.lstrip()[:1] in tuple(_DASHES))
    if em_dash:
        pieces, in_dialogue = _scan_em_dash(sentence, in_dialogue=open_quote == "—")
        segments = _finalize(pieces, sentence)
        # Multi-sentence speech lines are common, so a line carries on only while its last
        # spoken piece is dialogue; a trailing speech tag ("dit-il.") ends it.
        carry = "—" if in_dialogue and segments[-1].role == "dialogue" else None
        return segments, carry
    else:
        pieces, carry, saw_marks = _scan_quotes(sentence, open_quote)
        if not saw_marks and open_quote is None:
            return [Segment(sentence, "narration")], None
    return _finalize(pieces, sentence), carry


# ---- scanning ----------------------------------------------------------------------------------
def _scan_quotes(s: str, open_mark: str | None) -> tuple[list[_Piece], str | None, bool]:
    pieces: list[_Piece] = []
    buf: list[str] = []
    opened_here = False
    saw_marks = False
    marks = _Marks.of(s)

    def flush(role: Role, complete: bool) -> None:
        pieces.append(("".join(buf), role, complete))
        buf.clear()

    for i, ch in enumerate(s):
        if open_mark is None:
            if _opens_quote(s, i, marks):
                flush("narration", False)
                open_mark, opened_here, saw_marks = ch, True, True
            elif ch in "”»›" or (ch == '"' and not _after_digit(s, i)):
                pass  # stray closer: dropped, but only if the sentence has a real quote
            else:
                buf.append(ch)
        elif ch in _CLOSERS.get(open_mark, '"”') and _closes_quote(s, i, open_mark):
            # Guillemets are a dialogue convention, so they skip the scare-quote heuristic.
            flush("dialogue", opened_here and open_mark not in "«‹")
            open_mark, opened_here, saw_marks = None, False, True
        else:
            buf.append(ch)  # includes nested quotes, which stay part of the outer dialogue

    flush("dialogue" if open_mark else "narration", False)
    return pieces, open_mark, saw_marks


def _scan_em_dash(s: str, in_dialogue: bool) -> tuple[list[_Piece], bool]:
    """French dialogue line.

    A sentence-initial dash always starts a new dialogue line (in French it marks a new
    speaker, even when the previous line was still open). A later whitespace-delimited dash
    toggles, so " — dit-il — " closes and reopens the speech around a tag.
    """
    pieces: list[_Piece] = []
    buf: list[str] = []
    lead = len(s) - len(s.lstrip())
    for i, ch in enumerate(s):
        is_dash = ch in _DASHES
        if is_dash and (i == lead or s[i - 1].isspace()):
            pieces.append(("".join(buf), "dialogue" if in_dialogue else "narration", False))
            buf.clear()
            in_dialogue = True if i == lead else not in_dialogue
        else:
            buf.append(ch)
    pieces.append(("".join(buf), "dialogue" if in_dialogue else "narration", False))

    out: list[_Piece] = []
    for text, role, complete in pieces:
        if role == "dialogue":
            out.extend((t, r, False) for t, r in _split_incises(text))
        else:
            out.append((text, role, complete))
    return out, in_dialogue


def _split_incises(text: str) -> list[tuple[str, Role]]:
    """Mark ", dit-il," style speech tags inside em-dash dialogue as narration."""
    out: list[tuple[str, Role]] = []
    pos = 0  # start of the dialogue run not yet emitted
    search = 0
    while (comma := text.find(",", search)) != -1:
        nxt = text.find(",", comma + 1)
        end = len(text) if nxt == -1 else nxt + 1
        clause = text[comma + 1 : end]
        if len(clause.split()) <= _INCISE_MAX_WORDS and _INVERTED.search(clause):
            out.append((text[pos : comma + 1], "dialogue"))
            out.append((clause, "narration"))
            pos = search = end
        else:
            search = comma + 1
    out.append((text[pos:], "dialogue"))
    return out


# ---- quote classification ------------------------------------------------------------------------
class _Marks(NamedTuple):
    """Per-sentence facts about single quotes, computed once so scanning stays linear."""

    closers: list[int]  # sorted positions of single marks that could close a quote
    lead: int  # index of the first non-space character
    open_ended: bool  # sentence ends in running-speech punctuation

    @classmethod
    def of(cls, s: str) -> _Marks:
        closers = [j for j, c in enumerate(s) if c in "’'" and _single_closes(s, j)]
        return cls(closers, len(s) - len(s.lstrip()), s.rstrip()[-1:] in _CONTINUING)


def _after_digit(s: str, i: int) -> bool:
    return i > 0 and s[i - 1].isdigit()  # 5" tall: inches, not a quote


def _opens_quote(s: str, i: int, marks: _Marks) -> bool:
    ch = s[i]
    if ch in "“«‹":
        return True
    if ch == '"':
        # Straight quotes carry no direction, so use position.
        if _after_digit(s, i):
            return False
        return i == 0 or s[i - 1].isspace() or s[i - 1] in _OPENING_CONTEXT
    if ch in "‘'":
        return _opens_single(s, i, marks)
    return False


def _opens_single(s: str, i: int, marks: _Marks) -> bool:
    """A single mark opens a quote only in quote position and with a closer to match."""
    if i > 0 and not (s[i - 1].isspace() or s[i - 1] in _OPENING_CONTEXT):
        return False  # o'clock, Joneses', l'abbaye
    match = _WORD.match(s, i + 1)
    if not match or match.group().lower() in _ELISIONS:
        return False  # '90s, 'tis, rock 'n' roll
    if bisect_left(marks.closers, i + 1) < len(marks.closers):
        return True
    # No closer here: only trust a sentence-initial mark whose sentence ends like running
    # speech, where the quote probably continues into the next sentence.
    return i == marks.lead and marks.open_ended


def _single_closes(s: str, j: int) -> bool:
    # An apostrophe sits between letters (Who’s, don't); a closing mark is followed by
    # whitespace, punctuation or the end and preceded by a non-space.
    before_ok = j > 0 and not s[j - 1].isspace()
    after_ok = j + 1 >= len(s) or not s[j + 1].isalnum()
    return before_ok and after_ok


def _closes_quote(s: str, i: int, open_mark: str) -> bool:
    if open_mark in _SINGLES:
        return _single_closes(s, i)
    if s[i] == '"' and open_mark == "“":
        return i > 0 and not s[i - 1].isspace()
    return True


# ---- post-processing ---------------------------------------------------------------------------
def _join(a: str, b: str) -> str:
    """Join two spoken pieces, keeping punctuation attached to its neighbour."""
    return a + b if a[-1] in _OPENERS or b[0] in _CLOSING else f"{a} {b}"


def _finalize(pieces: list[_Piece], sentence: str) -> list[Segment]:
    segments: list[Segment] = []
    pending = ""  # opening brackets waiting for the piece they belong to
    for text, role, complete in pieces:
        text = text.strip()
        if role == "narration":
            text = text.lstrip(",;:").strip()  # tag punctuation left over after a closing quote
        elif complete and _is_scare_quote(text):
            role = "narration"
        if not any(c.isalnum() for c in text):
            if not text.strip(_DASHES):
                continue  # empty, or a lone dash
            if all(c in _OPENERS for c in text):
                pending += text
            elif segments:
                # Sentence-final period after a closing quote, or a closing bracket.
                segments[-1] = Segment(_join(segments[-1].text, text), segments[-1].role)
            continue
        text, pending = pending + text, ""
        if segments and segments[-1].role == role:
            segments[-1] = Segment(_join(segments[-1].text, text), role)
        else:
            segments.append(Segment(text, role))
    if segments:
        return segments
    fallback = " ".join(t.strip() for t, _, _ in pieces).strip() or sentence.strip()
    return [Segment(fallback, "narration")]


def _is_scare_quote(text: str) -> bool:
    """A short quoted span with no punctuation is a mention ("the word "hello""), not speech."""
    return len(text.split()) <= _SCARE_MAX_WORDS and not any(c in _TERMINAL_PUNCT for c in text)
