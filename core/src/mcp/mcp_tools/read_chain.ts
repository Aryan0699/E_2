import { getLogger } from "../../logger/logger.js";
import type { ToolContext } from "../define_tool.js";
import {
  READ_CHAIN_DESCRIPTION as BASE_DESCRIPTION,
  ReadChainSchema,
  readChain as readChainRaw,
  type ReadChainInput,
} from "./read_chain_tool/src/mcp/read-chain-tool.js";
import { saveNumberReference } from "./reference_calculator.js";

export { ReadChainSchema };

export const READ_CHAIN_DESCRIPTION =
  BASE_DESCRIPTION +
  " In a chat, account_read's balance and transaction_read's transaction value are saved, not returned: " +
  "they come back as a <Placeholder_NumberN> (in wei). Pass that placeholder to later tools or to reference_calculator.";

type Result = Awaited<ReturnType<typeof readChainRaw>>;
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Replaces a wei string with a saved <Placeholder_NumberN>. Returns the placeholder,
 * or undefined (value left as-is) when there is no chat to save it in.
 * Precision: stored as a JS number, like every calculator result.
 */
function mask(value: unknown, signal?: AbortSignal): string | undefined {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return undefined;
  return saveNumberReference(Number(value), signal);
}

/** trial
 * read_chain for the model: amounts read from the chain (account balance, transaction value) are saved
 * like calculator results and replaced by placeholders, so the model never sees them. The chat UI shows
 * the real values (rehydrate.ts); later tool calls get them back through the reference gate.
 * Without a chat scope (CLI, Inspector) the raw values are returned unchanged.
 */
export async function readChain(args: ReadChainInput, ctx: ToolContext = {}): Promise<Result> {
  const result = await readChainRaw(args, ctx);
  const data = result.data;

  if (result.operation === "contract_read" && args.action === "read_function" && isObj(data)) {
    getLogger().info({
      tool: "read_chain",
      operation: "contract_read",
      chainId: args.chain_id,
      contractAddress: args.contract_address,
      functionName: args.function_name,
      result: data.result,
    }, "contract read result");
  }

  //
  
  if (!isObj(data)) return result;

  if (result.operation === "account_read" && isObj(data.balance)) {
    const ref = mask(data.balance.raw, ctx.signal);
    if (ref) data.balance = { raw: ref, formatted_wei: ref };
  }
  if (result.operation === "transaction_read" && isObj(data.transaction)) {
    const ref = mask(data.transaction.value, ctx.signal);
    if (ref) data.transaction = { ...data.transaction, value: ref };
  }
  return result;
}
