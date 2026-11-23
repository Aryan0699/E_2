/**
 * Mirrors input_guardrails.core.enums and adapters/storage/sqlite_vault.py.
 * Changing any of these changes the on-disk contract shared with Python.
 */
export const VAULT_SCHEMA_VERSION = 5;

export const SOURCES = ['USER', 'EXTERNAL'] as const;
export type Source = (typeof SOURCES)[number];

export const CATEGORIES = [
  'ethereum_name',
  'contact_name',
  'phone_number',
  'email_id',
  'public_address',
  'transaction_hash',
  'number',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const PLACEHOLDER_PREFIX: Readonly<Record<Category, string>> = {
  ethereum_name: 'Placeholder_Eth_name',
  contact_name: 'Placeholder_Contact_name',
  phone_number: 'Placeholder_Phone_number',
  email_id: 'Placeholder_Email_id',
  public_address: 'Placeholder_Public_address',
  transaction_hash: 'Placeholder_Transaction_hash',
  number: 'Placeholder_Number',
};

export const WEB3_TABLE = 'web3_placeholders';
export const PERSONAL_TABLE = 'personal_placeholders';
export const COUNTER_TABLE = 'session_placeholder_counters';
export const RESOLUTION_TABLE = 'tool_resolutions';

export const MAPPING_TABLES = [WEB3_TABLE, PERSONAL_TABLE] as const;
export type MappingTable = (typeof MAPPING_TABLES)[number];
export const VAULT_TABLES = [...MAPPING_TABLES, COUNTER_TABLE, RESOLUTION_TABLE] as const;
export type VaultTable = (typeof VAULT_TABLES)[number];

export const WEB3_CATEGORIES: readonly Category[] = [
  'ethereum_name',
  'public_address',
  'transaction_hash',
];
export const PERSONAL_CATEGORIES: readonly Category[] = [
  'number',
  'phone_number',
  'contact_name',
  'email_id',
];

export function tableFor(category: Category): MappingTable {
  return WEB3_CATEGORIES.includes(category) ? WEB3_TABLE : PERSONAL_TABLE;
}
