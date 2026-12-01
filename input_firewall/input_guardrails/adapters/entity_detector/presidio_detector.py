"""Presidio PERSON analysis plus deterministic, validated Web3/PII recognizers."""
from decimal import Decimal, InvalidOperation
import re
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category
from input_guardrails.core.exceptions import DependencyUnavailable, GuardrailError, LimitExceeded
from input_guardrails.core.interfaces import EntitySpan
from input_guardrails.security.span_utils import resolve_spans
from input_guardrails.security.non_person_terms import is_non_person, NUMBER_PREFIX_RE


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
            for m in re.finditer(r'(?<![\w@.+-])[\w.!#$%&\x27*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+(?![\w@.-])', text):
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
            for result in self._analyzer.analyze(text=text, language=s.language, entities=['PERSON'], score_threshold=s.person_threshold):
                name = text[result.start:result.end]
                if is_non_person(name):
                    continue
                threshold = s.ambiguous_person_threshold if name.casefold() in s.ambiguous_names else s.person_threshold
                if result.score >= threshold:
                    add(result.start, result.end, Category.PERSON_NAME, name.casefold())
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
            return resolve_spans(spans, text, s.max_entity_matches)
        except GuardrailError:
            raise
        except Exception:
            raise GuardrailError('ENTITY_DETECTION_FAILED') from None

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
