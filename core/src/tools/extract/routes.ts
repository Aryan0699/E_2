import { createPlaywrightRouter } from 'crawlee';

export const router = createPlaywrightRouter();

router.addDefaultHandler(async ({ request, page, response, enqueueLinks, pushData, log }) => {
    const url = request.loadedUrl ?? request.url;
    const contentType = response?.headers()['content-type'] ?? '';

    // 1. If the link is a Web2 JSON API, capture the JSON payload directly
    if (contentType.includes('application/json')) {
        const jsonData = await response!.json();
        log.info(`[API] Extracted JSON from: ${url}`);
        await pushData({
            url,
            sourceType: 'web2_api',
            title: url,
            content: JSON.stringify(jsonData, null, 2),
        });
        return;
    }

    // 2. Otherwise, extract rendered webpage text and crawl internal links
    const title = await page.title();
    const content = await page.locator('body').innerText();
    log.info(`[WEB] Extracted page: "${title}" (${url})`);

    await pushData({
        url,
        sourceType: 'webpage',
        title,
        content,
    });

    await enqueueLinks({
        strategy: 'same-hostname',
        exclude: ['**/*.pdf'],
    });
});
