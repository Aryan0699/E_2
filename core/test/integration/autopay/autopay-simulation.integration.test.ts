// An Autopay request is simulated with the user's VAULT as the paying account (anvil impersonates the contract on the
// fork), so the simulation sees the vault's real balances. Run with RUN_SIMULATOR_E2E=1 (needs anvil).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, http, parseEther, zeroAddress, type Abi, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { ExecutionIntentSchema } from '../../../src/domain/execution-intent.js';
import { compile } from '../../../src/contracts/compile.js';
import { vaultArtifact } from '../../../src/autopay/vault/vault.artifact.js';
import { createSimulatorContainer } from '../../../src/simulator/simulator.service.js';
import { testConfig, testLogger } from '../../helpers.js';
import { ANVIL_BIN, RUN_SIMULATOR_E2E, freePort, startSourceChain } from '../simulator/anvil.helpers.js';

const OWNER = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const EXECUTOR = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8' as Address;
const ALICE = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc' as Address;
const TOKEN_SRC = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
contract MockToken is ERC20 { constructor(address to) ERC20("Mock USD", "mUSD") { _mint(to, 1_000_000e6); } }`;

test('the simulator runs an Autopay transfer from the vault account (ETH vault and token-only vault)', {
  skip: !RUN_SIMULATOR_E2E, timeout: 60_000,
}, async () => {
  const source = await startSourceChain();
  let container: Awaited<ReturnType<typeof createSimulatorContainer>> | undefined;
  try {
    const pub = createPublicClient({ chain: foundry, transport: http(source.rpcUrl) });
    const owner = createWalletClient({ account: OWNER, chain: foundry, transport: http(source.rpcUrl) });
    const t = compile({ 'MockToken.sol': TOKEN_SRC }, 'cancun')['MockToken.sol:MockToken']!;
    const token = (await pub.waitForTransactionReceipt({ hash: await owner.deployContract({ abi: t.abi as unknown as Abi, bytecode: t.bytecode, args: [OWNER.address] }) })).contractAddress!;
    const now = (await pub.getBlock()).timestamp;
    const deployVault = async (value: bigint) => (await pub.waitForTransactionReceipt({ hash: await owner.deployContract({
      abi: vaultArtifact().abi, bytecode: vaultArtifact().bytecode, value,
      args: [EXECUTOR, now + 86_400n, 0n, [ALICE], [
        { token: zeroAddress, maxPerTx: parseEther('0.1'), periodLimit: parseEther('1'), periodDuration: 86_400n },
        { token, maxPerTx: 5_000_000n, periodLimit: 10_000_000n, periodDuration: 86_400n },
      ]],
    }) })).contractAddress!;
    const ethVault = await deployVault(parseEther('1'));
    const tokenVault = await deployVault(0n);
    await pub.waitForTransactionReceipt({ hash: await owner.writeContract({ address: token, abi: erc20Abi, functionName: 'transfer', args: [tokenVault, 50_000_000n] }) });

    const config = testConfig({
      SIMULATOR_ENABLED: 'true', SIMULATOR_ANVIL_BIN: ANVIL_BIN, SIMULATOR_FORK_URL: source.rpcUrl, SIMULATOR_CHAIN_ID: '31337',
      SIMULATOR_PORT: String(await freePort()), SIMULATOR_STARTUP_TIMEOUT_MS: '10000', SIMULATOR_RECEIPT_TIMEOUT_MS: '5000',
    });
    container = await createSimulatorContainer(config, testLogger(config));

    const eth = await container.simulator.simulate(ExecutionIntentSchema.parse({
      version: '1', requestId: 'autopay-eth', chainId: 31337, account: { type: 'eoa', address: ethVault.toLowerCase() },
      steps: [{ kind: 'native_transfer', to: ALICE, value: parseEther('0.05').toString(), data: '0x' }],
    }));
    assert.equal(eth.steps[0]?.status, 'success', JSON.stringify(eth.steps[0]));
    assert.equal(eth.outcome.allSucceeded, true);
    assert.equal(BigInt(eth.accountState.native.before) - BigInt(eth.accountState.native.after), parseEther('0.05'),
      'gas-free: the vault loses exactly the payment (its executor pays gas on the real chain)');

    const tok = await container.simulator.simulate(ExecutionIntentSchema.parse({
      version: '1', requestId: 'autopay-token', chainId: 31337, account: { type: 'eoa', address: tokenVault.toLowerCase() },
      steps: [{ kind: 'erc20_transfer', to: token.toLowerCase(), value: '0',
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [ALICE, 5_000_000n] }) }],
    }));
    assert.equal(tok.steps[0]?.status, 'success', JSON.stringify(tok.steps[0]));
  } finally {
    await container?.close();
    await source.stop();
  }
});
