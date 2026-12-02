from anagnostes.ids import make_id, sha256_file

SHA = "abcdef0123456789" * 4


def test_basic():
    assert make_id("Moby Dick", SHA) == "moby-dick-abcdef01"


def test_ascii_fold_and_punctuation():
    assert (
        make_id("  L'Étranger: Édition « spéciale » !", SHA)
        == "l-etranger-edition-speciale-abcdef01"
    )


def test_empty_slug():
    assert make_id("日本語", SHA) == "item-abcdef01"
    assert make_id("", SHA) == "item-abcdef01"


def test_long_cut_at_boundary():
    title = "The Decline and Fall of the Roman Empire and Other Essays"
    slug = make_id(title, SHA).rsplit("-", 1)[0]
    assert len(slug) <= 40
    assert slug == "the-decline-and-fall-of-the-roman-empire"
    assert not slug.endswith("-")


def test_long_single_word():
    slug = make_id("x" * 100, SHA).rsplit("-", 1)[0]
    assert slug == "x" * 40


def test_sha256_file(tmp_path):
    p = tmp_path / "f.bin"
    p.write_bytes(b"hello")
    assert sha256_file(p) == "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
