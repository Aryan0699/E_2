import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createPublicClient, http } from 'viem';

export const RUN_SIMULATOR_E2E = process.env['RUN_SIMULATOR_E2E'] === '1';
export const ANVIL_BIN = process.env['SIMULATOR_ANVIL_BIN'] ?? 'anvil';

export interface SourceChain {
  readonly rpcUrl: string;
  stop(): Promise<void>;
}

/** Starts a blank local Anvil (chain 31337) to act as the chain the simulator forks. */
export async function startSourceChain(): Promise<SourceChain> {
  const port = await freePort();
  const child = spawn(ANVIL_BIN, [
    '--host', '127.0.0.1',
    '--port', String(port),
    '--chain-id', '31337',
    '--silent',
  ], { stdio: 'ignore' });
  const rpcUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForRpc(rpcUrl);
  } catch (error) {
    await stopProcess(child);
    throw error;
  }
  return { rpcUrl, stop: () => stopProcess(child) };
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a test port.');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function waitForRpc(rpcUrl: string): Promise<void> {
  const client = createPublicClient({ transport: http(rpcUrl, { retryCount: 0, timeout: 250 }) });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      if (await client.getChainId() === 31337) return;
    } catch {
      // Anvil is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Source Anvil did not become ready.');
}

async function stopProcess(child: ChildProcess): Promise<void> {
  child.kill('SIGTERM');
  if (child.exitCode === null && child.signalCode === null) {
    await Promise.race([
      once(child, 'exit'),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
  }
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}
