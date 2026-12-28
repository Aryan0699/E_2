import { build } from 'esbuild';
import { keccak256 } from 'ethereum-cryptography/keccak.js';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const out = resolve(process.argv[2], 'contract-toolchain');
await mkdir(out, { recursive: true });
await Promise.all(['index.html', 'bridge.js', 'worker.js', 'catalog.json'].map(name => cp(name, join(out, name))));
await build({
  stdin: {
    contents: "import { erc20, erc721, erc1155, governor, custom } from '@openzeppelin/wizard'; export { erc20, erc721, erc1155, governor, custom };",
    resolveDir: process.cwd(),
  },
  bundle: true, alias: { path: 'path-browserify' }, globalName: 'Wizard', format: 'iife', platform: 'browser',
  outfile: join(out, 'wizard.js'),
});
await cp(require.resolve('solc/soljson.js'), join(out, 'soljson.js'));
await copySources('@openzeppelin/contracts');
await copySources('@openzeppelin/contracts-upgradeable');

const compiler = require('solc');
const packages = Object.fromEntries(await Promise.all(
  ['solc', '@openzeppelin/wizard', '@openzeppelin/contracts', '@openzeppelin/contracts-upgradeable'].map(async name => {
    const metadata = JSON.parse(await readFile(join('node_modules', name, 'package.json'), 'utf8'));
    return [name, metadata.version];
  }),
));
const profile = { compiler: compiler.version(), packages, evmVersion: 'osaka', optimizerRuns: 200 };
await writeFile(join(out, 'toolchain.json'), JSON.stringify(profile));
const factoryFile = 'MobileCreate2Factory.sol';
const factorySource = await readFile(factoryFile, 'utf8');
const output = JSON.parse(compiler.compile(JSON.stringify({
  language: 'Solidity', sources: { [factoryFile]: { content: factorySource } },
  settings: { evmVersion: profile.evmVersion, optimizer: { enabled: true, runs: profile.optimizerRuns },
    outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } } },
})));
const factory = output.contracts?.[factoryFile]?.MobileCreate2Factory;
if (!factory) throw new Error(JSON.stringify(output.errors));
const creation = '0x' + factory.evm.bytecode.object;
const runtimeHash = '0x' + Buffer.from(keccak256(Buffer.from(factory.evm.deployedBytecode.object, 'hex'))).toString('hex');
await writeFile(join(out, 'factory.json'), JSON.stringify({ abi: factory.abi, creation, runtimeHash }, null, 2));

async function copySources(name) {
  const base = resolve('node_modules', name);
  const manifest = JSON.parse(await readFile(join(base, 'package.json'), 'utf8'));
  if (manifest.version !== '5.7.0') throw new Error('Unexpected OpenZeppelin version');
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.sol')) continue;
    const file = join(entry.parentPath, entry.name);
    const target = join(out, 'sources', name, file.slice(base.length + 1));
    await mkdir(resolve(target, '..'), { recursive: true });
    await cp(file, target);
  }
  await mkdir(join(out, 'licenses'), { recursive: true });
  await writeFile(join(out, 'licenses', name.split('/')[1] + '.json'), JSON.stringify({ name, version: manifest.version, license: manifest.license }));
}
