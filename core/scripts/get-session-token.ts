import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';

const BASE_URL = process.env.API_URL || 'http://127.0.0.1:8787';

async function main() {
  const username = 'testuser_' + Math.floor(Math.random() * 100000);
  const password = 'correct horse battery 123';

  // 1. Sign up
  const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!signupRes.ok && signupRes.status !== 409) {
    throw new Error(`Signup failed: ${signupRes.status} ${await signupRes.text()}`);
  }

  // 2. Log in
  const loginRes = await fetch(`${BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!loginRes.ok) {
    throw new Error(`Login failed: ${loginRes.status} ${await loginRes.text()}`);
  }
  const { loginToken } = (await loginRes.json()) as { loginToken: string };

  // 3. Get nonce
  const nonceRes = await fetch(`${BASE_URL}/auth/nonce`);
  if (!nonceRes.ok) {
    throw new Error(`Nonce failed: ${nonceRes.status} ${await nonceRes.text()}`);
  }
  const { nonce, domain, chainIds } = (await nonceRes.json()) as {
    nonce: string;
    domain: string;
    chainIds: number[];
  };

  // 4. Create SIWE signature with a test wallet
  const wallet = privateKeyToAccount(generatePrivateKey());
  const chainId = chainIds[0] ?? 1;

  const message = createSiweMessage({
    domain,
    address: wallet.address,
    uri: `http://${domain}`,
    version: '1',
    chainId,
    nonce,
    issuedAt: new Date(),
  });
  const signature = await wallet.signMessage({ message });

  // 5. Complete SIWE sign-in
  const siweRes = await fetch(`${BASE_URL}/auth/siwe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      loginToken,
      message,
      signature,
      accountType: 'eoa',
    }),
  });
  if (!siweRes.ok) {
    throw new Error(`SIWE failed: ${siweRes.status} ${await siweRes.text()}`);
  }
  const data = (await siweRes.json()) as { token: string; address: string; userId: string };

  // Output just the token (or JSON if --json flag is passed)
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(data));
  } else {
    process.stdout.write(data.token);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
