'use strict';

importScripts('soljson.js', 'wizard.js');

const version = Module.cwrap('solidity_version', 'string', [])();
const compile = Module.cwrap('solidity_compile', 'string', ['string', 'number', 'number']);
const malloc = Module.cwrap('solidity_alloc', 'number', ['number']);
const canonicalImport = /^@openzeppelin\/contracts(?:-upgradeable)?\/(?:[\w-]+\/)*[\w.-]+\.sol$/;
const validName = /^[A-Za-z_$][A-Za-z0-9_$]{0,79}$/;
const catalog = JSON.parse(asset('catalog.json'));
const profile = JSON.parse(asset('toolchain.json'));
const sourceLimit = 200 * 1024;
const outputLimit = 24 * 1024 * 1024;

function asset(path) {
  const request = new XMLHttpRequest();
  request.open('GET', path, false);
  request.send();
  if (request.status !== 200) throw new Error('Bundled source is unavailable.');
  return request.responseText;
}

function writePointer(pointer, text) {
  const length = Module.lengthBytesUTF8(text) + 1;
  const buffer = malloc(length);
  Module.stringToUTF8(text, buffer, length);
  Module.setValue(pointer, buffer, '*');
}

function buildSource(kind, options) {
  const fields = catalog[kind]?.fields;
  if (!fields || !validName.test(options.name)) throw new Error('A valid Solidity contract name is required.');
  if (['erc20', 'erc721'].includes(kind) && !options.symbol?.trim()) throw new Error('A token symbol is required.');
  for (const [key, value] of Object.entries(options)) {
    const type = fields[key];
    if (key.length > 40 || !Object.hasOwn(fields, key) ||
        (Array.isArray(type) ? !type.includes(value) : typeof value !== type)) {
      throw new Error('Unsupported OpenZeppelin option.');
    }
    if (typeof value === 'string' && value.length > 2048) throw new Error('An OpenZeppelin option is too long.');
  }
  if (kind === 'proxy') {
    const transparent = options.proxyType === 'transparent';
    if (!transparent && options.proxyType !== 'uups') throw new Error('Choose Transparent or UUPS.');
    const base = transparent ? 'TransparentUpgradeableProxy' : 'ERC1967Proxy';
    const file = transparent ? 'transparent/TransparentUpgradeableProxy.sol' : 'ERC1967/ERC1967Proxy.sol';
    const admin = transparent ? ', address initialOwner' : '';
    const bound = transparent ? ', initialOwner' : '';
    return `// SPDX-License-Identifier: MIT
pragma solidity ${profile.packages.solc};
import {${base}} from "@openzeppelin/contracts/proxy/${file}";
contract ${options.name} is ${base} {
    constructor(address implementation${admin}, bytes memory initializer)
        ${base}(implementation${bound}, initializer) {}
}
`;
  }
  const wizardOptions = { ...Wizard[kind].defaults, ...options };
  for (const field of ['timelock', 'upgradeable']) {
    if (wizardOptions[field] === 'none') wizardOptions[field] = false;
  }
  return Wizard[kind].print(wizardOptions);
}

function compileContract({ kind, options, name = options?.name, source = '' }) {
  if (version !== profile.compiler) throw new Error('Bundled compiler version mismatch.');
  if (kind) source = buildSource(kind, options);
  if (!validName.test(name) || !source || new TextEncoder().encode(source).length > sourceLimit) {
    throw new Error('Invalid contract name or source size.');
  }
  const filename = name + '.sol';
  const sources = { [filename]: { content: source } };
  const support = [];
  if (options?.upgradeable === 'uups') support.push('@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol');
  if (options?.upgradeable === 'transparent') support.push('@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol');
  if (kind === 'governor' && (!options.timelock || options.timelock === 'openzeppelin')) {
    support.push('@openzeppelin/contracts/governance/TimelockController.sol');
  }
  if (support.length) {
    sources['MobileDeploymentSupport.sol'] = {
      content: 'pragma solidity 0.8.39;\n' + support.map(file => 'import "' + file + '";').join('\n')
    };
  }
  const input = {
    language: 'Solidity',
    sources,
    settings: {
      evmVersion: profile.evmVersion,
      optimizer: { enabled: true, runs: profile.optimizerRuns },
      outputSelection: { '*': { '': ['ast'], '*': ['abi', 'evm.bytecode.object', 'evm.bytecode.linkReferences', 'evm.deployedBytecode.object', 'evm.deployedBytecode.immutableReferences'] } },
    },
  };
  const callback = Module.addFunction((_context, mode, data, contents, error) => {
    const path = Module.UTF8ToString(data);
    if (Module.UTF8ToString(mode) !== 'source' || !canonicalImport.test(path)) {
      writePointer(error, 'Only bundled OpenZeppelin imports are supported.');
      return;
    }
    try {
      sources[path] ??= { content: asset('sources/' + path) };
      writePointer(contents, sources[path].content);
    } catch {
      writePointer(error, 'Bundled source is unavailable.');
    }
  }, 'viiiii');
  try {
    const rawOutput = compile(JSON.stringify(input), callback, 0);
    if (rawOutput.length > outputLimit) throw new Error('Compiler output exceeds the device limit.');
    const output = JSON.parse(rawOutput);
    const dependencies = Object.fromEntries(support.map(file => {
      const contract = file.split('/').pop().replace(/\.sol$/, '');
      return [contract, output.contracts?.[file]?.[contract] ?? null];
    }));
    // The Wizard derives the contract identifier from the name option (for example "gold" becomes "Gold"), so look
    // the artifact up by what was actually compiled: the requested name if present, else its case-insensitive match,
    // else the last contract in the file that produced bytecode.
    const fileContracts = output.contracts?.[filename] ?? {};
    const withBytecode = Object.keys(fileContracts).filter(key => fileContracts[key]?.evm?.bytecode?.object);
    const contractName = withBytecode.includes(name) ? name
      : withBytecode.find(key => key.toLowerCase() === name.toLowerCase()) ?? withBytecode[withBytecode.length - 1] ?? name;
    return {
      dependencies, name: contractName, filename, source, compiler: version, diagnostics: output.errors ?? [],
      compiled: fileContracts[contractName] ?? null,
      files: Object.fromEntries(Object.entries(output.sources ?? {}).map(([path, entry]) =>
        [path, { ast: entry.ast, source: sources[path]?.content }])),
    };
  } finally {
    Module.removeFunction(callback);
    Module._solidity_reset();
  }
}

self.onmessage = event => {
  try {
    self.postMessage(compileContract(event.data));
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message.slice(0, 300) : 'Compilation failed.' });
  }
};
