import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export interface FirewallPlaceholder {
  placeholder: string;
  value: string;
  source: string;
  sessionId: string;
}

interface SqliteStatement {
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabase {
  pragma(source: string): unknown;
  prepare(source: string): SqliteStatement;
  close(): void;
}

type DatabaseConstructor = new (file: string, options: { readonly: boolean; fileMustExist: boolean }) => SqliteDatabase;

interface KeyringEntry {
  getPassword(): string | null | undefined;
}

type EntryConstructor = new (service: string, account: string) => KeyringEntry;

export class VaultPlaceholderReader {
  private readonly Database: DatabaseConstructor;
  private readonly Entry: EntryConstructor;

  constructor(coreDirectory: string) {
    const require = createRequire(path.join(coreDirectory, "package.json"));
    this.Database = require("better-sqlite3-multiple-ciphers") as DatabaseConstructor;
    this.Entry = (require("@napi-rs/keyring") as { Entry: EntryConstructor }).Entry;
  }

  read(input: { vaultDatabasePath: string; coreDirectory: string; sessionId?: string }): FirewallPlaceholder[] {
    if (!existsSync(input.vaultDatabasePath)) return [];
    const service = readEnvValue(path.join(input.coreDirectory, ".env"), "VAULT_KEYRING_SERVICE");
    if (!service) throw new Error("VAULT_KEYRING_SERVICE is not set in the instance .env.");

    const absolute = path.resolve(input.vaultDatabasePath);
    const account = createHash("sha256").update(absolute.toLowerCase(), "utf8").digest("hex");
    const key = new this.Entry(service, account).getPassword();
    if (!key || !/^[0-9a-f]{64}$/i.test(key)) throw new Error("Vault key not found in the OS keyring.");

    const db = new this.Database(absolute, { readonly: true, fileMustExist: true });
    try {
      db.pragma("cipher='sqlcipher'");
      db.pragma("legacy=4");
      db.pragma(`key="x'${key}'"`);
      const rows = db
        .prepare("SELECT session_id, source, placeholder, value FROM placeholders ORDER BY rowid")
        .all() as { session_id: string; source: string; placeholder: string; value: string }[];
      const mapped = rows.map((row) => ({
        placeholder: row.placeholder,
        value: row.value,
        source: row.source,
        sessionId: row.session_id,
      }));
      const forSession = input.sessionId ? mapped.filter((row) => row.sessionId === input.sessionId) : [];
      return forSession.length > 0 ? forSession : mapped;
    } finally {
      db.close();
    }
  }
}

function readEnvValue(file: string, name: string): string | undefined {
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, "utf8").split(/\r?\n/).find((entry) => entry.startsWith(`${name}=`));
  return line?.slice(name.length + 1).trim().replace(/^["']|["']$/g, "") || undefined;
}
