"""Long-lived pipeline worker driven by the TypeScript core over stdio.

Run with ``python -m input_guardrails.worker``. The core spawns this process, so
stdout carries only protocol messages (see ``input_guardrails.ipc.channel``);
everything else, including third-party library output, is redirected to stderr
as structured JSON log lines.

The worker never opens the SQLCipher vault. Stage 3 prepares classifier views
without storage; accepted mappings are committed through ``IpcVault`` after Stage 4.
"""
from dataclasses import dataclass
import json
import logging
import os
import queue
import sys
from time import monotonic, time

from input_guardrails.adapters.storage.ipc_vault import IpcVault
from input_guardrails.config.settings import Settings
from input_guardrails.config.thresholds import THRESHOLDS
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.ipc.channel import PROTOCOL_VERSION, ChannelClosed, StdioChannel

logger = logging.getLogger('input_guardrails.worker')


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None:
        return default
    value = int(raw)
    if value <= 0:
        raise ValueError(name)
    return value


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    if raw.lower() in {'1', 'true', 'yes'}:
        return True
    if raw.lower() in {'0', 'false', 'no'}:
        return False
    raise ValueError(name)


@dataclass(frozen=True)
class WorkerSettings:
    """Worker transport settings, supplied by the core through the environment."""
    vault_rpc_timeout_seconds: int
    max_message_bytes: int
    preload_model: bool
    log_level: str

    @classmethod
    def from_env(cls) -> 'WorkerSettings':
        prefix = 'INPUT_GUARDRAILS_WORKER_'
        level = os.environ.get(prefix + 'LOG_LEVEL', 'info').upper()
        if level not in {'DEBUG', 'INFO', 'WARNING', 'ERROR'}:
            raise ValueError(prefix + 'LOG_LEVEL')
        return cls(
            vault_rpc_timeout_seconds=_env_int(prefix + 'VAULT_RPC_TIMEOUT_SECONDS', 10),
            max_message_bytes=_env_int(prefix + 'MAX_MESSAGE_BYTES', 4 * 1024 * 1024),
            preload_model=_env_bool(prefix + 'PRELOAD_MODEL', True),
            log_level=level,
        )


class JsonLogFormatter(logging.Formatter):
    """One JSON object per line on stderr; never includes prompt text or values."""

    def format(self, record: logging.LogRecord) -> str:
        entry = {
            'time': int(record.created * 1000),
            'level': record.levelname.lower(),
            'logger': record.name,
            'msg': record.getMessage(),
        }
        fields = getattr(record, 'fields', None)
        if isinstance(fields, dict):
            entry.update(fields)
        return json.dumps(entry, default=str, separators=(',', ':'))


def _configure_logging(level: str) -> None:
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(JsonLogFormatter())
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(logging.WARNING)
    logging.getLogger('input_guardrails').setLevel(level)


def _log(level: int, msg: str, **fields) -> None:
    logger.log(level, msg, extra={'fields': fields})


def _instrument_stages(pipeline, channel=None) -> None:
    """Log timing and safe metadata for preparation, classification, and commit."""
    focused = os.environ.get('CONSOLE_LOG_MODE') in ('debug', 'firewall')
    ner_views = []
    detector = pipeline.stage3.detector
    if focused and callable(getattr(detector, 'detect_with_raw', None)):
        original_detect = detector.detect_with_raw

        def detect_with_scores(*args, **kwargs):
            accepted, raw = original_detect(*args, **kwargs)
            ner_views.append({
                'view': len(ner_views),
                'scores': [{'start': r.start, 'end': r.end, 'label': r.label, 'score': r.score} for r in raw],
                'accepted': [{'start': r.start, 'end': r.end, 'category': r.category.value} for r in accepted],
            })
            return accepted, raw

        detector.detect_with_raw = detect_with_scores
    summaries = (
        ('stage1', 'run', 'STAGE_1_CANONICALIZATION', lambda r: {
            'flags': sorted(r.flags), 'decoded_segments': len(r.decoded_segments)}),
        ('stage2', 'run', 'STAGE_2_SECRET_DETECTION', lambda r: {
            'secret_detected': r.detected, 'stop': r.stop, 'reason_code': r.reason_code,
            'seed_word_count': r.seed_word_count}),
        ('stage3', 'prepare', 'STAGE_3_ENTITY_PREPARATION', lambda r: {
            'entity_tags': sorted(r.entity_counts), 'entity_counts': r.entity_counts,
            'vault_committed': False}),
        ('stage4', 'run', 'STAGE_4_PROMPT_INJECTION', lambda r: {
            'verdict': r.verdict.value, 'injection_score': r.score}),
        ('stage3', 'commit', 'VAULT_COMMIT', lambda r: {
            'placeholder_count': len(r.mappings), 'flags': sorted(r.flags),
            'vault_committed': True}),
    )
    for attr, method, label, summarize in summaries:
        stage = getattr(pipeline, attr)
        original = getattr(stage, method)

        def run(*args, _original=original, _label=label, _summarize=summarize, **kwargs):
            started = monotonic()
            if _label == 'STAGE_3_ENTITY_PREPARATION':
                ner_views.clear()
            _log(logging.DEBUG, 'stage started', stage=_label)
            request_id = getattr(pipeline, '_trace_request_id', None)
            if channel is not None and request_id is not None:
                channel.emit('stage.progress', {'request_id': request_id, 'stage': _label, 'status': 'running', 'summary': {}})
            try:
                result = _original(*args, **kwargs)
            except GuardrailError as exc:
                _log(logging.WARNING, 'stage failed', stage=_label, reason_code=exc.code,
                     duration_ms=round((monotonic() - started) * 1000, 3))
                if channel is not None and request_id is not None:
                    channel.emit('stage.progress', {'request_id': request_id, 'stage': _label, 'status': 'failed', 'summary': {'reason_code': exc.code}})
                raise
            except Exception as exc:
                _log(logging.ERROR, 'stage crashed', stage=_label,
                     error_type=type(exc).__name__,
                     duration_ms=round((monotonic() - started) * 1000, 3))
                if channel is not None and request_id is not None:
                    channel.emit('stage.progress', {'request_id': request_id, 'stage': _label, 'status': 'failed', 'summary': {'reason_code': 'STAGE_FAILED'}})
                raise
            summary = _summarize(result)
            if focused:
                summary['duration_ms'] = round((monotonic() - started) * 1000, 3)
                if _label == 'STAGE_3_ENTITY_PREPARATION':
                    summary.update({'ner_backend': pipeline.settings.ner_backend,
                                    'threshold': pipeline.settings.person_threshold,
                                    'ambiguous_name_threshold': pipeline.settings.ambiguous_person_threshold,
                                    'ner_views': list(ner_views), 'rule_based_scores': 'not applicable'})
                if _label == 'STAGE_4_PROMPT_INJECTION':
                    source = args[1] if len(args) > 1 else kwargs.get('source')
                    suspicious, block = THRESHOLDS[source]
                    summary.update({'source': source.value, 'suspicious_threshold': suspicious,
                                    'block_threshold': block, 'blocking_enabled': block < 1.0})
            _log(logging.INFO, 'stage completed', stage=_label,
                 **{'duration_ms': round((monotonic() - started) * 1000, 3), **summary})
            if channel is not None and request_id is not None:
                channel.emit('stage.progress', {'request_id': request_id, 'stage': _label, 'status': 'success', 'summary': summary})
            return result

        setattr(stage, method, run)


def _build_pipeline(settings: Settings, worker: WorkerSettings, channel: StdioChannel):
    """Construct components one by one so a failure names the exact component."""
    from input_guardrails.adapters.entity_detector.presidio_detector import PresidioDetector
    from input_guardrails.adapters.injection_classifier.prompt_guard_classifier import (
        PromptGuardClassifier,
    )
    from input_guardrails.audit.audit_logger import AuditLogger
    from input_guardrails.core.pipeline import GuardrailPipeline

    components: dict[str, dict] = {}
    built = []

    def step(name: str, factory):
        started = monotonic()
        _log(logging.INFO, 'component initializing', component=name)
        try:
            value = factory()
        except GuardrailError as exc:
            _log(logging.ERROR, 'component failed', component=name, reason_code=exc.code)
            raise _StartupFailure(name, exc.code) from None
        except Exception as exc:
            _log(logging.ERROR, 'component failed', component=name,
                 error_type=type(exc).__name__)
            raise _StartupFailure(name, 'COMPONENT_INIT_FAILED') from None
        built.append(value)
        components[name] = {'status': 'ready'}
        _log(logging.INFO, 'component ready', component=name,
             duration_ms=round((monotonic() - started) * 1000, 3))
        return value

    try:
        classifier = step('injection_classifier', lambda: PromptGuardClassifier(settings))
        detector = step('entity_detector', lambda: PresidioDetector(settings))
        from input_guardrails.adapters.entity_detector.ner_backends import fingerprint
        ner_info = fingerprint(detector.backend, settings)
        components['entity_detector'].update(ner_info)
        _log(logging.INFO, 'ner model loaded', **ner_info)
        audit = step('audit_logger', lambda: AuditLogger(settings))
        vault = step('vault', lambda: IpcVault(
            channel, timeout_seconds=worker.vault_rpc_timeout_seconds))
        pipeline = step('pipeline', lambda: GuardrailPipeline(
            settings, classifier=classifier, entity_detector=detector, vault=vault, audit=audit))
    except _StartupFailure:
        for item in reversed(built):
            close = getattr(item, 'close', None)
            if close is not None:
                try:
                    close()
                except Exception:
                    pass
        raise

    if worker.preload_model:
        started = monotonic()
        _log(logging.INFO, 'injection model loading')
        try:
            classifier.load()
            components['injection_classifier'] = {
                'status': 'ready', 'model_version': classifier.version}
            _log(logging.INFO, 'injection model loaded', model_version=classifier.version,
                 duration_ms=round((monotonic() - started) * 1000, 3))
        except GuardrailError as exc:
            # Not fatal: Stage 4 fails closed (BLOCK) on every request until fixed.
            components['injection_classifier'] = {
                'status': 'unavailable', 'reason_code': exc.code}
            _log(logging.ERROR, 'injection model unavailable; stage 4 will block every request',
                 reason_code=exc.code)
    else:
        components['injection_classifier'] = {'status': 'lazy'}

    _instrument_stages(pipeline, channel)
    return pipeline, components


class _StartupFailure(Exception):
    def __init__(self, component: str, reason_code: str):
        super().__init__(reason_code)
        self.component = component
        self.reason_code = reason_code


def _handle(pipeline, components: dict, message: dict) -> tuple[dict | None, str | None]:
    method = message.get('method')
    params = message.get('params')
    if not isinstance(params, dict):
        return None, 'INVALID_PARAMS'
    if method == 'firewall.process':
        started = monotonic()
        _log(logging.INFO, 'process started', prompt_id=params.get('prompt_id'),
             source=params.get('source'))
        pipeline._trace_request_id = message.get('id')
        try:
            response = pipeline.process(
                prompt_id=params.get('prompt_id'),
                session_id=params.get('session_id'),
                prompt=params.get('prompt'),
                source=params.get('source'),
                user_id=params.get('user_id'),
                wallet_address=params.get('wallet_address'),
                seed_review_approved=params.get('seed_review_approved') is True,
                injection_only=params.get('injection_only') is True,
                contact_names=params.get('contact_names', []),
            )
        finally:
            pipeline._trace_request_id = None
        _log(logging.INFO, 'process finished', prompt_id=response.prompt_id,
             trace_id=response.trace_id, verdict=response.verdict,
             reason_code=response.reason_code, blocking_stage=response.blocking_stage,
             injection_score=response.injection_score,
             placeholder_count=len(response.placeholders),
             duration_ms=round((monotonic() - started) * 1000, 3))
        return response.to_dict(), None
    if method == 'firewall.clear_context':
        pipeline.clear_user_context(params.get('user_id'), params.get('session_id'))
        return {'cleared': True}, None
    if method == 'worker.health':
        return {'protocol_version': PROTOCOL_VERSION, 'components': components}, None
    return None, 'METHOD_NOT_FOUND'


def main() -> int:
    try:
        worker_settings = WorkerSettings.from_env()
    except ValueError as exc:
        sys.stderr.write(json.dumps({'level': 'error', 'msg': 'invalid worker settings',
                                     'setting': str(exc)}) + '\n')
        return 2
    _configure_logging(worker_settings.log_level)

    # Keep a private handle to the real stdout for protocol messages, then point
    # fd 1 at stderr so nothing else (C extensions, child processes) can corrupt it.
    protocol_out = os.fdopen(os.dup(1), 'wb')
    os.dup2(2, 1)
    sys.stdout = sys.stderr

    # Windows: loading native extension DLLs (numpy/spaCy) deadlocks while another
    # thread is blocked in a synchronous read on the stdin pipe. Load them before the
    # channel's reader thread starts. Missing modules are reported later by the components.
    if sys.platform == 'win32':
        for name in ('numpy', 'spacy', 'presidio_analyzer', 'torch', 'transformers'):
            try:
                __import__(name)
            except Exception:
                pass

    requests: queue.Queue = queue.Queue()

    def on_close(reason: str) -> None:
        _log(logging.INFO, 'ipc channel closed', reason=reason)
        requests.put(None)

    protocol_in = sys.stdin.buffer
    if sys.platform == 'win32':
        # Windows: a child process (the model worker, started via multiprocessing) inherits
        # the std handles and freezes at startup on the stdin pipe while our reader thread
        # has a blocking read pending on it. Read the protocol from a private, non-inheritable
        # duplicate and point the process's real stdin (fd 0 and the Win32 std handle) at NUL.
        import ctypes
        import msvcrt
        protocol_in = os.fdopen(os.dup(0), 'rb')
        null_fd = os.open(os.devnull, os.O_RDONLY)
        os.dup2(null_fd, 0)
        os.close(null_fd)
        ctypes.windll.kernel32.SetStdHandle(-10, msvcrt.get_osfhandle(0))  # STD_INPUT_HANDLE
        sys.stdin = open(os.devnull, 'r')

    channel = StdioChannel(protocol_in, protocol_out,
                           max_message_bytes=worker_settings.max_message_bytes,
                           on_request=requests.put, on_close=on_close)
    channel.start()
    _log(logging.INFO, 'worker starting', pid=os.getpid(), protocol_version=PROTOCOL_VERSION)

    try:
        settings = Settings.from_env()
    except ValueError as exc:
        channel.emit('fatal', {'component': 'settings', 'reason_code': str(exc)})
        return 2
    try:
        pipeline, components = _build_pipeline(settings, worker_settings, channel)
    except _StartupFailure as exc:
        channel.emit('fatal', {'component': exc.component, 'reason_code': exc.reason_code})
        return 3

    started_at = time()
    channel.emit('ready', {
        'protocol_version': PROTOCOL_VERSION,
        'pid': os.getpid(),
        'components': components,
    })
    _log(logging.INFO, 'worker ready', components=components)

    try:
        while True:
            message = requests.get()
            if message is None:
                break
            request_id = message.get('id')
            if not isinstance(request_id, str):
                continue
            try:
                result, error = _handle(pipeline, components, message)
            except GuardrailError as exc:
                result, error = None, exc.code
            except Exception as exc:
                _log(logging.ERROR, 'request crashed', method=message.get('method'),
                     error_type=type(exc).__name__)
                result, error = None, 'WORKER_REQUEST_FAILED'
            try:
                channel.respond(request_id, result=result, error_code=error)
            except ChannelClosed:
                break
    finally:
        _log(logging.INFO, 'worker shutting down', uptime_s=round(time() - started_at, 3))
        pipeline.close()
    return 0


if __name__ == '__main__':
    exit_code = main()
    logging.shutdown()
    sys.stderr.flush()
    # The daemon stdin-reader thread may still be blocked in readline(); a normal
    # interpreter shutdown would then abort on the stdin buffer lock (SIGABRT).
    # main() has already closed the pipeline, so exit immediately.
    os._exit(exit_code)
