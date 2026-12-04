"""Deterministic, validated Web3/PII recognizers plus a pluggable NER backend."""
from decimal import Decimal, InvalidOperation
import re
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category
from input_guardrails.core.exceptions import DependencyUnavailable, GuardrailError, LimitExceeded
from input_guardrails.core.interfaces import EntitySpan
from input_guardrails.security.span_utils import resolve_spans
from input_guardrails.security.non_person_terms import is_non_person, NUMBER_PREFIX_RE
from input_guardrails.security.crypto_checks import b58decode, is_btc_legacy_address, iban_ok, luhn
from input_guardrails.adapters.entity_detector.ner_backends import NerBackend, NerSpan, build_ner_backend

# Romanised Hindi function words that NER models tag as part of a name in Hinglish
# ("ETH bhej do", "Mujhe Sepolia", "Kal Chatresh ko"). Dropped only from PERSON spans.
HINGLISH_FILLERS = frozenset({
    'mujhe', 'mera', 'meri', 'mere', 'yaar', 'bhej', 'bhejo', 'do', 'ko', 'ka', 'ki', 'ke', 'wala',
    'wali', 'wale', 'hai', 'hain', 'kal', 'aaj', 'se', 'aur', 'bhai', 'ji', 'abhi', 'jaldi', 'karo',
    'kar', 'de', 'dena', 'pe', 'par', 'mein', 'liye', 'please', 'pls', 'plz',
})
_PERSON_TOKEN = re.compile(r"[^\s\-\u2013\u2014/|]+")
_TOKEN_EDGE = '.,;:!?()[]{}"\'`'
PHONE_CONTEXT = re.compile(r'(?i)\b(?:call|phone|mobile|cell|tel|telephone|whatsapp|sms|text|dial|otp|contact|reach|ph|number)\b')
NUMBER_RE = re.compile(
    r'(?<![A-Za-z0-9_%])(?<!\d\.)'
    r'(?P<n>[-+]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?)'
    r'(?:(?=[A-Za-z]{1,6}(?![A-Za-z0-9_]))(?!(?:st|nd|rd|th)(?![A-Za-z0-9_]))|(?![A-Za-z0-9_])(?!\.\d))')
IPV4 = re.compile(r'(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\w.])')
IPV6 = re.compile(r'(?<![\w:])(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}(?![\w:])|(?<![\w:])(?:[0-9A-Fa-f]{1,4}:){1,6}:[0-9A-Fa-f]{1,4}(?![\w:])')
MAC_ADDRESS = re.compile(r'(?<![\w:-])(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}(?![\w:-])')
CARD = re.compile(r'(?<![\w-])(?:\d[ -]?){12,18}\d(?![\w-])')
IBAN = re.compile(r'(?<![\w])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?(?![\w])')
SSN = re.compile(r'(?<![\w-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\w-])')
PAN = re.compile(r'(?<![\w])[A-Z]{3}[ABCFGHLJPT][A-Z]\d{4}[A-Z](?![\w])')
AADHAAR = re.compile(r'(?<![\w-])[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}(?![\w-])')
AADHAAR_CONTEXT = re.compile(r'(?i)\b(?:aadhaar|aadhar|uidai)\b')
BTC = re.compile(r'(?<![\w])(?:[13][1-9A-HJ-NP-Za-km-z]{25,34}|bc1[02-9ac-hj-np-z]{11,71})(?![\w])')
SOL = re.compile(r'(?<![\w])[1-9A-HJ-NP-Za-km-z]{43,44}(?![\w])')
XPUB = re.compile(r'(?<![\w])[xyz]pub[1-9A-HJ-NP-Za-km-z]{100,112}(?![\w])')
LONG_HEX = re.compile(r'(?<![\w])(?:0[xX])?[0-9a-fA-F]{72,}(?![\w])')
BLOB = re.compile(r'[A-Za-z0-9+/_=-]{24,}')


class PresidioDetector:
    """Validated Web3/PII pattern recognizers plus one pluggable NER backend.

    The class name is kept for backward compatibility; the NER step is chosen by
    ``settings.ner_backend`` (spacy | hf_token | gliner).
    """

    def __init__(self, settings: Settings, backend: NerBackend | None = None):
        self.settings = settings
        try:
            from ens_normalize import ens_normalize, DisallowedSequence
            from eth_utils import is_checksum_address
            from email_validator import validate_email, EmailNotValidError
            import phonenumbers
        except ImportError:
            raise DependencyUnavailable('ENTITY_DEPENDENCY_UNAVAILABLE') from None
        self._ens = ens_normalize
        self._ens_error = DisallowedSequence
        self._checksum = is_checksum_address
        self._email = validate_email
        self._email_error = EmailNotValidError
        self._phone = phonenumbers
        self.backend = backend if backend is not None else build_ner_backend(settings)

    def detect(self, text: str, *, user_id: str) -> list[EntitySpan]:
        return self.detect_with_raw(text, user_id=user_id)[0]

    def detect_with_raw(self, text: str, *, user_id: str) -> tuple[list[EntitySpan], list[NerSpan]]:
        """Return resolved spans plus the backend's raw, unthresholded spans."""
        s = self.settings
        raw: list[NerSpan] = []
        if len(text.encode('utf-8')) > max(s.max_input_bytes, s.max_decoded_bytes):
            raise LimitExceeded('ENTITY_TEXT_BYTE_LIMIT')
        spans = []
        def add(start, end, category, value):
            spans.append(EntitySpan(start, end, category, value, text[start:end]))
            if len(spans) > s.max_entity_matches:
                raise LimitExceeded('ENTITY_MATCH_LIMIT')
        try:
            # Suffix allowlist avoids interpreting every DNS name as ENS.
            suffix = '|'.join(re.escape(x) for x in s.ens_suffixes)
            for m in re.finditer(
                r'(?<![\w@.-])[^\s<>/@:;,!?()\[\]"\x27]+\.(?:' + suffix
                + r')(?![\w-]|\.[\w-])', text, re.I
            ):
                try:
                    name = self._ens(m.group())
                except self._ens_error:
                    continue
                if all(name.split('.')):
                    add(m.start(), m.end(), Category.ETHEREUM_NAME, name)
            for m in re.finditer(r'(?<![\w])(?:0[xX])?[0-9a-fA-F]{40}(?!\w)', text):
                raw = m.group()
                body = raw[2:] if raw[:2].lower() == '0x' else raw
                if raw[:2].lower() != '0x' and body.isdigit():
                    continue
                candidate = '0x' + body
                if (body == body.lower() or body == body.upper()
                        or self._checksum(candidate)):
                    add(m.start(), m.end(), Category.PUBLIC_ADDRESS, candidate.lower())
                else:
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, raw)
            for m in re.finditer(r'(?<!\w)(?:0[xX])?[0-9a-fA-F]{64}(?!\w)', text):
                raw = m.group()
                body = raw[2:] if raw[:2].lower() == '0x' else raw
                add(m.start(), m.end(), Category.TRANSACTION_HASH, body.lower())
            for m in re.finditer(r'(?<![\w@.+-])[\w.!#$%&\x27*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+(?![\w@-]|\.[\w-])', text):
                try:
                    email = self._email(m.group(), check_deliverability=False).normalized
                except self._email_error:
                    continue
                # Local part case is retained; domain is normalized by validator.
                add(m.start(), m.end(), Category.EMAIL_ID, email)
            for match in self._phone.PhoneNumberMatcher(text, s.phone_region):
                if (self._phone.is_valid_number(match.number) and not self._amount(text, match.start, match.end)
                        and self._phone_signal(text, match.start, match.end)):
                    add(match.start, match.end, Category.PHONE_NUMBER,
                        self._phone.format_number(match.number, self._phone.PhoneNumberFormat.E164))
            # Validated identifiers use existing masking categories and take priority over PERSON.
            for m in LONG_HEX.finditer(text):
                if m.group()[:2].lower() != '0x' and m.group().isdigit():
                    continue
                add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group())
            for pattern in (IPV4, IPV6, MAC_ADDRESS, SSN, PAN):
                for m in pattern.finditer(text):
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group())
            for m in CARD.finditer(text):
                digits = re.sub(r'\D', '', m.group())
                if 13 <= len(digits) <= 19 and luhn(digits):
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, digits)
            for m in IBAN.finditer(text):
                if iban_ok(m.group()):
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group().replace(' ', '').upper())
            for m in AADHAAR.finditer(text):
                if AADHAAR_CONTEXT.search(text[max(0, m.start() - 40):m.end() + 40]):
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, re.sub(r'\D', '', m.group()))
            for m in BTC.finditer(text):
                if m.group().startswith('bc1') or is_btc_legacy_address(m.group()):
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group())
            for m in SOL.finditer(text):
                token = m.group()
                decoded = b58decode(token)
                if (decoded is not None and len(decoded) == 32 and re.search(r'[A-Z]', token)
                        and re.search(r'[a-z]', token) and re.search(r'\d', token)):
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, token)
            for m in XPUB.finditer(text):
                add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group())
            for alias, canonical in s.contact_aliases.get(user_id, {}).items():
                if not alias.strip() or not canonical.strip():
                    raise GuardrailError('INVALID_CONTACT_ALIAS')
                for m in re.finditer(r'(?<!\w)' + re.escape(alias) + r'(?!\w)', text, re.I):
                    add(m.start(), m.end(), Category.PERSON_NAME, canonical.casefold())
            ner_chars = list(text)
            for span in spans:
                ner_chars[span.start:span.end] = ' ' * (span.end - span.start)
            for m in BLOB.finditer(text):
                ner_chars[m.start():m.end()] = ' ' * (m.end() - m.start())
            ner_text = ''.join(ner_chars)
            raw = self.backend.predict(ner_text)
            for r in self._clean_person_spans(self._merge_adjacent_persons(raw, ner_text), ner_text):
                category = self.backend.label_map.get(r.label)
                if category is None:
                    continue        # unmapped label (address, IBAN, ...): kept in raw output only
                value = text[r.start:r.end]
                threshold = s.person_threshold
                if category is Category.PERSON_NAME:
                    # The crypto-term allowlist applies to PERSON spans only; an
                    # e-mail such as ether@domain.com must never be suppressed.
                    if is_non_person(value):
                        continue
                    if value.casefold() in s.ambiguous_names:
                        threshold = s.ambiguous_person_threshold
                if category is Category.PHONE_NUMBER and not self._plausible_phone(value):
                    continue        # e.g. "0.395 ETH" tagged as a phone number
                if r.score >= threshold:
                    normalized = (value.casefold() if category is Category.PERSON_NAME
                                  else self._normalize_model_value(category, value))
                    if normalized:
                        add(r.start, r.end, category, normalized)
            # Generic numbers run last. Span resolution prevents digits inside a
            # higher-priority phone/address/hash/email/name from being replaced twice.
            for m in NUMBER_RE.finditer(text):
                start, end = m.start('n'), m.end('n')
                if NUMBER_PREFIX_RE.search(text[max(0, start - 12):start]):
                    continue
                normalized = self._number(m.group('n'))
                if normalized is not None:
                    add(start, end, Category.NUMBER, normalized)
            return resolve_spans(spans, text, s.max_entity_matches), raw
        except GuardrailError:
            raise
        except Exception:
            raise GuardrailError('ENTITY_DETECTION_FAILED') from None

    def _merge_adjacent_persons(self, raw: list[NerSpan], text: str) -> list[NerSpan]:
        """Join first_name/last_name style fragments separated only by spaces.

        Not applied to the spaCy baseline so its behaviour stays unchanged.
        """
        if self.backend.name == 'spacy':
            return raw
        # Score of the joined name: length-weighted mean of its fragments. (The minimum
        # let one weak surname drop a whole, confidently detected full name.)
        persons = sorted((r for r in raw if self.backend.label_map.get(r.label) is Category.PERSON_NAME),
                         key=lambda r: r.start)
        merged: list[NerSpan] = []
        for r in persons:
            if merged and r.start >= merged[-1].end and not text[merged[-1].end:r.start].strip(' '):
                prev = merged[-1]
                a, b = prev.end - prev.start, r.end - r.start
                merged[-1] = NerSpan(prev.start, r.end, prev.label, (prev.score * a + r.score * b) / (a + b))
            else:
                merged.append(r)
        return merged + [r for r in raw if self.backend.label_map.get(r.label) is not Category.PERSON_NAME]

    def _clean_person_spans(self, spans: list[NerSpan], text: str) -> list[NerSpan]:
        """Split PERSON spans into words and keep only the name words.

        Models often tag a name together with its neighbours: "Fitan Brar-Arbitrum",
        "ETH bhej do", or "Dylan Mason<page break>Uniswap". Crypto terms (the allowlist)
        and Hinglish filler words are dropped, and a name never continues across a line
        or page break. Remaining adjacent words form one name with the span's score.
        """
        out: list[NerSpan] = []
        for r in spans:
            if self.backend.label_map.get(r.label) is not Category.PERSON_NAME:
                out.append(r)
                continue
            pieces: list[list[int]] = []
            joinable = False
            for m in _PERSON_TOKEN.finditer(text, r.start, r.end):
                token = m.group()
                a = m.start() + (len(token) - len(token.lstrip(_TOKEN_EDGE)))
                b = m.end() - (len(token) - len(token.rstrip(_TOKEN_EDGE)))
                word = text[a:b]
                if not word or is_non_person(word) or word.casefold() in HINGLISH_FILLERS:
                    joinable = False
                    continue
                gap = text[pieces[-1][1]:a] if pieces else ''
                if joinable and not re.search(r'[\n\r\f\v]', gap):
                    pieces[-1][1] = b
                else:
                    pieces.append([a, b])
                joinable = True
            out.extend(NerSpan(a, b, r.label, r.score) for a, b in pieces
                       if not is_non_person(text[a:b]))
        return out

    @staticmethod
    def _plausible_phone(value: str) -> bool:
        return not re.search(r'[A-Za-z]', value) and sum(ch.isdigit() for ch in value) >= 7

    @staticmethod
    def _phone_signal(text: str, start: int, end: int) -> bool:
        if text[start:start + 1] == '+' or text[start:start + 2] == '00':
            return True
        window = text[max(0, start - 30):start] + ' ' + text[end:end + 20]
        return bool(PHONE_CONTEXT.search(window))

    def _normalize_model_value(self, category: Category, value: str) -> str:
        if category is Category.EMAIL_ID:
            return value.strip().lower()
        if category is Category.PHONE_NUMBER:
            digits = ''.join(ch for ch in value if ch.isdigit() or ch == '+')
            return digits
        return value.strip()

    @staticmethod
    def _amount(text: str, start: int, end: int) -> bool:
        prefix, suffix = text[max(0, start-12):start], text[end:end+14]
        return bool(re.search(r'(?:[$₹€£]|\b(?:INR|USD|EUR|ETH|USDC|USDT|BTC|wei|gwei))\s*$', prefix, re.I)
                    or re.match(r'\s*(?:%|ETH\b|wei\b|gwei\b|USDC\b|USDT\b|BTC\b|INR\b|USD\b|EUR\b)', suffix, re.I))

    @staticmethod
    def _number(value: str) -> str | None:
        try:
            number = Decimal(value.replace(',', ''))
        except InvalidOperation:
            return None
        if not number.is_finite():
            return None
        if number == 0:
            return '0'
        normalized = format(number, 'f')
        if '.' in normalized:
            normalized = normalized.rstrip('0').rstrip('.')
        return normalized.removeprefix('+')
