"""`logs/status.json`: what the worker is doing (ARCHITECTURE.md §3.8).

Shape: {state: idle|converting|error, item, part, progress, message, updated}. Written
atomically, and only when something other than `updated` changes.
"""

from __future__ import annotations

import json
import logging
import os
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

log = logging.getLogger(__name__)

State = Literal["idle", "converting", "error"]
STATUS_FILE = "status.json"


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


class StatusWriter:
    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._last: dict | None = None

    @property
    def current(self) -> dict | None:
        return self._last

    def write(self, state: State, item: str | None = None, part: str | None = None,
              progress: float | None = None, message: str | None = None) -> bool:  # fmt: skip
        """Write the status if it changed. Returns True when the file was written."""
        body = {
            "state": state,
            "item": item,
            "part": part,
            "progress": None if progress is None else round(float(progress), 3),
            "message": message,
        }
        if body == self._last:
            return False
        self._last = body
        obj = {**body, "updated": _now()}
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(prefix=".status.", suffix=".tmp", dir=self.path.parent)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    json.dump(obj, f, ensure_ascii=False, indent=2)
                os.replace(tmp, self.path)
            except BaseException:
                Path(tmp).unlink(missing_ok=True)
                raise
        except OSError as e:  # a status file problem must never stop the worker
            log.warning("cannot write %s: %s", self.path, e)
            return False
        return True


def read_status(path: Path) -> dict | None:
    try:
        obj = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return obj if isinstance(obj, dict) else None


def format_status(obj: dict | None) -> str:
    if obj is None:
        return "No status yet: the worker has not run (start it with `python -m anagnostes run`)."
    lines = [f"state:    {obj.get('state', '?')}"]
    if obj.get("item"):
        lines.append(f"item:     {obj['item']}")
    if obj.get("part"):
        lines.append(f"part:     {obj['part']}")
    if isinstance(obj.get("progress"), (int, float)):
        lines.append(f"progress: {obj['progress'] * 100:.0f}%")
    if obj.get("message"):
        lines.append(f"message:  {obj['message']}")
    lines.append(f"updated:  {obj.get('updated', '?')}")
    return "\n".join(lines)
