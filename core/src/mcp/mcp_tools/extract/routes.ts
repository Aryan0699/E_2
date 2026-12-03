import { createPlaywrightRouter } from "crawlee";
import { extractMainText } from "./clean.js";
import { assertPageClean } from "./browser-guard.js";

export interface ExtractedPage {
    url: string;
    sourceType: "web2_api" | "webpage" | "document" | "file";
    title: string;
    content: string;
    truncated: boolean;
    /** Set by the Input Firewall scan when the page looked like instructions to the assistant. */
    firewall?: "SUSPICIOUS";
}

export function toPage(
    url: string,
    sourceType: ExtractedPage["sourceType"],
    title: string,
    text: string,
    maxChars: number
): ExtractedPage {
    const truncated = text.length > maxChars;
    return { url, sourceType, title, content: truncated ? text.slice(0, maxChars) : text, truncated };
}

/** Builds a router that collects pages into `pages` (a fresh array per call, so runs never mix). */
export function createRouter(pages: ExtractedPage[], maxChars: number) {
    const router = createPlaywrightRouter();

    router.addDefaultHandler(async ({ request, page, response, enqueueLinks }) => {
        const url = request.loadedUrl ?? request.url;
        const contentType = response?.headers()["content-type"] ?? "";

        // 0. URL firewall: discard the page if it (or a redirect) came from a private/internal address
        await assertPageClean(page, response);

        // 1. Web2 JSON API: capture the payload directly
        if (response && contentType.includes("application/json")) {
            let text: string;
            try {
                text = JSON.stringify(await response.json(), null, 2);
            } catch {
                text = await response.text();
            }
            pages.push(toPage(url, "web2_api", url, text, maxChars));
            return;
        }

        // 2. Rendered webpage: give client-side rendering a moment to settle (best effort), then read the text
        await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
        const title = await page.title();
        const content = await extractMainText(page);
        await assertPageClean(page, response); // late subresources/redirects seen while rendering
        pages.push(toPage(url, "webpage", title, content, maxChars));

        await enqueueLinks({
            strategy: "same-hostname",
            exclude: ["**/*.pdf"],
            // Followed links are checked again in preNavigationHooks; drop obvious refusals early
            transformRequestFunction: (req) => (/^https?:/i.test(req.url) ? req : false),
        });
    });

    return router;
}