import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, type AppConfig } from '../src/config/env.js';
import type { KeyProvider } from '../src/connectors/sqlcipher/index.js';
import { createLogger, type Logger } from '../src/logger/logger.js';

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');

/** Deterministic key for tests only; returns a fresh buffer (the connector zeroes it). */
export class StaticKeyProvider implements KeyProvider {
  readonly calls: Array<{ allowCreate: boolean }> = [];
  constructor(private readonly hex = 'ab'.repeat(32)) {}
  getOrCreateKey(options: { allowCreate: boolean }): Buffer {
    this.calls.push(options);
    return Buffer.from(this.hex, 'hex');
  }
}

export function tempDir(t: { after: (fn: () => void) => void }): string {
  // realpath: the connector rejects symlinked parents (e.g. macOS /var -> /private/var).
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'core-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function systemPython(): string {
  return execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
}

export function testConfig(overrides: Record<string, string>): AppConfig {
  return loadConfig({
    // Set TEST_LOG_LEVEL=debug to see component logs while debugging tests.
    LOG_LEVEL: process.env['TEST_LOG_LEVEL'] ?? 'fatal',
    VAULT_DB_PATH: '/unused/vault.db',
    FIREWALL_PROJECT_DIR: REPO_ROOT,
    FIREWALL_PYTHON_BIN: systemPython(),
    // Tests never touch the network; provisioning tests opt back in explicitly.
    FIREWALL_AUTO_DOWNLOAD_MODEL: 'false',
    ...overrides,
  });
}

export function testLogger(config: AppConfig): Logger {
  return createLogger(config.log, { service: 'test', fd: 2 });
}
