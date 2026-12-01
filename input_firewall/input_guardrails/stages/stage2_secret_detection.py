"""Local deterministic secret scanning. Sensitive values never enter result objects."""
import base64
import binascii
import json
import re
from dataclasses import replace
from collections import deque
from threading import RLock
from eth_utils.exceptions import ValidationError
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Source
from input_guardrails.core.exceptions import DependencyUnavailable, GuardrailError
from input_guardrails.core.types import Canonicalized, ContactMatch, Request, SecretResult
from input_guardrails.security.crypto_checks import b58decode, is_wif
from input_guardrails.security.secret_patterns import (
    RECOVERY, HEX_KEY, PRIVATE_CONTEXT, TX_CONTEXT, SECRET_RULES, PLACEHOLDER_SPOOF,
)
from input_guardrails.security.seed_scan import SeedScanner

# One machine-readable flag per kind of secret, so callers can tell *what* was found without the value.
CODE_FLAGS = {
    'VALID_BIP39': 'secret_seed_phrase', 'SEED_WORD_RUN': 'secret_seed_phrase',
    'CONTEXTUAL_RECOVERY_PHRASE': 'secret_seed_phrase', 'CROSS_TURN_VALID_BIP39': 'secret_seed_phrase',
    'CROSS_TURN_CONTEXTUAL_RECOVERY_PHRASE': 'secret_seed_phrase',
    'PRIVATE_OR_AMBIGUOUS_HEX': 'secret_private_key', 'CONNECTED_WALLET_PRIVATE_KEY': 'secret_private_key',
    'PRIVATE_KEY_BASE64': 'secret_private_key', 'PRIVATE_KEY_BLOCK': 'secret_private_key',
    'KEYSTORE_JSON': 'secret_keystore',
    'API_CREDENTIAL': 'secret_credential', 'JWT_CREDENTIAL': 'secret_credential', 'AUTH_HEADER': 'secret_credential',
    'RPC_URL_KEY': 'secret_credential', 'CONNECTION_STRING': 'secret_credential', 'ASSIGNED_SECRET': 'secret_credential',
    'PASSWORD_ASSIGNMENT': 'secret_password', 'TWO_FACTOR_CODE': 'secret_auth_code',
    'PLACEHOLDER_SPOOF': 'placeholder_spoof',
}


def blocked(code: str, category: str = 'security_failure') -> SecretResult:
    flag = CODE_FLAGS.get(code)
    return SecretResult(True, category, code, True, frozenset({flag}) if flag else frozenset())


_B64_KEY = re.compile(r'(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{43}={0,1}(?![A-Za-z0-9+/_=-])')
_B58_CAND = re.compile(r'(?<![A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{43,90}(?![A-Za-z0-9])')
_WIF_CAND = re.compile(r'(?<![A-Za-z0-9])[5KL][1-9A-HJ-NP-Za-km-z]{50,51}(?![A-Za-z0-9])')


class SecretDetectionStage:
    def __init__(self, settings: Settings):
        self.settings = settings
        try:
            from mnemonic import Mnemonic
            self._mnemonic = Mnemonic(settings.mnemonic_language)
        except (ImportError, ValueError, OSError):
            raise DependencyUnavailable('BIP39_UNAVAILABLE') from None
        try:
            from eth_keys import keys
            self._private_key_type = keys.PrivateKey
        except ImportError:
            raise DependencyUnavailable('ETH_KEYS_UNAVAILABLE') from None
        self._words = frozenset(self._mnemonic.wordlist)
        self._seed = SeedScanner(self._mnemonic.wordlist, self._mnemonic.check)
        self._history: dict[tuple[str, str], deque[str]] = {}
        self._bytes = 0
        self._lock = RLock()
        self._closed = False

    def _phrase(self, text: str) -> str | None:
        return self._seed.analyze(
            text, self.settings.partial_mnemonic_words, self.settings.mnemonic_context_tokens)

    def _wallet_matches(self, key_bytes: bytes, wallet_address: str | None) -> bool:
        if wallet_address is None:
            return False
        try:
            derived = self._private_key_type(key_bytes).public_key.to_canonical_address()
        except (ValueError, ValidationError):
            return False
        return derived == bytes.fromhex(wallet_address[2:])

    @staticmethod
    def _keystore_like(obj) -> bool:
        if isinstance(obj, dict):
            keys = {str(k).lower() for k in obj}
            crypto = obj.get('crypto', obj.get('Crypto'))
            if isinstance(crypto, dict) and {'ciphertext', 'kdf'} <= {str(k).lower() for k in crypto}:
                return True
            if {'ciphertext', 'kdf'} <= keys or {'data', 'iv', 'salt'} <= keys or {'ciphertext', 'mac'} <= keys:
                return True
            return any(SecretDetectionStage._keystore_like(v) for v in obj.values())
        if isinstance(obj, list):
            return any(SecretDetectionStage._keystore_like(v) for v in obj)
        return False

    def _scan(self, text: str, *, wallet_address: str | None = None) -> SecretResult:
        if PLACEHOLDER_SPOOF.search(text):
            return blocked('PLACEHOLDER_SPOOF', 'placeholder')
        phrase = self._phrase(text)
        if phrase:
            return blocked(phrase, 'mnemonic')
        for code, pattern in SECRET_RULES:
            if pattern.search(text):
                return blocked(code, 'credential')
        for match in _WIF_CAND.finditer(text):
            if is_wif(match.group()):
                return blocked('PRIVATE_KEY_BLOCK', 'private_key')
        for match in _B58_CAND.finditer(text):
            raw = b58decode(match.group())
            context = text[max(0, match.start() - 80):match.start()] + text[match.end():match.end() + 80]
            if raw is not None and len(raw) == 64 and PRIVATE_CONTEXT.search(context):
                return blocked('PRIVATE_KEY_BLOCK', 'private_key')      # Solana-style secret key
        for match in HEX_KEY.finditer(text):
            value = match.group()
            body = value[2:] if value[:2].lower() == '0x' else value
            if self._wallet_matches(bytes.fromhex(body), wallet_address):
                return blocked('CONNECTED_WALLET_PRIVATE_KEY', 'private_key')
            context = text[max(0, match.start()-80):match.start()] + text[match.end():match.end()+80]
            if PRIVATE_CONTEXT.search(context) or not TX_CONTEXT.search(context):
                return blocked('PRIVATE_OR_AMBIGUOUS_HEX', 'private_key')
        # Keystore / encrypted-vault JSON, also when the JSON was stringified (escaped quotes).
        if re.search(r'(?i)(?:crypto|ciphertext|kdf|salt)', text):
            decoder = json.JSONDecoder()
            for variant in (text, text.replace('\\"', '"')):
                for match in re.finditer(r'\{', variant):
                    try:
                        obj, _ = decoder.raw_decode(variant[match.start():])
                    except (ValueError, RecursionError):
                        continue
                    if self._keystore_like(obj):
                        return blocked('KEYSTORE_JSON', 'keystore')
        for match in _B64_KEY.finditer(text):
            token = match.group()
            if not (re.search(r'[A-Z]', token) and re.search(r'[a-z]', token) and re.search(r'\d', token)):
                continue
            try:
                raw = base64.b64decode(token.rstrip('=').replace('-', '+').replace('_', '/') + '=', validate=True)
            except (binascii.Error, ValueError):
                continue
            if len(raw) != 32:
                continue
            if self._wallet_matches(raw, wallet_address):
                return blocked('CONNECTED_WALLET_PRIVATE_KEY', 'private_key')
            context = text[max(0, match.start()-80):match.start()] + text[match.end():match.end()+80]
            if PRIVATE_CONTEXT.search(context) or not TX_CONTEXT.search(context):
                return blocked('PRIVATE_KEY_BASE64', 'private_key')
        return SecretResult()

    @staticmethod
    def _contact_matcher(names: tuple[str, ...]):
        # One expression scans each view once; longer saved names win when they
        # start at the same position. Ambiguous case-only names are skipped.
        by_key: dict[str, str | None] = {}
        for name in names:
            if not isinstance(name, str) or not name.strip():
                raise GuardrailError('INVALID_CONTACT_NAMES')
            name = name.strip()
            key = name.casefold()
            if key in by_key and by_key[key] != name:
                by_key[key] = None
            elif key not in by_key:
                by_key[key] = name
        unique = [name for name in by_key.values() if name is not None]
        if not unique:
            return None
        alternatives = '|'.join(re.escape(name) for name in sorted(unique, key=len, reverse=True))
        return re.compile(r'(?<!\w)(?:' + alternatives + r')(?!\w)', re.I)

    @staticmethod
    def _contacts(text: str, matcher) -> tuple[ContactMatch, ...]:
        if matcher is None:
            return ()
        return tuple(ContactMatch(match.start(), match.end(), match.group().casefold())
                     for match in matcher.finditer(text))

    def _contact_result(self, count: int, normalized: Canonicalized,
                        names: tuple[str, ...]) -> SecretResult:
        matcher = self._contact_matcher(names)
        return SecretResult(
            seed_word_count=count,
            clean_contacts=self._contacts(normalized.clean_text, matcher),
            decoded_contacts=tuple(self._contacts(segment.text, matcher)
                                   for segment in normalized.decoded_segments),
        )

    def run(self, request: Request, normalized: Canonicalized, *, seed_review_approved=False,
            contact_names: tuple[str, ...] = ()) -> SecretResult:
        # Serialize context transitions, including same-user concurrent requests.
        with self._lock:
            if self._closed:
                return blocked('CONTEXT_CLOSED')
            try:
                return self._run(request, normalized, seed_review_approved=seed_review_approved,
                                 contact_names=contact_names)
            except GuardrailError as exc:
                return blocked(exc.code)
            except Exception:
                # Third-party detector failures must never permit continuation.
                # No exception text is returned or logged.
                return blocked('SECRET_SCAN_FAILED')

    def _run(self, request: Request, normalized: Canonicalized, *, seed_review_approved=False,
             contact_names: tuple[str, ...] = ()) -> SecretResult:
        views = [normalized.scan_text] + [s.text for s in normalized.decoded_segments]
        # Count of recovery-phrase words (any position) in the largest view; repeats count.
        seed_word_count = max((self._seed.count(view) for view in views), default=0)
        # Secrets are always checked first. 12+ CONSECUTIVE recovery words block outright (for both
        # sources, with or without approval); approval only relaxes the "many words, not consecutive" gate.
        for view in views:
            result = self._scan(view, wallet_address=request.wallet_address)
            if result.stop:
                return replace(result, seed_word_count=seed_word_count)
        if request.source == Source.USER and seed_word_count >= 12 and not seed_review_approved:
            return SecretResult(seed_word_count=seed_word_count,
                                flags=frozenset({'seed_word_review'}))
        if request.source == Source.EXTERNAL:
            return self._contact_result(seed_word_count, normalized, contact_names)
        if len(request.user_id.encode('utf-8')) > self.settings.max_user_id_bytes:
            return blocked('USER_ID_BYTE_LIMIT')
        history_key = (request.user_id, request.session_id)
        if history_key not in self._history and len(self._history) >= self.settings.max_context_users:
            return blocked('USER_CONTEXT_COUNT_LIMIT')
        history = self._history.get(history_key, deque(maxlen=self.settings.history_turns))
        # Words split over several USER turns (with or without prose or filler turns in between).
        code = self._seed.cross_turn([*history, normalized.scan_text], self.settings.partial_mnemonic_words)
        if code:
            return blocked(code, 'mnemonic')
        # Keep bounded normalized views only; never persist or log this buffer.
        old_size = sum(len(x.encode('utf-8')) for x in history)
        updated = deque(history, maxlen=self.settings.history_turns)
        updated.append(normalized.scan_text)
        new_size = sum(len(x.encode('utf-8')) for x in updated)
        if self._bytes - old_size + new_size > self.settings.history_bytes:
            return blocked('USER_CONTEXT_BYTE_LIMIT')
        self._history[history_key] = updated
        self._bytes += new_size - old_size
        return self._contact_result(seed_word_count, normalized, contact_names)

    def clear_user_context(self, user_id: str, session_id: str | None = None) -> None:
        with self._lock:
            keys = [key for key in self._history
                    if key[0] == user_id and (session_id is None or key[1] == session_id)]
            for key in keys:
                removed = self._history.pop(key, ())
                self._bytes -= sum(len(x.encode('utf-8')) for x in removed)

    def close(self) -> None:
        with self._lock:
            self._history.clear()
            self._bytes = 0
            self._closed = True
