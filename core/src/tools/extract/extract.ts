import { Dataset, PlaywrightCrawler } from 'crawlee';
import { router } from './routes.ts';

export interface ExtractOptions {
    maxPages?: number;
    exportFormat?: 'json' | 'csv' | 'both';
}

export async function extractContent(startUrls: string[], options: ExtractOptions = {}) {
    const { maxPages = 1000, exportFormat = 'json' } = options;

    const crawler = new PlaywrightCrawler({
        requestHandler: router,
        maxRequestsPerCrawl: maxPages,
    });

    await crawler.run(startUrls);

    // Export merged output into storage/key_value_stores/default/OUTPUT.{json,csv}
    if (exportFormat === 'json' || exportFormat === 'both') {
        await Dataset.exportToJSON('OUTPUT');
    }
    if (exportFormat === 'csv' || exportFormat === 'both') {
        await Dataset.exportToCSV('OUTPUT');
    }

    const { items } = await crawler.getData();
    return items;
}
