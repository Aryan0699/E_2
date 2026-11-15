export { SqlCipherConnectorError, type SqlCipherErrorCode } from './errors.js';
export {
  OsKeyringKeyProvider,
  keyringAccountForPath,
  legacyKeyringAccountForPath,
  vaultKeyringAccount,
  VAULT_KEY_BYTES,
  type KeyProvider,
} from './keyProvider.js';
export {
  SqlCipherConnector,
  type SqlCipherConnectorOptions,
  type SqlCipherDiagnostics,
  type SqliteDatabase,
  type SqliteStatement,
} from './sqlcipher.connector.js';
