import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { sniffFileType } from '../http/controllers/upload.controller.js';
import { HttpError } from '../http/errors.js';

export interface DocumentPage {
  readonly pageNumber: number;
  readonly text: string;
  readonly method: 'digital' | 'ocr';
  readonly confidence: number | null;
}

export interface ExtractedDocument {
  readonly kind: 'image' | 'pdf' | 'text';
  readonly pages: readonly DocumentPage[];
  readonly warnings: readonly string[];
}

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const MAX_PAGES = 20;
const MAX_PIXELS = 20_000_000;
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_CHARS = 100_000;

function normalize(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
}

function validateSize(file: Buffer): void {
  if (file.length > MAX_BYTES) throw new HttpError(413, 'DOCUMENT_TOO_LARGE', 'Attachment is too large');
}

function checkImageDimensions(file: Buffer, png: boolean): void {
  let width = 0;
  let height = 0;
  if (png && file.length >= 33 && file.readUInt32BE(8) === 13 && file.toString('ascii', 12, 16) === 'IHDR') {
    width = file.readUInt32BE(16);
    height = file.readUInt32BE(20);
  } else if (!png) {
    // JPEG dimensions live in a Start of Frame segment before the scan.
    for (let offset = 2; offset < file.length && file[offset] === 0xff;) {
      while (file[offset] === 0xff) offset++;
      const marker = file[offset++];
      if (marker === undefined || marker === 0xda || marker === 0xd9 || offset + 2 > file.length) break;
      const length = file.readUInt16BE(offset);
      if (length < 2 || offset + length > file.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
        height = file.readUInt16BE(offset + 3);
        width = file.readUInt16BE(offset + 5);
        break;
      }
      offset += length;
    }
  }
  if (!width || !height) throw new HttpError(422, 'DOCUMENT_INVALID_IMAGE', 'The image could not be decoded');
  if (width * height > MAX_PIXELS) throw new HttpError(413, 'DOCUMENT_TOO_MANY_PIXELS', 'The image dimensions are too large');
}

async function command(executable: string, args: string[], signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  try {
    const { stdout } = await run(executable, args, {
      encoding: 'utf8', timeout: 15_000, maxBuffer: 2 * 1024 * 1024, killSignal: 'SIGKILL',
      ...(signal ? { signal } : {}),
      env: {
        PATH: process.env.PATH,
        LANG: 'C.UTF-8',
        TESSDATA_PREFIX: process.env.TESSDATA_PREFIX,
        LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
        OMP_THREAD_LIMIT: '1',
      },
    });
    return stdout;
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HttpError(503, 'DOCUMENT_ENGINE_UNAVAILABLE', 'Document OCR is unavailable on the server');
    }
    throw new HttpError(422, 'DOCUMENT_EXTRACTION_FAILED', 'The attachment could not be read within the processing limits');
  }
}

async function temporary<T>(work: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'chat-document-'));
  try {
    return await work(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function ocr(path: string, pageNumber: number, signal?: AbortSignal): Promise<DocumentPage> {
  const output = await command('tesseract', [path, 'stdout', 'tsv'], signal);
  const lines = new Map<string, string[]>();
  let confidenceTotal = 0;
  let words = 0;
  for (const row of output.split('\n').slice(1)) {
    const columns = row.split('\t');
    const word = columns.slice(11).join('\t').trim();
    const confidence = Number(columns[10]);
    if (columns[0] !== '5' || !word || !Number.isFinite(confidence) || confidence < 0 || confidence > 100) continue;
    const key = columns.slice(1, 5).join(':');
    const line = lines.get(key) ?? [];
    line.push(word);
    lines.set(key, line);
    confidenceTotal += confidence;
    words++;
  }
  return {
    pageNumber,
    text: normalize([...lines.values()].map((line) => line.join(' ')).join('\n')),
    method: 'ocr',
    confidence: words ? confidenceTotal / words : null,
  };
}

export async function extractImage(file: Buffer, signal?: AbortSignal): Promise<ExtractedDocument> {
  validateSize(file);
  const type = sniffFileType(file);
  if (type !== 'image/png' && type !== 'image/jpeg') {
    throw new HttpError(415, 'DOCUMENT_UNSUPPORTED', 'Attach a PNG, JPEG, or PDF file');
  }
  checkImageDimensions(file, type === 'image/png');
  const page = await temporary(async (directory) => {
    const path = join(directory, type === 'image/png' ? 'image.png' : 'image.jpg');
    await writeFile(path, file, { mode: 0o600 });
    return ocr(path, 1, signal);
  });
  return { kind: 'image', pages: [page], warnings: page.text ? [] : ['No readable text on page 1.'] };
}

export async function extractPdf(file: Buffer, signal?: AbortSignal): Promise<ExtractedDocument> {
  validateSize(file);
  if (sniffFileType(file) !== 'application/pdf') throw new HttpError(415, 'DOCUMENT_UNSUPPORTED', 'Attach a valid PDF file');
  signal?.throwIfAborted();
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const root = dirname(require.resolve('pdfjs-dist/package.json'));
  signal?.throwIfAborted();
  const task = getDocument({
    data: Uint8Array.from(file),
    useSystemFonts: false,
    verbosity: 0,
    useWorkerFetch: false,
    stopAtErrors: true,
    standardFontDataUrl: join(root, 'standard_fonts') + sep,
    cMapUrl: join(root, 'cmaps') + sep,
    wasmUrl: join(root, 'wasm') + sep,
  });
  let cleanup: Promise<void> | undefined;
  const destroy = () => (cleanup ??= task.destroy());
  const abort = () => { void destroy().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  const pages: DocumentPage[] = [];
  try {
    const pdf = await task.promise;
    if (pdf.numPages > MAX_PAGES) throw new HttpError(413, 'DOCUMENT_TOO_MANY_PAGES', `PDF attachments are limited to ${MAX_PAGES} pages`);
    let chars = 0;
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      signal?.throwIfAborted();
      const page = await pdf.getPage(pageNumber);
      const { items } = await page.getTextContent();
      // Preserve the PDF's text stream order, including column order when the
      // author encoded it that way. Position changes recover implicit line breaks.
      let text = '';
      let previous: { y: number; right: number } | undefined;
      for (const item of items) {
        if (!('str' in item)) continue;
        const [,,,, x, y] = item.transform;
        if (text && !/\s$/.test(text) && x !== undefined && y !== undefined && previous) {
          if (Math.abs(y - previous.y) > Math.max(2, item.height * 0.5)) text += '\n';
          else if (x - previous.right > Math.max(1, item.height * 0.15)) text += ' ';
        }
        text += item.str + (item.hasEOL ? '\n' : '');
        previous = x === undefined || y === undefined ? undefined : { y, right: x + item.width };
        if (chars + text.length > MAX_TEXT_CHARS) throw new HttpError(413, 'DOCUMENT_TEXT_TOO_LONG', 'The PDF contains too much text');
      }
      chars += text.length;
      pages.push({ pageNumber, text: normalize(text), method: 'digital', confidence: null });
      page.cleanup();
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof HttpError) throw error;
    throw new HttpError(422, 'DOCUMENT_INVALID_PDF', 'The PDF is damaged or password protected');
  } finally {
    signal?.removeEventListener('abort', abort);
    await destroy();
  }

  const sparse = pages.filter((page) => (page.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 12);
  if (sparse.length) {
    await temporary(async (directory) => {
      const input = join(directory, 'input.pdf');
      await writeFile(input, file, { mode: 0o600 });
      for (const page of sparse) {
        const number = String(page.pageNumber);
        const output = join(directory, 'page');
        await command('pdftoppm', ['-f', number, '-l', number, '-scale-to', '2400', '-singlefile', '-png', input, output], signal);
        const image = output + '.png';
        const scanned = await ocr(image, page.pageNumber, signal);
        if (scanned.text.length > page.text.length) pages[page.pageNumber - 1] = scanned;
      }
    });
  }
  if (pages.reduce((total, page) => total + page.text.length, 0) > MAX_TEXT_CHARS) {
    throw new HttpError(413, 'DOCUMENT_TEXT_TOO_LONG', 'The PDF contains too much text');
  }
  return { kind: 'pdf', pages, warnings: pages.filter((page) => !page.text).map((page) => `No readable text on page ${page.pageNumber}.`) };
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export async function extractTextDocument(
  file: Buffer,
  mimeType: 'text/plain' | 'text/markdown' | 'application/json',
  signal?: AbortSignal,
): Promise<ExtractedDocument> {
  validateSize(file);
  signal?.throwIfAborted();
  let raw: string;
  try {
    raw = utf8Decoder.decode(file);
  } catch {
    throw new HttpError(415, 'DOCUMENT_UNSUPPORTED', 'Attach a valid UTF-8 text, Markdown, or JSON file');
  }
  if (raw.includes('\0')) {
    throw new HttpError(415, 'DOCUMENT_UNSUPPORTED', 'Attach a valid UTF-8 text, Markdown, or JSON file');
  }
  if (mimeType === 'application/json') {
    try {
      JSON.parse(raw);
    } catch {
      throw new HttpError(415, 'DOCUMENT_UNSUPPORTED', 'Attach a valid JSON file');
    }
  }
  const text = normalize(raw);
  if (text.length > MAX_TEXT_CHARS) {
    throw new HttpError(413, 'DOCUMENT_TEXT_TOO_LONG', 'The document contains too much text');
  }
  return {
    kind: 'text',
    pages: [{ pageNumber: 1, text, method: 'digital', confidence: null }],
    warnings: text ? [] : ['The document is empty.'],
  };
}
