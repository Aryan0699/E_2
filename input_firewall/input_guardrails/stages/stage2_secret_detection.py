"""Local deterministic secret scanning. Sensitive values never enter result objects."""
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
from input_guardrails.security.secret_patterns import (
    RECOVERY, HEX_KEY, PRIVATE_CONTEXT, TX_CONTEXT, PATTERNS,
)


def blocked(code: str, category: str = 'security_failure') -> SecretResult:
    return SecretResult(True, category, code, True)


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
        self._history: dict[tuple[str, str], deque[str]] = {}
        self._bytes = 0
        self._lock = RLock()
        self._closed = False

    def _phrase(self, text: str) -> str | None:
        tokens = list(re.finditer(r'\b[a-z]+\b', text.lower()))
        for length in (12, 15, 18, 21, 24):
            for i in range(len(tokens) - length + 1):
                run = tokens[i:i + length]
                # Do not bridge unrelated sentences or arbitrary non-word content.
                if any(not re.fullmatch(r'[\s,\-]*(?:\d{1,2}[.)][\s,\-]*)?', text[a.end():b.start()])
                       for a, b in zip(run, run[1:])):
                    continue
                phrase = [t.group() for t in run]
                if all(w in self._words for w in phrase) and self._mnemonic.check(' '.join(phrase)):
                    return 'VALID_BIP39'
        for indicator in RECOVERY.finditer(text):
            before = [t for t in tokens if t.end() <= indicator.start()][-self.settings.mnemonic_context_tokens:]
            after = [t for t in tokens if t.start() >= indicator.end()][:self.settings.mnemonic_context_tokens]
            for context in (before, after):
                run = 0
                last = None
                for token in context:
                    if last is not None and re.search(r'[^\s,\-]', text[last:token.start()]):
                        run = 0
                    run = run + 1 if token.group() in self._words else 0
                    if run >= self.settings.partial_mnemonic_words:
                        return 'CONTEXTUAL_RECOVERY_PHRASE'
                    last = token.end()
        return None

    def _scan(self, text: str, *, allow_mnemonic=False,
              wallet_address: str | None = None) -> SecretResult:
        if not allow_mnemonic:
            phrase = self._phrase(text)
            if phrase:
                return blocked(phrase, 'mnemonic')
        for code, pattern in PATTERNS.items():
            if pattern.search(text):
                return blocked(code, 'credential')
        for match in HEX_KEY.finditer(text):
            value = match.group()
            body = value[2:] if value[:2].lower() == '0x' else value
            if wallet_address is not None:
                try:
                    derived = self._private_key_type(bytes.fromhex(body)).public_key.to_canonical_address()
                except (ValueError, ValidationError):
                    # Not a usable private-key scalar; apply the existing context rule.
                    pass
                else:
                    if derived == bytes.fromhex(wallet_address[2:]):
                        return blocked('CONNECTED_WALLET_PRIVATE_KEY', 'private_key')
            context = text[max(0, match.start()-80):match.start()] + text[match.end():match.end()+80]
            if PRIVATE_CONTEXT.search(context) or not TX_CONTEXT.search(context):
                return blocked('PRIVATE_OR_AMBIGUOUS_HEX', 'private_key')
        # Parse JSON objects embedded in prose without retaining them outside this scan.
        if re.search(r'(?i)"(?:crypto|ciphertext|kdf)"', text):
            decoder = json.JSONDecoder()
            for match in re.finditer(r'\{', text):
                try:
                    obj, _ = decoder.raw_decode(text[match.start():])
                except (ValueError, RecursionError):
                    continue
                if isinstance(obj, dict):
                    crypto = obj.get('crypto', obj.get('Crypto'))
                    if isinstance(crypto, dict) and {'ciphertext', 'kdf'} <= crypto.keys():
                        return blocked('KEYSTORE_JSON', 'keystore')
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
        # Match the TypeScript phonebook's NFKC/lowercase identity. Casefolding
        # changes names such as 'straße' to 'strasse', which is a different contact.
        return tuple(ContactMatch(match.start(), match.end(), match.group().lower())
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
        # Each view may represent the same content after decoding: count the largest
        # view, never add duplicates. Repeated words in one view still count.
        seed_word_count = max((sum(word in self._words for word in re.findall(r'\b[a-z]+\b', view.lower()))
                               for view in views), default=0)
        # Review applies only to this user prompt. Other secrets and external
        # content always retain their usual checks.
        if request.source == Source.USER and seed_word_count >= 12 and not seed_review_approved:
            return SecretResult(seed_word_count=seed_word_count)
        allow_mnemonic = request.source == Source.USER and seed_review_approved and seed_word_count >= 12
        for view in views:
            result = self._scan(view, allow_mnemonic=allow_mnemonic,
                                wallet_address=request.wallet_address)
            if result.stop:
                return replace(result, seed_word_count=seed_word_count)
        if request.source == Source.EXTERNAL:
            return self._contact_result(seed_word_count, normalized, contact_names)
        if len(request.user_id.encode('utf-8')) > self.settings.max_user_id_bytes:
            return blocked('USER_ID_BYTE_LIMIT')
        history_key = (request.user_id, request.session_id)
        if history_key not in self._history and len(self._history) >= self.settings.max_context_users:
            return blocked('USER_CONTEXT_COUNT_LIMIT')
        history = self._history.get(history_key, deque(maxlen=self.settings.history_turns))
        # Only plain phrase-like continuations are joined across turns. Encoded
        # representations are not mixed into unrelated turns.
        turns = [*history, normalized.scan_text]
        run = []
        for turn in turns:
            lexical = re.findall(r'\b[a-z]+\b', turn.lower())
            remainder = RECOVERY.sub('', turn)
            continuation = (lexical and (RECOVERY.search(turn) or
                            all(w in self._words for w in lexical))
                            and not re.search(r'[.!?;{}<>]', remainder))
            if continuation:
                run.append(turn)
                if len(run) > 1 and not allow_mnemonic:
                    code = self._phrase('\n'.join(run))
                    if code:
                        return blocked('CROSS_TURN_' + code, 'mnemonic')
            else:
                run.clear()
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
