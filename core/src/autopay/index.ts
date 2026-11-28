// Autopay: a small server-held wallet that executes checked tickets without a wallet prompt.
// Only the core HTTP process may import this module. The MCP tool server and the agent must not: the keystore is the
// one place a key is ever decrypted, and the arming store the one place a session token is ever held.
export {
  AutopayCrypto,
  AutopayCryptoError,
  FileMasterKey,
  OsKeyringMasterKey,
  StaticMasterKey,
  createMasterKeyProvider,
  SESSION_TOKEN_PATTERN,
  type MasterKeyProvider,
} from './autopay.crypto.js';
export { autopayRepository, type AutopayRepository } from './autopay.repository.js';
export { AutopayKeystore, AutopayKeystoreError } from './autopay.keystore.js';
export { AutopayArming } from './autopay.arming.js';
export { AutopayService, AutopayError, type AutopayActor, type AutopayLimits, type AutopayStatus } from './autopay.service.js';
export { AutopayExecutor } from './autopay.executor.js';
export { withAutopayAccount } from './autopay.reference-gate.js';
export type { AutopayReport, AutopayStepReport } from './autopay.report.js';
