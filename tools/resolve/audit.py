"""Metadata-only JSONL correlation log for resolve tool calls."""
from datetime import datetime, timezone
import fcntl
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
from threading import RLock


class ResolveAuditLogger:
    def __init__(self, path: Path):
        self._path = Path(path).absolute()
        self._lock = RLock()
        self._key = secrets.token_bytes(32)
        self._fd = None
        self._lock_fd = None
        self._path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(self._path.parent, 0o700)
        self._fd = os.open(self._path, os.O_CREAT | os.O_APPEND | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        os.fchmod(self._fd, 0o600)
        self._lock_fd = os.open(str(self._path) + '.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        os.fchmod(self._lock_fd, 0o600)

    def _reference(self, value: str) -> str:
        return hmac.new(self._key, value.encode('utf-8'), hashlib.sha256).hexdigest()

    def record(self, *, request_id: str, user_id: str, session_id: str, prompt_id: str,
               source: str, status: str, requested: int, resolved: int,
               unresolved_reasons: list[str], error_code: str | None,
               duration_ms: float) -> bool:
        with self._lock:
            try:
                payload = {
                    'timestamp_utc': datetime.now(timezone.utc).isoformat(),
                    'request_id': request_id,
                    'user_ref': self._reference(user_id),
                    'session_ref': self._reference(session_id),
                    'prompt_ref': self._reference(prompt_id),
                    'source': source,
                    'status': status,
                    'requested_count': requested,
                    'resolved_count': resolved,
                    'unresolved_reasons': sorted(unresolved_reasons),
                    'error_code': error_code,
                    'duration_ms': duration_ms,
                }
                encoded = (json.dumps(payload, separators=(',', ':'), allow_nan=False) + '\n').encode()
                fcntl.flock(self._lock_fd, fcntl.LOCK_EX)
                os.write(self._fd, encoded)
                os.fsync(self._fd)
                return True
            except Exception:
                return False
            finally:
                if self._lock_fd is not None:
                    fcntl.flock(self._lock_fd, fcntl.LOCK_UN)

    def close(self) -> None:
        with self._lock:
            for name in ('_fd', '_lock_fd'):
                descriptor = getattr(self, name)
                if descriptor is not None:
                    os.close(descriptor)
                    setattr(self, name, None)
            self._key = b''
