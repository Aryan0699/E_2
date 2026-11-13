"""Presidio PERSON analysis plus deterministic, validated Web3/PII recognizers."""
import re
from input_guardrails.config.settings import Settings
from input_guardrails.core.enums import Category
from input_guardrails.core.exceptions import DependencyUnavailable, GuardrailError, LimitExceeded
from input_guardrails.core.interfaces import EntitySpan
from input_guardrails.security.entity_validators import aadhaar, pan, payment_card, digits
from input_guardrails.security.span_utils import resolve_spans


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
            spans.append(EntitySpan(start, end, category, value))
            if len(spans) > s.max_entity_matches:
                raise LimitExceeded('ENTITY_MATCH_LIMIT')
        try:
            # Suffix allowlist avoids interpreting every DNS name as ENS.
            suffix = '|'.join(re.escape(x) for x in s.ens_suffixes)
            for m in re.finditer(r'(?<![\w@.-])[^\s<>/@:;,!?()\[\]"\x27]+\.(?:' + suffix + r')(?![\w.-])', text, re.I):
                try:
                    name = self._ens(m.group())
                except self._ens_error:
                    continue
                if all(name.split('.')):
                    add(m.start(), m.end(), Category.ENS, name)
            for m in re.finditer(r'(?<!\w)0x[0-9a-fA-F]{40}(?!\w)', text):
                raw = m.group()
                body = raw[2:]
                if body.islower() or body.isupper() or not any(c.isalpha() for c in body) or self._checksum(raw):
                    add(m.start(), m.end(), Category.ADDRESS, raw.lower())
            for m in re.finditer(r'(?<!\w)(?:0x)?[0-9a-fA-F]{64}(?!\w)', text):
                add(m.start(), m.end(), Category.TXHASH, m.group().removeprefix('0x').lower())
            for m in re.finditer(r'(?<![\w@.+-])[\w.!#$%&\x27*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+(?![\w@.-])', text):
                try:
                    email = self._email(m.group(), check_deliverability=False).normalized
                except self._email_error:
                    continue
                # Local part case is retained; domain is normalized by validator.
                add(m.start(), m.end(), Category.EMAIL, email)
            for match in self._phone.PhoneNumberMatcher(text, s.phone_region):
                if self._phone.is_valid_number(match.number) and not self._amount(text, match.start, match.end):
                    add(match.start, match.end, Category.PHONE, self._phone.format_number(match.number, self._phone.PhoneNumberFormat.E164))
            for m in re.finditer(r'(?<![\w.+-])[0-9](?:[ -]?[0-9]){11,18}(?![\w.-])', text):
                if self._amount(text, m.start(), m.end()):
                    continue
                value = digits(m.group())
                if 'aadhaar' in s.identity_formats and aadhaar(value):
                    add(m.start(), m.end(), Category.IDENTITY, 'AADHAAR:' + value)
                elif payment_card(value):
                    add(m.start(), m.end(), Category.CARD, value)
            if 'pan' in s.identity_formats:
                for m in re.finditer(r'(?<!\w)[A-Z]{5}[0-9]{4}[A-Z](?!\w)', text):
                    if pan(m.group()):
                        add(m.start(), m.end(), Category.IDENTITY, 'PAN:' + m.group())
            for alias, canonical in s.contact_aliases.get(user_id, {}).items():
                if not alias.strip() or not canonical.strip():
                    raise GuardrailError('INVALID_CONTACT_ALIAS')
                for m in re.finditer(r'(?<!\w)' + re.escape(alias) + r'(?!\w)', text, re.I):
                    add(m.start(), m.end(), Category.PERSON, canonical.casefold())
            for result in self._analyzer.analyze(text=text, language=s.language, entities=['PERSON'], score_threshold=s.person_threshold):
                name = text[result.start:result.end]
                threshold = s.ambiguous_person_threshold if name.casefold() in s.ambiguous_names else s.person_threshold
                if result.score >= threshold:
                    add(result.start, result.end, Category.PERSON, name.casefold())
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
