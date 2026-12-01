"""Presidio PERSON analysis plus deterministic, validated Web3/PII recognizers."""
import csv
from decimal import Decimal, InvalidOperation
import re
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category
from input_guardrails.core.exceptions import DependencyUnavailable, GuardrailError, LimitExceeded
from input_guardrails.core.interfaces import EntitySpan
from input_guardrails.security.span_utils import resolve_spans
from input_guardrails.security.non_person_terms import is_non_person, NUMBER_PREFIX_RE
from input_guardrails.security.indian_names import NAME_WORD_RE, indian_first_names
from input_guardrails.security.crypto_checks import b58decode, b58check, is_btc_legacy_address, iban_ok, luhn

# Verbs/commands that spaCy sometimes glues to a following word and calls a PERSON ("Send OTP", "Convert 1").
COMMAND_VERBS = frozenset((
    'send', 'convert', 'swap', 'pay', 'transfer', 'bridge', 'approve', 'stake', 'unstake', 'show', 'cancel',
    'check', 'buy', 'sell', 'deposit', 'withdraw', 'mint', 'burn', 'claim', 'wrap', 'unwrap', 'list', 'view',
    'get', 'set', 'add', 'remove', 'call', 'explain', 'tell', 'ask', 'open', 'close', 'create', 'delete',
    'enable', 'disable', 'revoke', 'sign', 'bridge', 'lend', 'borrow', 'repay', 'redeem', 'tip', 'donate'))
AMBIGUOUS_NAME_CONTEXT = re.compile(
    r'(?i)\b(?:to|from|pay|paying|ask|tell|for|with|call|contact|ping|meet|and|cc|thank|thanks)\s+$')
PHONE_CONTEXT = re.compile(r'(?i)\b(?:call|phone|mobile|cell|tel|telephone|whatsapp|sms|text|dial|otp|contact|reach|ph|number)\b')
# Number: stops before a trailing sentence period, accepts ".5", "1e18", glued units (5ETH, 10k) but not
# identifiers (ERC20, L2, V3), dotted versions/IPs (1.2.3, 192.168.1.1) or hex literals (0x1f).
NUMBER_RE = re.compile(
    r'(?<![A-Za-z0-9_%])(?<!\d\.)'
    r'(?P<n>[-+]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?)'
    r'(?:(?=[A-Za-z]{1,6}(?![A-Za-z0-9_]))(?!(?:st|nd|rd|th)(?![A-Za-z0-9_]))|(?![A-Za-z0-9_])(?!\.\d))')
_IPV4 = re.compile(r'(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\w.])')
_IPV6 = re.compile(r'(?<![\w:])(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}(?![\w:])|(?<![\w:])(?:[0-9A-Fa-f]{1,4}:){1,6}:[0-9A-Fa-f]{1,4}(?![\w:])')
_MAC = re.compile(r'(?<![\w:-])(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}(?![\w:-])')
_CARD = re.compile(r'(?<![\w-])(?:\d[ -]?){12,18}\d(?![\w-])')
_IBAN = re.compile(r'(?<![\w])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?(?![\w])')
_SSN = re.compile(r'(?<![\w-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\w-])')
_PAN = re.compile(r'(?<![\w])[A-Z]{3}[ABCFGHLJPT][A-Z]\d{4}[A-Z](?![\w])')
_AADHAAR = re.compile(r'(?<![\w-])[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}(?![\w-])')
_AADHAAR_CONTEXT = re.compile(r'(?i)\b(?:aadhaar|aadhar|uidai)\b')
_BTC = re.compile(r'(?<![\w])(?:[13][1-9A-HJ-NP-Za-km-z]{25,34}|bc1[02-9ac-hj-np-z]{11,71})(?![\w])')
_SOL = re.compile(r'(?<![\w])[1-9A-HJ-NP-Za-km-z]{43,44}(?![\w])')
_XPUB = re.compile(r'(?<![\w])[xyz]pub[1-9A-HJ-NP-Za-km-z]{100,112}(?![\w])')
_LONG_HEX = re.compile(r'(?<![\w])(?:0[xX])?[0-9a-fA-F]{72,}(?![\w])')
_BLOB = re.compile(r'[A-Za-z0-9+/_=-]{24,}')


class PresidioDetector:
    def __init__(self, settings: Settings):
        self.settings = settings
        try:
            import spacy
            from presidio_analyzer import AnalyzerEngine, RecognizerRegistry
            from presidio_analyzer.nlp_engine import SpacyNlpEngine
            from presidio_analyzer.predefined_recognizers import SpacyRecognizer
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
        try:
            self._indian_names = indian_first_names()
        except (OSError, ValueError, KeyError, csv.Error):
            raise DependencyUnavailable('LOCAL_NAME_LIST_UNAVAILABLE') from None
        try:
            # Explicit local load prevents spaCy/Presidio auto-download behavior.
            model = spacy.load(settings.nlp_model)
            if 'ner' not in model.pipe_names:
                raise GuardrailError('PERSON_NER_UNAVAILABLE')
            engine = SpacyNlpEngine(models=[{'lang_code': settings.language, 'model_name': settings.nlp_model}])
            engine.nlp = {settings.language: model}
            registry = RecognizerRegistry(supported_languages=[settings.language])
            registry.add_recognizer(SpacyRecognizer(supported_entities=['PERSON'], supported_language=settings.language))
            self._analyzer = AnalyzerEngine(nlp_engine=engine, registry=registry, supported_languages=[settings.language], log_decision_process=False)
        except GuardrailError:
            raise
        except Exception:
            raise DependencyUnavailable('LOCAL_PERSON_MODEL_UNAVAILABLE') from None

    def detect(self, text: str, *, user_id: str) -> list[EntitySpan]:
        s = self.settings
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
                if raw[:2].lower() != '0x' and body.isdigit():
                    continue                      # a bare 40-digit decimal is a number, not an address
                candidate = '0x' + body
                if (body == body.lower() or body == body.upper()
                        or self._checksum(candidate)):
                    add(m.start(), m.end(), Category.PUBLIC_ADDRESS, candidate.lower())
                else:
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, raw)
            for m in re.finditer(r'(?<!\w)(?:0[xX])?[0-9a-fA-F]{64}(?!\w)', text):
                add(m.start(), m.end(), Category.TRANSACTION_HASH, m.group().lower().removeprefix('0x'))
            for m in re.finditer(r'(?<![\w@.+-])[\w.!#$%&\x27*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+(?![\w@.-])', text):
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
            for alias, canonical in s.contact_aliases.get(user_id, {}).items():
                if not alias.strip() or not canonical.strip():
                    raise GuardrailError('INVALID_CONTACT_ALIAS')
                for m in re.finditer(r'(?<!\w)' + re.escape(alias) + r'(?!\w)', text, re.I):
                    add(m.start(), m.end(), Category.PERSON_NAME, canonical.casefold())
            # Other personal data (reuses existing categories; nothing new crosses the protocol).
            for m in _LONG_HEX.finditer(text):
                raw = m.group()
                if raw[:2].lower() != '0x' and raw.isdigit():
                    continue
                add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, raw)       # calldata / signatures / blobs
            for m in _IPV4.finditer(text):
                add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group())
            for m in _IPV6.finditer(text):
                add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group().lower())
            for m in _MAC.finditer(text):
                add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group().lower())
            for m in _CARD.finditer(text):
                digits = re.sub(r'\D', '', m.group())
                if 13 <= len(digits) <= 19 and luhn(digits):
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, digits)
            for m in _IBAN.finditer(text):
                if iban_ok(m.group()):
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group().replace(' ', '').upper())
            for m in _SSN.finditer(text):
                add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group())
            for m in _PAN.finditer(text):
                add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group())
            for m in _AADHAAR.finditer(text):
                if _AADHAAR_CONTEXT.search(text[max(0, m.start() - 40):m.end() + 40]):
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, re.sub(r'\D', '', m.group()))
            for m in _BTC.finditer(text):
                if m.group().startswith('bc1') or is_btc_legacy_address(m.group()):
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group())
            for m in _SOL.finditer(text):
                token = m.group()
                raw = b58decode(token)
                if (raw is not None and len(raw) == 32 and re.search(r'[A-Z]', token) and re.search(r'[a-z]', token)
                        and re.search(r'\d', token)):
                    add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, token)
            for m in _XPUB.finditer(text):
                add(m.start(), m.end(), Category.UNCLASSIFIED_VALUE, m.group())
            # PERSON detection runs on a copy where every earlier regex entity and every encoded-looking blob
            # is blanked out (same offsets), so a person span can never cover an address, number or blob.
            ner_chars = list(text)
            for sp in spans:
                for i in range(sp.start, sp.end):
                    ner_chars[i] = ' '
            for m in _BLOB.finditer(text):
                for i in range(m.start(), m.end()):
                    ner_chars[i] = ' '
            ner_text = ''.join(ner_chars)
            for result in self._analyzer.analyze(text=ner_text, language=s.language, entities=['PERSON'], score_threshold=s.person_threshold):
                start, end = result.start, result.end
                name = ner_text[start:end]
                # Trim leading command verbs ("Send Aryan Jain" -> "Aryan Jain"); drop spans that are only a verb.
                parts = list(re.finditer(r'\S+', name))
                while parts and parts[0].group().strip(".,;:!?").casefold() in COMMAND_VERBS:
                    parts.pop(0)
                if not parts:
                    continue
                start, end = start + parts[0].start(), start + parts[-1].end()
                name = ner_text[start:end]
                if re.search(r'\d|[./@_]|--', name) or is_non_person(name):
                    continue
                tokens = name.split()
                if len(tokens) == 1 and name.isupper() and len(name) <= 5:
                    continue                      # acronyms such as OTP, ETH, DAO
                if name.casefold() in s.ambiguous_names:
                    # mark / grace / will are also ordinary words: mask only in a name-like position.
                    if not (name[:1].isupper() and AMBIGUOUS_NAME_CONTEXT.search(ner_text[max(0, start - 14):start])):
                        continue
                add(start, end, Category.PERSON_NAME, name.casefold())
            # Supplement NER with exact first-name matches. Scan the masked view
            # so identifiers and encoded blobs cannot become PERSON matches.
            person_offsets = {(span.start, span.end) for span in spans if span.category == Category.PERSON_NAME}
            for match in NAME_WORD_RE.finditer(ner_text):
                name = match.group()
                if ((match.start(), match.end()) not in person_offsets
                        and name.casefold() in self._indian_names and not is_non_person(name)):
                    add(match.start(), match.end(), Category.PERSON_NAME, name.casefold())
            # Generic numbers run last. Span resolution prevents digits inside a
            # higher-priority phone/address/hash/email/name from being replaced twice.
            for m in NUMBER_RE.finditer(text):
                n_start, n_end = m.start('n'), m.end('n')
                if NUMBER_PREFIX_RE.search(text[max(0, n_start - 12):n_start]):
                    continue
                normalized = self._number(m.group('n'))
                if normalized is not None:
                    add(n_start, n_end, Category.NUMBER, normalized)
            return resolve_spans(spans, text, s.max_entity_matches)
        except GuardrailError:
            raise
        except Exception:
            raise GuardrailError('ENTITY_DETECTION_FAILED') from None

    @staticmethod
    def _phone_signal(text: str, start: int, end: int) -> bool:
        """A bare digit string is only a phone number with a '+'/'00' prefix or a nearby phone word."""
        if text[start:start + 1] == '+' or text[start:start + 2] == '00':
            return True
        window = text[max(0, start - 30):start] + ' ' + text[end:end + 20]
        return bool(PHONE_CONTEXT.search(window))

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
