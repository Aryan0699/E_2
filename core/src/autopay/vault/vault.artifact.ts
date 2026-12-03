// vault.artifact.ts
// Compiles AutopayVault.sol once (pinned solc 0.8.39 + OZ 5.7.0, EVM cancun) and exposes its ABI, creation code and
// runtime code hash. Every genuine vault has identical runtime code (no immutables), so the access layer recognises a
// vault by `keccak256(getCode(address)) === runtimeCodeHash`.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { keccak256, type Abi, type Hex } from 'viem';
import { compile } from '../../contracts/compile.js';

export const VAULT_EVM_VERSION = 'cancun';
export const VAULT_SOURCE_FILE = 'AutopayVault.sol';
export const VAULT_VERSION = 'autopay-vault/1';

export interface VaultArtifact {
  readonly abi: Abi;
  readonly bytecode: Hex;
  readonly deployedBytecode: Hex;
  readonly runtimeCodeHash: Hex;
  readonly source: string;
}

let cached: VaultArtifact | undefined;

export function vaultSource(): string {
  return readFileSync(fileURLToPath(new URL('./AutopayVault.sol', import.meta.url)), 'utf8');
}

export function vaultArtifact(): VaultArtifact {
  if (cached) return cached;
  const source = vaultSource();
  const out = compile({ [VAULT_SOURCE_FILE]: source }, VAULT_EVM_VERSION);
  const c = out[`${VAULT_SOURCE_FILE}:AutopayVault`];
  if (!c) throw new Error('AutopayVault did not compile');
  cached = {
    abi: c.abi as unknown as Abi,
    bytecode: c.bytecode,
    deployedBytecode: c.deployedBytecode,
    runtimeCodeHash: keccak256(c.deployedBytecode),
    source,
  };
  return cached;
}
