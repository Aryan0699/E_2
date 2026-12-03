// mcp_tools/get_sol_code.ts
import { userApiKey } from "../user-api-keys.js";
import { getConfig } from "../../config/env.js";
import { z } from "zod";
import { ToolError, cancelled, invalidInput, withTimeout } from "../utils/errors.js";
import type { ToolContext } from "../define_tool.js";
import { getContractAddress } from "./contract_reference.js";

/** Etherscan V2 endpoint; ETHERSCAN_API_URL overrides it (e.g. a local fixture server for test contracts). */
const etherscanUrl = (): string => process.env.ETHERSCAN_API_URL?.trim() || "https://api.etherscan.io/v2/api";
// From HTTP_TIMEOUT_MS (config/env.ts); read per call so tests can override it.
const timeoutMs = () => getConfig().tools.httpTimeoutMs;

const ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
const IDENTIFIER = "[A-Za-z_$][A-Za-z0-9_$]*";

export const GetSolCodeSchema = z.object({
  contract_address: z
    .string()
    .trim()
    .min(1, "'contract_address' must be a non-empty contract reference or 0x address.")
    .describe("The contract's 0x address or its registered reference name."),
  function_name: z
    .string()
    .trim()
    // Must be a Solidity identifier; it is also used inside a RegExp below
    .regex(new RegExp(`^${IDENTIFIER}$`), "function_name must be a Solidity identifier like 'transfer'.")
    .optional()
    .describe("Return only this function (all overloads). Omit to get the full source."),
  chain_id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("EVM chain ID, e.g. 1 Ethereum, 8453 Base, 42161 Arbitrum. Defaults to 1."),
});

export type GetSolCodeInput = z.infer<typeof GetSolCodeSchema>;

interface ContractSource {
  files: Record<string, string>;   // path -> source
  implementation: string | null;   // set when Etherscan marks the contract as a proxy
}


// Returns a copy of the source with comments and string literals replaced by
// spaces. Same length, so positions match the original. Lets us search for
// functions and count braces without being fooled by "{" in a string or comment.
function maskNonCode(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    let end = -1;
    if (c === "/" && next === "/") {
      const nl = src.indexOf("\n", i);
      end = nl === -1 ? src.length : nl;
    } else if (c === "/" && next === "*") {
      const close = src.indexOf("*/", i + 2);
      end = close === -1 ? src.length : close + 2;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      end = Math.min(j + 1, src.length);
    }
    if (end === -1) {
      out += c;
      i++;
    } else {
      out += " ".repeat(end - i);
      i = end;
    }
  }
  return out;
}

// Returns every definition of the function (overloads included), in source order.
function extractFunctions(source: string, name: string): string[] {
  const masked = maskNonCode(source);
  const found: string[] = [];

  for (const m of masked.matchAll(new RegExp(`\\bfunction\\s+${name}\\s*\\(`, "g"))) {
    const start = m.index!;

    // Skip the parameter list, which may itself contain parentheses
    let i = start + m[0].length;
    for (let parens = 1; i < masked.length && parens > 0; i++) {
      if (masked[i] === "(") parens++;
      else if (masked[i] === ")") parens--;
    }

    // Next "{" starts the body; a ";" first means a declaration with no body
    while (i < masked.length && masked[i] !== "{" && masked[i] !== ";") i++;
    if (i >= masked.length) continue;
    if (masked[i] === ";") {
      found.push(source.slice(start, i + 1));
      continue;
    }

    for (let depth = 0, j = i; j < masked.length; j++) {
      if (masked[j] === "{") depth++;
      else if (masked[j] === "}" && --depth === 0) {
        found.push(source.slice(start, j + 1));
        break;
      }
    }
  }
  return found;
}

// Etherscan returns: plain source, a JSON object, or JSON wrapped in {{ }}
function parseSources(raw: string): Record<string, string> {
  let text = raw.trim();
  if (text.startsWith("{{")) text = text.slice(1, -1);
  if (text.startsWith("{")) {
    const json = JSON.parse(text);
    const files = json.sources ?? json;
    return Object.fromEntries(
      Object.entries<any>(files).map(([path, f]) => [path, f.content])
    );
  }
  return { "Contract.sol": raw };
}


async function fetchSource(address: string, chainId: number, signal?: AbortSignal): Promise<ContractSource> {
  // The caller's own Etherscan key (Settings → API keys), else the server's.
  const apiKey = userApiKey("etherscan") ?? process.env.ETHERSCAN_API_KEY;
  if (!apiKey) {
    // Server misconfiguration: logged in full, model gets the catalog's generic hint
    throw new ToolError("INTERNAL_ERROR", "Source code lookup is not configured on the server.", {
      cause: new Error("ETHERSCAN_API_KEY is not set"),
    });
  }

  const url = new URL(etherscanUrl());
  url.search = new URLSearchParams({
    chainid: String(chainId),
    module: "contract",
    action: "getsourcecode",
    address,
    apikey: apiKey,
  }).toString();

  let res: Response;
  try {
    res = await fetch(url, { signal: withTimeout(signal, timeoutMs()) });
  } catch (e: any) {
    if (signal?.aborted) throw cancelled(e);
    if (e?.name === "TimeoutError") {
      throw new ToolError("TIMEOUT", `Etherscan did not respond within ${timeoutMs() / 1000}s.`, { cause: e });
    }
    throw new ToolError("UPSTREAM_ERROR", "Could not reach Etherscan.", { cause: e });
  }
  if (res.status === 429) {
    throw new ToolError("RATE_LIMITED", "Etherscan rate limit reached.");
  }
  if (!res.ok) {
    throw new ToolError("UPSTREAM_ERROR", `Etherscan request failed with HTTP ${res.status}.`);
  }

  let data: any;
  try {
    data = await res.json();
  } catch (e) {
    if (signal?.aborted) throw cancelled(e);
    throw new ToolError("UPSTREAM_ERROR", "Etherscan returned a response that is not JSON.", { cause: e });
  }

  if (data?.status !== "1") {
    const reason = String(data?.result ?? data?.message ?? "unknown error");
    if (/rate limit/i.test(reason)) {
      throw new ToolError("RATE_LIMITED", "Etherscan rate limit reached.");
    }
    if (/api key/i.test(reason)) {
      // Server misconfiguration, not retryable; the real reason goes to the log only
      throw new ToolError("INTERNAL_ERROR", "Source code lookup is not configured on the server.", {
        cause: new Error(`Etherscan rejected the API key: ${reason}`),
      });
    }
    throw new ToolError("UPSTREAM_ERROR", `Etherscan returned an error: ${reason}`);
  }

  const entry = data.result?.[0];
  const raw: string | undefined = entry?.SourceCode;
  if (!raw) {
    throw new ToolError(
      "CONTRACT_NOT_VERIFIED",
      `Contract ${address} on chain ${chainId} is not verified on Etherscan (no source available).`,
      { details: [{ field: "contract_address", issue: "not verified" }] }
    );
  }

  let files: Record<string, string>;
  try {
    files = parseSources(raw);
  } catch (e) {
    throw new ToolError("UPSTREAM_ERROR", "Could not parse the source code returned by Etherscan.", {
      cause: e,
    });
  }

  const impl = entry.Implementation;
  const implementation =
    entry.Proxy === "1" && ADDRESS_REGEX.test(impl) && impl.toLowerCase() !== address.toLowerCase()
      ? impl
      : null;

  return { files, implementation };
}


export async function getSolCode(input: GetSolCodeInput, ctx: ToolContext = {}): Promise<string> {
  const { signal } = ctx;
  // Runtime validation (input may come from an LLM)
  const parsed = GetSolCodeSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  const { contract_address: to, function_name, chain_id = 1 } = parsed.data;

  // Resolve: accepts a raw 0x address or a reference
  let contract_address: string;

  if (ADDRESS_REGEX.test(to)) {
    // Already an address, so use it directly and skip the database
    contract_address = to;
  } else {
    // A reference, so resolve it through the database
    let resolved: string | null;
    try {
      resolved = getContractAddress(to, chain_id);
    } catch (e) {
      throw new ToolError(
        "REFERENCE_LOOKUP_FAILED",
        `Could not look up "${to}" because the database query failed. No source was fetched.`,
        { details: [{ field: "contract_address", issue: "lookup failed" }], cause: e }
      );
    }

    if (!resolved) {
      throw new ToolError(
        "REFERENCE_NOT_FOUND",
        `"${to}" is not a valid 0x address and is not registered as a contract. No source was fetched.`,
        { details: [{ field: "contract_address", issue: "not registered" }] }
      );
    }
    if (!ADDRESS_REGEX.test(resolved)) {
      throw new ToolError(
        "REFERENCE_DATA_INVALID",
        `"${to}" is mapped to a value that is not a valid Ethereum address. No source was fetched.`,
        { details: [{ field: "contract_address", issue: "mapped address is invalid" }] }
      );
    }
    contract_address = resolved;
  }

  const main = await fetchSource(contract_address, chain_id, signal);

  // Proxy: the logic lives in the implementation, so fetch it too (one level only).
  // The implementation is listed first because that is usually what the caller wants.
  const sections: { label: string; files: Record<string, string> }[] = [];
  const notes: string[] = [];
  if (main.implementation) {
    try {
      const impl = await fetchSource(main.implementation, chain_id, signal);
      sections.push({ label: `implementation ${main.implementation}`, files: impl.files });
      notes.push(
        `${contract_address} is a proxy. Its logic is in the implementation ${main.implementation}, shown first.`
      );
    } catch (e) {
      // The proxy source is already in hand, so degrade instead of failing the whole call
      if (!(e instanceof ToolError) || e.code === "INTERNAL_ERROR" || e.code === "CANCELLED") throw e;
      const why =
        e.code === "CONTRACT_NOT_VERIFIED" ? "is not verified" : `could not be fetched (${e.message})`;
      notes.push(
        `${contract_address} is a proxy, but its implementation ${main.implementation} ${why}; only the proxy code is shown.`
      );
    }
  }
  sections.push({ label: `contract ${contract_address}`, files: main.files });

  const withNotes = (body: string) =>
    notes.length ? `${notes.map((n) => `// NOTE: ${n}`).join("\n")}\n\n${body}` : body;

  // A specific function: every definition of it, across all files
  if (function_name) {
    const hits = sections.flatMap(({ label, files }) =>
      Object.entries(files).flatMap(([path, code]) =>
        extractFunctions(code, function_name).map((fn) => `// ===== ${label}: ${path} =====\n${fn}`)
      )
    );
    if (hits.length === 0) {
      throw new ToolError(
        "FUNCTION_NOT_FOUND",
        `Function "${function_name}" was not found in the source of ${contract_address}.`,
        { details: [{ field: "function_name", issue: "not found" }] }
      );
    }
    return withNotes(hits.join("\n\n"));
  }

  // Full source
  const full = sections
    .flatMap(({ label, files }) =>
      Object.entries(files).map(([path, code]) => `// ===== ${label}: ${path} =====\n${code}`)
    )
    .join("\n\n");
  return withNotes(full);
}
