import os

from anagnostes.drive.client import DriveFile
from anagnostes.drive.inbox import (
    InboxJob,
    InboxScanner,
    is_ignored_name,
    is_valid_item_id,
    reconvert_id,
    safe_filename,
    sha256_of,
)


class Clock:
    t = 0.0

    def __call__(self):
        return self.t


def test_ignored_names():
    for n in ("~$Book.docx", "a.tmp", "x.PART", "y.crdownload", "desktop.ini", ".DS_Store"):
        assert is_ignored_name(n), n
    for n in ("Book.epub", "[fr] Essai.pdf", "abc-12345678.reconvert.json"):
        assert not is_ignored_name(n), n


def test_reconvert_id():
    assert reconvert_id("my-book-1a2b3c4d.reconvert.json") == "my-book-1a2b3c4d"
    assert reconvert_id("Book.json") is None
    assert reconvert_id(r"..\evil.reconvert.json") == r"..\evil"  # validated later


def test_valid_item_ids():
    for ok in ("my-book-1a2b3c4d", "item-00000000", "a1-b2-c3-deadbeef"):
        assert is_valid_item_id(ok), ok
    bad = (
        "My-Book-1a2b3c4d",
        "book-1A2B3C4D",
        "book-1a2b3c4",
        "..-1a2b3c4d",
        "book--1a2b3c4d",
        "-book-1a2b3c4d",
        "a/b-1a2b3c4d",
        r"..\x-1a2b3c4d",
        "book-1a2b3c4d ",
        "1a2b3c4d",
    )
    for b in bad:
        assert not is_valid_item_id(b), b


def test_safe_filename():
    assert safe_filename("[fr][expressive] Mon livre.epub") == "[fr][expressive] Mon livre.epub"
    assert safe_filename(r"..\..\Windows\evil.pdf") == "_.._Windows_evil.pdf"
    assert safe_filename('a/b:c*d?e"f<g>h|i.txt') == "a_b_c_d_e_f_g_h_i.txt"
    assert safe_filename("tab\there\x01.md") == "tab_here_.md"
    assert safe_filename("Report. . .") == "Report"
    assert safe_filename("name .pdf ") == "name.pdf"
    assert safe_filename("CON.txt") == "_CON.txt"
    assert safe_filename("lpt1") == "_lpt1"
    assert safe_filename("com9.tar.gz") == "_com9.tar.gz"
    assert safe_filename("CONSOLE.txt") == "CONSOLE.txt"
    assert safe_filename("...") == "file"
    long = safe_filename("[en] " + "x" * 300 + ".epub")
    assert len(long) == 100 and long.startswith("[en] xxx") and long.endswith(".epub")


def test_api_files_are_jobs_at_once(tmp_path):
    sc = InboxScanner(None, detect=lambda: None)
    res = sc.scan([DriveFile("id1", "A.epub", 10), DriveFile("id2", "x-1.reconvert.json", 5)])
    assert [(j.key, j.origin) for j in res.jobs] == [("api:id1", "api"), ("api:id2", "api")]
    assert res.jobs[1].is_reconvert and res.jobs[1].reconvert_of == "x-1"
    assert res.present == {"api:id1", "api:id2"}


def test_google_native_and_folders_are_skipped():
    sc = InboxScanner(None, detect=lambda: None)
    folder = DriveFile("f", "Sub", None, mime_type="application/vnd.google-apps.folder")
    doc = DriveFile("d", "Doc", None, mime_type="application/vnd.google-apps.document")
    assert sc.scan([folder, doc]).jobs == []


def test_local_file_needs_size_and_mtime_stable(tmp_path):
    f = tmp_path / "a.txt"
    f.write_bytes(b"12345")
    sc = InboxScanner(tmp_path)
    assert sc.scan([]).jobs == []
    assert "local:a.txt" in sc.scan([]).present
    # Same size, newer mtime: still being written.
    st = f.stat()
    os.utime(f, ns=(st.st_atime_ns, st.st_mtime_ns + 5_000_000_000))
    assert sc.scan([]).jobs == []
    (job,) = sc.scan([]).jobs
    assert job.origin == "local" and job.path == f and job.size == 5


def test_local_copy_of_api_file_is_ignored(tmp_path):
    (tmp_path / "a.txt").write_bytes(b"12345")
    (tmp_path / "b.txt").write_bytes(b"123")
    sc = InboxScanner(tmp_path)
    api = [DriveFile("id1", "a.txt", 5), DriveFile("id2", "b.txt", 99)]  # b differs in size
    sc.scan(api)
    res = sc.scan(api)
    assert sorted(j.key for j in res.jobs) == ["api:id1", "api:id2", "local:b.txt"]


def test_mark_done_hides_the_local_echo_and_survives_a_restart(tmp_path):
    mirror = tmp_path / "mirror"
    mirror.mkdir()
    (mirror / "a.txt").write_bytes(b"12345")
    recent = tmp_path / "work" / "inbox" / "recent.json"
    wall = Clock()
    sc = InboxScanner(mirror, recent_file=recent, wall=wall)
    (job, *_) = sc.scan([DriveFile("id1", "a.txt", 5)]).jobs
    sc.mark_done(job, sha256_of(mirror / "a.txt"))
    assert recent.is_file()

    sc2 = InboxScanner(mirror, recent_file=recent, wall=wall)  # the worker restarted
    sc2.scan([])
    assert sc2.scan([]).jobs == []
    wall.t += 24 * 3600 + 1
    sc2.scan([])
    assert [j.key for j in sc2.scan([]).jobs] == ["local:a.txt"]


def test_recent_echo_needs_the_same_content(tmp_path):
    (tmp_path / "a.txt").write_bytes(b"other")  # same name and size, different bytes
    sc = InboxScanner(tmp_path, recent_file=tmp_path.parent / f"{tmp_path.name}-recent.json")
    job = InboxJob("api:id1", "a.txt", "api", 5, file_id="id1")
    sc.mark_done(job, "0" * 64)
    sc.scan([])
    assert [j.key for j in sc.scan([]).jobs] == ["local:a.txt"]


def test_unreadable_recent_file_is_ignored(tmp_path):
    (tmp_path / "recent.json").write_text("{nope", encoding="utf-8")
    sc = InboxScanner(None, detect=lambda: None, recent_file=tmp_path / "recent.json")
    assert sc.scan([]).jobs == []


def test_local_job_carries_mtime(tmp_path):
    f = tmp_path / "a.txt"
    f.write_bytes(b"x")
    sc = InboxScanner(tmp_path)
    sc.scan([])
    (job,) = sc.scan([]).jobs
    assert job.mtime_ns == f.stat().st_mtime_ns


def test_api_job_downloads_under_a_safe_name(tmp_path):
    class D:
        def download(self, fid, dest):
            dest.write_bytes(b"x")
            return dest

    job = InboxJob("api:x", r"..\a/b.txt", "api", 1, file_id="x")
    p = job.fetch(D(), tmp_path)
    assert p.parent == tmp_path and p.name == "_a_b.txt"


def test_local_dir_detection_is_cached_and_retried():
    clock = Clock()
    calls = []

    def detect():
        calls.append(1)
        return None if len(calls) == 1 else "G:/My Drive/Anagnostes/Inbox"

    sc = InboxScanner(None, detect=detect, clock=clock)
    assert sc.local_dir() is None
    assert sc.local_dir() is None and len(calls) == 1  # not re-detected every poll
    clock.t += 301
    assert sc.local_dir() is not None
    sc.local_dir()
    assert len(calls) == 2


def test_api_job_fetch_reuses_a_complete_download(tmp_path):
    class D:
        n = 0

        def download(self, fid, dest):
            self.n += 1
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(b"abc")
            return dest

        def delete(self, fid):
            self.deleted = fid

    d = D()
    job = InboxJob("api:x", "B.pdf", "api", 3, file_id="x")
    p = job.fetch(d, tmp_path / job.slug)
    assert p.read_bytes() == b"abc" and job.fetch(d, tmp_path / job.slug) == p and d.n == 1
    job.remove(d)
    assert d.deleted == "x"


def test_local_job_remove_unlinks(tmp_path):
    f = tmp_path / "a.txt"
    f.write_bytes(b"x")
    job = InboxJob("local:a.txt", "a.txt", "local", 1, path=f)
    assert job.fetch(None, tmp_path / "w") == f
    job.remove(None)
    assert not f.exists()
