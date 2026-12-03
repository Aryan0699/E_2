// Autopay v2: the user's own AutopayVault contract holds the funds and enforces the hard policy on chain; this
// instance keeps a gas-only executor key that the vault lets make bounded transfers. Only the core HTTP process may
// import this barrel (the keystore decrypts the executor key). The MCP process imports only the repository, the
// reference-gate selector and vault.calls (no keys).
export {
  AutopayCrypto,
  AutopayCryptoError,
  FileMasterKey,
  OsKeyringMasterKey,
  StaticMasterKey,
  createMasterKeyProvider,
  type MasterKeyProvider,
} from './autopay.crypto.js';
export { autopayRepository, type AutopayRepository, type AutopayVaultRow } from './autopay.repository.js';
export { AutopayKeystore, AutopayKeystoreError } from './autopay.keystore.js';
export { AutopayService, AutopayError, type AutopayActor, type AutopayStatus, type SetupInput } from './autopay.service.js';
export { AutopayExecutor } from './autopay.executor.js';
export { checkEligibility, syncSoftPolicy, type EligibilityDeps } from './autopay.eligibility.js';
export { withAutopayAccount, selectAutopayVault, policyAddressFor } from './autopay.reference-gate.js';
export { VaultChain } from './vault/vault.chain.js';
export { autopayExpectedTransaction } from './vault/vault.calls.js';
export type { AutopayReport, AutopayStepReport } from './autopay.report.js';
