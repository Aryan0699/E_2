// get-sol-code.ts
import { z } from "zod";

const ETHERSCAN_URL = "https://api.etherscan.io/v2/api";
const TIMEOUT_MS = 10_000;
const IDENTIFIER = "[A-Za-z_$][A-Za-z0-9_$]*";

// One schema: validates at runtime and gives the TypeScript type
export const GetSolCodeSchema = z.object({
  contract_address: z
    .string()
    .trim()
    .regex(/^0x[a-fA-F0-9]{40}$/, "contract_address must be 0x followed by 40 hex characters."),
  function_name: z
    .string()
    .trim()
    // Must be a Solidity identifier; it is also used inside a RegExp below
    .regex(new RegExp(`^${IDENTIFIER}$`), "function_name must be a Solidity identifier like 'transfer'.")
    .nullish(),
  chain_id: z.number().int().positive().optional(), // defaults to 1 (Ethereum)
});

export type GetSolCodeInput = z.infer<typeof GetSolCodeSchema>;

// Thrown for any expected failure; the message is safe to show to the model.
export class GetSolCodeError extends Error {}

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
    const out: Record<string, string> = {};
    for (const [path, f] of Object.entries<any>(files)) {
      if (typeof f?.content === "string") out[path] = f.content;
    }
    if (Object.keys(out).length === 0) throw new Error("no file contents in source JSON");
    return out;
  }
  return { "Contract.sol": raw };
}

export async function getSolCode(input: GetSolCodeInput): Promise<string> {
  // Runtime validation (input may come from an LLM)
  const parsed = GetSolCodeSchema.safeParse(input);
  if (!parsed.success) {
    throw new GetSolCodeError(
      `Error: ${parsed.error.issues.map((i) => i.message).join("; ")}`
    );
  }
  const { contract_address, function_name, chain_id = 1 } = parsed.data;

  const apiKey = process.env.ETHERSCAN_API_KEY;
  if (!apiKey) {
    throw new GetSolCodeError("Error: source code lookup is not configured (ETHERSCAN_API_KEY is not set).");
  }

  const url = new URL(ETHERSCAN_URL);
  url.search = new URLSearchParams({
    chainid: String(chain_id),
    module: "contract",
    action: "getsourcecode",
    address: contract_address,
    apikey: apiKey,
  }).toString();

  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e: any) {
    if (e?.name === "TimeoutError") {
      throw new GetSolCodeError(`Error: Etherscan did not respond within ${TIMEOUT_MS / 1000}s.`);
    }
    throw new GetSolCodeError(`Error: could not reach Etherscan (${e?.message ?? e}).`);
  }
  if (!res.ok) {
    throw new GetSolCodeError(`Error: Etherscan request failed: HTTP ${res.status}.`);
  }

  let data: any;
  try {
    data = await res.json();
  } catch {
    throw new GetSolCodeError("Error: Etherscan returned a response that is not JSON.");
  }
  if (data?.status !== "1") {
    throw new GetSolCodeError(`Error: Etherscan error: ${data?.result ?? data?.message ?? "unknown error"}`);
  }

  const raw: string | undefined = data.result?.[0]?.SourceCode;
  if (!raw) {
    throw new GetSolCodeError(
      `Error: contract ${contract_address} on chain ${chain_id} is not verified on Etherscan (no source available).`
    );
  }

  let files: Record<string, string>;
  try {
    files = parseSources(raw);
  } catch {
    throw new GetSolCodeError("Error: could not parse the source code returned by Etherscan.");
  }

  if (!function_name) {
    return Object.entries(files)
      .map(([path, code]) => `// ===== ${path} =====\n${code}`)
      .join("\n\n");
  }

  const hits = Object.entries(files).flatMap(([path, code]) =>
    extractFunctions(code, function_name).map((fn) => `// ===== ${path} =====\n${fn}`)
  );

  if (hits.length === 0) {
    throw new GetSolCodeError(
      `Error: function "${function_name}" not found in ${contract_address}.`
    );
  }
  return hits.join("\n\n");
}
