# Prompt attachments, document extraction and external-content scanning

**Dated analysis:** Model, threshold, test and extraction claims in this document reflect the snapshot when it was written. For the 4 December 2026 firewall configuration and measured results, see [the current technical guide](../../input_firewall/INPUT_FIREWALL_GUIDE.md) and [final evaluation](../../input_firewall/eval/result_final/REPORT.md).

## 1. Purpose & scope

This module covers how files reach a chat turn and how their text is turned into evidence for the model:

1. Upload: `POST /chat/uploads` stores a PNG/JPEG/PDF in server memory and returns an `uploadId`.
2. Consume: `chat.send` (WebSocket) names up to four `uploadId`s. `ChatService` takes them one-shot and extracts text (digital PDF text via `pdfjs-dist`; scanned pages and images via Tesseract OCR, with Poppler `pdftoppm` rasterizing PDF pages).
3. Scan: the typed text is scanned by the input firewall as source `USER`; the combined attachment text is scanned as source `EXTERNAL`. Only the firewall's sanitized output reaches the agent.
4. Web extraction (`extract` MCP tool) also calls the firewall with `EXTERNAL`, but, unlike attachments, **the verdict is advisory only** (see section 6 and section 8).

The firewall internals (stages, thresholds, compute cost) are in [firewall.md](./firewall.md). This file is the attachment-specific contract. Every claim below was read from the code at the listed lines on branch `single_agent_and_planner_agent` (1 December 2026) unless marked **unverified**.

### Files covered

| File | Lines | Role |
|---|---:|---|
| [core/src/http/routes/upload.routes.ts](../../core/src/http/routes/upload.routes.ts) | 26 | Routes `POST /chat/uploads`, `GET /chat/uploads/capacity`, `DELETE /chat/uploads/:uploadId`; auth first, then `express.raw` with a 10 MiB cap |
| [core/src/http/controllers/upload.controller.ts](../../core/src/http/controllers/upload.controller.ts) | 85 | `sniffFileType` (magic bytes), upload/capacity/discard handlers, chat ownership check |
| [core/src/http/services/upload-store.ts](../../core/src/http/services/upload-store.ts) | 179 | In-memory `UploadStore`: TTL, per-user and per-chat counts, 200 MiB aggregate guard, atomic `takeMany` |
| [core/src/chat/document-extraction.ts](../../core/src/chat/document-extraction.ts) | 214 | `extractImage`, `extractPdf`, OCR via `tesseract`, rasterization via `pdftoppm`, size/page/pixel/text limits |
| [core/src/chat/chat.service.ts](../../core/src/chat/chat.service.ts) | 529 | Orchestrates extract, USER scan, EXTERNAL scan, evidence JSON, seed-word review |
| [core/src/http/ws/handlers/chat.handlers.ts](../../core/src/http/ws/handlers/chat.handlers.ts) | n/a | `chat.send` schema: `uploadId` or `uploadIds` (1..4), not both |
| [core/src/mcp/mcp_tools/extract.ts](../../core/src/mcp/mcp_tools/extract.ts) | 117 | Firewall scan hook for the web `extract` tool (`createExtractScan`) |
| [core/src/mcp/mcp_tools/extract/extract.ts](../../core/src/mcp/mcp_tools/extract/extract.ts) | 179 | Playwright/Crawlee crawler, limits, calls `options.scan` |
| [core/src/mcp/host_runtime.ts](../../core/src/mcp/host_runtime.ts) | n/a | `lazyExtractFirewall`: builds a firewall container (own Python worker) inside the MCP process |
| [core/test/http/routes/upload.routes.test.ts](../../core/test/http/routes/upload.routes.test.ts), [core/test/unit/chat/chat.service.test.ts](../../core/test/unit/chat/chat.service.test.ts), [core/test/mcp/extract-firewall.test.ts](../../core/test/mcp/extract-firewall.test.ts) | 9 / 28 / 16 tests | See section 9 |

("n/a" = file not line-counted; the section cites only the lines read.)

---

## 2. Upload path

### 2.1 Endpoints ([upload.routes.ts](../../core/src/http/routes/upload.routes.ts))

| Route | Behaviour |
|---|---|
| `POST /chat/uploads?chatSessionId=<uuid>` | `authenticate(['user'])` runs **before** the body is read (so unauthenticated clients cannot make the server buffer 10 MB). Body is raw bytes of any Content-Type (`express.raw({type: () => true, limit: 10 MiB})`); larger bodies get 413 from Express. Response 201 `{uploadId, mimeType, size, expiresAt}`. |
| `GET /chat/uploads/capacity?chatSessionId=` | `{remaining}`: attachments the chat may still take (`10 - sessionCount`). `Cache-Control: no-store`. 503 `CHAT_SCOPE_UNAVAILABLE` when no ownership checker is wired. |
| `DELETE /chat/uploads/:uploadId?chatSessionId=` | Discards a **pending** upload that belongs to this user and chat (204 even if unknown, so ids cannot be probed). Consumed uploads cannot be released. |

### 2.2 Type detection ([upload.controller.ts:17-26](../../core/src/http/controllers/upload.controller.ts))

The file type comes from magic bytes, never from the client Content-Type: PNG (8-byte signature), JPEG (`FF D8 FF`), WebP (`RIFF....WEBP`), GIF (`GIF87a/89a`), PDF (`%PDF-`). Anything else is 415. With a chat scope (always the case when `assertChatOwner` is wired, which is the server's configuration) GIF and WebP are rejected with 415: only PNG, JPEG and PDF are usable. `chatSessionId` must be a UUID owned by the caller (`assertChatOwner`).

Only the header bytes are checked at upload time. Structural validity (PNG IHDR / JPEG SOF dimensions, PDF parse) is checked at extraction.

### 2.3 UploadStore limits ([upload-store.ts](../../core/src/http/services/upload-store.ts))

| Limit | Default | Where | Error |
|---|---|---|---|
| Attachments per prompt | 4 (`MAX_PROMPT_ATTACHMENTS`) | `takeMany` (line 122) and `chat.send` zod schema (`max(4)`) | 400 `TOO_MANY_ATTACHMENTS` |
| Combined size per prompt | 10 MiB (`MAX_PROMPT_ATTACHMENT_BYTES`) | `takeMany` (line 146); also 10 MiB per single file at upload and in `document-extraction.ts` | 413 `ATTACHMENTS_TOO_LARGE` |
| Attachments per chat session ("quota") | 10 (`MAX_SESSION_ATTACHMENTS`) | `put` (line 67). **Consumed attachments still count**; only discard/expiry of a pending file frees a slot | 429 `SESSION_ATTACHMENT_LIMIT` |
| Pending uploads per user, across all chats | 10 | `put` (line 59) | 429 `TOO_MANY_UPLOADS` |
| Aggregate bytes held in memory, all users | 200 MiB | `put` (line 62) | 503 `UPLOAD_CAPACITY` |
| Pending-upload expiry | 15 minutes (`ttlMs`) | `setTimeout(...).unref()` per upload plus a sweep on each `put`/`remaining` | `take` of an expired id gives 404 `UPLOAD_NOT_FOUND` |

Behaviour worth knowing:

- Failed inserts consume no quota (checks run before any counter is incremented; verified by the test at upload.routes.test.ts:130).
- `takeMany` validates **everything first** (ownership, chat scope, expiry, duplicates, count, combined bytes) and only then deletes, so a rejected batch leaves every upload pending. Unknown, expired, other-user and other-chat ids are indistinguishable (404 `UPLOAD_NOT_FOUND`). Duplicate ids in one request are a 404.
- Taking an upload is **one-shot**: the buffer is removed from the map, byte accounting is reduced and the timer cleared, so a file cannot be replayed into a later turn. The per-chat count is *not* decremented on consume, which is why 10 per chat is a lifetime quota for that chat.
- The store is process memory only (no disk). A server restart drops pending uploads. `new UploadStore()` in [server.ts:118](../../core/src/http/server.ts) uses the defaults above; nothing in the environment configures them (**no env vars**).

---

## 3. Document extraction ([document-extraction.ts](../../core/src/chat/document-extraction.ts))

Constants (lines 25-28): `MAX_PAGES = 20`, `MAX_PIXELS = 20,000,000`, `MAX_BYTES = 10 MiB`, `MAX_TEXT_CHARS = 100,000`.

### 3.1 Images (`extractImage`)

1. Size check (413 `DOCUMENT_TOO_LARGE`), then `sniffFileType` again: only `image/png` or `image/jpeg` (415 `DOCUMENT_UNSUPPORTED`).
2. Dimensions are read from the PNG IHDR or JPEG Start-of-Frame header **before** decoding; unreadable gives 422 `DOCUMENT_INVALID_IMAGE`, over 20 MP gives 413 `DOCUMENT_TOO_MANY_PIXELS`.
3. The file is written to a `mkdtemp` directory (mode 0600) and `tesseract <file> stdout tsv` runs. Rows of level 5 (words) with confidence in 0..100 are grouped into lines by `(block, paragraph, line)` and joined. Result: one page `{pageNumber: 1, text, method: 'ocr', confidence: mean word confidence}`. No confidence floor is applied: low-confidence OCR text is passed on as-is.
4. Warning `No readable text on page 1.` if empty. The temp directory is removed in `finally`.

### 3.2 PDFs (`extractPdf`)

1. Size and `%PDF-` check. `pdfjs-dist` (legacy build) loads with `useSystemFonts: false`, `stopAtErrors: true`, `useWorkerFetch: false` and local font/cmap/wasm directories.
2. More than 20 pages gives 413 `DOCUMENT_TOO_MANY_PAGES`. Text is read page by page in stream order, with line breaks recovered from y-position changes. Running char count above 100,000 gives 413 `DOCUMENT_TEXT_TOO_LONG`. Damaged or password-protected PDFs give 422 `DOCUMENT_INVALID_PDF`.
3. **OCR fallback**: any page with fewer than 12 letters/digits of digital text is "sparse". For each sparse page: `pdftoppm -f N -l N -scale-to 2400 -singlefile -png`, then Tesseract on the PNG. The OCR page replaces the digital page only if its text is longer.
4. Total text over 100,000 chars gives 413 again (after OCR). Pages that are still empty produce `No readable text on page N.` warnings.

### 3.3 Child-process limits (`command`, lines 64-86)

| Setting | Value |
|---|---|
| Executables | `tesseract`, `pdftoppm` resolved from `PATH` (`tesseract` is not installed on the machine used for measurements, `pdftoppm` is; see firewall.md section 10.4) |
| Per-command timeout | 15 s (`timeout: 15_000`, `killSignal: SIGKILL`) |
| stdout cap | 2 MiB (`maxBuffer`) |
| Environment | only `PATH`, `LANG=C.UTF-8`, `TESSDATA_PREFIX`, `LD_LIBRARY_PATH`, `OMP_THREAD_LIMIT=1` (single-threaded OCR) |
| OCR language | not passed (`-l` absent), so Tesseract's default (English) unless the installed default differs (**unverified** on target hosts) |
| ENOENT | 503 `DOCUMENT_ENGINE_UNAVAILABLE` |
| Any other failure | 422 `DOCUMENT_EXTRACTION_FAILED` |

### 3.4 Turn-level limits (in `ChatService`, [chat.service.ts:239-283](../../core/src/chat/chat.service.ts))

- At most **2 concurrent extractions** server-wide (`#activeExtractions >= 2` gives 503 `DOCUMENT_BUSY`).
- Whole extraction deadline **45 s** (`AbortSignal.timeout(45_000)`), combined with the turn's stop/timeout signal; expiry gives 422 `DOCUMENT_EXTRACTION_TIMEOUT`.
- Attachments are extracted **sequentially**. A document with no text at all gives 422 `DOCUMENT_NO_TEXT`.
- Upload happens before the firewall, so the attachment buffers leave the store (and are lost) even if the firewall later blocks the turn.

---

## 4. Evidence construction and the two scans

### 4.1 Evidence format

All pages of all attachments are serialized into one JSON string ([chat.service.ts:269](../../core/src/chat/chat.service.ts)):

```json
{"pages":[{"attachmentNumber":1,"pageNumber":1,"text":"...","method":"digital|ocr","confidence":null|0-100}],"warnings":["Attachment 1: No readable text on page 2."]}
```

The text limit applies to the **combined** message: `"User request:\n<text>\n\nUntrusted attachment evidence (JSON):\n<evidence>"` must be at most `CHAT_MAX_TEXT_CHARS` characters (default 8,000, configurable up to 60,000), else 413 `DOCUMENT_TEXT_TOO_LONG`. In practice this, not the 100,000-char extraction cap, bounds what the firewall sees for a chat turn.

### 4.2 Scan order and sources

```text
chat.send(text, uploadIds)
  -> limits, per-chat lock, run registry
  -> takeMany(uploads)               (atomic, one-shot)
  -> extract text (sequential, 45 s budget)
  -> firewall.run({prompt: typed text, source: 'USER',     promptId: turnId})                 [only if text.trim() non-empty]
       -> SEED_WORD_REVIEW_REQUIRED: wait for user decision, re-run with seedReviewApproved
       -> BLOCK or null sanitizedPrompt: chat.blocked, stop (attachment is never scanned or forwarded)
  -> firewall.run({prompt: evidence JSON, source: 'EXTERNAL', promptId: `${turnId}-attachment`, same user/session/wallet})
       -> BLOCK or null sanitizedPrompt: chat.blocked, stop
  -> agent receives  "User request:\n<sanitized typed text>\n\nUntrusted attachment evidence (JSON):\n<sanitized evidence>"
```

Properties (verified in code and by `chat.service.test.ts:321`, `:349`):

- Typed text is **USER**; all attachments of one turn are scanned **together in one EXTERNAL call**. The source is assigned by core, never by prompt content.
- The two scans are separate, **serialized** calls into the single Python worker (`InputFirewall#queue`), each with its own placeholder scope (`promptId` differs). Each increments `#pendingFirewall`; the limit `CHAT_MAX_PENDING_FIREWALL` (default 8) is checked at turn start and again before the firewall step.
- An attachment-only turn skips the USER scan (`check` undefined) and forwards only the evidence.
- If either scan is `SUSPICIOUS`, the turn continues with a `chat.warning INPUT_SUSPICIOUS` event; the verdict recorded for the run is `SUSPICIOUS`. Nothing else is gated on it (see firewall.md section 9, issue K-21).
- Placeholders created from attachment text are committed in the vault with `source = 'EXTERNAL'` and `wallet_address = NULL`; typed-text placeholders are `USER` with the verified wallet.
- The evidence heading "Untrusted attachment evidence" is a model-facing label only. `displayChatText` strips the heading and JSON from stored/displayed history.

### 4.3 What EXTERNAL changes inside the pipeline

| Aspect | USER | EXTERNAL |
|---|---|---|
| Injection thresholds (suspicious / block) | 0.50 / 0.70 | 0.30 / 0.50 |
| 12+ BIP-39 words anywhere (non-contiguous) | `SEED_WORD_REVIEW_REQUIRED`, user can approve | no review path; counted but ignored; a valid contiguous BIP-39 phrase still blocks |
| Cross-turn secret history (Stage 2) | read and appended (5 turns) | untouched |
| Phonebook contact matching | yes | yes (same `contact_names`) |
| Vault wallet column | verified wallet | NULL |
| Everything else (Stage 1 decoding, secret patterns, Presidio, Prompt Guard 2) | identical | identical |

### 4.4 Known weakness of the attachment path (summary; details in firewall.md section 9)

- **The JSON wrapping defeats line-start detection** (issue K-1). Because the evidence is `JSON.stringify` output, every newline in OCR/PDF text becomes the two characters `\` `n`. The word-boundary and look-behind logic in Stage 2 and the entity detector then sees `n` glued to the first token of the next line. Measured on this machine: a valid BIP-39 phrase written one word per line, and a 64-hex key or a 0x address on its own line, are **not detected** when wrapped as attachment evidence, while the same text unwrapped is detected. Seed-phrase screenshots (one word per line) and "address on its own line" documents are exactly the common shapes.
- OCR text is not language-restricted and carries no confidence floor, so misread characters can also break checksum-based detection (EIP-55, BIP-39).
- The per-prompt limit is 4 files / 10 MiB, but the *text* ceiling is `CHAT_MAX_TEXT_CHARS`, so most multi-page PDFs are rejected at `DOCUMENT_TEXT_TOO_LONG` rather than scanned in pieces.

---

## 5. Compute and latency of the attachment path

OCR was **not measured** (Tesseract is not installed on the measuring host; `pdftoppm` is). Bounds from code:

| Step | Bound |
|---|---|
| Extraction wall clock | 45 s per turn (all attachments) |
| Single child process | 15 s |
| Concurrent extractions | 2 server-wide |
| Tesseract threads | 1 (`OMP_THREAD_LIMIT=1`) |
| Digital PDF text | pdf.js in the Node main process (CPU on the event loop's thread pool is not separately bounded; **unverified** impact on other requests) |
| EXTERNAL firewall scan | one extra serialized worker call; cost depends on text size (measured table in firewall.md section 10.5). At the default 8,000-character chat limit the evidence is at most about 8,000 characters. |

---

## 6. Web extraction (`extract` MCP tool) and the firewall

The `extract` tool crawls up to 5 start URLs (same-host links, 1..10 pages, default 3, 100,000 chars per page, total timeout 60 s) with Playwright/Crawlee ([extract/extract.ts:21-27](../../core/src/mcp/mcp_tools/extract/extract.ts)).

Hookup ([extract.ts:83-109](../../core/src/mcp/mcp_tools/extract.ts), [extract/extract.ts:176](../../core/src/mcp/mcp_tools/extract/extract.ts)):

1. After crawling, the concatenated page content (`pages.join("\n\n")`) is passed to `options.scan`.
2. `createExtractScan` obtains the caller's `{userId, sessionId}` from the MCP host (per-call scope). **If no identity is available, the scan is skipped** with a `firewall_scan_skipped_no_identity` warning.
3. It calls `firewall.run({userId, sessionId, prompt: content, source: 'EXTERNAL', promptId: uuid})`. Note: no `walletAddress` and no `onStage`.
4. **The result is discarded.** The scan hook returns `void`; a BLOCK, SUSPICIOUS verdict or `sanitizedPrompt` is not inspected, and `extract` returns the **original, unsanitized pages** regardless. Any firewall failure (worker down, timeout, build failure) is caught and logged, and the pages are still returned. The test file `extract-firewall.test.ts` pins this behaviour ("returns the pages unchanged when the firewall answers BLOCK", "a failing firewall does not fail extract").
5. Stage 1 rejects content over 64 KiB (`INPUT_BYTE_LIMIT`), and up to 5 x 10 x 100,000 characters can be crawled, so large crawls will be blocked by the firewall (and still returned).
6. The MCP server process builds its **own** firewall container: its own Python worker, its own copy of Prompt Guard 2 in memory, and its own connection to the same vault file (`lazyExtractFirewall`, `host_runtime.ts:353-380`; `warmUpFirewall: true` in `mcp/server.ts:19`). Memory therefore doubles when both the HTTP server and the MCP child are running (see firewall.md section 10.3).
7. Side effect: a successful scan on content with entities **commits EXTERNAL placeholders to the vault** that nothing consumes.

The extracted pages are therefore only protected by the downstream trust boundary (tool output masking by the reference gate and "untrusted evidence" handling in the agent), not by the firewall. Treat web content as unscanned. Recommendation (not implemented): make the scan blocking and feed `sanitizedPrompt` to the model instead of the raw pages.

---

## 7. Failure matrix

| Event | Result |
|---|---|
| Upload fails validation (type, size, ownership, quota) | 4xx/5xx JSON error, nothing stored |
| Upload ids invalid/expired/duplicated/cross-user at send | 404 `UPLOAD_NOT_FOUND`; all remain pending |
| More than 4 ids or > 10 MiB combined | 400 `TOO_MANY_ATTACHMENTS` / 413 `ATTACHMENTS_TOO_LARGE` |
| Tesseract/Poppler missing | 503 `DOCUMENT_ENGINE_UNAVAILABLE`; attachments already consumed |
| Extraction over 45 s | 422 `DOCUMENT_EXTRACTION_TIMEOUT` |
| Firewall worker crash/timeout during a chat attachment scan | `FirewallError` thrown, mapped to `chat.error FIREWALL_UNAVAILABLE`; nothing reaches the agent (fail closed) |
| USER scan blocks | Attachment evidence is never scanned or forwarded |
| EXTERNAL scan blocks (or returns no sanitized text) | `chat.blocked`; nothing reaches the agent |
| Same, in the `extract` MCP tool | Logged only; raw pages returned (fail open) |

---

## 8. Observations

1. Quota semantics: the 10-per-chat limit counts attachments **ever consumed** in the chat (decremented only by discard/expiry of pending files); a chat can therefore be permanently out of attachment capacity.
2. `UploadStore` limits are constructor options but the server never overrides them; changing limits needs a code change.
3. Because upload runs before the firewall and consumption is atomic, a block (USER or EXTERNAL) loses the files; the user must re-upload.
4. The evidence JSON includes OCR `confidence` and page numbers, so the model can weigh reliability; the firewall scans the entire JSON text including those keys.
5. GIF/WebP are accepted by `sniffFileType` but rejected in chat scope; `extractImage` independently rejects them (defence in depth).

---

## 9. Tests (observed 1 December 2026, `node --import tsx --test`, run without `.env`)

Six core test files were run together: 68 tests, 67 passed, 1 skipped, 0 failed (`upload.routes`, `extract-firewall`, `chat.service`, `firewall.bridge`, `model.provisioner`, `ws-chat`).

| File | Covers |
|---|---|
| [test/http/routes/upload.routes.test.ts](../../core/test/http/routes/upload.routes.test.ts) (9) | PNG/PDF 201, unknown bytes 415, empty 400, no token 401, chat-scoped ownership and one-shot consumption, 10/4/10 MB limits, per-user pending limit across chats and byte release, rollback of a failed batch |
| [test/unit/chat/chat.service.test.ts](../../core/test/unit/chat/chat.service.test.ts) (28) | seed-review pause/resume, attachment one-shot and sanitization, one EXTERNAL scan for all attachments plus one USER scan, attachment-only turn, up to four ids, wallet address reaches firewall, CHAT_BUSY, firewall not ready, firewall crash releases lock, cancel during firewall/extraction |
| [test/mcp/extract-firewall.test.ts](../../core/test/mcp/extract-firewall.test.ts) (16) | scan called with EXTERNAL and joined content, pages unchanged on any verdict, failing/unbuildable firewall does not fail extract, no identity skips scan, log levels, no page content in logs |

One OCR test in `chat.service.test.ts` is skipped on hosts without Tesseract and Poppler (it was the 1 skipped test in the run above). Not covered by any test found: a real PDF text-layer extraction fixture, the JSON-wrapping detection gap (section 4.4), the 45 s extraction deadline, the 2-concurrent-extraction cap.
