"""Rule-based, abbreviation-safe sentence splitter for English and French.

A boundary is a run of . ! ? or an ellipsis, plus any closing quotes/brackets, followed by
whitespace and then an uppercase letter, a digit or an opening quote. Sentences inside quotations split like any
other text, with the closing quote kept on the sentence it ends. Newlines always split.
"""

from __future__ import annotations

import re

from anagnostes.models import Lang

_TERMINATORS = ".!?…"
_CLOSERS = "\"”’')]"
_OPENERS = "\"“«‘'([¿¡"
_SPACES = " \t  "

# Abbreviations that never end a sentence (compared lowercase, without the final period).
_ALWAYS = frozenset(
    [
        "mr",
        "mrs",
        "ms",
        "dr",
        "prof",
        "st",
        "mt",
        "jr",
        "sr",
        "vs",
        "cf",
        "e.g",
        "i.e",
        "viz",
        "al",
        "ca",
        "c",
        "fl",
        "ed",
        "eds",
        "trans",
        "ibid",
        "op",
        "cit",
        "ps",
        "gen",
        "rev",
        "hon",
        "lt",
        "col",
        "capt",
        "sgt",
        "gov",
        "sen",
        "inc",
        "ltd",
        "approx",
        "esp",
        "incl",
    ]
)
# Reference abbreviations that only hold when a number follows ("no. 5", "p. 12", "vol. IV").
_BEFORE_NUMBER = frozenset(["no", "nos", "p", "pp", "vol", "vols", "ch", "chap", "fig"])
_FR_ALWAYS = frozenset(["mme", "mlle", "mm", "mgr", "av", "apr", "s", "ex", "pr"])

_INITIALS = re.compile(r"^(?:[A-Z]\.)*[A-Z]$")
_ROMAN = re.compile(r"^[IVXLCDM]+\b")
_MAX_TOKEN = 30  # longest abbreviation/initials token worth checking
_LOOKAHEAD = 64  # enough of the following text for the digit/roman-numeral checks


def _is_abbreviation(line: str, start: int, dot: int, nxt: str, lang: Lang) -> bool:
    """True if the period at line[dot] ends an abbreviation or initial, not a sentence."""
    # Scan back to the previous whitespace; a regex over line[start:dot] is quadratic on long
    # lines with many abbreviations and no real boundary.
    lo = max(start, dot - _MAX_TOKEN - 1)
    b = dot
    while b > lo and not line[b - 1].isspace():
        b -= 1
    if b == dot or (b == lo and lo > start):
        return False
    token = line[b:dot].lstrip("(\"“«‘'[")
    low = token.lower()
    if low in _ALWAYS or (lang == "fr" and low in _FR_ALWAYS):
        return True
    if low in _BEFORE_NUMBER:
        return nxt[:1].isdigit() or bool(_ROMAN.match(nxt))
    return bool(_INITIALS.match(token)) and token != "I"


def _guillemet_after_spaces(line: str, k: int) -> bool:
    while k < len(line) and line[k] in _SPACES:
        k += 1
    return k < len(line) and line[k] == "»"


def _split_line(line: str, lang: Lang) -> list[str]:
    n = len(line)
    sentences: list[str] = []
    start = 0
    i = 0
    while i < n:
        if line[i] not in _TERMINATORS:
            i += 1
            continue
        j = i
        while j < n and line[j] in _TERMINATORS:
            j += 1
        run = line[i:j]
        k = j
        while k < n:  # closing quotes/brackets stay with the sentence
            if line[k] in _CLOSERS or line[k] == "»":
                k += 1
            elif line[k] in _SPACES and _guillemet_after_spaces(line, k):
                k = line.index("»", k) + 1
            else:
                break
        w = k
        while w < n and line[w] in _SPACES:
            w += 1
        if w >= n:
            break
        if w == k or not (line[w].isupper() or line[w].isdigit() or line[w] in _OPENERS):
            i = j
            continue
        if run == "." and _is_abbreviation(line, start, i, line[w : w + _LOOKAHEAD], lang):
            i = j
            continue
        sentences.append(line[start:k])
        start = w
        i = w
    sentences.append(line[start:])
    return sentences


def split_sentences(text: str, lang: Lang) -> list[str]:
    out: list[str] = []
    for raw in re.split(r"[\r\n]+", text):
        line = raw.strip()
        if not line:
            continue
        for s in _split_line(line, lang):
            s = re.sub(r"\s+", " ", s).strip()
            if any(c.isalnum() for c in s):
                out.append(s)
    return out
