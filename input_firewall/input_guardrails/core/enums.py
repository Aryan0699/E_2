from enum import StrEnum

class Source(StrEnum):
    USER = "USER"
    EXTERNAL = "EXTERNAL"

# Backward-compatible import name for internal callers while the public API uses
# "source" consistently.
Tag = Source

class Verdict(StrEnum):
    ALLOW = "ALLOW"
    SUSPICIOUS = "SUSPICIOUS"
    BLOCK = "BLOCK"

class Category(StrEnum):
    ETHEREUM_NAME = "ethereum_name"
    CONTACT_NAME = "contact_name"
    PERSON_NAME = "person_name"
    PHONE_NUMBER = "phone_number"
    EMAIL_ID = "email_id"
    PUBLIC_ADDRESS = "public_address"
    UNCLASSIFIED_VALUE = "unclassified_value"
    TRANSACTION_HASH = "transaction_hash"
    NUMBER = "number"

PLACEHOLDER_PREFIX = {
    Category.ETHEREUM_NAME: "Placeholder_Eth_name",
    Category.CONTACT_NAME: "Placeholder_ContactName",
    Category.PERSON_NAME: "Placeholder_PersonName",
    Category.PHONE_NUMBER: "Placeholder_Phone_number",
    Category.EMAIL_ID: "Placeholder_Email_id",
    Category.PUBLIC_ADDRESS: "Placeholder_Public_address",
    Category.UNCLASSIFIED_VALUE: "Placeholder_Unclassified_Value",
    Category.TRANSACTION_HASH: "Placeholder_Transaction_hash",
    Category.NUMBER: "Placeholder_Number",
}
