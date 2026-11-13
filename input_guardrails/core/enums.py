from enum import StrEnum

class Tag(StrEnum):
    USER = "USER"
    EXTERNAL = "EXTERNAL"

class Verdict(StrEnum):
    ALLOW = "ALLOW"
    SUSPICIOUS = "SUSPICIOUS"
    BLOCK = "BLOCK"

class Category(StrEnum):
    ENS = "ethereum_names"
    ADDRESS = "public_addresses"
    PERSON = "contact_names"
    EMAIL = "email_addresses"
    PHONE = "phone_numbers"
    IDENTITY = "indian_identity_numbers"
    CARD = "payment_cards"
    TXHASH = "transaction_hashes"
