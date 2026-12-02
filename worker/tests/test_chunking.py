from anagnostes.models import Segment
from anagnostes.text.chunking import chunk_for_synthesis


def test_short_unchanged():
    seg = Segment("Hello there.", "dialogue")
    assert chunk_for_synthesis(seg, 100) == [seg]


def test_clause_split_and_merge():
    text = "one two three, four five six; seven eight nine: ten eleven twelve — thirteen"
    out = chunk_for_synthesis(Segment(text, "narration"), 30)
    assert all(len(s.text) <= 30 for s in out)
    assert " ".join(s.text for s in out).split() == text.split()
    assert len(out) >= 3


def test_word_boundary_fallback_and_role():
    text = " ".join(f"word{i}" for i in range(60))
    out = chunk_for_synthesis(Segment(text, "dialogue"), 40)
    assert all(s.role == "dialogue" and len(s.text) <= 40 for s in out)
    assert " ".join(s.text for s in out) == text


def test_unbroken_token():
    out = chunk_for_synthesis(Segment("x" * 25, "narration"), 10)
    assert "".join(s.text for s in out) == "x" * 25
