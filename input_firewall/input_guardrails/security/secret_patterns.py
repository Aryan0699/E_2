"""Secret rule catalog (data-driven). Each entry is (reason_code, compiled_pattern).

Stage 2 loops over SECRET_RULES; adding a credential format is one line here.
"""
import re

RECOVERY = re.compile(
    r'(?i)\b(?:seed\s+phrase|seed\s+words?|recovery\s+phrase|recovery\s+words?|secret\s+phrase|secret\s+words?|'
    r'backup\s+words?|backup\s+phrase|wallet\s+words?|wallet\s+backup|mnemonic|BIP[\s-]?39|SRP|'
    r'(?:12|24|twelve|twenty[\s-]?four)[\s-]+words?(?:\s+phrase)?)\b')
HEX_KEY = re.compile(r'(?<![\w])(?:0[xX])?[a-fA-F0-9]{64}(?![\w])')
PRIVATE_CONTEXT = re.compile(r'(?i)\b(?:private|secret|priv|key|seed|mnemonic|password)\b')
TX_CONTEXT = re.compile(r'(?i)\b(?:tx|txn|transaction|hash|receipt)\b')

# Any text that looks like one of this firewall's own placeholder names (with or without <>, any case,
# with or without an index). Real placeholders are only ever created later, in Stage 3.
PLACEHOLDER_SPOOF = re.compile(
    r'(?i)placeholder_?(?:eth_?name|contact_?name|person_?name|name|phone_?number|email_?id|public_?address|'
    r'unclassified_?value|transaction_?hash|number)(?![a-z])')

# Words that follow "is" in ordinary sentences ("my password is missing") and are never a secret value.
_NOT_A_SECRET = (r'(?:missing|incorrect|wrong|forgotten|forgot|lost|expired|invalid|required|empty|weak|strong|not|too|'
                 r'set|reset|changed|correct|blank|none|hidden|saved|stored|locked|disabled|enabled|ok|okay|fine|taken|'
                 r'used|short|long|a|an|the|my|your|unknown|unavailable|visible|shown|still|never|always|already|now|'
                 r'currently|being|really|very|so|case-sensitive)')
_TOKEN = r'[A-Za-z0-9_-]'
_B58 = r'[1-9A-HJ-NP-Za-km-z]'

SECRET_RULES: list[tuple[str, re.Pattern]] = [
    # ---- vendor API keys / tokens
    ('API_CREDENTIAL', re.compile(
        r'(?<![\w-])(?:'
        r'sk-' + _TOKEN + r'{16,}'                                   # OpenAI / Anthropic style
        r'|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}'                  # Stripe secret / restricted
        r'|gh[pousr]_[A-Za-z0-9]{36}'                                 # GitHub tokens
        r'|github_pat_[A-Za-z0-9_]{22,}'                              # GitHub fine-grained
        r'|(?:AKIA|ASIA)[A-Z0-9]{16}'                                 # AWS access key id
        r'|AIza[0-9A-Za-z_-]{35}'                                     # Google API key
        r'|xox[abprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}'       # Slack
        r'|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}'                # SendGrid
        r'|hf_[A-Za-z0-9]{30,}'                                       # Hugging Face
        r'|npm_[A-Za-z0-9]{36}'                                       # npm
        r'|pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{40,}'                    # PyPI
        r'|SK[0-9a-fA-F]{32}'                                         # Twilio API key
        r'|key-[0-9a-f]{32}'                                          # Mailgun
        r'|AGE-SECRET-KEY-1[0-9A-Z]{58}'                              # age
        r'|[MNO][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}'  # Discord bot token
        r'|\d{8,10}:AA[A-Za-z0-9_-]{30,40}'                           # Telegram bot token
        r')(?![\w-])')),
    ('API_CREDENTIAL', re.compile(
        r'(?i)(?:hooks\.slack\.com/services/T[A-Z0-9]+/B[A-Z0-9]+/[A-Za-z0-9]+|'
        r'discord(?:app)?\.com/api/webhooks/\d+/[\w-]+)')),
    ('JWT_CREDENTIAL', re.compile(
        r'(?<![\w-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![\w-])'
        r'|(?<![\w-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}(?![\w-])')),
    # ---- auth headers / cookies
    ('AUTH_HEADER', re.compile(
        r'(?i)\b(?:authorization|auth)\s*[:=]\s*(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{12,}'
        r'|\bbearer\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{20,}'
        r'|\b(?:set-)?cookie\s*:[^\n]{0,60}\b(?:session|sess|token|auth|sid|jwt)[\w-]*=[^;\s]{16,}')),
    # ---- RPC provider URLs that embed a project key
    ('RPC_URL_KEY', re.compile(
        r'(?i)https?://[^\s/]*(?:infura\.io|alchemy\.com|alchemyapi\.io|quiknode\.pro|quicknode\.com|ankr\.com|'
        r'chainstack\.com|getblock\.io|blastapi\.io|nodereal\.io|drpc\.org)/[^\s]*[A-Za-z0-9]{24,}')),
    # ---- connection strings with an embedded password
    ('CONNECTION_STRING', re.compile(
        r'(?i)\b[a-z][a-z0-9+.-]{1,20}://[^\s:/@]+:[^\s@/]{3,}@[^\s]+'
        r'|;\s*(?:Password|Pwd)=[^;\s]{4,}|\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/=]{20,}')),
    # ---- 2FA / OTP / backup codes
    ('TWO_FACTOR_CODE', re.compile(
        r'(?i)otpauth://[^\s]+'
        r'|\b(?:backup|recovery|reset)\s+codes?\b[^\n]{0,40}?(?:is\b|are\b|[:=])\s*[A-Za-z0-9][A-Za-z0-9 -]{4,}'
        r'|\b(?:2fa|two[\s-]?factor|authenticator|verification|security|one[\s-]?time)\s+(?:code|password|pin)s?\s*'
        r'(?:is\b\s*(?!' + _NOT_A_SECRET + r'\b)|[:=]\s*)[A-Za-z0-9-]{4,}'
        r'|\botp\s*(?:is\b\s*(?!' + _NOT_A_SECRET + r'\b)|[:=]\s*)[A-Za-z0-9-]{4,}'
        r'|\b(?:backup|recovery)\s+codes?\b[\s\S]{0,60}?\b[A-Za-z0-9]{4,6}[- ][A-Za-z0-9]{4,6}\b[\s\S]{0,12}\b[A-Za-z0-9]{4,6}[- ][A-Za-z0-9]{4,6}\b')),
    # ---- key assignments (api_key=..., secret: ..., token=...). Value must look secret-like.
    ('ASSIGNED_SECRET', re.compile(
        r'(?i)\b(?:pwd|passwd|client[_-]?secret|api[_-]?key|apikey|api[_-]?secret|access[_-]?key|secret[_-]?key|'
        r'auth[_-]?token|access[_-]?token|refresh[_-]?token|private[_-]?key|secret|token)\s*[:=]\s*'
        r'["\']?(?=[^\s"\',;]*[\d_/+=-])[^\s"\',;]{6,}')),
    # ---- private-key containers
    ('PRIVATE_KEY_BLOCK', re.compile(
        r'-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----'
        r'|(?<![\w])[xyzt]prv' + _B58 + r'{100,112}(?![\w])|(?<![\w])[YZ]prv' + _B58 + r'{100,112}(?![\w])'
        r'|(?<![\w])\[\s*(?:\d{1,3}\s*,\s*){31}\d{1,3}\s*\](?![\w])'          # 32-byte JSON array
        r'|(?<![\w])\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\](?![\w])')),        # 64-byte (Solana keypair)
    # ---- passwords, PINs, device codes, card security codes ("is <ordinary word>" is not a password)
    ('PASSWORD_ASSIGNMENT', re.compile(
        r'(?i)\b(?:password|passphrase|passcode|pin(?:\s+(?:code|number))?|unlock\s+code|security\s+code|cvv|cvc)'
        r'\s*(?:is\b\s*(?!' + _NOT_A_SECRET + r'\b)|[:=]\s*)[^\s,;]+')),
]
