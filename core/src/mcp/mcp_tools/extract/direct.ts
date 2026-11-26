import { toPage, type ExtractedPage } from "./routes.js";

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
    let res: Response;
    try {
        res = await fetch(target, {
            redirect: "follow",
            headers: { "user-agent": USER_AGENT, accept: "*/*" },
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
    } catch (e) {
        if (signal?.aborted) throw e;
        // A plain fetch can fail where a browser succeeds (bot checks, TLS quirks): let the crawler try
        if (!exportUrl) return { kind: "browser" };
        return { kind: "failed", issue: `${rawUrl} could not be loaded`, reason: errMsg(e) };
    }

    const finalUrl = new URL(res.url || target);
    if (exportUrl && (finalUrl.hostname === "accounts.google.com" || res.status === 401 || res.status === 403)) {
        await res.body?.cancel();
        return {
            kind: "failed",
            issue: `${rawUrl} is not publicly shared`,
            reason: `${rawUrl}: Google requires sign-in; set sharing to "Anyone with the link"`,
        };
    }
    if (!res.ok) {
        await res.body?.cancel();
        // Some sites answer bots with 403/429 but serve a browser fine
        if (!exportUrl && [401, 403, 429, 503].includes(res.status)) return { kind: "browser" };
        return { kind: "failed", issue: `${rawUrl} returned HTTP ${res.status}`, reason: `${rawUrl}: HTTP ${res.status}` };
    }

    const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();

    if (!exportUrl && (contentType === "" || contentType.includes("html"))) {
        await res.body?.cancel();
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

    await res.body?.cancel();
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
