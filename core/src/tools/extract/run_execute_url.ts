import { extractContent } from './extract.js';

async function main() {
    const testUrls = [
        'https://docs.google.com/document/d/1K5NDY8VsTZaUevvlGzgiMmCgkooxywC8nZmHWVPBntI/edit?tab=t.f6x0gnqwg17k',
        'https://api.coingecko.com/api/v3/ping',
    ];

    const results = await extractContent(testUrls, {
        maxPages: 1000,
        exportFormat: 'json',
    });

    console.log(`\nDone! Extracted ${results.length} item(s).`);
    console.log('Combined file saved at: storage/key_value_stores/default/OUTPUT.json');
}

main().catch(console.error);
