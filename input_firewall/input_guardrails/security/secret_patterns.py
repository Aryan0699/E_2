import re

RECOVERY = re.compile(r'(?i)\b(?:seed\s+phrase|recovery\s+phrase|mnemonic|wallet\s+backup|BIP39|(?:12|24)[ -]word\s+phrase)\b')
HEX_KEY = re.compile(r'(?<![\w])(?:0[xX])?[a-fA-F0-9]{64}(?![\w])')
PRIVATE_CONTEXT = re.compile(r'(?i)\b(?:private|secret|priv|key|seed|mnemonic|password)\b')
TX_CONTEXT = re.compile(r'(?i)\b(?:tx|txn|transaction|hash|receipt)\b')
PATTERNS = {
    'API_CREDENTIAL': re.compile(r'(?<!\w)(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{36}|AKIA[A-Z0-9]{16})(?!\w)'),
    'JWT_CREDENTIAL': re.compile(r'(?<![\w-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![\w-])'),
    'PASSWORD_ASSIGNMENT': re.compile(r'(?i)\b(?:password|passphrase|pin)\s*(?:is\b|[:=])\s*[^\s,;]{1,}'),
}
