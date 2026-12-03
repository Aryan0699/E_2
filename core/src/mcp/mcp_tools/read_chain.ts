import type { ToolContext } from "../define_tool.js";
import {
  READ_CHAIN_DESCRIPTION as BASE_DESCRIPTION,
  ReadChainSchema,
  readChain as readChainRaw,
  type ReadChainInput,
} from "./read_chain_tool/src/mcp/read-chain-tool.js";
import { hasNumberReferenceScope, saveExactNumberReference } from "./reference_calculator.js";

export { ReadChainSchema };

export const READ_CHAIN_DESCRIPTION =
  BASE_DESCRIPTION +
  " In a chat, amounts read from the chain are saved, not returned: account_read balances, contract_read numeric " +
  "results (e.g. ERC-20 balanceOf/allowance, in base units), transaction values and decoded token-transfer amounts, " +
  "Transfer-event amounts and storage values come back as <Placeholder_NumberN>. Pass them to later tools, " +
  "to_base_units or reference_calculator; the user sees real values in the chat. transaction_read returns a summary " +
  "(status, parties, value, function selector, decoded token transfers), not raw calldata, logs or signatures.";

type Result = Awaited<ReturnType<typeof readChainRaw>>;
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/** Bound on placeholders created by one call, so a large log query cannot flood the vault. */
const MAX_SAVED_PER_CALL = 50;

/**
 * Per-call saver. Without a chat scope (CLI, Inspector) it returns undefined and raw values are kept, as before.
 * Hex quantities and decimal strings are both accepted; values are saved exactly (no float conversion).
 */
function saver(signal?: AbortSignal): NumberSaver {
  let saved = 0;
  let scoped = true;
  return (value: unknown): string | undefined => {
    if (!scoped) return undefined;
    let text: string | undefined;
    if (typeof value === "bigint") text = value.toString();
    else if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) text = String(value);
    else if (typeof value === "string" && /^\d+$/.test(value)) text = value;
    else if (typeof value === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(value)) text = BigInt(value).toString();
    if (text === undefined) return undefined;
    if (saved >= MAX_SAVED_PER_CALL) return "[withheld: too many values in one read]";
    const ref = saveExactNumberReference(text, signal);
    if (ref === undefined) { scoped = false; return undefined; }
    saved++;
    return ref;
  };
}

/** Replaces every numeric leaf (bigint/number/decimal string) of a contract_read result. Addresses and text are kept. */
function maskNumbers(value: unknown, save: NumberSaver): unknown {
  if (Array.isArray(value)) return value.map((v) => maskNumbers(v, save));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskNumbers(v, save)]));
  if (typeof value === "bigint" || (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && /^\d+$/.test(value))) {
    return save(typeof value === "number" && !Number.isSafeInteger(value) ? Math.trunc(value) : value) ?? value;
  }
  return value;
}

const topicAddress = (topic: unknown) => typeof topic === "string" && /^0x0{24}[0-9a-fA-F]{40}$/.test(topic) ? `0x${topic.slice(26)}` : undefined;

/** Decoded ERC-20 transfers (to/from/amount) from receipt logs, amounts saved as placeholders. */
function tokenTransfers(logs: unknown, save: NumberSaver) {
  if (!Array.isArray(logs)) return [];
  return logs.filter(isObj).flatMap((log) => {
    const topics = Array.isArray(log.topics) ? log.topics : [];
    if (String(topics[0]).toLowerCase() !== TRANSFER_TOPIC || topics.length !== 3 || typeof log.data !== "string" || log.data.length !== 66) return [];
    const amount = save(log.data);
    return [{ token: log.address, from: topicAddress(topics[1]), to: topicAddress(topics[2]), amount: amount ?? log.data }];
  });
}

const str = (v: unknown) => (typeof v === "bigint" ? v.toString() : v);

/**
 * read_chain for the model: amounts read from the chain are saved like calculator results and replaced by
 * placeholders, so the model never sees the user's balances or transfer amounts. The chat UI shows the real
 * values (rehydrate.ts); later tool calls get them back through the reference gate. Raw calldata, logs,
 * signatures and proofs are dropped from the chat view. Without a chat scope the raw result is returned unchanged.
 */
export async function readChain(args: ReadChainInput, ctx: ToolContext = {}): Promise<Result> {
  const result = await readChainRaw(args, ctx);
  return redactForChat(result, saver(ctx.signal), hasNumberReferenceScope);
}

/** Number saver used by redactForChat: returns a placeholder, or undefined when no chat scope exists. */
export type NumberSaver = (value: unknown) => string | undefined;

/**
 * Pure redaction of a read_chain result for the model (exported for tests). `scoped` reports whether a chat
 * scope exists; without one (CLI/Inspector) only account_read is touched, exactly as before.
 */
export function redactForChat<T extends { operation?: unknown; data?: unknown }>(result: T, save: NumberSaver, scoped: () => boolean): T {
  const data = result.data;
  if (!isObj(data)) return result;
  const probe = scoped;

  if (result.operation === "account_read" && isObj(data.balance)) {
    const ref = save(data.balance.raw);
    if (ref) data.balance = { raw: ref, formatted_wei: ref };
    return result;
  }
  if (result.operation === "contract_read" && data.action === "read_function" && "result" in data) {
    if (!probe()) return result;
    data.result = maskNumbers(data.result, save);
    data.args = maskNumbers(data.args, save);
    return result;
  }
  if (result.operation === "transaction_read") {
    if (!probe()) return result;
    const tx = isObj(data.transaction) ? data.transaction : undefined;
    const receipt = isObj(data.receipt) ? data.receipt : undefined;
    if (tx) data.transaction = {
      hash: tx.hash, from: tx.from, to: tx.to, value: save(tx.value) ?? str(tx.value), blockNumber: str(tx.blockNumber),
      type: tx.type, functionSelector: typeof tx.input === "string" && tx.input.length >= 10 ? tx.input.slice(0, 10) : "0x",
    };
    if (receipt) data.receipt = {
      status: receipt.status, blockNumber: str(receipt.blockNumber), from: receipt.from, to: receipt.to,
      contractAddress: receipt.contractAddress ?? null, logCount: Array.isArray(receipt.logs) ? receipt.logs.length : 0,
      tokenTransfers: tokenTransfers(receipt.logs, save),
    };
    return result;
  }
  if (result.operation === "event_logs" && Array.isArray(data.logs)) {
    if (!probe()) return result;
    data.logs = data.logs.filter(isObj).map((log) => {
      const topics = Array.isArray(log.topics) ? log.topics : [];
      const transfer = String(topics[0]).toLowerCase() === TRANSFER_TOPIC && topics.length === 3 && typeof log.data === "string" && log.data.length === 66;
      return {
        address: log.address, topics, blockNumber: str(log.blockNumber), transactionHash: log.transactionHash, logIndex: str(log.logIndex),
        ...(transfer ? { amount: save(log.data) ?? "[withheld]" }
          : { dataWords: typeof log.data === "string" ? Math.max(0, (log.data.length - 2) / 64) : 0, data: "[withheld: decode with the ABI if needed]" }),
      };
    });
    return result;
  }
  if (result.operation === "storage_read") {
    if (!probe()) return result;
    if ("raw_value" in data) data.raw_value = save(data.raw_value) ?? "[withheld]";
    if (isObj(data.proof)) {
      const proof = data.proof;
      data.proof = { address: proof.address, nonce: str(proof.nonce), codeHash: proof.codeHash, balance: save(proof.balance) ?? "[withheld]" };
    }
    return result;
  }
  return result;
}
