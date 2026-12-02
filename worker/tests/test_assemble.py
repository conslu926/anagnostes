import itertools

import numpy as np

from anagnostes.audio.assemble import assemble_part, join_pieces, pause_after
from anagnostes.config import AudioCfg
from anagnostes.formats import timing_blocks, validate_timing
from anagnostes.models import FootnoteUnit, Segment, SentenceUnit

SR = 1000
CFG = AudioCfg("64k", 0.3, 0.6, 0.8, 0.08, 0.15)


def _s(par, kind="text"):
    return SentenceUnit("x", [Segment("x")], par, kind)


def test_pause_after():
    units = [_s(0, "heading"), _s(1), _s(1), FootnoteUnit("n", 1), _s(2), _s(2)]
    assert pause_after(units, CFG) == [0.8, 0.3, 0.6, 0.3, 0.0]
    assert pause_after([], CFG) == []


def test_join_pieces_gaps():
    one = np.ones(100, dtype=np.float32)
    out = join_pieces([one] * 4, ["narration", "narration", "dialogue", "dialogue"], SR, CFG)
    assert len(out) == 400 + 80 + 150 + 80
    assert out.dtype == np.float32
    assert len(join_pieces([one], ["narration"], SR, CFG)) == 100


def test_assemble_times_from_samples():
    sents = [np.full(n, 0.5, dtype=np.float32) for n in (1234, 500, 777)]
    pauses = [0.3, 0.6, 0.0]
    pcm, times = assemble_part(sents, pauses, SR)
    assert times[0] == (0.0, 1.234)
    assert times[1] == (1.534, 2.034)
    assert times[2] == (2.634, 3.411)
    assert len(pcm) == 1234 + 300 + 500 + 600 + 777
    assert pcm.dtype == np.float32
    for (_, e), (s, _) in itertools.pairwise(times):
        assert s >= e
    units = [_s(0), _s(0), _s(1)]
    obj = {"blocks": timing_blocks(units, times)}
    assert validate_timing(obj) == []


def test_clip_and_empty():
    pcm, _ = assemble_part([np.array([2.0, -3.0], dtype=np.float32)], [0.0], SR)
    assert pcm.tolist() == [1.0, -1.0]
    import pytest

    with pytest.raises(ValueError, match="sentence 1"):
        assemble_part([np.ones(3, dtype=np.float32), np.zeros(0, dtype=np.float32)], [0, 0], SR)


def test_non_finite_rejected():
    import pytest

    bad = np.array([0.1, np.nan], dtype=np.float32)
    with pytest.raises(ValueError, match="sentence 1"):
        assemble_part([np.ones(3, dtype=np.float32), bad], [0, 0], SR)
