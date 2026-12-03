"""Installed-app OAuth for the worker (ARCHITECTURE.md §3.5 "Worker auth").

Only the `drive.file` scope is ever requested. The client file and token live in `secrets/`
(gitignored). Token contents are never logged.
"""

from __future__ import annotations

import logging
import os
import tempfile
import threading
from pathlib import Path

log = logging.getLogger(__name__)

SCOPES = ["https://www.googleapis.com/auth/drive.file"]
CLIENT_FILE = "client_secret_desktop.json"
TOKEN_FILE = "token.json"
AUTH_HINT = "run `python -m anagnostes auth` (docs/google-setup.md, setup step H)"


class AuthError(Exception):
    """No usable credentials: the human has to (re-)run `python -m anagnostes auth`."""


def secrets_dir(repo_root: Path) -> Path:
    return Path(repo_root) / "secrets"


def client_path(repo_root: Path) -> Path:
    return secrets_dir(repo_root) / CLIENT_FILE


def token_path(repo_root: Path) -> Path:
    return secrets_dir(repo_root) / TOKEN_FILE


# Several Drive connections (main loop, partial uploader, status writer) share token.json:
# load, refresh and save it one at a time, so a refresh is never lost or half-read.
_TOKEN_LOCK = threading.RLock()


def _save(creds, path: Path) -> None:
    with _TOKEN_LOCK:
        _save_locked(creds, path)


def _save_locked(creds, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".token.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(creds.to_json())
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def run_auth_flow(repo_root: Path) -> Path:
    """One-time browser consent. Returns the token path. Raises AuthError without a client file."""
    from google_auth_oauthlib.flow import InstalledAppFlow

    client = client_path(repo_root)
    secrets_dir(repo_root).mkdir(parents=True, exist_ok=True)
    if not client.is_file():
        raise AuthError(
            f"OAuth client file not found: {client}\n"
            "Create the Desktop client and download its JSON as described in "
            "docs/google-setup.md, setup step F."
        )
    flow = InstalledAppFlow.from_client_secrets_file(str(client), SCOPES)
    creds = flow.run_local_server(port=0)
    tok = token_path(repo_root)
    _save(creds, tok)
    log.info("Saved the Drive token to %s", tok)
    return tok


def load_credentials(repo_root: Path):
    """Load the saved token, refreshing (and re-saving) it when expired.

    Raises AuthError when the token is missing, unreadable or revoked. Network failures during
    the refresh (google.auth.exceptions.TransportError) propagate unchanged: they are transient.
    """
    with _TOKEN_LOCK:
        return _load_locked(repo_root)


def _load_locked(repo_root: Path):
    from google.oauth2.credentials import Credentials

    tok = token_path(repo_root)
    if not tok.is_file():
        raise AuthError(f"no Drive token at {tok}; {AUTH_HINT}")
    try:
        creds = Credentials.from_authorized_user_file(str(tok), SCOPES)
    except (ValueError, OSError) as e:
        raise AuthError(f"the Drive token is unreadable ({type(e).__name__}); {AUTH_HINT}") from e
    return refresh_if_needed(creds, tok)


def refresh_if_needed(creds, tok: Path):
    with _TOKEN_LOCK:
        return _refresh_locked(creds, tok)


def _refresh_locked(creds, tok: Path):
    from google.auth.exceptions import RefreshError, TransportError
    from google.auth.transport.requests import Request

    if creds.valid:
        return creds
    if not creds.refresh_token:
        raise AuthError(f"the Drive token cannot be refreshed; {AUTH_HINT}")
    try:
        creds.refresh(Request())
    except RefreshError as e:
        if getattr(e, "retryable", False):  # Google had a hiccup (5xx): try again next poll
            raise TransportError(f"token refresh failed temporarily: {e}") from e
        # invalid_grant etc.: revoked, expired after 6 months unused, or client deleted.
        raise AuthError(f"the Drive token was refused by Google; {AUTH_HINT}") from e
    try:
        _save(creds, tok)
    except OSError as e:
        log.warning("could not save the refreshed Drive token: %s", e)
    return creds
