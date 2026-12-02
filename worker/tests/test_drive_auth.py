"""Auth tests with made-up token files in a temp dir; Google is never contacted."""

import json
from datetime import UTC, datetime, timedelta

import pytest
from google.auth.exceptions import RefreshError, TransportError
from google.oauth2.credentials import Credentials

from anagnostes.drive import auth


def _token(tmp_path, expiry: datetime, refresh_token="r-fake"):
    p = auth.token_path(tmp_path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(
        json.dumps({
            "token": "a-fake", "refresh_token": refresh_token, "client_id": "c-fake",
            "client_secret": "s-fake", "scopes": auth.SCOPES,
            "expiry": expiry.replace(tzinfo=None).isoformat() + "Z",
        }),
        encoding="utf-8",
    )  # fmt: skip
    return p


def test_only_drive_file_scope():
    assert auth.SCOPES == ["https://www.googleapis.com/auth/drive.file"]


def test_missing_client_file_points_to_the_setup_guide(tmp_path):
    with pytest.raises(auth.AuthError, match=r"google-setup\.md, setup step F"):
        auth.run_auth_flow(tmp_path)
    assert (tmp_path / "secrets").is_dir()


def test_auth_flow_saves_the_token(tmp_path, monkeypatch):
    import google_auth_oauthlib.flow as flow_mod

    auth.client_path(tmp_path).parent.mkdir(parents=True)
    auth.client_path(tmp_path).write_text("{}", encoding="utf-8")
    seen = {}

    class FakeFlow:
        @classmethod
        def from_client_secrets_file(cls, path, scopes):
            seen["path"], seen["scopes"] = path, scopes
            return cls()

        def run_local_server(self, port):
            seen["port"] = port
            return Credentials("a-fake", refresh_token="r-fake", client_id="c", client_secret="s")

    monkeypatch.setattr(flow_mod, "InstalledAppFlow", FakeFlow)
    tok = auth.run_auth_flow(tmp_path)
    assert seen["port"] == 0 and seen["scopes"] == auth.SCOPES
    assert json.loads(tok.read_text(encoding="utf-8"))["refresh_token"] == "r-fake"


def test_missing_token(tmp_path):
    with pytest.raises(auth.AuthError, match="python -m anagnostes auth"):
        auth.load_credentials(tmp_path)


def test_unreadable_token(tmp_path):
    p = auth.token_path(tmp_path)
    p.parent.mkdir(parents=True)
    p.write_text("{garbage", encoding="utf-8")
    with pytest.raises(auth.AuthError, match="unreadable"):
        auth.load_credentials(tmp_path)


def test_valid_token_is_used_as_is(tmp_path, monkeypatch):
    _token(tmp_path, datetime.now(UTC) + timedelta(hours=1))
    monkeypatch.setattr(Credentials, "refresh", lambda self, req: pytest.fail("refreshed"))
    assert auth.load_credentials(tmp_path).token == "a-fake"


def test_expired_token_is_refreshed_and_saved(tmp_path, monkeypatch):
    p = _token(tmp_path, datetime.now(UTC) - timedelta(hours=1))

    def refresh(self, req):
        self.token = "a-new"
        self.expiry = (datetime.now(UTC) + timedelta(hours=1)).replace(tzinfo=None)

    monkeypatch.setattr(Credentials, "refresh", refresh)
    assert auth.load_credentials(tmp_path).token == "a-new"
    assert json.loads(p.read_text(encoding="utf-8"))["token"] == "a-new"


def test_revoked_token_is_an_auth_error(tmp_path, monkeypatch):
    _token(tmp_path, datetime.now(UTC) - timedelta(hours=1))

    def refresh(self, req):
        raise RefreshError("invalid_grant: Token has been expired or revoked.")

    monkeypatch.setattr(Credentials, "refresh", refresh)
    with pytest.raises(auth.AuthError, match="python -m anagnostes auth"):
        auth.load_credentials(tmp_path)


def test_retryable_refresh_failure_is_transient(tmp_path, monkeypatch):
    _token(tmp_path, datetime.now(UTC) - timedelta(hours=1))

    def refresh(self, req):
        raise RefreshError("server error", retryable=True)

    monkeypatch.setattr(Credentials, "refresh", refresh)
    with pytest.raises(TransportError):
        auth.load_credentials(tmp_path)


def test_auth_command_reports_missing_client(tmp_path, monkeypatch, capsys):
    import dataclasses

    from anagnostes import __main__ as cli
    from anagnostes.config import load_config

    cfg = dataclasses.replace(load_config(), repo_root=tmp_path, log_dir=tmp_path / "logs")
    monkeypatch.setattr(cli, "load_config", lambda: cfg)
    monkeypatch.setattr(cli, "_setup_logging", lambda cfg: None)
    assert cli.main(["auth"]) == 1
    assert "google-setup.md" in capsys.readouterr().err
