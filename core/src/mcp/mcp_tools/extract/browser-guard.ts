import type { Page, Response } from "playwright";
import { ToolError } from "../../utils/errors.js";
import { assertUrlAllowed, assertUrlShape, isBlockedAddress, isTestAllowed, isUrlAllowed } from "./url-guard.js";

/**
 * URL firewall inside the headless browser. Two layers:
 *  1. Before: every request the page makes (document, script, XHR, image, iframe ...) is checked
 *     with the full URL check (scheme, port, DNS → public addresses only) and aborted when blocked.
 *     WebSockets are refused and service workers are disabled (their traffic bypasses routing).
 *  2. After: Playwright does not route redirect targets or see DNS changes, so the server address of
 *     every response is checked too. A page with any response from a blocked address is discarded,
 *     so nothing read from an internal service can reach the model.
 */

interface PageGuardState {
    /** Requests refused before they were sent (harmless: nothing was fetched). */
    aborted: string[];
    /** Responses that came from a disallowed URL or address (the page must be discarded). */
    leaked: string[];
}

const states = new WeakMap<Page, PageGuardState>();

function hostPort(raw: string): string {
    try {
        const u = new URL(raw);
        return `${u.protocol}//${u.host}`;
    } catch {
        return "(invalid URL)";
    }
}

/** Installs request interception on a page. Safe to call more than once per page. */
export async function installPageGuard(page: Page): Promise<void> {
    if (states.has(page)) return;
    const state: PageGuardState = { aborted: [], leaked: [] };
    states.set(page, state);

    await page.addInitScript(() => {
        try {
            Object.defineProperty(Navigator.prototype, "serviceWorker", { get: () => undefined, configurable: true });
        } catch {
            /* ignore */
        }
    });

    await page.routeWebSocket(/.*/, (ws) => {
        state.aborted.push(`websocket ${hostPort(ws.url())}`);
        void ws.close();
    });

    await page.route("**/*", async (route) => {
        const url = route.request().url();
        if (!/^https?:/i.test(url)) return route.continue(); // data:, blob: stay inside the browser
        if (await isUrlAllowed(url)) return route.continue();
        state.aborted.push(hostPort(url));
        return route.abort("blockedbyclient");
    });

    page.on("response", (response) => {
        void checkResponse(response, state);
    });
}

async function checkResponse(response: Response, state: PageGuardState): Promise<void> {
    const url = response.url();
    if (!/^https?:/i.test(url)) return;
    let parsed: URL;
    try {
        parsed = new URL(url);
        assertUrlShape(parsed, "url"); // redirect targets never went through the route handler
    } catch {
        state.leaked.push(hostPort(url));
        return;
    }
    if (isTestAllowed(parsed)) return;
    try {
        await assertUrlAllowed(parsed, "url");
    } catch {
        state.leaked.push(hostPort(url));
        return;
    }
    const addr = await response.serverAddr().catch(() => null);
    if (addr && isBlockedAddress(addr.ipAddress)) state.leaked.push(`${hostPort(url)} (${addr.ipAddress})`);
}

/**
 * Throws URL_NOT_ALLOWED when the page (or anything it loaded) came from a disallowed URL or address,
 * including a redirect target. `main` is the navigation response; it is checked here directly because
 * the response listener runs asynchronously.
 */
export async function assertPageClean(page: Page, main: Response | null | undefined): Promise<void> {
    const state = states.get(page) ?? { aborted: [], leaked: [] };
    if (main) await checkResponse(main, state);
    if (state.leaked.length > 0) {
        throw new ToolError("URL_NOT_ALLOWED", "This page redirected to or loaded content from a private or internal address, so it was discarded.", {
            details: [{ field: "urls", issue: "content came from a private, loopback, link-local or metadata address" }],
        });
    }
}

/** Requests the guard refused on this page (for logs/tests). */
export function abortedRequests(page: Page): readonly string[] {
    return states.get(page)?.aborted ?? [];
}
