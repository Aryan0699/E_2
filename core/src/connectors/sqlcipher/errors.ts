export type SqlCipherErrorCode =
  | 'UNSAFE_VAULT_PATH'
  | 'VAULT_KEY_MISSING'
  | 'INVALID_VAULT_KEY'
  | 'KEYRING_ACCESS_FAILED'
  | 'KEYRING_ROUNDTRIP_FAILED'
  | 'VAULT_WRONG_KEY_OR_NOT_ENCRYPTED'
  | 'VAULT_ENCRYPTION_INIT_FAILED'
  | 'VAULT_NOT_OPEN'
  | 'VAULT_NOT_FOUND'
  | 'VAULT_DIAGNOSTICS_FAILED';

/** Only stable codes cross module boundaries; causes stay attached for logs. */
export class SqlCipherConnectorError extends Error {
  constructor(
    readonly code: SqlCipherErrorCode,
    options?: { cause?: unknown },
  ) {
    super(code, options);
    this.name = 'SqlCipherConnectorError';
  }
}
