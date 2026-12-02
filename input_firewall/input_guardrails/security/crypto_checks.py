"""Small, dependency-free validators (base58check, Luhn, IBAN mod-97) used to cut false positives."""
import hashlib

_B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
_IDX = {c: i for i, c in enumerate(_B58)}


def b58decode(text: str) -> bytes | None:
    n = 0
    for c in text:
        if c not in _IDX:
            return None
        n = n * 58 + _IDX[c]
    body = n.to_bytes((n.bit_length() + 7) // 8, 'big') if n else b''
    pad = len(text) - len(text.lstrip('1'))
    return b'\x00' * pad + body


def b58check(text: str) -> bytes | None:
    """Return the payload (without checksum) if the base58check checksum is valid."""
    raw = b58decode(text)
    if raw is None or len(raw) < 5:
        return None
    payload, check = raw[:-4], raw[-4:]
    if hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4] != check:
        return None
    return payload


def is_wif(text: str) -> bool:
    payload = b58check(text)
    return payload is not None and payload[0] == 0x80 and len(payload) in (33, 34)


def is_btc_legacy_address(text: str) -> bool:
    payload = b58check(text)
    return payload is not None and len(payload) == 21 and payload[0] in (0x00, 0x05)


def luhn(digits: str) -> bool:
    total, flip = 0, False
    for ch in reversed(digits):
        d = int(ch)
        if flip:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        flip = not flip
    return total % 10 == 0


def iban_ok(text: str) -> bool:
    s = text.replace(' ', '').upper()
    if not (15 <= len(s) <= 34) or not s[:2].isalpha() or not s[2:4].isdigit() or not s.isalnum():
        return False
    rearranged = s[4:] + s[:4]
    number = ''.join(str(int(c, 36)) for c in rearranged)
    return int(number) % 97 == 1
