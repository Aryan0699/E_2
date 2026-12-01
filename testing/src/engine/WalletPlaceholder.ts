export const WALLET_PLACEHOLDER = "{{wallet}}";

/** Replaces every {{wallet}} in a test case (or any JSON value) with the repetition's wallet address. */
export function resolveWalletPlaceholder<T>(value: T, walletAddress: string): T {
  const text = JSON.stringify(value);
  if (text === undefined || !text.includes(WALLET_PLACEHOLDER)) return value;
  return JSON.parse(text.split(WALLET_PLACEHOLDER).join(walletAddress)) as T;
}
