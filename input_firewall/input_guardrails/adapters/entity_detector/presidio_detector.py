"""Deterministic, validated Web3/PII recognizers plus a pluggable NER backend."""
from decimal import Decimal, InvalidOperation
import re
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category
from input_guardrails.core.exceptions import DependencyUnavailable, GuardrailError, LimitExceeded
from input_guardrails.core.interfaces import EntitySpan
from input_guardrails.security.span_utils import resolve_spans
from input_guardrails.security.non_person_terms import is_non_person, NUMBER_PREFIX_RE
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
            spans.append(EntitySpan(start, end, category, value))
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
                if self._phone.is_valid_number(match.number) and not self._amount(text, match.start, match.end):
                    add(match.start, match.end, Category.PHONE_NUMBER,
                        self._phone.format_number(match.number, self._phone.PhoneNumberFormat.E164))
            for alias, canonical in s.contact_aliases.get(user_id, {}).items():
                if not alias.strip() or not canonical.strip():
                    raise GuardrailError('INVALID_CONTACT_ALIAS')
                for m in re.finditer(r'(?<!\w)' + re.escape(alias) + r'(?!\w)', text, re.I):
                    add(m.start(), m.end(), Category.PERSON_NAME, canonical.casefold())
            raw = self.backend.predict(text)
            for r in self._clean_person_spans(self._merge_adjacent_persons(raw, text), text):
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
            number_pattern = re.compile(
                r'(?<![\w.])[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\w.])'
            )
            for m in number_pattern.finditer(text):
                if NUMBER_PREFIX_RE.search(text[max(0, m.start() - 12):m.start()]):
                    continue
                normalized = self._number(m.group())
                if normalized is not None:
                    add(m.start(), m.end(), Category.NUMBER, normalized)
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
