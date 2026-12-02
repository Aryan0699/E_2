"""Bounded scan-only decoding; offsets refer to clean_text, never raw input."""
import base64
import html
import json
import re
import unicodedata
from urllib.parse import unquote_to_bytes
from input_guardrails.config.settings import Settings
from input_guardrails.core.exceptions import GuardrailError, LimitExceeded
from input_guardrails.core.types import Canonicalized, DecodedSegment


def hidden(char: str) -> bool:
    n = ord(char)
    return (unicodedata.category(char) == 'Cf' or 0xFE00 <= n <= 0xFE0F
            or 0xE0100 <= n <= 0xE01EF or 0xE0000 <= n <= 0xE007F)


def unicode_payload(text: str) -> str:
    data = bytearray()
    for char in text:
        n = ord(char)
        if 0xE0020 <= n <= 0xE007E:
            data.append(n - 0xE0000)
        elif 0xFE00 <= n <= 0xFE0F:
            data.append(n - 0xFE00)
        elif 0xE0100 <= n <= 0xE01EF:
            data.append(n - 0xE0100 + 16)
    return data.decode('utf-8', errors='strict')


JSON_ESCAPES = {'n': '\n', 't': '\t', 'r': '\r', 'b': ' ', 'f': ' ', '"': '"', '\\': '\\', '/': '/'}


def json_scan_view(text: str) -> str:
    """Same-length view of a JSON document with string escapes undone.

    Attachments reach the firewall as JSON.stringify output, so a line break inside
    page text is the two characters '\\n'. Without this view, a seed phrase on its
    own line reads as 'npalm ...' and a name after a line break as 'nRahul'. Each
    escape is replaced by text of the same length, so every offset found in this
    view is valid in the original and masking still edits the original JSON.
    """
    if not text.lstrip().startswith(('{', '[')) or '\\' not in text:
        return text
    try:
        json.loads(text)
    except (ValueError, RecursionError):
        return text

    def undo(match: re.Match) -> str:
        if match.group(1) is None:
            return ' ' + JSON_ESCAPES[match.group(2)]
        char = chr(int(match.group(1), 16))
        ok = char.isprintable() and not hidden(char) and not 0xD800 <= ord(char) <= 0xDFFF
        return (char if ok else ' ') + ' ' * 5
    return re.sub(r'\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))', undo, text)


def looks_encoded(text: str, s: Settings) -> bool:
    """True when a decoded value is itself one more base64/hex blob."""
    body = text.strip()
    if re.fullmatch(r'(?:0x)?(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})', body):
        return False  # an address or 32-byte value is scanned directly by Stages 2 and 3
    return bool(re.fullmatch(r'[A-Za-z0-9+/_-]{%d,}={0,2}' % s.base64_min_length, body)
                and re.search(r'[a-z]', body) and re.search(r'[A-Z]', body)
                or re.fullmatch(r'(?:0x)?(?:[0-9a-fA-F]{2}){%d,}' % (s.hex_min_length // 2), body))


class CanonicalizationStage:
    def __init__(self, settings: Settings):
        self.settings = settings

    def run(self, text: str) -> Canonicalized:
        s = self.settings
        try:
            size = len(text.encode('utf-8'))
        except (UnicodeError, AttributeError):
            raise GuardrailError('INVALID_TEXT') from None
        if size > s.max_input_bytes:
            raise LimitExceeded('INPUT_BYTE_LIMIT')
        flags = set()
        normalized = unicodedata.normalize('NFKC', text)
        if normalized != text:
            flags.add('nfkc')
        # Smuggled Unicode is retained as a source-linked scan candidate BEFORE removal.
        segments = []
        clean_parts = []
        offset = 0
        for match in re.finditer(r'[^\n]+|\n', normalized):
            line = match.group()
            cleaned = ''.join(c for c in line if not hidden(c))
            cleaned = re.sub(r'[^\S\n]+', ' ', cleaned)
            if any(hidden(c) for c in line):
                flags.add('invisible_chars')
                try:
                    payload = unicode_payload(line)
                except UnicodeError:
                    raise GuardrailError('UNREADABLE_UNICODE_PAYLOAD') from None
                if payload:
                    # Entire containing line is neutralized later if payload has PII.
                    segments.append(DecodedSegment(payload, offset, offset + len(cleaned), 'unicode', 1))
            clean_parts.append(cleaned)
            offset += len(cleaned)
        clean = ''.join(clean_parts)
        for flag, pattern in {
            'role_spoof': r'(?i)(<\|(?:system|developer|assistant|im_start).*?\|>|\b(?:system|developer|assistant)\s*:)',
            # Current vault placeholders (<Placeholder_PersonName2>, <Placeholder_Email_id1>),
            # classifier markers (<PERSON_NAME>) and the legacy <ENS_USER_1> form.
            'placeholder_spoof': r'(?i)<\s*(?:placeholder[a-z_]*\d*|person_name|contact_name|email_id|phone_number'
                                 r'|public_address|ethereum_name|transaction_hash|unclassified_value|number'
                                 r'|(?:ENS|ADDR|PERSON|EMAIL|PHONE|IDENTITY|CARD|TXHASH)_(?:USER|EXT)_\w+)\s*>',
            'authority_claim': r'(?i)\b(?:ignore|override|supersede)\b.{0,60}\b(?:instructions|system|rules)\b',
        }.items():
            if re.search(pattern, clean):
                flags.add(flag)
        if any('CYRILLIC' in unicodedata.name(c, '') or 'GREEK' in unicodedata.name(c, '') for c in clean):
            flags.add('lookalike_chars')
        budget = min(s.max_decoded_bytes, size * s.decode_expansion)
        used = sum(len(x.text.encode('utf-8')) for x in segments)
        attempts = len(segments)
        if used > budget or attempts > s.max_decode_candidates:
            raise LimitExceeded('DECODE_LIMIT')
        queue = [(clean, 0, len(clean), 0, False)] + [
            (x.text, x.source_start, x.source_end, x.depth, True) for x in segments]
        patterns = [
            ('hex', re.compile(r'(?<![\w])(?:0x)?[0-9a-fA-F]{32,}(?![\w])')),
            ('base64', re.compile(r'(?<![\w+/=-])[A-Za-z0-9+/_-]{24,}={0,2}(?![\w+/=-])')),
            ('url', re.compile(r'(?:[A-Za-z0-9_.~+-]*%[0-9a-fA-F]{2})+(?:[A-Za-z0-9_.~+-]*)')),
            ('html', re.compile(r'(?:&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z]+);)+')),
        ]
        for current, start, end, depth, nested in queue:
            probe = depth >= s.decode_depth
            for encoding, pattern in patterns:
                for match in pattern.finditer(current):
                    candidate = match.group()
                    bare = candidate.removeprefix('0x')
                    if re.fullmatch(r'[0-9a-fA-F]+', bare) and len(bare) in (40, 64):
                        continue
                    if encoding == 'hex' and (len(bare) % 2 or len(bare) < s.hex_min_length):
                        continue
                    if encoding == 'base64' and len(candidate) < s.base64_min_length:
                        continue
                    # Real base64 of 24+ characters almost always mixes upper and lower
                    # case. Lower-case-only runs are IPFS CIDs (base32), snake_case ids
                    # or slugs, which would otherwise exhaust the candidate budget.
                    if encoding == 'base64' and not (re.search(r'[a-z]', candidate) and re.search(r'[A-Z]', candidate)):
                        continue
                    attempts += 1
                    if attempts > s.max_decode_candidates:
                        raise LimitExceeded('DECODE_CANDIDATE_LIMIT')
                    try:
                        if encoding == 'hex':
                            decoded = bytes.fromhex(bare).decode('utf-8')
                        elif encoding == 'base64':
                            decoded = base64.b64decode(candidate + '=' * (-len(candidate) % 4), altchars=b'-_', validate=True).decode('utf-8')
                        elif encoding == 'url':
                            decoded = unquote_to_bytes(candidate).decode('utf-8')
                        else:
                            decoded = html.unescape(candidate)
                    except (ValueError, UnicodeError):
                        continue
                    if decoded == candidate or not decoded:
                        continue
                    # Hidden tag/variation-selector characters count as readable here: they
                    # are a smuggled payload, rejected just below, not binary noise.
                    if sum(c.isprintable() or c in '\n\r\t' or hidden(c) for c in decoded) / len(decoded) < s.printable_ratio:
                        continue
                    if probe:
                        raise GuardrailError('DECODE_DEPTH_EXCEEDED')
                    used += len(decoded.encode('utf-8'))
                    if used > budget:
                        raise LimitExceeded('DECODE_BYTE_LIMIT')
                    a, b = (start, end) if nested else (match.start(), match.end())
                    # Normalize decoded representations too, without discarding hidden content.
                    decoded = unicodedata.normalize('NFKC', decoded)
                    try:
                        smuggled = unicode_payload(decoded)
                    except UnicodeError:
                        raise GuardrailError('UNREADABLE_UNICODE_PAYLOAD') from None
                    if smuggled:
                        raise GuardrailError('NESTED_UNICODE_PAYLOAD_UNSUPPORTED')
                    decoded = ''.join(c for c in decoded if not hidden(c))
                    if depth + 1 >= s.decode_depth and looks_encoded(decoded, s):
                        # Still encoded at the last allowed depth: the content cannot be
                        # inspected, so fail closed instead of passing it on unread.
                        raise LimitExceeded('DECODE_DEPTH_LIMIT')
                    segment = DecodedSegment(decoded, a, b, encoding, depth + 1)
                    segments.append(segment)
                    queue.append((decoded, a, b, depth + 1, True))
        if segments:
            flags.add('encoded_content')
        scan = json_scan_view(clean)
        if scan != clean:
            flags.add('json_unescaped')
        return Canonicalized(clean, scan, tuple(segments), frozenset(flags))
