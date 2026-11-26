import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Page } from "playwright";

const require = createRequire(import.meta.url);
// Readability is CommonJS; inline its source into page.evaluate (no <script> tag, so page CSP can't block it).
const READABILITY_SRC = readFileSync(require.resolve("@mozilla/readability/Readability.js"), "utf8");

const MIN_CHARS = 200;
const MIN_RATIO = 0.1;
const MIN_ARTICLE_CHARS = 500;
const MIN_DEDUPE_LEN = 20;

const JUNK = `nav,header,footer,aside,form,script,style,noscript,iframe,svg,template,[role="navigation"],[role="banner"],[role="contentinfo"],[role="search"],[aria-hidden="true"],.cookie-banner,#cookie-consent,.modal`;
const MAIN = `main,article,[role="main"],#content,.content`;

// Runs in the browser. Kept as a string because tsconfig has no "DOM" lib.
const BROWSER_SCRIPT = `(() => {
  ${READABILITY_SRC}
  const BLOCK = "p,div,li,tr,br,h1,h2,h3,h4,h5,h6,section,article,pre,blockquote,dd,dt,table";
  // Detached nodes have no layout, so innerText would equal textContent (no line breaks). Add them by hand.
  const toText = (root) => {
    root.querySelectorAll(BLOCK).forEach((el) => el.after(document.createTextNode("\\n")));
    return root.textContent || "";
  };
  try {
    const article = new Readability(document.cloneNode(true)).parse();
    if (article && (article.textContent || "").trim().length >= ${MIN_ARTICLE_CHARS}) {
      const div = document.createElement("div");
      div.innerHTML = article.content || "";
      return toText(div);
    }
  } catch {}
  try {
    const doc = document.cloneNode(true);
    doc.querySelectorAll(${JSON.stringify(JUNK)}).forEach((el) => el.remove());
    return toText(doc.querySelector(${JSON.stringify(MAIN)}) || doc.body);
  } catch {
    return "";
  }
})()`;

// Only a bare counter/percentage line, e.g. "7,267,000+", "+5.4%". Prices ("$19") are kept.
const STAT_LINE = /^[+\-−]?[\d][\d.,]*\s*[%+]?$/;

export function tidyText(text: string): string {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of text.split("\n")) {
        const line = raw.replace(/[ \t ]+/g, " ").trim();
        if (!line) {
            if (out.length && out.at(-1) !== "") out.push("");
            continue;
        }
        if (STAT_LINE.test(line)) continue;
        if (line.length > MIN_DEDUPE_LEN) {
            if (seen.has(line)) continue;
            seen.add(line);
        }
        out.push(line);
    }
    return out.join("\n").trim();
}

export function isCleaningSafe(cleaned: string, raw: string): boolean {
    // Tiny pages (e.g. example.com) can't reach MIN_CHARS; require half the raw text instead.
    if (raw.length < MIN_CHARS) return cleaned.length >= raw.length * 0.5;
    // Normal/large pages must satisfy BOTH the absolute floor and the ratio.
    return cleaned.length >= MIN_CHARS && cleaned.length >= raw.length * MIN_RATIO;
}

export async function extractMainText(page: Page): Promise<string> {
    const raw = await page.locator("body").innerText().catch(() => "");
    let cleaned = "";
    try {
        cleaned = tidyText(await page.evaluate<string>(BROWSER_SCRIPT));
    } catch {
        // fall through to raw
    }
    return isCleaningSafe(cleaned, raw) ? cleaned : tidyText(raw);
}
