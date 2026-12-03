import { getConfig } from "../../config/env.js";
import { ToolError, cancelled, throwIfAborted, withTimeout } from "../utils/errors.js";

// ─── Types ───────────────────────────────────────────────────────────────────
export interface FunctionParam {
    name: string;
    type: string;
    internalType: string;
    components?: FunctionParam[];
}

export type NativeStateMutability = "view" | "pure" | "nonpayable" | "payable";
export type AccessType = "read" | "write";
export type Tag = 0 | 1; // 1 = read only, 0 = write only

export interface ParsedFunction {
    name: string;
    type: "function";
    stateMutability: NativeStateMutability;
    access_type: AccessType;
    description: string;
    inputs: FunctionParam[];
    outputs: FunctionParam[];
}

export interface ExtractAbiOptions {
    apiKey?: string;
    chainId?: number;
    resolveProxy?: boolean;
    /** Aborts the Etherscan requests when the caller cancels. */
    signal?: AbortSignal;
}

/** Etherscan V2 endpoint; ETHERSCAN_API_URL overrides it (e.g. a local fixture server for test contracts). */
const etherscanUrl = (): string => process.env.ETHERSCAN_API_URL?.trim() || "https://api.etherscan.io/v2/api";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const EIP_1967_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const ADDRESS_REGEX = /^0x[0-9a-fA-F]{40}$/;
// From HTTP_TIMEOUT_MS (config/env.ts); read per call so tests can override it.
const timeoutMs = () => getConfig().tools.httpTimeoutMs;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Canonical stateMutability, including legacy pre-0.5.0 `constant` / `payable` flags. */
export function normalizeNativeStateMutability(item: any): NativeStateMutability {
    const raw = typeof item.stateMutability === "string" ? item.stateMutability.trim().toLowerCase() : "";
    if (raw === "view" || raw === "pure" || raw === "payable" || raw === "nonpayable") return raw;
    if (item.constant === true) return "view";
    if (item.payable === true) return "payable";
    return "nonpayable";
}

export function getAccessType(m: NativeStateMutability): AccessType {
    return m === "view" || m === "pure" ? "read" : "write";
}

export function formatParam(p: any): FunctionParam {
    const param: FunctionParam = {
        name: p?.name ?? "",
        type: p?.type ?? "",
        internalType: p?.internalType || p?.type || "",
    };
    if (Array.isArray(p?.components)) param.components = p.components.map(formatParam);
    return param;
}

export function generateFunctionDescription(
    name: string,
    mutability: NativeStateMutability,
    accessType: AccessType,
    inputs: FunctionParam[],
    outputs: FunctionParam[]
): string {
    const sig = `${name}(${inputs.map((i) => `${i.type} ${i.name}`.trim()).join(", ")})`;
    if (accessType === "read") {
        const outs = outputs.map((o) => `${o.type} ${o.name}`.trim()).join(", ");
        return `Read-only (${mutability}) function that queries '${sig}'${outs ? ` and returns (${outs})` : ""}.`;
    }
    return `State-changing (${mutability === "payable" ? "payable " : ""}write) transaction that invokes '${sig}'.`;
}

/** Converts tag 1 → "read", tag 0 → "write". Throws INVALID_INPUT on anything else. */
export function resolveTag(tag: unknown): AccessType {
    const v = typeof tag === "string" ? tag.trim() : tag;
    if (v === 1 || v === "1") return "read";
    if (v === 0 || v === "0") return "write";
    throw new ToolError(
        "INVALID_INPUT",
        "Invalid tag. Use 1 for read-only functions or 0 for write-only functions.",
        { details: [{ field: "tag", issue: "must be 1 (read) or 0 (write)" }] }
    );
}

/**
 * Returns the implementation address if `address` is an EIP-1967 proxy, else `address`.
 * Best effort: any failure falls back to the original address, so it never throws.
 */
export async function resolveProxy(
    address: string,
    apiKey: string,
    chainId = 1,
    signal?: AbortSignal
): Promise<string> {
    const params = new URLSearchParams({
        chainid: String(chainId),
        module: "proxy",
        action: "eth_getStorageAt",
        address,
        position: EIP_1967_SLOT,
        tag: "latest",
        apikey: apiKey,
    });
    try {
        const res = await fetch(`${etherscanUrl()}?${params}`, { signal: withTimeout(signal, timeoutMs()) });
        if (res.ok) {
            const raw = (await res.json())?.result;
            if (typeof raw === "string" && raw.length >= 42) {
                const impl = "0x" + raw.slice(-40);
                if (impl.toLowerCase() !== ZERO_ADDRESS) return impl;
            }
        }
    } catch {
        // Intentional: fall back to the original address (but never swallow a cancel)
        throwIfAborted(signal);
    }
    return address;
}

// ─── ABI Parser ──────────────────────────────────────────────────────────────

/** Keeps only functions matching the tag (1 = read, 0 = write). */
export function parseAndFilterAbi(rawAbi: any[], tag: Tag | string): ParsedFunction[] {
    if (!Array.isArray(rawAbi)) {
        throw new ToolError("INTERNAL_ERROR", "ABI data is not an array.", {
            cause: new Error(`parseAndFilterAbi received ${typeof rawAbi}`),
        });
    }
    const wanted = resolveTag(tag);
    const out: ParsedFunction[] = [];

    for (const item of rawAbi) {
        if (item?.type !== "function") continue;

        const stateMutability = normalizeNativeStateMutability(item);
        const access_type = getAccessType(stateMutability);
        if (access_type !== wanted) continue;

        const inputs = Array.isArray(item.inputs) ? item.inputs.map(formatParam) : [];
        const outputs = Array.isArray(item.outputs) ? item.outputs.map(formatParam) : [];
        const name = item.name || "";

        out.push({
            name,
            type: "function",
            stateMutability,
            access_type,
            description: generateFunctionDescription(name, stateMutability, access_type, inputs, outputs),
            inputs,
            outputs,
        });
    }
    return out;
}

// ─── Main ────────────────────────────────────────────────────────────────────

/** Fetches the verified ABI from Etherscan and returns functions matching the tag. */
export async function extractContractAbi(
    contract_address: string,
    tag: Tag | string,
    options: ExtractAbiOptions = {}
): Promise<ParsedFunction[]> {
    // ── Validate input before any network call ──
    resolveTag(tag);

    if (typeof contract_address !== "string") {
        throw new ToolError("INVALID_INPUT", "'contract_address' must be a string.", {
            details: [{ field: "contract_address", issue: `expected string, got ${typeof contract_address}` }],
        });
    }
    let address = contract_address.trim();
    if (!ADDRESS_REGEX.test(address)) {
        throw new ToolError(
            "INVALID_INPUT",
            `Invalid contract address '${contract_address}'. Must be a 42-character hex address starting with 0x.`,
            { details: [{ field: "contract_address", issue: "not a valid 0x address" }] }
        );
    }

    const chainId = options.chainId ?? 1;
    if (!Number.isInteger(chainId) || chainId <= 0) {
        throw new ToolError("INVALID_INPUT", "'chain_id' must be a positive integer.", {
            details: [{ field: "chain_id", issue: "must be a positive integer" }],
        });
    }

    // ── Server configuration ──
    const apiKey = options.apiKey || process.env.ABI_FETCH || "";
    if (!apiKey) {
        throw new ToolError("INTERNAL_ERROR", "ABI lookup is not configured on the server.", {
            cause: new Error("Missing Etherscan API key: set ABI_FETCH or ETHERSCAN_API_KEY"),
        });
    }

    if (options.resolveProxy !== false) {
        address = await resolveProxy(address, apiKey, chainId, options.signal);
    }

    // ── Fetch ──
    const params = new URLSearchParams({
        chainid: String(chainId),
        module: "contract",
        action: "getabi",
        address,
        apikey: apiKey,
    });

    let res: Response;
    try {
        res = await fetch(`${etherscanUrl()}?${params}`, { signal: withTimeout(options.signal, timeoutMs()) });
    } catch (e: any) {
        if (options.signal?.aborted) throw cancelled(e);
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
        if (options.signal?.aborted) throw cancelled(e);
        throw new ToolError("UPSTREAM_ERROR", "Etherscan returned a response that is not JSON.", { cause: e });
    }

    if (String(data?.status) !== "1") {
        const reason = String(data?.result ?? data?.message ?? "unknown error");
        if (/not verified/i.test(reason)) {
            throw new ToolError(
                "CONTRACT_NOT_VERIFIED",
                `Contract ${address} on chain ${chainId} is not verified on Etherscan (no ABI available).`,
                { details: [{ field: "contract_address", issue: "not verified" }] }
            );
        }
        if (/rate limit/i.test(reason)) {
            throw new ToolError("RATE_LIMITED", "Etherscan rate limit reached.");
        }
        if (/api key/i.test(reason)) {
            // Server misconfiguration: the real reason goes to the log only
            throw new ToolError("INTERNAL_ERROR", "ABI lookup is not configured on the server.", {
                cause: new Error(`Etherscan rejected the API key: ${reason}`),
            });
        }
        throw new ToolError("UPSTREAM_ERROR", `Etherscan returned an error: ${reason}`);
    }

    let abi: any;
    try {
        abi = typeof data.result === "string" ? JSON.parse(data.result) : data.result;
    } catch (e) {
        throw new ToolError("UPSTREAM_ERROR", "Could not parse the ABI returned by Etherscan.", { cause: e });
    }
    if (!Array.isArray(abi)) {
        throw new ToolError("UPSTREAM_ERROR", "Etherscan returned an ABI that is not a JSON array.");
    }

    return parseAndFilterAbi(abi, tag);
}