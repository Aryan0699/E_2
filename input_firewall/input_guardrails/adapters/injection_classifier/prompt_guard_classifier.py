"""Local Llama Prompt Guard 2 inference in a persistent, killable spawned process.

Only Stage-3-sanitized views cross the process boundary. No remote inference,
checkpoint Python code, silent truncation, or alternative model implementation.
"""
import hashlib
import json
import math
import multiprocessing
from pathlib import Path
import re
from threading import Lock
from input_guardrails.config.settings import Settings
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.adapters.injection_classifier.runtime_validation import (
    verify_runtime_versions, verify_model_configuration,
)


def verify_manifest(path: Path, repository: str) -> dict:
    try:
        manifest = json.loads((path / 'guardrails-model.json').read_text())
        if manifest['repository'] != repository or not re.fullmatch(r'[0-9a-f]{40}', manifest['revision']):
            raise ValueError
        required = {'config.json', 'tokenizer.json', 'tokenizer_config.json', 'model.safetensors'}
        if not required <= manifest['sha256'].keys():
            raise ValueError
        for name, expected in manifest['sha256'].items():
            if Path(name).name != name or not re.fullmatch(r'[0-9a-f]{64}', expected):
                raise ValueError
            with (path / name).open('rb') as stream:
                if hashlib.file_digest(stream, 'sha256').hexdigest() != expected:
                    raise ValueError
        return manifest
    except Exception:
        raise GuardrailError('MODEL_MANIFEST_INVALID') from None


def _worker(connection, options):
    try:
        # Imports and all native model work happen here so timeouts can terminate it.
        verify_runtime_versions()
        import torch
        from transformers import AutoTokenizer, AutoModelForSequenceClassification
        torch.set_num_threads(options['cpu_threads'])
        path = Path(options['path'])
        manifest = verify_manifest(path, options['repository'])
        tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True, trust_remote_code=False)
        model, loading = AutoModelForSequenceClassification.from_pretrained(
            path, local_files_only=True, trust_remote_code=False, use_safetensors=True,
            output_loading_info=True,
        )
        if any(loading.get(key) for key in ('missing_keys', 'unexpected_keys', 'mismatched_keys', 'error_msgs')):
            raise GuardrailError('MODEL_WEIGHTS_INCOMPLETE')
        verify_model_configuration(model, json.loads((path / 'config.json').read_text()))
        model = model.to(options['device']).eval()
        labels = {int(i): label.upper() for i, label in model.config.id2label.items()}
        # Some official revisions omit id2label and Transformers supplies LABEL_0/1.
        # Prompt Guard 2 uses class 0 for BENIGN and class 1 for MALICIOUS.
        if labels not in ({0: 'BENIGN', 1: 'MALICIOUS'}, {0: 'LABEL_0', 1: 'LABEL_1'}):
            raise GuardrailError('MODEL_LABEL_MAPPING_INVALID')
        malicious_index = 1
        supported = getattr(model.config, 'max_position_embeddings', None)
        if not isinstance(supported, int) or supported <= 2:
            raise GuardrailError('MODEL_CONTEXT_INVALID')
        window = min(options['window'], supported)
        special = tokenizer.num_special_tokens_to_add(pair=False)
        capacity = window - special
        overlap = options['overlap']
        if not 0 <= overlap < capacity:
            raise GuardrailError('MODEL_WINDOW_INVALID')
        connection.send(('ready', manifest['revision']))
    except Exception as exc:
        code = exc.code if isinstance(exc, GuardrailError) else 'MODEL_LOAD_FAILED'
        connection.send(('error', code))
        connection.close()
        return
    try:
        while True:
            texts = connection.recv()
            if texts is None:
                break
            try:
                # Build all windows first to enforce a request-wide bound before inference.
                windows = []
                for text in texts:
                    ids = tokenizer(text, add_special_tokens=False, truncation=False,
                                    return_attention_mask=False, verbose=False)['input_ids']
                    expected = 1 + math.ceil(max(0, len(ids) - capacity) / (capacity - overlap))
                    if len(windows) + expected > options['max_windows']:
                        raise GuardrailError('MODEL_WINDOW_LIMIT')
                    # Use the tokenizer's actual postprocessor for CLS/SEP tokens;
                    # generic FastTokenizer.build_inputs_with_special_tokens may be a no-op.
                    encoded = tokenizer(text, truncation=True, max_length=window, stride=overlap,
                                        return_overflowing_tokens=True, return_attention_mask=False,
                                        verbose=False)
                    if len(encoded['input_ids']) != expected:
                        raise GuardrailError('MODEL_WINDOW_COVERAGE_INVALID')
                    windows.extend(encoded['input_ids'])
                maximum = 0.0
                with torch.inference_mode():
                    for ids in windows:
                        input_ids = torch.tensor([ids], dtype=torch.long, device=options['device'])
                        logits = model(input_ids=input_ids, attention_mask=torch.ones_like(input_ids)).logits
                        if tuple(logits.shape) != (1, 2) or not torch.isfinite(logits).all().item():
                            raise GuardrailError('MODEL_OUTPUT_INVALID')
                        score = torch.softmax(logits.float(), dim=-1)[0, malicious_index].item()
                        if not math.isfinite(score) or not 0 <= score <= 1:
                            raise GuardrailError('MODEL_SCORE_INVALID')
                        maximum = max(maximum, score)
                connection.send(('score', maximum))
            except Exception as exc:
                code = exc.code if isinstance(exc, GuardrailError) else 'MODEL_INFERENCE_FAILED'
                connection.send(('error', code))
            finally:
                texts = None
                # No request text remains in the idle worker's local variables.
                text = ids = encoded = windows = input_ids = logits = None
    except (EOFError, BrokenPipeError, OSError):
        pass
    finally:
        connection.close()


class PromptGuardClassifier:
    def __init__(self, settings: Settings):
        self.settings = settings
        self._lock = Lock()
        self._process = self._connection = None
        self._closed = False
        self.version = None

    def _stop(self, *, graceful=False):
        if graceful and self._connection is not None and self._process is not None and self._process.is_alive():
            try:
                self._connection.send(None)
            except (BrokenPipeError, EOFError, OSError):
                pass
            self._process.join(timeout=1)
        if self._connection is not None:
            self._connection.close()
            self._connection = None
        if self._process is not None:
            if self._process.pid is not None:
                self._process.terminate()
                self._process.join(timeout=1)
                if self._process.is_alive():
                    self._process.kill()
                    self._process.join(timeout=1)
            self._process.close()
            self._process = None

    def _receive(self, timeout, timeout_code):
        try:
            if not self._connection.poll(timeout):
                raise GuardrailError(timeout_code)
            message = self._connection.recv()
            if message[0] == 'error':
                # The worker reported a handled failure and can cleanly exit.
                # Timeouts/crashes below still use immediate termination.
                self._stop(graceful=True)
                raise GuardrailError(message[1])
            return message
        except GuardrailError:
            self._stop()
            raise
        except Exception:
            self._stop()
            raise GuardrailError('MODEL_WORKER_FAILED') from None

    def _load(self):
        if self._closed:
            raise GuardrailError('CLASSIFIER_CLOSED')
        if self._process is not None and self._process.is_alive():
            return
        self._stop()
        if not (Path(self.settings.model_path) / 'guardrails-model.json').is_file():
            raise GuardrailError('LOCAL_MODEL_UNAVAILABLE')
        context = multiprocessing.get_context('spawn')
        parent, child = context.Pipe()
        s = self.settings
        options = dict(path=str(s.model_path), repository=s.model_repository, device=s.device,
                       cpu_threads=s.cpu_threads, window=s.model_window_tokens,
                       overlap=s.model_overlap_tokens, max_windows=s.max_model_windows)
        self._connection = parent
        self._process = context.Process(target=_worker, args=(child, options), daemon=True)
        try:
            self._process.start()
            child.close()
            kind, version = self._receive(s.model_load_timeout_seconds, 'MODEL_LOAD_TIMEOUT')
            if kind != 'ready':
                raise GuardrailError('MODEL_WORKER_PROTOCOL_INVALID')
            self.version = version
        except GuardrailError:
            child.close()
            self._stop()
            raise
        except Exception:
            child.close()
            self._stop()
            raise GuardrailError('MODEL_LOAD_FAILED') from None

    def load(self) -> None:
        with self._lock:
            self._load()

    def predict(self, text: str) -> float:
        return self.predict_many((text,))

    def predict_many(self, texts: tuple[str, ...]) -> float:
        s = self.settings
        if not texts or len(texts) > s.max_decode_candidates + 1 or not all(isinstance(t, str) for t in texts):
            raise GuardrailError('MODEL_INPUT_INVALID')
        # Include bounded placeholder expansion in the byte allowance.
        if sum(len(t.encode('utf-8')) for t in texts) > s.max_input_bytes + s.max_decoded_bytes + s.max_entity_matches * 128:
            raise GuardrailError('MODEL_INPUT_BYTE_LIMIT')
        if not self._lock.acquire(timeout=s.inference_timeout_seconds):
            raise GuardrailError('INFERENCE_BUSY')
        try:
            self._load()
            try:
                self._connection.send(texts)
                kind, score = self._receive(s.inference_timeout_seconds, 'INFERENCE_TIMEOUT')
                if kind != 'score' or isinstance(score, bool) or not isinstance(score, (float, int)) or not math.isfinite(score) or not 0 <= score <= 1:
                    raise GuardrailError('MODEL_SCORE_INVALID')
                return float(score)
            except GuardrailError:
                raise
            except Exception:
                self._stop()
                raise GuardrailError('MODEL_INFERENCE_FAILED') from None
        finally:
            self._lock.release()

    def close(self) -> None:
        with self._lock:
            self._closed = True
            self._stop(graceful=True)
