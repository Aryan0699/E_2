import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { ToolError } from "../../utils/errors.js";

/**
 * URL firewall for `extract` (SSRF protection). A URL is fetched only when:
 *   - the scheme is http or https and it carries no user:password,
 *   - the port is a normal web port (80, 443, 8080, 8443) or the default,
 *   - EVERY address the host resolves to is a public unicast address.
 * The same check runs again at connect time (`guardedLookup`), on every redirect hop, on every
 * page the crawler follows and on every request the headless browser makes (scripts, XHR, images),
 * so DNS rebinding or a redirect to an internal host cannot reach private services.
 *
 * Tests only: EXTRACT_ALLOWED_HOSTS="127.0.0.1:8787,localhost:9000" lets exact host:port pairs
 * through (the harness fixture server). Never set it in production.
 */

const ALLOWED_PORTS = new Set(["", "80", "443", "8080", "8443"]);

/** Exact host:port pairs from EXTRACT_ALLOWED_HOSTS (read on every call so tests can change it). */
function testAllowlist(): Set<string> {
    const raw = process.env.EXTRACT_ALLOWED_HOSTS ?? "";
    return new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

function defaultPort(protocol: string): string {
    return protocol === "https:" ? "443" : "80";
}

/** True when this URL's exact host:port is on the test allowlist. */
export function isTestAllowed(url: URL): boolean {
    const list = testAllowlist();
    if (list.size === 0) return false;
    const host = url.hostname.toLowerCase();
    return list.has(`${host}:${url.port || defaultPort(url.protocol)}`);
}

// ─── Address classification ──────────────────────────────────────────────────

type Cidr4 = readonly [number, number]; // [network as uint32, prefix length]

const BLOCKED_V4: readonly Cidr4[] = [
    ["0.0.0.0", 8], // "this network"
    ["10.0.0.0", 8], // private
    ["100.64.0.0", 10], // carrier-grade NAT
    ["127.0.0.0", 8], // loopback
    ["169.254.0.0", 16], // link-local, cloud metadata (169.254.169.254)
    ["172.16.0.0", 12], // private
    ["192.0.0.0", 24], // IETF protocol assignments
    ["192.0.2.0", 24], // documentation
    ["192.88.99.0", 24], // 6to4 relay
    ["192.168.0.0", 16], // private
    ["198.18.0.0", 15], // benchmarking
    ["198.51.100.0", 24], // documentation
    ["203.0.113.0", 24], // documentation
    ["224.0.0.0", 4], // multicast
    ["240.0.0.0", 4], // reserved + broadcast
].map(([ip, bits]) => [v4ToInt(ip as string)!, bits as number] as const);

function v4ToInt(ip: string): number | null {
    const parts = ip.split(".");
    if (parts.length !== 4) return null;
    let n = 0;
    for (const p of parts) {
        if (!/^\d{1,3}$/.test(p)) return null;
        const v = Number(p);
        if (v > 255) return null;
        n = n * 256 + v;
    }
    return n >>> 0;
}

function inCidr4(ip: number, [net, bits]: Cidr4): boolean {
    if (bits === 0) return true;
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return ((ip & mask) >>> 0) === ((net & mask) >>> 0);
}

function isBlockedV4(ip: string): boolean {
    const n = v4ToInt(ip);
    if (n === null) return true; // unparseable: fail closed
    return BLOCKED_V4.some((c) => inCidr4(n, c));
}

/** Expands an IPv6 string (any valid form, including an embedded IPv4 tail) to 8 hextets. */
function v6ToHextets(ip: string): number[] | null {
    let s = ip.toLowerCase();
    const zone = s.indexOf("%");
    if (zone >= 0) s = s.slice(0, zone);
    // Embedded IPv4 tail (::ffff:1.2.3.4)
    const v4 = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
    if (v4) {
        const n = v4ToInt(v4[2]!);
        if (n === null) return null;
        s = `${v4[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
    }
    const halves = s.split("::");
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(":") : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    const missing = 8 - head.length - tail.length;
    if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
    const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
    const out: number[] = [];
    for (const g of groups) {
        if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
        out.push(parseInt(g, 16));
    }
    return out.length === 8 ? out : null;
}

function embeddedV4(h: number[], hi: number, lo: number): string {
    return `${h[hi]! >> 8}.${h[hi]! & 0xff}.${h[lo]! >> 8}.${h[lo]! & 0xff}`;
}

function isBlockedV6(ip: string): boolean {
    const h = v6ToHextets(ip);
    if (!h) return true; // unparseable: fail closed
    const allZeroPrefix = (n: number) => h.slice(0, n).every((x) => x === 0);

    if (allZeroPrefix(8)) return true; // :: unspecified
    if (allZeroPrefix(7) && h[7] === 1) return true; // ::1 loopback
    // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d → judge the IPv4 address
    if (allZeroPrefix(5) && h[5] === 0xffff) return isBlockedV4(embeddedV4(h, 6, 7));
    if (allZeroPrefix(6)) return isBlockedV4(embeddedV4(h, 6, 7));
    // NAT64 64:ff9b::/96 → embedded IPv4
    if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) return isBlockedV4(embeddedV4(h, 6, 7));
    // 6to4 2002::/16 → embedded IPv4 in hextets 1-2
    if (h[0] === 0x2002) return isBlockedV4(embeddedV4(h, 1, 2));

    const first = h[0]!;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (first === 0x2001 && h[1] === 0x0db8) return true; // 2001:db8::/32 documentation
    if (first === 0x0100 && h.slice(1, 4).every((x) => x === 0)) return true; // 100::/64 discard
    return false;
}

/** True when the address is not a public unicast address (loopback, private, link-local, metadata, ...). */
export function isBlockedAddress(address: string): boolean {
    const family = isIP(address);
    if (family === 4) return isBlockedV4(address);
    if (family === 6) return isBlockedV6(address);
    return true;
}

// ─── URL checks ──────────────────────────────────────────────────────────────

function notAllowed(field: string, issue: string, message = "This URL is not allowed."): ToolError {
    return new ToolError("URL_NOT_ALLOWED", message, { details: [{ field, issue }] });
}

/** Host without IPv6 brackets. */
function bareHost(url: URL): string {
    return url.hostname.replace(/^\[|\]$/g, "");
}

/** Checks scheme, credentials and port. Throws URL_NOT_ALLOWED / INVALID_INPUT. */
export function assertUrlShape(url: URL, field: string): void {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new ToolError("INVALID_INPUT", "URL must start with http:// or https://.", {
            details: [{ field, issue: "only http and https URLs are allowed" }],
        });
    }
    if (url.username || url.password) throw notAllowed(field, "URLs with a username or password are not allowed");
    if (isTestAllowed(url)) return;
    if (!ALLOWED_PORTS.has(url.port)) throw notAllowed(field, `port ${url.port} is not allowed`);
    const host = bareHost(url).toLowerCase();
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
        throw notAllowed(field, "local and internal host names are not allowed");
    }
}

export type Resolver = (host: string) => Promise<LookupAddress[]>;

const systemResolver: Resolver = (host) =>
    new Promise((resolve, reject) => {
        dnsLookup(host, { all: true, verbatim: true }, (err, addresses) => (err ? reject(err) : resolve(addresses)));
    });

let resolver: Resolver = systemResolver;

/** Test-only: replace DNS resolution. Pass nothing to restore the system resolver. */
export function setResolverForTests(r?: Resolver): void {
    resolver = r ?? systemResolver;
}

/**
 * Full check: shape, then DNS. Every resolved address must be public. Returns the addresses so the
 * caller can see what was checked. Throws URL_NOT_ALLOWED when blocked, UPSTREAM_ERROR when DNS fails.
 */
export async function assertUrlAllowed(url: URL, field: string): Promise<LookupAddress[]> {
    assertUrlShape(url, field);
    const host = bareHost(url);
    if (isTestAllowed(url)) return [];
    if (isIP(host)) {
        if (isBlockedAddress(host)) throw notAllowed(field, "private, loopback, link-local and metadata addresses are not allowed");
        return [{ address: host, family: isIP(host) }];
    }
    let addresses: LookupAddress[];
    try {
        addresses = await resolver(host);
    } catch (e) {
        throw new ToolError("UPSTREAM_ERROR", `Could not resolve ${host}.`, { details: [{ field, issue: "DNS lookup failed" }], cause: e });
    }
    if (addresses.length === 0) throw notAllowed(field, "the host has no addresses");
    if (addresses.some((a) => isBlockedAddress(a.address))) {
        throw notAllowed(field, "the host resolves to a private, loopback, link-local or metadata address");
    }
    return addresses;
}

/** True when the URL passes the full check (for places that drop instead of throwing). */
export async function isUrlAllowed(url: string | URL): Promise<boolean> {
    try {
        await assertUrlAllowed(typeof url === "string" ? new URL(url) : url, "url");
        return true;
    } catch {
        return false;
    }
}

/**
 * A `lookup` for http/https.request: resolves, then refuses to connect when any address is blocked.
 * Because the socket connects to exactly the address validated here, a DNS answer that changes
 * between the URL check and the connection (DNS rebinding) cannot reach an internal address.
 * `allowAny` is set for test-allowlisted hosts.
 */
export function guardedLookup(allowAny: boolean) {
    return (
        hostname: string,
        options: { family?: number | string; all?: boolean } | number,
        callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
    ): void => {
        const all = typeof options === "object" && options?.all === true;
        resolver(hostname).then(
            (addresses) => {
                const usable = allowAny ? addresses : addresses.filter((a) => !isBlockedAddress(a.address));
                if (usable.length === 0 || (!allowAny && usable.length !== addresses.length)) {
                    const err = Object.assign(new Error(`Blocked address for ${hostname}`), { code: "EXTRACT_URL_NOT_ALLOWED" });
                    callback(err, "", 0);
                    return;
                }
                if (all) callback(null, usable);
                else callback(null, usable[0]!.address, usable[0]!.family);
            },
            (err: NodeJS.ErrnoException) => callback(err, "", 0),
        );
    };
}
