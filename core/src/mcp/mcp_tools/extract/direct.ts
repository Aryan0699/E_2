import http from "node:http";
import https from "node:https";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Readable } from "node:stream";
import { ToolError } from "../../utils/errors.js";
import { toPage, type ExtractedPage } from "./routes.js";
import { assertUrlAllowed, guardedLookup, isTestAllowed } from "./url-guard.js";

const FETCH_TIMEOUT_MS = 60_000; // large Google Docs exports can take 20s+ before the first byte
const USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** Result of trying a URL without a browser. */
export type DirectResult =
    | { kind: "page"; page: ExtractedPage }
    | { kind: "browser" } // HTML: needs the crawler
    | { kind: "failed"; issue: string; reason: string };

/**
 * Google Docs/Sheets/Slides editors draw content on a canvas and never finish loading,
 * so a public link is rewritten to its plain-text export instead.
 */
export function googleExportUrl(url: URL): string | null {
    if (url.hostname !== "docs.google.com") return null;
    const m = url.pathname.match(/^\/(document|spreadsheets|presentation)\/d\/([A-Za-z0-9_-]+)/);
    if (!m) return null;
    const [, kind, id] = m;
    const base = `https://docs.google.com/${kind}/d/${id}`;
    if (kind === "document") return `${base}/export?format=txt`;
    if (kind === "presentation") return `${base}/export/txt`;
    // Sheets: keep the selected tab (gid may be in the query or the hash)
    const gid = url.searchParams.get("gid") ?? url.hash.match(/gid=(\d+)/)?.[1];
    return `${base}/export?format=csv${gid ? `&gid=${gid}` : ""}`;
}

const TEXT_TYPES = /^(text\/(?!html)|application\/(json|xml|csv|[\w.+-]*\+(json|xml))|application\/javascript)/i;

/**
 * Fetches a URL with plain HTTP. Text-like responses (plain text, JSON, CSV, XML, Google exports)
 * are returned directly; HTML is handed to the browser crawler; other files are reported as unsupported.
 */
export async function fetchDirect(rawUrl: string, maxChars: number, signal?: AbortSignal): Promise<DirectResult> {
    const original = new URL(rawUrl);
    const exportUrl = googleExportUrl(original);
    const target = exportUrl ?? rawUrl;

    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    let res: GuardedResponse;
    try {
        res = await guardedFetch(target, signal ? AbortSignal.any([signal, timeout]) : timeout);
    } catch (e) {
        if (signal?.aborted) throw e;
        // A redirect or address the URL firewall refused: never hand it to the browser
        if (e instanceof ToolError && e.code === "URL_NOT_ALLOWED") {
            return { kind: "failed", issue: `${rawUrl} leads to an address that is not allowed`, reason: `${rawUrl}: ${e.message}` };
        }
        // A plain fetch can fail where a browser succeeds (bot checks, TLS quirks): let the crawler try
        if (!exportUrl) return { kind: "browser" };
        return { kind: "failed", issue: `${rawUrl} could not be loaded`, reason: errMsg(e) };
    }

    const finalUrl = new URL(res.url);
    if (exportUrl && (finalUrl.hostname === "accounts.google.com" || res.status === 401 || res.status === 403)) {
        res.cancel();
        return {
            kind: "failed",
            issue: `${rawUrl} is not publicly shared`,
            reason: `${rawUrl}: Google requires sign-in; set sharing to "Anyone with the link"`,
        };
    }
    if (!res.ok) {
        res.cancel();
        // Some sites answer bots with 403/429 but serve a browser fine
        if (!exportUrl && [401, 403, 429, 503].includes(res.status)) return { kind: "browser" };
        return { kind: "failed", issue: `${rawUrl} returned HTTP ${res.status}`, reason: `${rawUrl}: HTTP ${res.status}` };
    }

    const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();

    if (!exportUrl && (contentType === "" || contentType.includes("html"))) {
        res.cancel();
        return { kind: "browser" };
    }

    if (exportUrl || TEXT_TYPES.test(contentType)) {
        let text = await res.text();
        let sourceType: ExtractedPage["sourceType"] = exportUrl ? "document" : "file";
        if (contentType.includes("json")) {
            sourceType = "web2_api";
            try {
                text = JSON.stringify(JSON.parse(text), null, 2);
            } catch {
                /* keep raw text */
            }
        }
        text = text.replace(/^﻿/, "").trim();
        const title = exportUrl ? titleFromDisposition(res.headers.get("content-disposition")) ?? rawUrl : rawUrl;
        return { kind: "page", page: toPage(rawUrl, sourceType, title, text, maxChars) };
    }

    res.cancel();
    return {
        kind: "failed",
        issue: `${rawUrl} is a ${contentType} file, which is not supported`,
        reason: `${rawUrl}: unsupported content type ${contentType}`,
    };
}

function titleFromDisposition(header: string | null): string | null {
    if (!header) return null;
    const star = header.match(/filename\*=UTF-8''([^;]+)/i);
    const name = star ? decodeURIComponent(star[1]!) : header.match(/filename="([^"]+)"/i)?.[1];
    return name ? name.replace(/\.(txt|csv)$/i, "") : null;
}

function errMsg(e: unknown): string {
    return e instanceof Error ? (e.cause instanceof Error ? `${e.message}: ${e.cause.message}` : e.message) : String(e);
}

// ─── Guarded HTTP client ─────────────────────────────────────────────────────
// fetch() cannot pin the connection to the address that was checked, so plain HTTP goes through
// node:http/https with guardedLookup: the socket connects only to addresses that passed the URL
// firewall, and every redirect hop is checked again before it is followed.

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 10 * 1024 * 1024;

export interface GuardedResponse {
    status: number;
    ok: boolean;
    /** Final URL after redirects. */
    url: string;
    headers: { get(name: string): string | null };
    text(): Promise<string>;
    cancel(): void;
}

export async function guardedFetch(url: string, signal: AbortSignal): Promise<GuardedResponse> {
    let current = new URL(url);
    for (let hop = 0; ; hop++) {
        await assertUrlAllowed(current, hop === 0 ? "urls" : "redirect");
        const body = await requestOnce(current, signal);
        const status = body.statusCode ?? 0;
        const headers = body.headers;
        const location = headers.location;
        if (status >= 300 && status < 400 && typeof location === "string") {
            body.destroy();
            if (hop >= MAX_REDIRECTS) {
                throw new ToolError("UPSTREAM_ERROR", `Too many redirects (more than ${MAX_REDIRECTS}).`);
            }
            current = new URL(location, current);
            continue;
        }
        const finalUrl = current.href;
        return {
            status,
            ok: status >= 200 && status < 300,
            url: finalUrl,
            headers: {
                get(name: string) {
                    const v = headers[name.toLowerCase()];
                    return v === undefined ? null : Array.isArray(v) ? v.join(", ") : v;
                },
            },
            text: () => readText(decode(body, headers["content-encoding"]), headers["content-type"]),
            cancel: () => body.destroy(),
        };
    }
}

type Requester = (url: URL, signal: AbortSignal) => Promise<http.IncomingMessage>;
let requester: Requester = requestOnceReal;

/** Test-only: replace the single-hop HTTP request (redirect handling and URL checks still run). */
export function setRequesterForTests(r?: Requester): void {
    requester = r ?? requestOnceReal;
}

function requestOnce(url: URL, signal: AbortSignal): Promise<http.IncomingMessage> {
    return requester(url, signal);
}

function requestOnceReal(url: URL, signal: AbortSignal): Promise<http.IncomingMessage> {
    const client = url.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
        const req = client.request(
            url,
            {
                method: "GET",
                headers: { "user-agent": USER_AGENT, accept: "*/*", "accept-encoding": "gzip, deflate, br" },
                lookup: guardedLookup(isTestAllowed(url)) as never,
                signal,
            },
            resolve,
        );
        req.on("error", (e: NodeJS.ErrnoException) => {
            if (e.code === "EXTRACT_URL_NOT_ALLOWED") {
                reject(new ToolError("URL_NOT_ALLOWED", "This URL is not allowed.", {
                    details: [{ field: "urls", issue: "the host resolves to a private, loopback, link-local or metadata address" }],
                    cause: e,
                }));
            } else reject(e);
        });
        req.end();
    });
}

function decode(body: Readable, encoding: string | string[] | undefined): Readable {
    const enc = (Array.isArray(encoding) ? encoding[0] : encoding)?.trim().toLowerCase();
    if (enc === "gzip" || enc === "x-gzip") return body.pipe(createGunzip());
    if (enc === "deflate") return body.pipe(createInflate());
    if (enc === "br") return body.pipe(createBrotliDecompress());
    return body;
}

async function readText(stream: Readable, contentType: string | undefined): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        size += buf.length;
        if (size > MAX_BODY_BYTES) {
            stream.destroy();
            chunks.push(buf.subarray(0, buf.length - (size - MAX_BODY_BYTES)));
            break;
        }
        chunks.push(buf);
    }
    const charset = contentType?.match(/charset=([^;]+)/i)?.[1]?.trim().replace(/^"|"$/g, "") ?? "utf-8";
    let decoder: TextDecoder;
    try {
        decoder = new TextDecoder(charset);
    } catch {
        decoder = new TextDecoder("utf-8");
    }
    return decoder.decode(Buffer.concat(chunks));
}
