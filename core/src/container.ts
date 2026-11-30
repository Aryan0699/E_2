import type { AppConfig } from './config/env.js';
import {
  OsKeyringKeyProvider,
  SqlCipherConnector,
  keyringAccountForPath,
  legacyKeyringAccountForPath,
  type KeyProvider,
} from './connectors/sqlcipher/index.js';
import { InputFirewall } from './firewall/index.js';
import type { Logger } from './logger/logger.js';
import { listContacts } from './phonebook/database.js';
import { ReferenceResolver, type TokenConfig } from './reference-resolver.js';
import { ensureVaultSchema, VaultRepository } from './repositories/vault/index.js';

export { createSimulatorContainer } from './simulator/simulator.service.js';
export type { SimulatorContainer } from './simulator/simulator.service.js';

export interface VaultContainer {
  readonly connector: SqlCipherConnector;
  readonly vault: VaultRepository;
  close(): void;
}

export interface FirewallContainer extends VaultContainer {
  readonly firewall: InputFirewall;
  close(): Promise<void>;
}

export interface ContainerOptions {
  readonly readonly?: boolean;
  /** Override for tests; production uses the OS keyring. */
  readonly keyProvider?: KeyProvider;
  /** Test override; production reads the encrypted per-user phonebook. */
  readonly getContactNames?: (userId: string) => readonly string[];
}

/** Composition root for the vault: one connector, one schema check, one repository. */
export function createVaultContainer(config: AppConfig, logger: Logger, options: ContainerOptions = {}): VaultContainer {
  const readonly = options.readonly ?? false;
  const keyProvider =
    options.keyProvider ??
    new OsKeyringKeyProvider(config.vault.keyringService, keyringAccountForPath(config.vault.dbPath), [
      legacyKeyringAccountForPath(config.vault.dbPath),
    ]);
  const connector = new SqlCipherConnector(
    { path: config.vault.dbPath, keyProvider, busyTimeoutMs: config.vault.busyTimeoutMs, name: 'vault', readonly },
    logger,
  );
  const db = connector.open();
  try {
    ensureVaultSchema(db, logger, { readonly });
  } catch (error) {
    connector.close();
    throw error;
  }
  return { connector, vault: new VaultRepository(db, logger), close: () => connector.close() };
}

/** Vault + firewall worker. Call `close()` on shutdown. */
export function createFirewallContainer(config: AppConfig, logger: Logger, options: ContainerOptions = {}): FirewallContainer {
  const base = createVaultContainer(config, logger, { ...options, readonly: false });
  const firewall = new InputFirewall({
    config: config.firewall,
    logLevel: config.log.level,
    vault: base.vault,
    logger,
    getContactNames: options.getContactNames ?? ((userId) => listContacts(userId).map((contact) => contact.name)),
  });
  return {
    ...base,
    firewall,
    async close() {
      try {
        await firewall.close();
      } finally {
        base.close();
      }
    },
  };
}

/** Reference resolver backed by the unified placeholder vault. */
export function createReferenceResolver(vault: VaultRepository, tokens: TokenConfig): ReferenceResolver {
  return new ReferenceResolver(vault, tokens);
}
