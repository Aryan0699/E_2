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
}

const ETHERSCAN_URL = "https://api.etherscan.io/v2/api";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const EIP_1967_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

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

/** Converts tag 1 → "read", tag 0 → "write". Throws on anything else. */
export function resolveTag(tag: unknown): AccessType {
    const v = typeof tag === "string" ? tag.trim() : tag;
    if (v === 1 || v === "1") return "read";
    if (v === 0 || v === "0") return "write";
    throw new Error(`Invalid tag: ${JSON.stringify(tag)}. Use 1 for read-only or 0 for write-only.`);
}

/** Returns the implementation address if `address` is an EIP-1967 proxy, else `address`. */
export async function resolveProxy(address: string, apiKey: string, chainId = 1): Promise<string> {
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
        const res = await fetch(`${ETHERSCAN_URL}?${params}`);
        if (res.ok) {
            const raw = (await res.json())?.result;
            if (typeof raw === "string" && raw.length >= 42) {
                const impl = "0x" + raw.slice(-40);
                if (impl.toLowerCase() !== ZERO_ADDRESS) return impl;
            }
        }
    } catch {
        // fall back to original address
    }
    return address;
}

// ─── ABI Parser ──────────────────────────────────────────────────────────────

/** Keeps only functions matching the tag (1 = read, 0 = write). */
export function parseAndFilterAbi(rawAbi: any[], tag: Tag | string): ParsedFunction[] {
    if (!Array.isArray(rawAbi)) throw new Error("rawAbi must be an array.");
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
    const apiKey = options.apiKey || process.env.ABI_FETCH || process.env.ETHERSCAN_API_KEY || "";
    if (!apiKey) throw new Error("Missing Etherscan API key. Set 'ABI_FETCH' in your environment.");

    resolveTag(tag); // validate before any network call

    if (typeof contract_address !== "string") {
        throw new Error(`Invalid input: 'contract_address' must be a string, got ${typeof contract_address}.`);
    }
    let address = contract_address.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
        throw new Error(`Invalid contract address: '${contract_address}'. Must be a 42-character hex address starting with 0x.`);
    }

    const chainId = options.chainId ?? 1;

    if (options.resolveProxy !== false) {
        address = await resolveProxy(address, apiKey, chainId);
    }

    const params = new URLSearchParams({
        chainid: String(chainId),
        module: "contract",
        action: "getabi",
        address,
        apikey: apiKey,
    });

    let res: Response;
    try {
        res = await fetch(`${ETHERSCAN_URL}?${params}`);
    } catch (e: any) {
        throw new Error(`Network error while reaching Etherscan API: ${e.message}`);
    }
    if (!res.ok) throw new Error(`Etherscan API HTTP error: ${res.status} ${res.statusText}`);

    const data = await res.json();
    if (String(data.status) !== "1") {
        throw new Error(`Etherscan API rejected request for ${address}: ${data.result || data.message || "Unknown error"}`);
    }

    let abi: any;
    try {
        abi = typeof data.result === "string" ? JSON.parse(data.result) : data.result;
    } catch (e: any) {
        throw new Error(`Failed to parse ABI JSON from Etherscan: ${e.message}`);
    }
    if (!Array.isArray(abi)) throw new Error("Contract ABI response is not a valid JSON array.");

    return parseAndFilterAbi(abi, tag);
}