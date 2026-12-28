import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';

const assetDir = resolve(process.argv[2]);
let result;
class AssetRequest {
  open(method, url, async) {
    assert.equal(method, 'GET');
    assert.equal(async, false);
    assert.match(url, /^((?:catalog|toolchain)\.json|sources\/@openzeppelin\/[^.][\w./@-]+\.sol)$/);
    assert(!url.split('/').includes('..'));
    this.url = url;
  }

  send() {
    try {
      this.responseText = readFileSync(resolve(assetDir, this.url), 'utf8');
      this.status = 200;
    } catch {
      this.status = 404;
    }
  }
}
const globals = {
  TextEncoder, TextDecoder, performance,
  console, XMLHttpRequest: AssetRequest, postMessage: message => { result = message; },
  location: { href: 'https://contract-toolchain.android.invalid/worker.js' },
};
globals.self = globals;
const worker = vm.createContext(globals);
globals.importScripts = (...paths) => paths.forEach(file =>
  vm.runInContext(readFileSync(resolve(assetDir, file), 'utf8'), worker, { filename: file }),
);
globals.importScripts('worker.js');

const cases = [
  { kind: 'erc20', options: { name: 'MobileToken', symbol: 'MOB', mintable: true, access: 'roles' } },
  { kind: 'erc721', options: { name: 'MobileNFT', symbol: 'MNFT', upgradeable: 'uups' } },
  { kind: 'erc1155', options: { name: 'MobileItems', upgradeable: 'transparent' } },
  { kind: 'governor', options: { name: 'MobileGovernor' } },
  { kind: 'governor', options: {
    name: 'MobileDaoProxy', votes: 'erc20votes', delay: '1 day', period: '1 week',
    quorumPercent: 5, timelock: 'openzeppelin', upgradeable: 'transparent',
  } },
  { kind: 'proxy', options: { name: 'ExistingImplementationProxy', proxyType: 'uups' } },
  { kind: 'custom', options: { name: 'MobileBase' } },
  { name: 'MobileCustom', source: 'pragma solidity ^0.8.39; contract MobileCustom { address public owner; address public token; constructor(address admin, address paymentToken) { owner = admin; token = paymentToken; } }' },
];

const analyzed = [];
for (const input of cases) {
  const name = input.name ?? input.options.name;
  worker.onmessage({ data: input });
  assert(!result.error, `${name}: ${result.error}`);
  assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error').length, 0, JSON.stringify(result.diagnostics));
  assert(result.compiled.evm.bytecode.object.length > 0);
  assert(result.files[name + '.sol'].ast);
  if (name === 'MobileNFT') assert(result.dependencies.ERC1967Proxy?.evm.bytecode.object);
  if (name === 'MobileItems') assert(result.dependencies.TransparentUpgradeableProxy?.evm.bytecode.object);
  if (name === 'MobileGovernor') assert(result.dependencies.TimelockController?.evm.bytecode.object);
  if (name === 'MobileDaoProxy') {
    assert(result.dependencies.TimelockController?.evm.bytecode.object);
    assert(result.dependencies.TransparentUpgradeableProxy?.evm.bytecode.object);
    assert(result.compiled.abi.some(entry => entry.name === 'initialize'));
  }
  const first = JSON.stringify(result);
  worker.onmessage({ data: input });
  assert.equal(JSON.stringify(result), first);
  analyzed.push({ root: name + '.sol', files: result.files });
  console.error(`${name} passed`);
}
if (process.argv.includes('--asts')) process.stdout.write(JSON.stringify(analyzed));
