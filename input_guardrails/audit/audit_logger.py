"""Explicit metadata schema; no prompts, entity originals, offsets or exceptions."""
from dataclasses import asdict
from datetime import datetime, timezone
import json
import fcntl
from logging import Formatter, LogRecord
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import re
from threading import RLock
from input_guardrails.config.settings import Settings
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.types import AuditEvent

class AuditLogger:
    def __init__(self, settings: Settings):
        self._lock = RLock()
        self._handler = None
        self._lock_fd = None
        self._path = Path(settings.log_path).absolute()
        self._backups = settings.log_backups
        try:
            if self._path.resolve() != self._path:
                raise GuardrailError('UNSAFE_LOG_PATH')
            self._path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.chmod(self._path.parent, 0o700)
            fd = os.open(self._path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            os.fchmod(fd, 0o600)
            os.close(fd)
            self._lock_fd = os.open(str(self._path) + '.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            os.fchmod(self._lock_fd, 0o600)
            self._handler = RotatingFileHandler(self._path, maxBytes=settings.log_rotation_bytes,
                                                backupCount=settings.log_backups, encoding='utf-8')
            self._handler.setFormatter(Formatter('%(message)s'))
        except Exception:
            self.close()
            raise GuardrailError('AUDIT_INIT_FAILED') from None

    def record(self, event: AuditEvent) -> bool:
        with self._lock:
            try:
                if self._handler is None:
                    return False
                if (not re.fullmatch(r'[0-9a-f]{32}', event.trace_id)
                    or any(not re.fullmatch(r'[0-9a-f]{64}', value) for value in (
                        event.user_ref, event.session_ref, event.prompt_ref
                    ))):
                    return False
                fcntl.flock(self._lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                # Reopen under the shared lock in case another process rotated the file.
                self._handler.stream.close()
                self._handler.stream = self._path.open('a', encoding='utf-8')
                # handleError must not emit logging's default record/exception dump.
                fields = asdict(event)
                fields['timestamp_utc'] = datetime.now(timezone.utc).isoformat()
                payload = json.dumps(fields, allow_nan=False, separators=(',', ':'))
                record = LogRecord('input_guardrails.audit', 20, '', 0, payload, (), None)
                if self._handler.shouldRollover(record):
                    self._handler.doRollover()
                # Write directly instead of StreamHandler.emit, which swallows failures.
                self._handler.stream.write(payload + '\n')
                self._handler.flush()
                for path in [self._path, *(Path(str(self._path) + f'.{i}') for i in range(1, self._backups + 1))]:
                    if path.exists():
                        os.chmod(path, 0o600)
                return True
            except Exception:
                return False
            finally:
                if self._lock_fd is not None:
                    fcntl.flock(self._lock_fd, fcntl.LOCK_UN)

    def close(self) -> None:
        with self._lock:
            if self._handler is not None:
                self._handler.close()
                self._handler = None
            if self._lock_fd is not None:
                os.close(self._lock_fd)
                self._lock_fd = None
