"""Safe user-facing explanations; raw dependency errors never cross the boundary."""

BLOCK_REASONS = {
    'INVALID_ARGUMENT': 'One or more required request fields are invalid.',
    'INVALID_SOURCE': 'The source must be USER or EXTERNAL.',
    'USER_ID_BYTE_LIMIT': 'The user identifier exceeded the configured size limit.',
    'SESSION_ID_BYTE_LIMIT': 'The session identifier exceeded the configured size limit.',
    'PROMPT_ID_BYTE_LIMIT': 'The prompt identifier exceeded the configured size limit.',
    'INPUT_BYTE_LIMIT': 'The prompt exceeded the configured size limit.',
    'PIPELINE_BUSY': 'This pipeline instance is already processing another request.',
    'PIPELINE_CLOSED': 'This pipeline instance has been closed.',
    'REQUEST_TIMEOUT': 'The security pipeline exceeded its processing time limit.',
    'VALID_BIP39': 'A valid wallet recovery phrase was detected.',
    'CONTEXTUAL_RECOVERY_PHRASE': 'Wallet recovery phrase content was detected.',
    'CROSS_TURN_VALID_BIP39': 'A wallet recovery phrase was detected across session prompts.',
    'CROSS_TURN_CONTEXTUAL_RECOVERY_PHRASE': 'Wallet recovery content was detected across session prompts.',
    'API_CREDENTIAL': 'An API credential was detected.',
    'JWT_CREDENTIAL': 'A JSON Web Token credential was detected.',
    'PASSWORD_ASSIGNMENT': 'A password or passphrase assignment was detected.',
    'PRIVATE_OR_AMBIGUOUS_HEX': 'A private-key-shaped or ambiguous hexadecimal value was detected.',
    'CONNECTED_WALLET_PRIVATE_KEY': 'This value matches the connected wallet’s private key. Remove it from your message.',
    'KEYSTORE_JSON': 'A wallet keystore object was detected.',
    'INJECTION_BLOCK': 'The prompt exceeded the configured prompt-injection blocking threshold.',
    'MODEL_LOAD_TIMEOUT': 'The local security classifier could not load within the allowed time.',
    'INFERENCE_TIMEOUT': 'The local security classifier exceeded its inference time limit.',
    'LOCAL_MODEL_UNAVAILABLE': 'The required local security model is unavailable.',
    'MODEL_RUNTIME_VERSION_MISMATCH': 'The local model runtime is incompatible with the verified configuration.',
    'MODEL_OUTPUT_INVALID': 'The local security classifier returned an invalid result.',
    'MODEL_SCORE_INVALID': 'The local security classifier returned an invalid score.',
    'ENTITY_MATCH_LIMIT': 'The prompt contained more detectable entities than allowed.',
    'NESTED_ENTITY_SOURCE_UNSAFE': 'A protected entity inside nested encoded content could not be rewritten safely.',
    'ENCODED_ENTITY_SOURCE_UNSAFE': 'An encoded protected entity could not be linked safely to its source.',
    'PLACEHOLDER_STORAGE_FAILED': 'Protected entity mappings could not be stored atomically.',
    'VAULT_SCHEMA_UNSUPPORTED': 'The encrypted vault uses an incompatible schema.',
    'VAULT_CLOSED': 'The encrypted mapping vault is closed.',
    'PIPELINE_FAILED': 'The security pipeline failed closed.',
    'SECURITY_OPERATION_FAILED': 'A security operation failed closed.',
}


def block_reason(code: str) -> str:
    return BLOCK_REASONS.get(code, 'The request was blocked because a security check failed.')
