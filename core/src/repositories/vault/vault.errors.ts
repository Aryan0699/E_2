export type VaultErrorCode =
  | 'VAULT_SCHEMA_UNSUPPORTED'
  | 'VAULT_INDEX_INVALID'
  | 'DUPLICATE_MAPPING_IDENTITY'
  | 'MAPPING_SCOPE_MISMATCH'
  | 'INVALID_MAPPING_IDENTITY'
  | 'PLACEHOLDER_FORMAT_INVALID'
  | 'PLACEHOLDER_COUNTER_INVALID'
  | 'PLACEHOLDER_STORAGE_FAILED'
  | 'RESOLUTION_STORAGE_FAILED'
  | 'VAULT_QUERY_FAILED'
  | 'VAULT_QUERY_NOT_READONLY';

/** Codes match the Python vault so the worker can surface them as reason codes. */
export class VaultError extends Error {
  constructor(
    readonly code: VaultErrorCode,
    options?: { cause?: unknown },
  ) {
    super(code, options);
    this.name = 'VaultError';
  }
}
