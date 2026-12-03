import { Configuration, PlaywrightCrawler, log, LogLevel } from "crawlee";
import { ToolError, cancelled, throwIfAborted } from "../../utils/errors.js";
import { createRouter, type ExtractedPage } from "./routes.js";
import { fetchDirect } from "./direct.js";
import { assertUrlAllowed } from "./url-guard.js";
import { installPageGuard } from "./browser-guard.js";

export type { ExtractedPage };

export interface ExtractScanResult {
    blocked: boolean;
    blockReason?: string | null;
    reasonCode?: string | null;
    /** ALLOW or SUSPICIOUS when not blocked. */
    verdict?: "ALLOW" | "SUSPICIOUS";
    /** The firewall's masked text. When present it replaces the page content that goes to the LLM. */
    sanitizedContent?: string;
}

export interface ExtractOptions {
    maxPages?: number;
    /** Aborting it tears the crawler down (closes the browser) and throws CANCELLED. */
    signal?: AbortSignal;
    /**
     * Input Firewall hook: called once with every page's content joined into one string (see joinPages), each page headed by a
     * "=== Page1 ===" line.
     * The MCP wrapper (mcp/mcp_tools/extract.ts, configureExtractRuntime) wires this to
     * InputFirewall.run() with source 'EXTERNAL' for the prompt-injection check.
     */
    scan?: (content: string) => Promise<ExtractScanResult | void>;
}

// ─── Limits (change here) ────────────────────────────────────────────────────
export const DEFAULT_MAX_PAGES = 3;
export const MAX_PAGES_CAP = 10;
export const MAX_START_URLS = 5;
export const MAX_CHARS_PER_PAGE = 100_000;
const NAVIGATION_TIMEOUT_SECS = 20;
const REQUEST_TIMEOUT_SECS = 30;
const TOTAL_TIMEOUT_MS = 60_000;

// URL firewall (SSRF): see url-guard.ts. Re-exported for callers and tests.
export { assertUrlAllowed } from "./url-guard.js";

/** Crawls the given URLs (same-host links only) and returns the extracted text. */
export async function extractContent(
    startUrls: string[],
    options: ExtractOptions = {}
): Promise<ExtractedPage[]> {
    // ── Validate input before launching a browser ──
    if (!Array.isArray(startUrls) || startUrls.length === 0) {
        throw new ToolError("INVALID_INPUT", "'urls' must contain at least one URL.", {
            details: [{ field: "urls", issue: "must be a non-empty array" }],
        });
    }
    if (startUrls.length > MAX_START_URLS) {
        throw new ToolError("INVALID_INPUT", `'urls' can contain at most ${MAX_START_URLS} URLs.`, {
            details: [{ field: "urls", issue: `at most ${MAX_START_URLS} URLs` }],
        });
    }

    const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES_CAP) {
        throw new ToolError("INVALID_INPUT", `'max_pages' must be an integer from 1 to ${MAX_PAGES_CAP}.`, {
            details: [{ field: "max_pages", issue: `must be 1 to ${MAX_PAGES_CAP}` }],
        });
    }

    const urls: string[] = [];
    throwIfAborted(options.signal); // no DNS lookups for a call that is already cancelled
    for (let i = 0; i < startUrls.length; i++) {
        const field = `urls.${i}`;
        let parsed: URL;
        try {
            parsed = new URL(String(startUrls[i]).trim());
        } catch {
            throw new ToolError("INVALID_INPUT", `'${startUrls[i]}' is not a valid URL.`, {
                details: [{ field, issue: "not a valid URL" }],
            });
        }
        await assertUrlAllowed(parsed, field);
        urls.push(parsed.href);
    }

    // ── Crawl ──
    const { signal } = options;
    throwIfAborted(signal); // don't launch a browser for a call that is already cancelled
    log.setLevel(LogLevel.OFF); // crawlee logs to stdout, which carries the MCP protocol

    const pages: ExtractedPage[] = [];
    const failures: { field?: string; issue: string }[] = [];
    const failureReasons: string[] = [];
    let refusedCount = 0;

    // ── Plain HTTP first: Google Docs/Sheets/Slides exports and non-HTML files need no browser ──
    const browserUrls: string[] = [];
    for (const url of urls) {
        throwIfAborted(signal);
        let result;
        try {
            result = await fetchDirect(url, MAX_CHARS_PER_PAGE, signal);
        } catch (e) {
            if (signal?.aborted) throw cancelled(e);
            throw e;
        }
        if (result.kind === "page") pages.push(result.page);
        else if (result.kind === "browser") browserUrls.push(url);
        else {
            if (result.issue.includes("not allowed")) refusedCount++;
            failures.push({ field: "urls", issue: result.issue });
            failureReasons.push(result.reason);
        }
    }

    // ── Browser crawl for HTML pages (follows same-host links up to the remaining page budget) ──
    const crawlBudget = maxPages - pages.length;
    let timedOut = false;
    if (browserUrls.length > 0 && crawlBudget > 0) {
        const crawler = new PlaywrightCrawler(
            {
                requestHandler: createRouter(pages, MAX_CHARS_PER_PAGE),
                failedRequestHandler: async ({ request }, error) => {
                    const refused = error instanceof ToolError && error.code === "URL_NOT_ALLOWED";
                    if (refused) refusedCount++;
                    failures.push({ field: "urls", issue: refused ? `${request.url} leads to an address that is not allowed` : `${request.url} could not be loaded` });
                    failureReasons.push(`${request.url}: ${error instanceof Error ? error.message : String(error)}`);
                },
                maxRequestsPerCrawl: crawlBudget,
                maxRequestRetries: 1,
                navigationTimeoutSecs: NAVIGATION_TIMEOUT_SECS,
                requestHandlerTimeoutSecs: REQUEST_TIMEOUT_SECS,
                headless: true,
                // Many sites (SPAs, docs editors) never fire "load"; the router waits for content instead
                preNavigationHooks: [
                    async ({ page, request }, gotoOptions) => {
                        // Every page (start URL or followed link) passes the URL firewall before navigation
                        try {
                            await assertUrlAllowed(new URL(request.url), "urls");
                        } catch (e) {
                            request.noRetry = true;
                            throw e;
                        }
                        await installPageGuard(page);
                        if (gotoOptions) gotoOptions.waitUntil = "domcontentloaded";
                    },
                ],
            },
            // In-memory storage, new per call: nothing written to disk, no data shared between calls
            new Configuration({ persistStorage: false })
        );

        const timer = setTimeout(() => {
            timedOut = true;
            void crawler.teardown();
        }, TOTAL_TIMEOUT_MS);

        // Cancelled by the client: stop crawling and close the browser right away
        const onAbort = () => void crawler.teardown();
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
            await crawler.run(browserUrls);
        } catch (e) {
            if (signal?.aborted) throw cancelled(e);
            const msg = e instanceof Error ? e.message : String(e);
            if (/executable doesn't exist|playwright install/i.test(msg)) {
                throw new ToolError("INTERNAL_ERROR", "Web extraction is not configured on the server.", { cause: e });
            }
            throw new ToolError("UPSTREAM_ERROR", "The page crawler failed.", { cause: e });
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
        }
    }

    // run() resolves normally after a teardown, so check again: partial pages are discarded
    throwIfAborted(signal);

    if (pages.length === 0) {
        if (timedOut) {
            throw new ToolError("TIMEOUT", `Extraction did not finish within ${TOTAL_TIMEOUT_MS / 1000}s.`);
        }
        if (refusedCount > 0 && refusedCount === failures.length) {
            throw new ToolError("URL_NOT_ALLOWED", "These URLs lead to private, local or internal addresses, so they were not read.", {
                details: failures,
            });
        }
        throw new ToolError("UPSTREAM_ERROR", "Could not load any of the given URLs.", {
            details: failures,
            cause: new Error(failureReasons.join("; ") || "no pages extracted"),
        });
    }

    const result = pages.slice(0, maxPages);

    // ── Send all pages to the Input Firewall once (source 'EXTERNAL') ──
    // The pages go in as one string, each headed by its page number. A BLOCK withholds every page.
    // Otherwise the LLM gets the firewall's masked text, and a SUSPICIOUS verdict marks the pages so the
    // host can warn the user.
    if (options.scan) {
        // The page title is page-controlled text too: it is scanned and masked with its page.
        const scanned = result.map((p) => ({ content: `${TITLE_PREFIX}${p.title.replace(/\s+/g, " ")}\n${p.content}` }));
        const verdict = await options.scan(joinPages(scanned));
        if (verdict?.blocked) {
            throw blocked(verdict.blockReason ?? verdict.reasonCode ?? "blocked by the Input Firewall");
        }
        const masked = verdict?.sanitizedContent === undefined ? undefined : splitPages(verdict.sanitizedContent, result.length);
        if (verdict?.sanitizedContent !== undefined && !masked) {
            // The masked text cannot be matched back to its pages: never fall back to the raw text.
            throw blocked("the masked text could not be matched to its pages");
        }
        return result.map((page, i) => ({
            ...page,
            ...(masked ? splitTitle(masked[i]!, page.url) : {}),
            ...(verdict?.verdict === "SUSPICIOUS" ? { firewall: "SUSPICIOUS" as const } : {}),
        }));
    }

    return result;
}

const TITLE_PREFIX = "Title: ";

/** Splits a masked page back into its masked title (first line) and text. Falls back to the URL as title. */
function splitTitle(masked: string, url: string): { title: string; content: string } {
    const nl = masked.indexOf("\n");
    const first = nl < 0 ? masked : masked.slice(0, nl);
    if (!first.startsWith(TITLE_PREFIX)) return { title: url, content: masked };
    return { title: first.slice(TITLE_PREFIX.length).trim() || url, content: nl < 0 ? "" : masked.slice(nl + 1) };
}

function blocked(issue: string): ToolError {
    return new ToolError(
        "CONTENT_BLOCKED",
        "The Input Firewall blocked the content of these pages as unsafe, so nothing was returned.",
        { details: [{ field: "pages", issue }] },
    );
}

// A digit glued to a word ("Page1") is left alone by the firewall; a free-standing number ("Page 1", "of 3")
// is masked, so the header has no total and no space.
const PAGE_HEADER = /^=== Page(\d+) ===$/gm;

const pageHeader = (i: number) => `=== Page${i + 1} ===`;

/** All pages as one string: a page header line, then the page text; pages separated by a blank line. */
export function joinPages(pages: readonly { content: string }[]): string {
    return pages.map((p, i) => `${pageHeader(i)}\n${p.content}`).join("\n\n");
}

/**
 * Cuts the firewall's masked text back into one text per page. Returns undefined unless the headers appear
 * exactly once each, in order (a page that fakes a header makes the count wrong, so it is rejected).
 */
export function splitPages(masked: string, total: number): string[] | undefined {
    const headers = [...masked.matchAll(PAGE_HEADER)];
    if (headers.length !== total) return undefined;
    const out: string[] = [];
    for (let i = 0; i < total; i++) {
        const h = headers[i]!;
        if (h[0] !== pageHeader(i)) return undefined;
        const start = h.index + h[0].length + 1;
        const next = headers[i + 1];
        const end = next ? next.index : masked.length;
        const text = masked.slice(start, end);
        out.push(next && text.endsWith("\n\n") ? text.slice(0, -2) : text);
    }
    return out;
}
