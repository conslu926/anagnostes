"""Text cleanup for TTS: citations, footnote markers, reference sections, whitespace.

Every function works on plain text (one sentence or one paragraph) and is deliberately
conservative: reading a citation aloud is a nuisance, deleting real words is a bug. When a
pattern is ambiguous it is left alone.
"""

from __future__ import annotations

import re
import unicodedata

# ---------------------------------------------------------------------------
# Citations
# ---------------------------------------------------------------------------

# A capitalised name: Smith, O'Brien, Saint-Denis, or an initial such as "J.".
_NAME = r"[A-ZÀ-ÖØ-Þ][^\W\d_]*(?:['’\-][^\W\d_]+)*\.?"
# Lower-case particles that may join names ("Smith and Jones", "Dupont et Martin", "de la Cruz").
_JOIN = r"(?:(?:and|et|&|de la|de|du|des|la|le|van|von|der|den|di|da|y)\s+)"
_AUTHORS = rf"{_NAME}(?:[\s,]+{_JOIN}*{_NAME})*(?:\s+et\s+al\.?)?"
# Four-digit years only (1000-2099), optional a/b suffix; "n.d." is a common undated form.
_YEAR = r"(?:(?:1[0-9]|20)\d{2}[a-z]?(?:/\d{2,4})?|n\.d\.)"
# Page lists: 45, 45–47, 3-5, 9, 12, 45f.
_PAGES = r"\d+[a-z]?(?:\s*[-–—,]\s*\d+[a-z]?)*"
# Locator after an author-year: ", 45" / ": 45–47" / ", p. 12" / " pp. 3-5".
_LOCATOR = rf"(?:\s*[:,]\s*(?:pp?\.\s*)?{_PAGES}|\s+pp?\.\s*{_PAGES})"
# Leading signal words (English and French); scoped (?i:) so names still need a capital.
_LEAD = r"(?:(?i:see(?:\s+also)?|cf\.?|e\.g\.?,?|i\.e\.?,?|compare|voir(?:\s+aussi)?|v\.|par\s+exemple,?)\s+)?"
_CITE = rf"{_AUTHORS}(?:,\s*|\s+){_YEAR}(?:{_LOCATOR})?"

# One author-year citation (a parenthesis may hold several separated by ";").
_CITE_RE = re.compile(rf"^{_LEAD}({_CITE})$")
# ibid. / op. cit. / loc. cit. / id. with an optional page locator; any case.
_IBID_RE = re.compile(
    rf"^{_LEAD}(?i:(?:ibid(?:em)?\.?|op\.\s*cit\.?|loc\.\s*cit\.?|id\.)"
    rf"(?:\s*[,:]?\s*(?:at\s+|pp?\.\s*)?{_PAGES})?)$"
)
# A bare page reference: "p. 45", "pp. 4–5". Needs the p./pp. marker, so "(45)" is kept.
_PAGE_RE = re.compile(rf"^{_LEAD}(?i:pp?\.)\s*{_PAGES}$")
# Bracketed numeric refs: [1], [3, 4], [5–7], [1, p. 4]. No leading zero, so "[0, 1]" (an
# interval in maths prose) survives.
_NUM_REF_RE = re.compile(
    rf"^[1-9]\d{{0,2}}(?:\s*[-–—,;]\s*[1-9]\d{{0,2}})*(?:\s*,\s*(?i:pp?)\.\s*{_PAGES})?$"
)

# Words that look like surnames at the start of a parenthesis but are not: "(In 2019)",
# "(July 1789)", "(Born 1950)". Casefolded for comparison.
_NOT_AUTHORS = frozenset(
    [
        "in",
        "on",
        "at",
        "by",
        "since",
        "until",
        "before",
        "after",
        "during",
        "from",
        "circa",
        "around",
        "about",
        "early",
        "late",
        "spring",
        "summer",
        "autumn",
        "winter",
        "fall",
        "born",
        "died",
        "reigned",
        "founded",
        "built",
        "est",
        "written",
        "published",
        "january",
        "february",
        "march",
        "april",
        "may",
        "june",
        "july",
        "august",
        "september",
        "october",
        "november",
        "december",
        "dans",
        "en",
        "depuis",
        "vers",
        "avant",
        "après",
        "apres",
        "pendant",
        "né",
        "née",
        "mort",
        "morte",
        "fondé",
        "janvier",
        "février",
        "fevrier",
        "mars",
        "avril",
        "mai",
        "juin",
        "juillet",
        "août",
        "aout",
        "septembre",
        "octobre",
        "novembre",
        "décembre",
        "decembre",
    ]
)

# Longest parenthetical we consider; real citations are short and long ones are prose.
_MAX_CITATION_WORDS = 9

# "(...)" and "[...]" without nesting or newlines; leading horizontal space is consumed so
# removing "word (Smith 2019)." leaves "word." rather than "word .". The lookbehind anchors
# the space match to the start of a whitespace run; without it every position inside a long
# run of spaces is retried (quadratic).
_PAREN_RE = re.compile(r"(?<![^\S\n])[^\S\n]*\(([^()\n]{1,100})\)")
_BRACKET_RE = re.compile(r"(?<![^\S\n])[^\S\n]*\[([^\[\]\n]{1,100})\]")

# Tidy-up after a removal (only run when something was removed, so untouched text is
# returned byte-for-byte).
_MULTI_SPACE_RE = re.compile(r"[^\S\n]{2,}")
_EMPTY_PARENS_RE = re.compile(r"(?<![^\S\n])[^\S\n]*\([^\S\n]*\)")
_DOUBLE_PUNCT_RE = re.compile(r"([,;:])(?:[^\S\n]*\1)+")
_LEADING_PUNCT_RE = re.compile(r"^[.,;:!?]+[^\S\n]*")


def _looks_like_author_year(body: str) -> bool:
    """True if every ";"-separated part is an author-year citation with a real surname."""
    for part in body.split(";"):
        part = part.strip()
        match = _CITE_RE.match(part)
        if not match:
            return False
        first = re.match(r"[^\W\d_]+", match.group(1))
        if first is None or first.group(0).casefold() in _NOT_AUTHORS:
            return False
    return True


def _is_citation_body(body: str) -> bool:
    body = body.strip()
    if not body or len(body.split()) > _MAX_CITATION_WORDS:
        return False
    return bool(_IBID_RE.match(body) or _PAGE_RE.match(body) or _looks_like_author_year(body))


def strip_citations(text: str) -> str:
    """Remove parenthetical and bracketed citations; keep everything else.

    Handles "(Smith 2019, 45)", "(ibid.)", "(op. cit., 3)", "(voir Dupont 2019)", "[1, p. 4]",
    "(pp. 4-5)". A narrative "Smith (2019) argues" is left alone: dropping the year would
    delete information ("Casablanca (1942)"), keeping it is only a nuisance.
    """
    removed = False

    def paren(match: re.Match[str]) -> str:
        nonlocal removed
        if _is_citation_body(match.group(1)):
            removed = True
            return ""
        return match.group(0)

    def bracket(match: re.Match[str]) -> str:
        nonlocal removed
        body = match.group(1).strip()
        # "[a]n apple" is an editorial alteration, not a marker: skip if a letter follows.
        following = match.string[match.end() : match.end() + 1]
        if following.isalnum():
            return match.group(0)
        if _NUM_REF_RE.match(body) or re.fullmatch(r"[a-z]", body) or _is_citation_body(body):
            removed = True
            return ""
        return match.group(0)

    result = _PAREN_RE.sub(paren, text)
    result = _BRACKET_RE.sub(bracket, result)
    if not removed:
        return text
    result = _EMPTY_PARENS_RE.sub("", result)
    result = _DOUBLE_PUNCT_RE.sub(r"\1", result)
    result = _MULTI_SPACE_RE.sub(" ", result).strip(" \t")
    # "[1]. Next" would leave a stray ". Next"; drop it only if the removal created it.
    if not text.lstrip().startswith(tuple(".,;:!?")):
        result = _LEADING_PUNCT_RE.sub("", result)
    return result


# ---------------------------------------------------------------------------
# Footnote markers
# ---------------------------------------------------------------------------

# Unicode superscript digits, signs and letters, including modifier letters such as ʳ ˢ ʰ.
# A run is decided as one unit so mixed runs like "¹²ᵃ" are handled together.
_SUPERSCRIPT_RE = re.compile(r"[²³¹⁰-ⁿʰ-ʸˠ-ˤᴬ-ᵪᶜ-ᶿ]+")
# Punctuation after which a superscript run is a note marker: clause punctuation and closing
# quotes. Not ) or ]: "(x+y)²" is an exponent far more often than "(aside)¹" is a note.
_MARKER_PREV = frozenset('.,;:!?”’"»')
# Ordinal/abbreviation letters (1ᵉʳ, XIXᵉ, Mᵐᵉ, Nᵒ): text, not markers; normalised to plain.
_ORDINAL_CHARS = frozenset("ᵉʳᵈⁿˢᵗʰᵐᵒ")
# What an ordinal run may follow: digits, a Roman numeral, or N (as in Nᵒ).
_ORDINAL_HOST_RE = re.compile(r"(?<![^\W_])(?:\d+|[IVXLCDM]+|N)$")
_TRAILING_WORD_RE = re.compile(r"[^\W\d_]+$")
_ROMAN_RE = re.compile(r"^[IVXLCDM]+$")
# Units and variables that take exponents (m², km², mc²); a marker never follows these.
_UNITS = frozenset(
    [
        "m",
        "cm",
        "mm",
        "km",
        "ha",
        "ft",
        "in",
        "yd",
        "mi",
        "s",
        "kg",
        "g",
        "l",
        "mph",
        "kph",
        "sqm",
        "sqft",
        "inch",
        "inches",
        "feet",
        "foot",
        "yard",
        "yards",
        "mile",
        "miles",
        "acre",
        "acres",
    ]
)


def _superscript_replacement(match: re.Match[str]) -> str:
    """Drop a superscript run that is a footnote marker; keep maths, normalise ordinals."""
    run = match.group(0)
    prev = match.string[: match.start()]
    if not prev:
        return run
    if all(c in _ORDINAL_CHARS for c in run) and _ORDINAL_HOST_RE.search(prev):
        return unicodedata.normalize("NFKD", run)
    if prev[-1] in _MARKER_PREV:
        return ""
    word_match = _TRAILING_WORD_RE.search(prev)
    if word_match is None:
        return run
    word = word_match.group(0)
    # Letters glued to digits ("3km", "H2O"), short words/units and numerals are maths.
    if prev[: word_match.start()][-1:].isalnum() or len(word) < 3:
        return run
    if word.casefold() in _UNITS or _ROMAN_RE.match(word):
        return run
    return ""


# * † ‡ § ¶ glued to the end of a word or punctuation. Must not be followed by a word
# character (so "5*3" and "§12" stay) and "*" must not be part of a "**" run (markdown, "***").
_SYMBOL_RE = re.compile(r"(?<=[\w.,;:!?”\"’')\]])(?:\*(?![\w*])|[†‡§¶]+(?!\w))")

# "end.12 Next" / "“quote”3" / "word,3": 1-3 digits glued after punctuation that follows a
# whole alphabetic word, followed by whitespace or end of text. The word must start at a
# word boundary so "H2O.3" and "COVID19" are never touched; digits after digits ("3.14",
# "10.30", "John 3.16") cannot match because a letter must precede the punctuation.
_DIGIT_MARKER_RE = re.compile(
    r"(?<!\w)(?P<word>[^\W\d_]+)(?P<punct>[.,;:!?][”\"’)]?|[”\"’)])(?P<digits>\d{1,3})(?=\s|$)"
)

# Short abbreviations that legitimately take a number glued to the period ("Fig.3", "No.5",
# "vol.2", "ch.4"); never treated as a footnote marker.
_NUMBERED_ABBREVIATIONS = frozenset(
    [
        "fig",
        "figs",
        "no",
        "nos",
        "vol",
        "vols",
        "ch",
        "chap",
        "sec",
        "sect",
        "art",
        "p",
        "pp",
        "l",
        "ll",
        "tab",
        "eq",
        "eqs",
        "ex",
        "pt",
        "para",
        "app",
        "n",
        "nn",
        "ed",
        "eds",
        "op",
        "cf",
        "ca",
        "v",
        "vs",
        "st",
        "ss",
        # Bible books: "Gen.1", "Matt.5", "Ps.23" are references, not footnotes.
        *[
            "gen",
            "ex",
            "exod",
            "lev",
            "num",
            "deut",
            "josh",
            "judg",
            "ruth",
            "sam",
            "kgs",
            "chr",
            "neh",
            "esth",
            "ps",
            "pss",
            "prov",
            "eccl",
            "song",
            "isa",
            "jer",
            "lam",
            "ezek",
            "dan",
            "hos",
            "obad",
            "mic",
            "nah",
            "hab",
            "zeph",
            "hag",
            "zech",
            "mal",
            "matt",
            "mt",
            "mk",
            "lk",
            "jn",
            "rom",
            "cor",
            "gal",
            "eph",
            "phil",
            "col",
            "thess",
            "tim",
            "tit",
            "philem",
            "heb",
            "jas",
            "pet",
            "jud",
            "rev",
            "sir",
            "wis",
            "tob",
            "bar",
            "macc",
        ],
    ]
)

# Bracketed single number or letter: [12], [a].
_SIMPLE_BRACKET_RE = re.compile(r"(?<![^\S\n])[^\S\n]*\[(?:[1-9]\d{0,2}|[a-z])\](?![^\W_])")


def strip_footnote_markers(text: str) -> str:
    """Remove footnote/endnote reference marks, never real numbers."""

    def digits(match: re.Match[str]) -> str:
        word, punct = match.group("word"), match.group("punct")
        if punct.startswith(".") and (
            word.casefold() in _NUMBERED_ABBREVIATIONS
            # Short capitalised word + period is probably an abbreviation ("Gen.1", "Ps.23").
            or (word[0].isupper() and 2 <= len(word) <= 5)
        ):
            return match.group(0)
        return word + punct

    result = _SUPERSCRIPT_RE.sub(_superscript_replacement, text)
    result = _SIMPLE_BRACKET_RE.sub("", result)
    result = _SYMBOL_RE.sub("", result)
    return _DIGIT_MARKER_RE.sub(digits, result)


# ---------------------------------------------------------------------------
# Whitespace and spoken text
# ---------------------------------------------------------------------------

# Soft hyphen and zero-width characters are invisible in display but confuse sentence
# splitting and TTS.
_INVISIBLE_RE = re.compile("[\u00ad\u200b\u200c\u200d\u2060\ufeff]")
# Whitespace except U+202F: French typography puts a narrow no-break space inside « » and
# before ; : ! ?, and it must survive. U+00A0 is collapsed like any other space.
_WHITESPACE_RE = re.compile(r"[^\S\u202f]+")


def normalize_whitespace(text: str) -> str:
    """Collapse whitespace runs to one space, strip the ends, drop soft hyphens/zero-widths."""
    return _WHITESPACE_RE.sub(" ", _INVISIBLE_RE.sub("", text)).strip(" ")


def spoken_text(text: str) -> str:
    """Text to send to the TTS engine: no citations, no footnote markers, tidy spacing."""
    return normalize_whitespace(strip_footnote_markers(strip_citations(text)))


# ---------------------------------------------------------------------------
# Reference sections
# ---------------------------------------------------------------------------

_REFERENCE_TITLES = frozenset(
    {
        "bibliography",
        "select bibliography",
        "selected bibliography",
        "references",
        "works cited",
        "sources",
        "notes",
        "endnotes",
        "end notes",
        "footnotes",
        "further reading",
        "index",
        "bibliographie",
        "references bibliographiques",
        "ouvrages cites",
        "external links",
        "see also",
        "authority control",
        "liens externes",
        "voir aussi",
        "pour approfondir",
        "oeuvres citees",
        "œuvres citees",
    }
)

# Leading "12." / "IV -" / "3)" numbering. A separator is required after the numeral so a
# title like "Index" is not misread as "I" + "ndex".
# Only well-formed numerals up to 39, so words like "Did" or "Mix" are not numbering.
_NUMBERING_RE = re.compile(
    r"^(?:\d+|(?=[ivx])x{0,3}(?:ix|iv|v?i{0,3}))[.):\-–—\s]+(?=\S)", re.IGNORECASE
)


def _fold(title: str) -> str:
    decomposed = unicodedata.normalize("NFKD", title)
    stripped = "".join(c for c in decomposed if not unicodedata.combining(c))
    return re.sub(r"\s+", " ", stripped.casefold()).strip(" .:;")


def is_reference_section(title: str) -> bool:
    """True for headings that open a section that must not be read aloud.

    The whole title must be a known heading (optionally numbered): "Notes from Underground"
    and "A Note on Sources and Method" are ordinary chapters.
    """
    folded = _fold(title)
    if folded in _REFERENCE_TITLES:
        return True
    unnumbered = _NUMBERING_RE.sub("", folded, count=1).strip(" .:;")
    return unnumbered in _REFERENCE_TITLES
