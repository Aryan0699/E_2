/**
 * Mirrors input_guardrails.core.enums and adapters/storage/sqlite_vault.py.
 * Changing any of these changes the on-disk contract shared with Python.
 */
/** v11 adds placeholders.display_value (the exact words the user typed, for literal text fields). */
export const VAULT_SCHEMA_VERSION = 11;

export const SOURCES = ['USER', 'EXTERNAL'] as const;
export type Source = (typeof SOURCES)[number];

export const CATEGORIES = [
  'ethereum_name',
  'contact_name',
  'person_name',
  'phone_number',
  'email_id',
  'public_address',
  'unclassified_value',
  'transaction_hash',
  'number',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const PLACEHOLDER_PREFIX: Readonly<Record<Category, string>> = {
  ethereum_name: 'Placeholder_Eth_name',
  contact_name: 'Placeholder_ContactName',
  person_name: 'Placeholder_PersonName',
  phone_number: 'Placeholder_Phone_number',
  email_id: 'Placeholder_Email_id',
  public_address: 'Placeholder_Public_address',
  unclassified_value: 'Placeholder_Unclassified_Value',
  transaction_hash: 'Placeholder_Transaction_hash',
  number: 'Placeholder_Number',
};

export const PLACEHOLDER_TABLE = 'placeholders';
export const COUNTER_TABLE = 'session_placeholder_counters';

export const MAPPING_TABLES = [PLACEHOLDER_TABLE] as const;
export type MappingTable = (typeof MAPPING_TABLES)[number];
export const VAULT_TABLES = [...MAPPING_TABLES, COUNTER_TABLE] as const;
export type VaultTable = (typeof VAULT_TABLES)[number];

export function categoryForPlaceholder(name: string): Category {
  if (/^<Resolved[1-9]\d*>$/.test(name)) return 'public_address'; // migrated legacy references
  if (/^<Placeholder_Contact_name[1-9]\d*>$/.test(name)) return 'contact_name';
  if (/^<Placeholder_Name[1-9]\d*>$/.test(name)) return 'contact_name';
  if (/^<PlaceholderContactName[1-9]\d*>$/.test(name)) return 'contact_name';
  if (/^<PlaceholderName[1-9]\d*>$/.test(name)) return 'person_name';
  for (const category of CATEGORIES) {
    const prefix = `<${PLACEHOLDER_PREFIX[category]}`;
    if (name.startsWith(prefix) && /^\d+>$/.test(name.slice(prefix.length))) return category;
  }
  throw new Error('PLACEHOLDER_FORMAT_INVALID');
}
