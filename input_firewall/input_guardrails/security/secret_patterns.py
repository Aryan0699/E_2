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
    'JWT_CREDENTIAL': re.compile(r'(?<![\w-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![\w-])'),
}
# "password: x", "my pass is x", "mera password hai x", "metamask passcode x".
PASSWORD = re.compile(
    r'(?i)\b(?P<kw>password|passphrase|passcode|passwd|pwd|pass|pin)\b'
    r'(?P<sep>\s*(?:[:=]|\bis\b|\bhai\b|\bwas\b)\s*|\s+)(?P<value>[^\s,;]+)')
# A labelled, high-entropy token: "api key: 6T9Z...", "use this key for the bot: Kbj6...".
CREDENTIAL_LABEL = re.compile(
    r'(?i)\b(?:api[\s_-]?key|key|secret|token|access[\s_-]?key|credential|auth)\b[^\n]{0,30}?[:=]\s*'
    r'(?P<value>[A-Za-z0-9/+_=-]{20,})(?![\w/+=-])')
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
