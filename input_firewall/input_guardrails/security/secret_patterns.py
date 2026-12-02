import re

RECOVERY = re.compile(
    r'(?i)\b(?:seed\s+phrase|recovery\s+phrase|mnemonic|wallet\s+backup|BIP39'
    r'|(?:12|24)[ -]word\s+phrase'
    r'|(?:seed|secret|backup|recovery)\s+words?'
    r'|(?:secret|backup)\s+phrase)\b')
HEX_KEY = re.compile(r'(?<![\w])(?:0[xX])?[a-fA-F0-9]{64}(?![\w])')
PRIVATE_CONTEXT = re.compile(r'(?i)\b(?:private|secret|priv|key|seed|mnemonic|password|pk)\b')
# Words that mark a 32-byte hex value as public on-chain data rather than a key.
# Matched after camelCase splitting, so JSON fields such as "transactionHash",
# "blockHash" or "topics" count.
TX_CONTEXT = re.compile(
    r'(?i)\b(?:tx|txn|txid|txhash|transaction|hash|receipt|block|merkle|root|proof|leaf|slot'
    r'|storage|topic\d?|topics|event|log|logs|role|bytes32|keccak\d*|sha3|sha256|digest'
    r'|selector|commitment|calldata|data|input|value|blob|tx_hash)\b')
PATTERNS = {
    'API_CREDENTIAL': re.compile(
        r'(?<![\w-])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50,}'
        r'|AKIA[A-Z0-9]{16}|xox[abposr]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{20}'
        r'|AIza[0-9A-Za-z_-]{35})(?![\w-])'),
    'EXTENDED_PRIVATE_KEY': re.compile(r'(?<![\w])[xyzuvt]prv[1-9A-HJ-NP-Za-km-z]{100,112}(?![\w])'),
    'JWT_CREDENTIAL': re.compile(r'(?<![\w-])eyJ[A-Za-z0-9_-]+\.(?:eyJ[A-Za-z0-9_-]+\.?|[A-Za-z0-9_-]+\.)[A-Za-z0-9_-]*(?![\w-])'),
}
# "password: x", "my pass is x", "mera password hai x", "metamask passcode x".
PASSWORD = re.compile(
    r'(?i)\b(?P<kw>password|passphrase|passcode|passwd|pwd|pass|pin|unlock\s+code|security\s+code|cvv|cvc)\b'
    r'(?P<sep>\s*(?:[:=]|\bis\b|\bhai\b|\bwas\b)\s*|\s+)(?P<value>[^\s,;]+)')
# Ordinary status words following a credential label are not credential values.
NOT_SECRET_VALUE = frozenset({
    'missing', 'incorrect', 'wrong', 'forgotten', 'forgot', 'lost', 'expired', 'invalid',
    'required', 'empty', 'weak', 'strong', 'not', 'set', 'reset', 'changed', 'correct',
    'blank', 'none', 'hidden', 'saved', 'stored', 'locked', 'disabled', 'enabled',
    'unknown', 'unavailable', 'visible', 'shown', 'short', 'long',
})
# A labelled, high-entropy token: "api key: 6T9Z...", "use this key for the bot: Kbj6...".
CREDENTIAL_LABEL = re.compile(
    r'(?i)\b(?:api[\s_-]?key|key|secret|token|access[\s_-]?key|credential|auth)\b[^\n]{0,30}?[:=]\s*'
    r'(?P<value>[A-Za-z0-9/+_=-]{20,})(?![\w/+=-])')

# These checks extend the existing API-key, JWT and password recognizers.
PLACEHOLDER_SPOOF = re.compile(
    r'(?i)placeholder_?(?:eth_?name|contact_?name|person_?name|name|phone_?number|email_?id|'
    r'public_?address|unclassified_?value|transaction_?hash|number)(?![a-z])')
ADDITIONAL_PATTERNS = (
    ('API_CREDENTIAL', re.compile(
        r'(?<![\w-])(?:sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_(?:live|test)_[A-Za-z0-9]{16,}'
        r'|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{36}|pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{40,}'
        r'|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|SK[0-9a-fA-F]{32}'
        r'|ASIA[A-Z0-9]{16}|xapp-[A-Za-z0-9-]{10,}|\d{8,10}:AA[A-Za-z0-9_-]{30,40})(?![\w-])'
        r'|https?://hooks\.slack\.com/(?:services|workflows|triggers)/[A-Za-z0-9/_-]{20,}'
        r'|https?://(?:\w+\.)?discord(?:app)?\.com/api/webhooks/\d+/[A-Za-z0-9_-]{20,}')),
    ('AUTH_HEADER', re.compile(
        r'(?i)\b(?:authorization|auth)\s*[:=]\s*(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{12,}'
        r'|\bbearer\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{20,}'
        r'|\b(?:set-)?cookie\s*:[^\n]{0,60}\b(?:session|sess|token|auth|sid|jwt)[\w-]*=[^;\s]{16,}')),
    ('RPC_URL_KEY', re.compile(
        r'(?i)https?://[^\s/]*(?:infura\.io|alchemy\.com|alchemyapi\.io|quiknode\.pro|quicknode\.com|'
        r'ankr\.com|chainstack\.com|getblock\.io|blastapi\.io|nodereal\.io|drpc\.org)/[^\s]*[A-Za-z0-9]{24,}')),
    ('CONNECTION_STRING', re.compile(
        r'(?i)\b[a-z][a-z0-9+.-]{1,20}://[^\s:/@]+:[^\s@/]{3,}@[^\s]+'
        r'|;\s*(?:Password|Pwd)=[^;\s]{4,}|\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/=]{20,}')),
    ('TWO_FACTOR_CODE', re.compile(
        r'(?i)otpauth://[^\s]+'
        r'|\b(?:2fa|two[\s-]?factor|authenticator|verification|security|one[\s-]?time)\s+'
        r'(?:code|password|pin)s?\s*(?:is\b\s*|[:=]\s*)(?=[A-Za-z-]*\d)[A-Za-z0-9-]{4,}'
        r'|\botp\s*(?:is\b\s*|[:=]\s*)(?=[A-Za-z-]*\d)[A-Za-z0-9-]{4,}'
        r'|\b(?:backup|recovery)\s+codes?\b[^\n]{0,40}?(?:is\b|are\b|[:=])\s*(?=[A-Za-z -]*\d)[A-Za-z0-9][A-Za-z0-9 -]{4,}')),
    ('ASSIGNED_SECRET', re.compile(
        r'(?i)\b(?:pwd|passwd|client[_-]?secret|api[_-]?key|apikey|api[_-]?secret|access[_-]?key|'
        r'secret[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|private[_-]?key|secret|token)'
        r'\s*[:=]\s*["\']?(?=[^\s"\',;]*[\d_/+=-])[^\s"\',;]{6,}')),
    ('PRIVATE_KEY_BLOCK', re.compile(
        r'-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----'
        r'|(?<!\w)[YZ]prv[1-9A-HJ-NP-Za-km-z]{100,112}(?!\w)'
        r'|(?<!\w)\[\s*(?:\d{1,3}\s*,\s*){31}\d{1,3}\s*\]'
        r'|(?<!\w)\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]')),
)
# Cyrillic and Greek letters that look like Latin ones. One-to-one, so offsets hold.
CONFUSABLES = str.maketrans({
    'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j',
    'ѕ': 's', 'ԁ': 'd', 'ԛ': 'q', 'ԝ': 'w', 'һ': 'h', 'ӏ': 'l', 'к': 'k', 'м': 'm', 'н': 'h',
    'т': 't', 'в': 'b', 'ɡ': 'g',
    'А': 'A', 'Е': 'E', 'О': 'O', 'Р': 'P', 'С': 'C', 'У': 'Y', 'Х': 'X', 'І': 'I', 'Ј': 'J',
    'Ѕ': 'S', 'К': 'K', 'М': 'M', 'Н': 'H', 'Т': 'T', 'В': 'B',
    'α': 'a', 'ε': 'e', 'ο': 'o', 'ρ': 'p', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'τ': 't', 'υ': 'u',
    'χ': 'x', 'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M',
    'Ν': 'N', 'Ο': 'O', 'Ρ': 'P', 'Τ': 'T', 'Υ': 'Y', 'Χ': 'X',
})


def camel_split(text: str) -> str:
    """'transactionHash' -> 'transaction Hash' so word-boundary context rules see both words."""
    return re.sub(r'([a-z])([A-Z])', r'\1 \2', text)


def strong_secret(value: str) -> bool:
    """A value that looks like a password or key rather than an ordinary word."""
    classes = sum((any(c.islower() for c in value), any(c.isupper() for c in value),
                   any(c.isdigit() for c in value), any(not c.isalnum() for c in value)))
    return len(value) >= 6 and classes >= 3
