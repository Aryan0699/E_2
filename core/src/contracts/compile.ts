// compile.ts
// Compiles Solidity with the pinned solc-js. Imports resolve ONLY to the pinned OpenZeppelin packages in
// node_modules (no network, no other paths). Used for Wizard output, the proxy/timelock helpers and RAG source.

import { realpathSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

interface Solc {
  version(): string;
  compile(input: string, callbacks: { import: (p: string) => { contents: string } | { error: string } }): string;
}
const solc = require('solc') as Solc;

export const PINNED = { solc: '0.8.39', contracts: '5.7.0', upgradeable: '5.7.0', wizard: '0.10.17' } as const;

const OZ_ROOTS: Readonly<Record<string, string>> = {
  '@openzeppelin/contracts/': path.dirname(require.resolve('@openzeppelin/contracts/package.json')),
  '@openzeppelin/contracts-upgradeable/': path.dirname(require.resolve('@openzeppelin/contracts-upgradeable/package.json')),
};

/** Fails loudly when the installed toolchain is not the pinned one (version drift changes generated code). */
export function assertPinnedToolchain(): void {
  const found = {
    solc: solc.version().split('+')[0] ?? '',
    contracts: (require('@openzeppelin/contracts/package.json') as { version: string }).version,
    upgradeable: (require('@openzeppelin/contracts-upgradeable/package.json') as { version: string }).version,
    wizard: (require('@openzeppelin/wizard/package.json') as { version: string }).version,
  };
  for (const key of Object.keys(PINNED) as (keyof typeof PINNED)[]) {
    if (found[key] !== PINNED[key]) throw new Error(`Contract toolchain drift: ${key} is ${found[key]}, expected ${PINNED[key]}`);
  }
}

/** Reads an OpenZeppelin import; anything outside the two pinned packages is refused. */
export function resolveImport(importPath: string): { contents: string } | { error: string } {
  for (const [prefix, root] of Object.entries(OZ_ROOTS)) {
    if (!importPath.startsWith(prefix)) continue;
    try {
      const file = realpathSync(path.join(root, importPath.slice(prefix.length)));
      const realRoot = realpathSync(root);
      if (!file.startsWith(realRoot + path.sep) || !file.endsWith('.sol')) return { error: 'import outside OpenZeppelin' };
      return { contents: readFileSync(file, 'utf8') };
    } catch {
      return { error: 'import not found' };
    }
  }
  return { error: 'only @openzeppelin/contracts and @openzeppelin/contracts-upgradeable imports are allowed' };
}

export interface CompiledContract {
  readonly abi: readonly Record<string, unknown>[];
  /** Creation code, 0x-prefixed. */
  readonly bytecode: `0x${string}`;
  readonly deployedBytecode: `0x${string}`;
  readonly storageLayout: unknown;
}

export class CompileError extends Error {
  constructor(readonly errors: readonly string[]) {
    super(`Compilation failed: ${errors[0] ?? 'unknown error'}`);
    this.name = 'CompileError';
  }
}

const MAX_INITCODE_BYTES = 49_152; // EIP-3860
const MAX_RUNTIME_BYTES = 24_576; // EIP-170

/** Compiles the given files; returns every contract by "file:Contract". */
export function compile(
  sources: Readonly<Record<string, string>>,
  evmVersion: string,
  /** Imported contracts to return too, by name (e.g. ERC1967Proxy). */
  importedNames: readonly string[] = [],
): Record<string, CompiledContract> {
  const input = {
    language: 'Solidity',
    sources: Object.fromEntries(Object.entries(sources).map(([file, content]) => [file, { content }])),
    settings: {
      evmVersion,
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'storageLayout'] } },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input), { import: resolveImport })) as {
    errors?: { severity: string; formattedMessage: string }[];
    contracts?: Record<string, Record<string, { abi: Record<string, unknown>[]; evm: { bytecode: { object: string }; deployedBytecode: { object: string } }; storageLayout: unknown }>>;
  };
  const errors = (output.errors ?? []).filter((e) => e.severity === 'error').map((e) => e.formattedMessage);
  if (errors.length) throw new CompileError(errors);

  const result: Record<string, CompiledContract> = {};
  for (const [file, contracts] of Object.entries(output.contracts ?? {})) {
    for (const [name, c] of Object.entries(contracts)) {
      // Only the requested files' contracts and the named imports, not every imported OZ contract.
      if (!(file in sources) && !importedNames.includes(name)) continue;
      if (!c.evm.bytecode.object) continue; // abstract/interface
      const bytecode = `0x${c.evm.bytecode.object}` as const;
      const deployedBytecode = `0x${c.evm.deployedBytecode.object}` as const;
      if ((bytecode.length - 2) / 2 > MAX_INITCODE_BYTES || (deployedBytecode.length - 2) / 2 > MAX_RUNTIME_BYTES) {
        throw new CompileError([`${name} exceeds the contract size limit`]);
      }
      result[file in sources ? `${file}:${name}` : name] = { abi: c.abi, bytecode, deployedBytecode, storageLayout: c.storageLayout };
    }
  }
  return result;
}

/** Solidity source for the OZ helper contracts deploy plans need (never generated). */
export const HELPERS_SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {TransparentUpgradeableProxy} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
`;
