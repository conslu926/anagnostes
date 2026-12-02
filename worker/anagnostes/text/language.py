"""Dependency-free English/French detection from function-word frequencies.

Function words are the most frequent tokens in running prose, so a sample of a few thousand
characters separates the two languages reliably. Foreign quotations and proper nouns add only a
few hits for the other side, which the ratio test absorbs.
"""

from __future__ import annotations

import re

from anagnostes.models import Lang

_SAMPLE_CHARS = 20_000  # texts up to this size are read whole
_WINDOW = 7_000
_MIN_FR_HITS = 5
_FR_RATIO = 1.5
_ACCENT_DENSITY = 0.02  # accented letters per letter; English prose is far below this


def _words(text: str) -> frozenset[str]:
    return frozenset(text.split())


_EN = _words(
    "the and of to is was that with for his her it which not but have had this were from "
    "in he she they you by be are"
)
# Words shared with English ("on", "en", "son", "plus", "a") are left out on purpose.
_FR = _words(
    "le la les et des du un une est que qui dans pour pas sur au aux avec ce cette il elle "
    "était sont mais nous vous leur de je ne se ses"
)
# Elided forms are counted as the token prefix: "l'homme" yields the hit "l'".
_FR_ELIDED = frozenset(["l'", "d'", "qu'", "c'", "n'", "s'", "j'", "m'", "t'"])

# A word, optionally with its trailing apostrophe (straight or typographic).
_TOKEN = re.compile(r"[^\W\d_]+['’]?")
_ACCENTS = frozenset("éèàçêôâîûùëïü")


def _count(sample: str) -> tuple[int, int, int, int]:
    """Return (en hits, fr hits, letters, accented letters) for one casefolded window."""
    en = fr = letters = 0
    for m in _TOKEN.finditer(sample):
        tok = m.group().replace("’", "'")
        if tok.endswith("'"):
            if tok in _FR_ELIDED:
                fr += 1
            continue
        letters += len(tok)
        if len(tok) < 2:
            continue
        if tok in _FR:
            fr += 1
        if tok in _EN:
            en += 1
    return en, fr, letters, sum(1 for c in sample if c in _ACCENTS)


def detect_language(text: str) -> Lang:
    """Return "fr" when the text is clearly French, else "en" (the default)."""
    n = len(text)
    if n <= _SAMPLE_CHARS:
        windows = [text]
    else:
        # Head, 40% and 70%: a French book with a long English introduction still reads French.
        windows = [text[int(n * f) : int(n * f) + _WINDOW] for f in (0.0, 0.4, 0.7)]
    en = fr = letters = accents = 0
    for w in windows:
        e, f, ltr, acc = _count(w.casefold())
        en, fr, letters, accents = en + e, fr + f, letters + ltr, accents + acc
    if fr < _MIN_FR_HITS:
        return "en"
    if fr >= _FR_RATIO * en:
        return "fr"
    # Borderline (mixed prose): accents break the tie.
    if fr > en and letters and accents / letters >= _ACCENT_DENSITY:
        return "fr"
    return "en"
