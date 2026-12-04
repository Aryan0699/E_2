"""Local deterministic secret scanning. Sensitive values never enter result objects."""
import base64
import binascii
import codecs
import json
import re
import ipaddress
from urllib.parse import unquote, unquote_plus, urlsplit
from dataclasses import replace
from collections import OrderedDict, deque
from threading import RLock
from eth_utils.exceptions import ValidationError
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Source
from input_guardrails.core.exceptions import DependencyUnavailable, GuardrailError
from input_guardrails.core.types import Canonicalized, ContactMatch, Request, SecretResult
from input_guardrails.security.secret_patterns import (
    RECOVERY, HEX_KEY, PRIVATE_CONTEXT, TX_CONTEXT, PATTERNS, PASSWORD, CREDENTIAL_LABEL,
    ADDITIONAL_PATTERNS, PLACEHOLDER_SPOOF, NOT_SECRET_VALUE, CONFUSABLES, camel_split, strong_secret,
)
from input_guardrails.security.crypto_checks import b58decode, is_wif
from input_guardrails.security.seed_scan import SeedScanner

# Characters allowed between two words of a phrase: whitespace and list punctuation
# (comma, hyphen, slash, pipe, plus, quotes, brackets, a sentence stop), plus an
# optional "3." / "3)" numbering. Letters never bridge two words.
HEX_CHUNK = re.compile(r'(?<![\w])(?:0[xX])?[0-9a-fA-F]{4,}(?![\w])')
B64_KEY = re.compile(r'(?<![\w+/=-])[A-Za-z0-9+/_-]{42,44}={0,2}(?![\w+/=-])')
WIF_CANDIDATE = re.compile(r'(?<![A-Za-z0-9])[5KL][1-9A-HJ-NP-Za-km-z]{50,51}(?![A-Za-z0-9])')
BASE58_CANDIDATE = re.compile(r'(?<![A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{43,90}(?![A-Za-z0-9])')
MAX_JSON_STARTS = 256
BASE32_TEXT = re.compile(r'(?<![A-Za-z0-9])[A-Z2-7]{24,}={0,6}(?![A-Za-z0-9=])')
HEX_ESCAPES = re.compile(r'(?:\\x[0-9a-fA-F]{2}){8,}')
# These characters are visually confusable with Latin letters in recovery words.
ARMENIAN_CONFUSABLES = str.maketrans({'օ': 'o', 'ո': 'n', 'ս': 's', 'տ': 'u'})
URL_CANDIDATE = re.compile(r"(?i)(?<![\w])(?:[a-z][a-z0-9+.-]*://|javascript:|data:|blob:|file:|mailto:)[^\s<>\"']*")
URL_CREDENTIAL = re.compile(
    r'(?i)(?:^|[/;?#&])(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|pwd|credential|auth|authorization|private[_-]?key)(?:=|/)[^/?#&;]+'
)
BAD_PERCENT_ESCAPE = re.compile(r'%(?![0-9a-fA-F]{2})')


def _url_end(value: str) -> int:
    end = len(value)
    while end and (value[end - 1] in '.,;!?' or
                   (value[end - 1] == ')' and value[:end].count(')') > value[:end].count('(')) or
                   (value[end - 1] == ']' and value[:end].count(']') > value[:end].count('['))):
        end -= 1
    return end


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
        self._seed = SeedScanner(self._mnemonic.wordlist, self._mnemonic.check)
        # Least-recently-used first; the oldest idle session is evicted when full.
        self._history: OrderedDict[tuple[str, str], deque[str]] = OrderedDict()
        self._bytes = 0
        self._lock = RLock()
        self._closed = False

    def _phrase(self, text: str) -> str | None:
        return self._seed.analyze(
            text, self.settings.partial_mnemonic_words, self.settings.mnemonic_context_tokens)

    def _encoded_secrets(self, text: str, wallet_address: str | None) -> SecretResult | None:
        """Inspect bounded scan copies; never pass speculative decodings to later stages."""
        if self._seed.valid_phrase(codecs.decode(text, 'rot_13')):
            return blocked('VALID_BIP39', 'mnemonic')
        if any(ord(char) in ARMENIAN_CONFUSABLES for char in text) and self._seed.valid_phrase(
                text.translate(ARMENIAN_CONFUSABLES)):
            return blocked('VALID_BIP39', 'mnemonic')
        candidates = 0
        for match in BASE32_TEXT.finditer(text):
            candidates += 1
            if candidates > self.settings.max_decode_candidates:
                break
            value = match.group()
            if len(value) > self.settings.max_decoded_bytes:
                continue
            try:
                decoded = base64.b32decode(value + '=' * (-len(value) % 8)).decode('utf-8')
            except (ValueError, UnicodeError, binascii.Error):
                continue
            if self._seed.valid_phrase(decoded):
                return blocked('VALID_BIP39', 'mnemonic')
        for match in HEX_ESCAPES.finditer(text):
            candidates += 1
            if candidates > self.settings.max_decode_candidates:
                break
            value = match.group()
            if len(value) > self.settings.max_decoded_bytes * 4:
                continue
            try:
                decoded = bytes.fromhex(value.replace('\\x', '')).decode('utf-8')
            except (ValueError, UnicodeError):
                continue
            if decoded.isprintable():
                result = self._scan(decoded, wallet_address=wallet_address)
                if result.stop:
                    return result
        return None

    def _scan(self, text: str, *, wallet_address: str | None = None) -> SecretResult:
        if PLACEHOLDER_SPOOF.search(text):
            return blocked('PLACEHOLDER_SPOOF', 'placeholder')
        phrase = self._phrase(text)
        if phrase:
            return blocked(phrase, 'mnemonic')
        for code, pattern in PATTERNS.items():
            if pattern.search(text):
                return blocked(code, 'credential')
        for match in PASSWORD.finditer(text):
            if ('=' not in match.group('sep')
                    and match.group('value').strip('"\'').casefold() in NOT_SECRET_VALUE):
                continue
            explicit = match.group('sep').strip() != ''
            strict_keyword = match.group('kw').lower() != 'pass'
            if (explicit and strict_keyword) or strong_secret(match.group('value')):
                return blocked('PASSWORD_ASSIGNMENT', 'credential')
        for match in CREDENTIAL_LABEL.finditer(text):
            value = match.group('value')
            if not re.fullmatch(r'(?:0[xX])?[0-9a-fA-F]+', value) and strong_secret(value):
                return blocked('LABELLED_CREDENTIAL', 'credential')
        for code, pattern in ADDITIONAL_PATTERNS:
            if pattern.search(text):
                return blocked(code, 'credential')
        for match in WIF_CANDIDATE.finditer(text):
            if is_wif(match.group()):
                return blocked('PRIVATE_KEY_BLOCK', 'private_key')
        for match in BASE58_CANDIDATE.finditer(text):
            decoded = b58decode(match.group())
            if decoded is not None and len(decoded) == 64 and PRIVATE_CONTEXT.search(
                    self._context(text, match.start(), match.end())):
                return blocked('PRIVATE_KEY_BLOCK', 'private_key')
        hex_result = self._hex_keys(text, wallet_address)
        if hex_result is not None:
            return hex_result
        return self._keystore(text)

    @staticmethod
    def _context(text: str, start: int, end: int) -> str:
        return camel_split(text[max(0, start - 80):start] + ' ' + text[end:end + 80])

    def _hex_keys(self, text: str, wallet_address: str | None) -> SecretResult | None:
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
            context = self._context(text, match.start(), match.end())
            # Public-data wording may sit further back, e.g. a "topics": [...] list in
            # tool or log JSON; private-key wording still uses the tight window.
            public = camel_split(text[max(0, match.start() - 240):match.start()]) + ' ' + context
            if PRIVATE_CONTEXT.search(context) or not TX_CONTEXT.search(public):
                return blocked('PRIVATE_OR_AMBIGUOUS_HEX', 'private_key')
        # A 64-hex key split into groups ("pk: 8c530fa1 78fea187 ...") or halves
        # ("part A <32 hex> and part B <32 hex>") next to private-key wording.
        chunks = [m for m in HEX_CHUNK.finditer(text) if len(m.group().removeprefix('0x')) < 64]
        for i in range(len(chunks)):
            total, j = 0, i
            while j < len(chunks) and total < 64 and chunks[j].start() - chunks[max(i, j - 1)].end() <= 40:
                total += len(chunks[j].group().removeprefix('0x'))
                j += 1
            if total == 64 and j - i >= 2 and any(c.isdigit() for m in chunks[i:j] for c in m.group()):
                if PRIVATE_CONTEXT.search(self._context(text, chunks[i].start(), chunks[j - 1].end())):
                    return blocked('SPLIT_PRIVATE_KEY', 'private_key')
        # A 32-byte value written in base64 next to private-key wording.
        for match in B64_KEY.finditer(text):
            value = match.group()
            if re.fullmatch(r'(?:0[xX])?[0-9a-fA-F]+', value):
                continue        # hex text, e.g. an address with a typo; hex keys are handled above
            try:
                raw = base64.b64decode(value + '=' * (-len(value) % 4), altchars=b'-_', validate=True)
            except (ValueError, binascii.Error):
                continue
            if len(raw) != 32:
                continue
            if wallet_address is not None:
                try:
                    derived = self._private_key_type(raw).public_key.to_canonical_address()
                except (ValueError, ValidationError):
                    pass
                else:
                    if derived == bytes.fromhex(wallet_address[2:]):
                        return blocked('CONNECTED_WALLET_PRIVATE_KEY', 'private_key')
            context = self._context(text, match.start(), match.end())
            if PRIVATE_CONTEXT.search(context) or not TX_CONTEXT.search(context):
                return blocked('ENCODED_PRIVATE_KEY', 'private_key')
        return None

    @staticmethod
    def _keystore_like(value: object) -> bool:
        if isinstance(value, dict):
            lower = {str(key).lower(): item for key, item in value.items()}
            crypto = lower.get('crypto')
            if isinstance(crypto, dict):
                fields = {str(key).lower() for key in crypto}
                if {'ciphertext', 'kdf'} <= fields:
                    return True
            fields = set(lower)
            if ({'ciphertext', 'kdf'} <= fields or {'data', 'iv', 'salt'} <= fields
                    or {'ciphertext', 'mac'} <= fields):
                return True
            return any(SecretDetectionStage._keystore_like(item) for item in value.values())
        if isinstance(value, list):
            return any(SecretDetectionStage._keystore_like(item) for item in value)
        return False

    @staticmethod
    def _keystore(text: str) -> SecretResult:
        # Parse JSON objects embedded in prose without retaining them outside this scan.
        # Each successfully parsed object is skipped as a whole, and the number of
        # start positions is bounded, so deeply nested input stays linear.
        if not re.search(r'(?i)(?:crypto|ciphertext|kdf|salt)', text):
            return SecretResult()
        decoder = json.JSONDecoder()
        for variant in (text, text.replace('\\"', '"')):
            position, attempts = 0, 0
            while attempts < MAX_JSON_STARTS:
                start = variant.find('{', position)
                if start < 0:
                    break
                attempts += 1
                try:
                    obj, end = decoder.raw_decode(variant, start)
                except RecursionError:
                    return blocked('JSON_NESTING_LIMIT', 'keystore')
                except ValueError:
                    position = start + 1
                    continue
                if SecretDetectionStage._keystore_like(obj):
                    return blocked('KEYSTORE_JSON', 'keystore')
                position = end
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
                        names: tuple[str, ...], urls: tuple[tuple[int, int], ...]) -> SecretResult:
        matcher = self._contact_matcher(names)
        return SecretResult(
            seed_word_count=count,
            clean_contacts=self._contacts(normalized.scan_text, matcher),
            decoded_contacts=tuple(self._contacts(segment.text, matcher)
                                   for segment in normalized.decoded_segments),
            url_spans=urls,
        )

    def _url_spans(self, request: Request, normalized: Canonicalized) -> tuple[tuple[int, int], ...]:
        spans = []
        raw_urls = tuple(match.group()[:_url_end(match.group())]
                         for match in URL_CANDIDATE.finditer(request.prompt))
        clean_urls = tuple(match.group()[:_url_end(match.group())]
                           for match in URL_CANDIDATE.finditer(normalized.clean_text))
        if not raw_urls and not clean_urls:
            return ()
        if raw_urls != clean_urls or normalized.scan_text != normalized.clean_text:
            raise GuardrailError('URL_SPAN_UNSAFE')
        for match in URL_CANDIDATE.finditer(normalized.clean_text):
            end = match.start() + _url_end(match.group())
            value = normalized.clean_text[match.start():end]
            try:
                parsed = urlsplit(value)
                host = parsed.hostname
                port = parsed.port
            except ValueError:
                raise GuardrailError('URL_NOT_ALLOWED') from None
            if (parsed.scheme.lower() != 'https' or not host or not parsed.netloc
                    or parsed.username is not None or parsed.password is not None
                    or '%' in parsed.netloc or port not in (None, 80, 443, 8080, 8443)
                    or BAD_PERCENT_ESCAPE.search(value)):
                raise GuardrailError('URL_NOT_ALLOWED')
            host = host.rstrip('.').lower()
            if host == 'localhost' or host.endswith(('.localhost', '.local', '.internal')):
                raise GuardrailError('URL_NOT_ALLOWED')
            try:
                address = ipaddress.ip_address(host)
            except ValueError:
                # Numeric/hex host aliases can resolve to loopback even when they
                # are not canonical IP literals. Leave them to no model or network.
                if re.fullmatch(r'(?i)[0-9a-fx.]+', host):
                    raise GuardrailError('URL_NOT_ALLOWED') from None
            else:
                if not address.is_global:
                    raise GuardrailError('URL_NOT_ALLOWED')
            # Inspect URL components as a whole: Stage 1's bounded decoded segments
            # remain available too, but can split a credential across components.
            views = {value}
            decoded = value
            for _ in range(2):
                try:
                    decoded = unquote(decoded, errors='strict')
                except UnicodeDecodeError:
                    raise GuardrailError('URL_NOT_ALLOWED') from None
                views.add(decoded)
                views.add(unquote_plus(decoded))
            for view in views:
                if URL_CREDENTIAL.search(view) or (view != value and self._scan(
                        view, wallet_address=request.wallet_address).stop):
                    raise GuardrailError('URL_SECRET_DETECTED')
            spans.append((match.start(), end))
        return tuple(spans)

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
        seed_word_count = max((self._seed.count(view) for view in views), default=0)
        # A consecutive phrase blocks even after confirmation. Only dispersed
        # BIP-39 words can take the user-review path.
        for view in views:
            result = self._scan(view, wallet_address=request.wallet_address)
            if result.stop:
                return replace(result, seed_word_count=seed_word_count)
            encoded = self._encoded_secrets(view, request.wallet_address)
            if encoded is not None:
                return replace(encoded, seed_word_count=seed_word_count)
        urls = self._url_spans(request, normalized)
        # Dispersed wordlist words are ordinary English; only a run of consecutive
        # BIP-39 words (shorter than the blocked 12) asks the user to confirm.
        seed_word_run = max((self._seed.longest_run(view) for view in views), default=0)
        if (request.source == Source.USER and seed_word_run >= self.settings.seed_review_min_run
                and not seed_review_approved):
            return SecretResult(seed_word_count=seed_word_count, seed_review=True)
        if request.source == Source.EXTERNAL:
            return self._contact_result(seed_word_count, normalized, contact_names, urls)
        if len(request.user_id.encode('utf-8')) > self.settings.max_user_id_bytes:
            return blocked('USER_ID_BYTE_LIMIT')
        history_key = (request.user_id, request.session_id)
        if history_key in self._history:
            self._history.move_to_end(history_key)
        else:
            # The core never clears ended sessions, so evict the least recently used
            # session instead of refusing every new one. Only cross-turn secret
            # detection for that idle session is lost.
            while len(self._history) >= self.settings.max_context_users:
                _, evicted = self._history.popitem(last=False)
                self._bytes -= sum(len(x.encode('utf-8')) for x in evicted)
        history = self._history.get(history_key, deque(maxlen=self.settings.history_turns))
        cross_turn = self._seed.cross_turn([*history, normalized.scan_text],
                                           self.settings.partial_mnemonic_words)
        if cross_turn:
            return blocked(cross_turn, 'mnemonic')
        # Encoded representations are not mixed into unrelated turns. A turn is a fragment when it is mostly seed words (a short label such as
        # "part2:" or a full stop is fine). Fragments are joined even when ordinary
        # questions sit between them; only their seed words are kept.
        fragments = []
        for turn in [*history, normalized.scan_text]:
            body = re.sub(r'^\s*\w{1,12}\s*[:\-]', ' ', RECOVERY.sub(' ', turn))
            lexical = re.findall(r'\b[a-z]+\b', body.translate(CONFUSABLES).lower())
            seeds = [w for w in lexical if w in self._words]
            if len(seeds) >= 3 and len(seeds) >= 0.9 * len(lexical):
                fragments.append(seeds)
        if len(fragments) > 1:
            code = self._phrase(' '.join(w for f in fragments for w in f))
            if code:
                return blocked('CROSS_TURN_' + code, 'mnemonic')
        # Keep bounded normalized views only; never persist or log this buffer.
        old_size = sum(len(x.encode('utf-8')) for x in history)
        updated = deque(history, maxlen=self.settings.history_turns)
        updated.append(normalized.scan_text)
        new_size = sum(len(x.encode('utf-8')) for x in updated)
        while self._bytes - old_size + new_size > self.settings.history_bytes:
            oldest = next((key for key in self._history if key != history_key), None)
            if oldest is None:
                return blocked('USER_CONTEXT_BYTE_LIMIT')
            evicted = self._history.pop(oldest)
            self._bytes -= sum(len(x.encode('utf-8')) for x in evicted)
        self._history[history_key] = updated
        self._bytes += new_size - old_size
        return self._contact_result(seed_word_count, normalized, contact_names, urls)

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
