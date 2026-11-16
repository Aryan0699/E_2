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

let pythonPath: string | undefined;

/**
 * Absolute path of a working Python interpreter, found once per process. Tries, in order:
 * TEST_PYTHON, the firewall's venv (Windows or Unix layout), `python3`, then `python`.
 * Each candidate must actually run, so the Windows Store `python3` stub is skipped.
 */
export function systemPython(): string {
  if (pythonPath !== undefined) return pythonPath;
  const venv = path.join(REPO_ROOT, 'input_firewall', '.venv');
  const candidates = [
    process.env['TEST_PYTHON'],
    path.join(venv, 'Scripts', 'python.exe'),
    path.join(venv, 'bin', 'python'),
    'python3',
    'python',
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    try {
      const executable = execFileSync(candidate, ['-c', 'import sys; print(sys.executable)'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (executable) return (pythonPath = executable);
    } catch {
      // Missing or not runnable: try the next one.
    }
  }
  throw new Error(`No working Python found; set TEST_PYTHON. Tried: ${candidates.join(', ')}`);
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
