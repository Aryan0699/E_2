"""Newline-delimited JSON RPC over stdio.

Wire format (one UTF-8 JSON object per line, see contracts/firewall-protocol.schema.json):

    {"kind": "request",  "id": "...", "method": "...", "params": {...}}
    {"kind": "response", "id": "...", "ok": true,  "result": {...}}
    {"kind": "response", "id": "...", "ok": false, "error": {"code": "..."}}
    {"kind": "event",    "event": "...", "data": {...}}

Requests flow both ways: the core calls ``firewall.*`` methods on the worker, and
the worker calls ``vault.*`` methods on the core while a request is in progress.
A dedicated reader thread routes responses to waiting callers so a synchronous
``call`` from inside the pipeline never deadlocks the main request loop.
"""
from concurrent.futures import Future, TimeoutError as FutureTimeout
import itertools
import json
import threading
from typing import BinaryIO, Callable

PROTOCOL_VERSION = 1


class ChannelClosed(Exception):
    """The peer closed the channel or the channel failed."""


class StdioChannel:
    def __init__(self, reader: BinaryIO, writer: BinaryIO, *, max_message_bytes: int,
                 on_request: Callable[[dict], None], on_close: Callable[[str], None]):
        self._reader = reader
        self._writer = writer
        self._max = max_message_bytes
        self._on_request = on_request
        self._on_close = on_close
        self._write_lock = threading.Lock()
        self._pending: dict[str, Future] = {}
        self._pending_lock = threading.Lock()
        self._ids = itertools.count(1)
        self._closed = threading.Event()
        self._thread = threading.Thread(target=self._read_loop, name='ipc-reader', daemon=True)

    def start(self) -> None:
        self._thread.start()

    @property
    def closed(self) -> bool:
        return self._closed.is_set()

    def _send(self, message: dict) -> None:
        payload = json.dumps(message, allow_nan=False, separators=(',', ':'),
                             ensure_ascii=False).encode('utf-8')
        if len(payload) > self._max:
            raise ValueError('IPC_MESSAGE_TOO_LARGE')
        with self._write_lock:
            if self._closed.is_set():
                raise ChannelClosed('closed')
            try:
                self._writer.write(payload + b'\n')
                self._writer.flush()
            except (BrokenPipeError, OSError, ValueError):
                self._shutdown('WRITE_FAILED')
                raise ChannelClosed('write failed') from None

    def emit(self, event: str, data: dict) -> None:
        self._send({'kind': 'event', 'event': event, 'data': data})

    def respond(self, request_id: str, *, result: dict | None = None,
                error_code: str | None = None) -> None:
        if error_code is None:
            self._send({'kind': 'response', 'id': request_id, 'ok': True, 'result': result or {}})
        else:
            self._send({'kind': 'response', 'id': request_id, 'ok': False,
                        'error': {'code': error_code}})

    def call(self, method: str, params: dict, *, timeout: float) -> dict:
        """Send a request to the core and block until its response arrives."""
        request_id = f'py-{next(self._ids)}'
        future: Future = Future()
        with self._pending_lock:
            if self._closed.is_set():
                raise ChannelClosed('closed')
            self._pending[request_id] = future
        try:
            self._send({'kind': 'request', 'id': request_id, 'method': method, 'params': params})
            return future.result(timeout=timeout)
        except FutureTimeout:
            raise TimeoutError(method) from None
        finally:
            with self._pending_lock:
                self._pending.pop(request_id, None)

    def _read_loop(self) -> None:
        reason = 'EOF'
        try:
            while True:
                line = self._reader.readline(self._max + 1)
                if not line:
                    break
                if len(line) > self._max:
                    reason = 'IPC_MESSAGE_TOO_LARGE'
                    break
                if not line.strip():
                    continue
                try:
                    message = json.loads(line)
                except ValueError:
                    reason = 'IPC_INVALID_JSON'
                    break
                if not isinstance(message, dict):
                    reason = 'IPC_INVALID_MESSAGE'
                    break
                kind = message.get('kind')
                if kind == 'response':
                    with self._pending_lock:
                        future = self._pending.get(message.get('id'))
                    if future is not None and not future.done():
                        future.set_result(message)
                elif kind == 'request':
                    self._on_request(message)
                else:
                    reason = 'IPC_INVALID_MESSAGE'
                    break
        except Exception:
            reason = 'IPC_READ_FAILED'
        self._shutdown(reason)

    def _shutdown(self, reason: str) -> None:
        if self._closed.is_set():
            return
        self._closed.set()
        with self._pending_lock:
            pending = list(self._pending.values())
            self._pending.clear()
        for future in pending:
            if not future.done():
                future.set_exception(ChannelClosed(reason))
        self._on_close(reason)
