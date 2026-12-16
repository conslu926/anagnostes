"""User-editable pronunciation dictionary (ARCHITECTURE §3.2, SPEC "Pronunciation dictionary").

``pronunciations.toml`` has one table per language (``[en]``, ``[fr]``). Each key is a written
word or phrase; each value is either a plain-text respelling (works for every engine) or an inline
table ``{ say = "respelling", ipa = "phonemes" }``. Only Kokoro English can take phonemes, through
misaki's inline ``[word](/phonemes/)`` markup. Kokoro French (espeak) would read the brackets
aloud and Qwen3-TTS has no phoneme path, so those always get the respelling.

Replacement happens once, on whole words, before synthesis. Display text is never touched.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import tomllib
from dataclasses import dataclass
from pathlib import Path

from anagnostes.models import EngineName, Lang

log = logging.getLogger(__name__)

# Symbols Kokoro-82M's config.json vocab accepts (phonemes plus the punctuation it keeps).
IPA_VOCAB = frozenset(
    ';:,.!?—…"()“” ̃ʣʥʦʨᵝꭧAIOQSTWYᵊabcdefhijklmnopqrstuvwxyz'
    "ɑɐɒæβɔɕçɖðʤəɚɛɜɟɡɥɨɪʝɯɰŋɳɲɴøɸθœɹɾɻʁɽʂʃʈʧʊʋʌɣɤχʎʒʔˈˌːʰʲ↓→↗↘ᵻ"
)
_LANGS: tuple[Lang, ...] = ("en", "fr")
_IPA_FORBIDDEN = re.compile(r"[\s/\[\]()]")
_CLOSERS = "\"'”’»)]"


class PronounceError(Exception):
    """The pronunciation file is unreadable or has an invalid entry."""


def unknown_symbols(ipa: str) -> set[str]:
    """Characters of ``ipa`` that Kokoro's vocabulary does not contain."""
    return {c for c in ipa if c not in IPA_VOCAB}


@dataclass(frozen=True)
class Entry:
    key: str  # whitespace-collapsed, as the user wrote it
    say: str
    ipa: tuple[str, ...] = ()  # one item per word of ``key``, or a single item for one word

    @property
    def case_sensitive(self) -> bool:
        """Exact-case only for acronyms (US, UN) and capitalised abbreviations ("M.").

        Everything else is case-insensitive so headings in capitals still match.
        """
        if len(self.key.split()) != 1:
            return False
        capitals = sum(c.isupper() for c in self.key)
        return capitals >= 2 or (capitals >= 1 and self.key.endswith("."))


def _parse_entry(lang: str, key: str, value: object) -> Entry:
    where = f"[{lang}] {key!r}"
    k = " ".join(key.split())
    if not k:
        raise PronounceError(f"{where}: empty key")
    if isinstance(value, str):
        say, ipa_raw = value, None
    elif isinstance(value, dict):
        extra = set(value) - {"say", "ipa"}
        if extra:
            raise PronounceError(f"{where}: unknown field(s) {sorted(extra)}; use say and ipa")
        say, ipa_raw = value.get("say"), value.get("ipa")
    else:
        raise PronounceError(f"{where}: value must be a string or a {{ say = ... }} table")
    if not isinstance(say, str) or not say.strip():
        raise PronounceError(f"{where}: 'say' must be a non-empty string")
    if ipa_raw is None:
        ipa: tuple[str, ...] = ()
    else:
        items = [ipa_raw] if isinstance(ipa_raw, str) else ipa_raw
        if not isinstance(items, list) or not items or not all(isinstance(i, str) for i in items):
            raise PronounceError(f"{where}: 'ipa' must be a string or a list of strings")
        if any(not i or _IPA_FORBIDDEN.search(i) for i in items):
            raise PronounceError(f"{where}: ipa may not be empty or contain spaces, / [ ] ( )")
        if len(items) > 1 and len(items) != len(k.split()):
            raise PronounceError(f"{where}: ipa list needs one item per word of the key")
        for item in items:
            bad = unknown_symbols(item)
            if bad:
                log.warning(
                    "%s: ipa %r has symbols Kokoro does not know: %s",
                    where,
                    item,
                    " ".join(sorted(bad)),
                )
        ipa = tuple(items)
    return Entry(k, say.strip(), ipa)


def _key_pattern(key: str) -> str:
    return r"\s+".join(re.escape(w) for w in key.split())


# Not inside a longer word; "Rome" must not hit "Romeo" but may hit "Rome's" and "Rome," .
_LEFT = r"(?<!\w)(?<!\w-)(?<!\w['’])"
_RIGHT = r"(?!\w|-\w|['’](?!s\b)\w)"


_MARKUP = r"(?P<skip>\[[^\]\n]*\]\(/[^)\n]*/\))"
_POSS_SUFFIX = r"['’]s\b"


def _possessive(ipa: str) -> str:
    last = ipa.rstrip("ˈˌː")[-1:]
    if last in "szʃʒʧʤ":
        return "ɪz"
    return "s" if last in "ptkfθ" else "z"


class _Compiled:
    def __init__(self, entries: list[Entry]) -> None:
        # Longest first so "op. cit." beats "op.", and the alternation tries it first.
        ordered = sorted(entries, key=lambda e: (-len(e.key), e.key))
        self.by_group = {f"k{i}": e for i, e in enumerate(ordered)}
        parts = []
        for i, (name, e) in enumerate(self.by_group.items()):
            key = _key_pattern(e.key)
            if not e.case_sensitive:
                key = f"(?i:{key})"
            # The possessive group exists so the ipa path can fold "'s" into the markup.
            parts.append(f"(?P<{name}>{key})(?P<p{i}>{_POSS_SUFFIX})?")
        # An existing [word](/phonemes/) span matches first and is returned untouched.
        body = _MARKUP + "|" + _LEFT + "(?:" + "|".join(parts) + ")" + _RIGHT
        self.regex = re.compile(body) if parts else None


class Pronouncer:
    def __init__(self, entries: dict[Lang, list[Entry]] | None = None) -> None:
        self._entries: dict[Lang, list[Entry]] = {lang: [] for lang in _LANGS}
        for lang, items in (entries or {}).items():
            self._entries[lang] = list(items)
        self._compiled: dict[Lang, _Compiled] = {}

    @classmethod
    def empty(cls) -> Pronouncer:
        return cls()

    @classmethod
    def load(cls, path: Path) -> Pronouncer:
        path = Path(path)
        if not path.is_file():
            return cls.empty()
        try:
            data = tomllib.loads(path.read_text(encoding="utf-8"))
        except tomllib.TOMLDecodeError as exc:
            raise PronounceError(f"{path}: {exc}") from exc
        except (OSError, UnicodeDecodeError) as exc:
            raise PronounceError(f"{path}: cannot read ({exc})") from exc
        entries: dict[Lang, list[Entry]] = {}
        for lang, table in data.items():
            if lang not in _LANGS or not isinstance(table, dict):
                raise PronounceError(f"{path}: unknown section [{lang}]; use [en] or [fr]")
            try:
                entries[lang] = [_parse_entry(lang, k, v) for k, v in table.items()]
            except PronounceError as exc:
                raise PronounceError(f"{path}: {exc}") from exc
        return cls(entries)

    def with_app(self, fixes: dict[Lang, dict[str, str]]) -> Pronouncer:
        """This dictionary with the app's fixes layered over it (ARCHITECTURE §2.7): a fix
        replaces the TOML entry for the same language and key, compared ignoring capitals, and
        otherwise matches exactly like a TOML entry (it only has a respelling, no ipa)."""
        entries: dict[Lang, list[Entry]] = {}
        for lang in _LANGS:
            app = {k: v for k, v in (fixes.get(lang) or {}).items() if k.strip() and v.strip()}
            mine = {" ".join(k.split()).lower() for k in app}
            kept = [e for e in self._entries[lang] if e.key.lower() not in mine]
            entries[lang] = kept + [Entry(" ".join(k.split()), v.strip()) for k, v in app.items()]
        return Pronouncer(entries)

    def __len__(self) -> int:
        return sum(len(v) for v in self._entries.values())

    def fingerprint(self) -> str:
        """Stable hash of the entries; changes when any entry is added, removed or edited."""
        norm = {
            lang: sorted([e.key, e.say, list(e.ipa)] for e in items)
            for lang, items in sorted(self._entries.items())
        }
        blob = json.dumps(norm, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(blob.encode("utf-8")).hexdigest()

    def apply(self, text: str, lang: Lang, engine: EngineName = "expressive") -> str:
        compiled = self._compiled.get(lang)
        if compiled is None:
            compiled = self._compiled[lang] = _Compiled(self._entries.get(lang, []))
        if compiled.regex is None or not text:
            return text
        use_ipa = engine == "simple" and lang == "en"

        def replace(m: re.Match[str]) -> str:
            if m.lastgroup == "skip":
                return m.group(0)
            idx = (m.lastgroup or "")[1:]
            entry = compiled.by_group[f"k{idx}"]
            matched = m.group(f"k{idx}")
            poss = m.group(f"p{idx}") or ""
            after = text[m.end() :]
            # Keep the full stop that ended the sentence when an abbreviation swallowed it.
            ends_sentence = entry.key.endswith(".") and not after.lstrip(_CLOSERS)
            if use_ipa and entry.ipa and len(entry.ipa) == len(matched.split()):
                return markup(entry, matched, poss, ends_sentence)
            out = entry.say
            if matched[0].isupper() and out[0].islower():
                out = out[0].upper() + out[1:]
            if ends_sentence and not out.endswith((".", "!", "?")):
                out += "."
            return out + poss

        def markup(entry: Entry, matched: str, poss: str, ends_sentence: bool) -> str:
            words = matched.split()
            ipas = list(entry.ipa)
            dot = ""
            if words[-1].endswith("."):
                words[-1] = words[-1][:-1]
                # misaki drops a "." inside the brackets, so a sentence-ending one goes after
                # the markup; mid-sentence ("ibid. 12") the abbreviation's dot is just dropped.
                dot = "." if ends_sentence else ""
            # "Aquinas's": misaki reads a bare 's after markup as "s" with no vowel, so the
            # possessive goes inside the markup with a fitting ending.
            if poss:
                words[-1] += poss
                ipas[-1] += _possessive(ipas[-1])
            parts = []
            for i, (w, p) in enumerate(zip(words, ipas, strict=True)):
                # Inner full stops ("op. cit.") would only add a pause inside the phrase.
                parts.append(f"[{w.rstrip('.') if i < len(words) - 1 else w}](/{p}/)")
            return " ".join(parts) + dot

        return compiled.regex.sub(replace, text)


def _main(argv: list[str]) -> int:
    """`python -m anagnostes.text.pronounce "word"`: show how Kokoro (British) reads a word."""
    import argparse

    ap = argparse.ArgumentParser(description="Show Kokoro English phonemes and dictionary result.")
    ap.add_argument("text", nargs="+", help="a word or phrase")
    ap.add_argument("--dictionary", type=Path, default=Path("pronunciations.toml"))
    args = ap.parse_args(argv)
    text = " ".join(args.text)
    from misaki import en, espeak  # needs the Kokoro packages; no GPU involved

    g2p = en.G2P(trf=False, british=True, fallback=espeak.EspeakFallback(british=True), unk="")
    pron = Pronouncer.load(args.dictionary)
    print(f"phonemes now:      {g2p(text)[0]}")
    for engine in ("simple", "expressive"):
        print(f"{engine:<10} result: {pron.apply(text, 'en', engine)}")
    return 0


if __name__ == "__main__":
    import sys

    raise SystemExit(_main(sys.argv[1:]))
