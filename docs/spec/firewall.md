# Input Firewall (TS supervisor + Python worker)

## 1. Purpose & scope

The input firewall checks every untrusted prompt before any LLM sees it. On the TypeScript side, `InputFirewall` ([firewall.service.ts](../../core/src/firewall/firewall.service.ts)) makes sure the pinned Horizon prompt-injection model is installed. It then spawns and supervises one long-lived Python process (`python -m input_guardrails.worker`) and talks to it in newline-delimited JSON RPC over stdio. The Python worker runs a fixed pipeline: Stage 1 canonicalization/decoding, then Stage 2 secret detection, then Stage 4 *prepare* (entity detection and temporary masking), then Stage 3 local Horizon classification of the masked views, then Stage 4 *commit*. Stage 4 commit runs only for ALLOW/SUSPICIOUS. For that commit the worker calls back into core with `vault.resolve`, and core allocates and persists placeholders in its SQLCipher vault (`VaultRepository`) before it replies. The worker then builds `sanitized_prompt` from placeholders that are already committed and returns a structured verdict. The worker never opens the vault database. The Python package also still contains a standalone in-process API (`create_guardrail`) that uses its own SQLCipher vault (`SQLiteVault`) and diagnostic scripts.

### Files covered

| File | Lines | Role |
|---|---:|---|
| [core/src/firewall/errors.ts](../../core/src/firewall/errors.ts) | 51 | `FirewallError` hierarchy |
| [core/src/firewall/firewall.service.ts](../../core/src/firewall/firewall.service.ts) | 249 | `InputFirewall` public service: input validation, request serialization, worker env, result mapping |
| [core/src/firewall/index.ts](../../core/src/firewall/index.ts) | 3 | Barrel export |
| [core/src/firewall/modelProvisioner.ts](../../core/src/firewall/modelProvisioner.ts) | 209 | `ensureInjectionModel`: manifest check / spawn download script (working-tree version, uncommitted) |
| [core/src/firewall/ndjson.ts](../../core/src/firewall/ndjson.ts) | 41 | Bounded incremental NDJSON line decoder |
| [core/src/firewall/protocol.ts](../../core/src/firewall/protocol.ts) | 104 | zod schemas for the wire protocol |
| [core/src/firewall/pythonWorker.ts](../../core/src/firewall/pythonWorker.ts) | 417 | `PythonWorker`: spawn, readiness, bidirectional RPC, stderr log bridging, termination |
| [core/src/firewall/types.ts](../../core/src/firewall/types.ts) | 45 | `FirewallInput`, `FirewallResult`, `FirewallHealth`, `FirewallPlaceholder` |
| [core/src/firewall/vaultBridge.ts](../../core/src/firewall/vaultBridge.ts) | 45 | Serves worker → core `vault.resolve` with `VaultRepository.resolveMappings` |
| [core/scripts/run-firewall.ts](../../core/scripts/run-firewall.ts) | 86 | CLI: run one prompt and print the result plus the stored mappings |
| [contracts/firewall-protocol.schema.json](../../contracts/firewall-protocol.schema.json) | 116 | JSON Schema for protocol v1 |
| [input_firewall/pyproject.toml](../../input_firewall/pyproject.toml) | 16 | Package metadata (`input-guardrails` 0.4.0, Python ≥3.11,<3.15) |
| [input_firewall/requirements.txt](../../input_firewall/requirements.txt) | 25 | Pinned Python deps |
| [input_firewall/.env.example](../../input_firewall/.env.example) | 9 | Example `INPUT_GUARDRAILS_*` vars |
| [input_guardrails/\_\_init\_\_.py](../../input_firewall/input_guardrails/__init__.py) | 4 | Re-exports `create_guardrail`, `Settings` |
| [input_guardrails/main.py](../../input_firewall/input_guardrails/main.py) | 25 | `create_guardrail` (standalone composition with `SQLiteVault`) |
| [input_guardrails/bootstrap.py](../../input_firewall/input_guardrails/bootstrap.py) | 21 | `open_vault`, `create_entity_stage` |
| [input_guardrails/worker.py](../../input_firewall/input_guardrails/worker.py) | 327 | Worker process entry point (stdio protocol, component startup, request loop) |
| [input_guardrails/ipc/\_\_init\_\_.py](../../input_firewall/input_guardrails/ipc/__init__.py) | 4 | Re-exports channel symbols |
| [input_guardrails/ipc/channel.py](../../input_firewall/input_guardrails/ipc/channel.py) | 138 | `StdioChannel`: NDJSON RPC with a reader thread |
| [input_guardrails/core/enums.py](../../input_firewall/input_guardrails/core/enums.py) | 33 | `Source`, `Verdict`, `Category`, `PLACEHOLDER_PREFIX` |
| [input_guardrails/core/exceptions.py](../../input_firewall/input_guardrails/core/exceptions.py) | 11 | `GuardrailError` and its subclasses |
| [input_guardrails/core/interfaces.py](../../input_firewall/input_guardrails/core/interfaces.py) | 36 | Protocols + `EntitySpan` |
| [input_guardrails/core/types.py](../../input_firewall/input_guardrails/core/types.py) | 88 | Request/intermediate/audit dataclasses |
| [input_guardrails/core/pipeline.py](../../input_firewall/input_guardrails/core/pipeline.py) | 194 | `GuardrailPipeline`: stage order, fail-closed handling, audit |
| [input_guardrails/config/settings.py](../../input_firewall/input_guardrails/config/settings.py) | 90 | `Settings` frozen dataclass and env overrides |
| [input_guardrails/config/model_runtime.py](../../input_firewall/input_guardrails/config/model_runtime.py) | 10 | Exact runtime versions the model needs |
| [input_guardrails/config/thresholds.py](../../input_firewall/input_guardrails/config/thresholds.py) | 9 | Injection thresholds by source (env-overridable at import time) |
| [input_guardrails/stages/stage1_canonicalization.py](../../input_firewall/input_guardrails/stages/stage1_canonicalization.py) | 138 | NFKC, invisible-char removal, spoof flags, bounded decoding |
| [input_guardrails/stages/stage2_secret_detection.py](../../input_firewall/input_guardrails/stages/stage2_secret_detection.py) | 154 | BIP39, credentials, hex keys, keystore JSON, cross-turn history |
| [input_guardrails/stages/stage3_injection_detection.py](../../input_firewall/input_guardrails/stages/stage3_injection_detection.py) | 41 | Score → verdict via thresholds |
| [input_guardrails/stages/stage4_entity_replacement.py](../../input_firewall/input_guardrails/stages/stage4_entity_replacement.py) | 178 | Entity plan (masked views), then vault commit and placeholder substitution |
| [input_guardrails/output/reasons.py](../../input_firewall/input_guardrails/output/reasons.py) | 41 | Safe `block_reason` strings |
| [input_guardrails/output/response_builder.py](../../input_firewall/input_guardrails/output/response_builder.py) | 27 | Builds `GuardrailResponse` |
| [input_guardrails/output/response_models.py](../../input_firewall/input_guardrails/output/response_models.py) | 30 | `GuardrailResponse` dataclass and `to_dict` |
| [input_guardrails/audit/audit_logger.py](../../input_firewall/input_guardrails/audit/audit_logger.py) | 85 | Metadata-only rotating JSONL audit |
| [input_guardrails/security/file_lock.py](../../input_firewall/input_guardrails/security/file_lock.py) | 64 | Cross-platform file locks, `O_NOFOLLOW`, `fchmod` |
| [input_guardrails/security/secret_patterns.py](../../input_firewall/input_guardrails/security/secret_patterns.py) | 11 | Secret regexes |
| [input_guardrails/security/span_utils.py](../../input_firewall/input_guardrails/security/span_utils.py) | 20 | Overlap resolution by category priority |
| [adapters/entity_detector/presidio_detector.py](../../input_firewall/input_guardrails/adapters/entity_detector/presidio_detector.py) | 130 | Presidio PERSON + deterministic Web3/PII recognizers |
| [adapters/entity_detector/base.py](../../input_firewall/input_guardrails/adapters/entity_detector/base.py) | 2 | Re-export |
| [adapters/injection_classifier/horizon_classifier.py](../../input_firewall/input_guardrails/adapters/injection_classifier/horizon_classifier.py) | 236 | Horizon model in a spawned subprocess; manifest verification |
| [adapters/injection_classifier/runtime_validation.py](../../input_firewall/input_guardrails/adapters/injection_classifier/runtime_validation.py) | 57 | Dependency-version and ModernBERT config checks |
| [adapters/injection_classifier/base.py](../../input_firewall/input_guardrails/adapters/injection_classifier/base.py), [\_\_init\_\_.py](../../input_firewall/input_guardrails/adapters/injection_classifier/__init__.py) | 2 / 3 | Re-exports |
| [adapters/storage/ipc_vault.py](../../input_firewall/input_guardrails/adapters/storage/ipc_vault.py) | 95 | `IpcVault`: Vault over `vault.resolve` RPC (used by the worker) |
| [adapters/storage/sqlite_vault.py](../../input_firewall/input_guardrails/adapters/storage/sqlite_vault.py) | 344 | `SQLiteVault`: in-process SQLCipher vault (standalone/tests only) |
| [adapters/storage/encryption.py](../../input_firewall/input_guardrails/adapters/storage/encryption.py) | 34 | SQLCipher connection factory |
| [adapters/storage/base.py](../../input_firewall/input_guardrails/adapters/storage/base.py) | 2 | Re-export |
| [adapters/key_store/os_keyring.py](../../input_firewall/input_guardrails/adapters/key_store/os_keyring.py) | 40 | OS keyring key store |
| [adapters/key_store/base.py](../../input_firewall/input_guardrails/adapters/key_store/base.py) | 4 | `KeyStore` protocol (duplicate) |
| [scripts/download_models.py](../../input_firewall/input_guardrails/scripts/download_models.py) | 96 | Pinned Horizon download with a checksum manifest (working-tree version, uncommitted) |
| [scripts/check_runtime.py](../../input_firewall/input_guardrails/scripts/check_runtime.py) | 54 | Standalone runtime self-check |
| [scripts/check_vault.py](../../input_firewall/input_guardrails/scripts/check_vault.py) | 48 | Standalone vault diagnostics |
| Empty `__init__.py` files (core, config, stages, output, audit, security, adapters/*, scripts, tests/*) | 0 | Package markers |
| [core/test/firewall.bridge.test.ts](../../core/test/firewall.bridge.test.ts) | 80 | Cross-language integration test |
| [core/test/model.provisioner.test.ts](../../core/test/model.provisioner.test.ts) | 56 | Provisioner tests |
| [core/test/fixtures/fake_firewall_worker.py](../../core/test/fixtures/fake_firewall_worker.py) | 80 | Stub worker (real IPC/Stage 1/Stage 4, regex detector) |
| [core/test/fixtures/fake_download_models.py](../../core/test/fixtures/fake_download_models.py) | 29 | Stub download script |
| [input_guardrails/tests/**](../../input_firewall/input_guardrails/tests) | 1–259 each | Python unit/integration tests (see §8) |

Paths starting `input_guardrails/` or `adapters/` above are under `input_firewall/input_guardrails/`.

---

## 2. Architecture

```
                         core (Node/TypeScript)                                       Python worker process
┌──────────────────────────────────────────────────────────────────┐     ┌───────────────────────────────────────────────────────────┐
│ ChatService / health controller / run-firewall CLI               │     │ worker.main()                                             │
│        │ run() / health() / start() / close()                    │     │  fd1 dup'd → protocol_out ; fd1 → stderr                  │
│        ▼                                                         │     │  StdioChannel ── reader thread (ipc-reader)               │
│ InputFirewall                                                    │     │     │ requests → queue.Queue → main loop (serial)         │
│  ├ InputSchema (zod) ── promptId=randomUUID() if absent          │     │     │ responses → Future (for py→core calls)              │
│  ├ #queue  (one request at a time)                               │     │     ▼                                                     │
│  ├ #ensureStarted ─► #provisionModel ─► ensureInjectionModel ────┼─spawn─► python -m input_guardrails.scripts.download_models  │
│  │                   (once/process)     (manifest / download)    │     │      (one-shot; JSON summary on stdout)                  │
│  └ PythonWorker ─────────────────── spawn python -m <module> ────┼────►│ _build_pipeline(): classifier, detector, audit,           │
│      ├ stdin  ── NDJSON requests/responses ──────────────────────┼────►│   IpcVault(channel), GuardrailPipeline; preload model     │
│      ├ stdout ◄─ NDJSON responses/requests/events (NdjsonDecoder)┼─────┤ emit ready / fatal                                         │
│      ├ stderr ◄─ JSON log lines → pino child 'firewall.python'   ┼─────┤ JsonLogFormatter                                           │
│      └ handlers: 'vault.resolve' ◄─ registerVaultBridge          │     │                                                           │
│                     │                                            │     │ GuardrailPipeline.process                                 │
│                     ▼                                            │     │  Stage1 canonicalize ─► Stage2 secrets ─► Stage4.prepare  │
│ VaultRepository.resolveMappings (SQLCipher, IMMEDIATE txn) ◄─────┼─────┤  ─► Stage3 Horizon (spawned torch subprocess)            │
│   web3_placeholders / personal_placeholders /                    │ RPC │  ─► Stage4.commit ─► IpcVault.resolve ── vault.resolve ──►│
│   session_placeholder_counters                                   │     │  ─► ResponseBuilder ─► AuditLogger (logs/guardrails.jsonl)│
└──────────────────────────────────────────────────────────────────┘     └───────────────────────────────────────────────────────────┘
                                                                                  │ multiprocessing 'spawn' Pipe
                                                                                  ▼
                                                                         Horizon _worker(): torch + transformers,
                                                                         verify_manifest, verify_model_configuration,
                                                                         windowed inference → max INJECTION prob
```

Pipeline data flow within one `firewall.process`:

```
prompt ─Stage1─► Canonicalized{clean_text, scan_text(=clean_text), decoded_segments, flags}
       ─Stage2─► SecretResult (detected/stop ⇒ BLOCK STAGE_2)
       ─Stage4.prepare─► EntityPlan{identities, classifier_views=("Send <NUMBER> ETH to <ETHEREUM_NAME>", ...)}
       ─Stage3─► InjectionResult{score, verdict}  (BLOCK ⇒ BLOCK STAGE_3, no vault write)
       ─Stage4.commit─► vault.resolve(identities) ⇒ PreparedEntities{sanitized_text, mappings}
       ─► GuardrailResponse (ALLOW | SUSPICIOUS(requires_review) | BLOCK)
```

---

## 3. Public surface & dependencies

### 3a. Exports used by other modules

| Export | From | Consumers |
|---|---|---|
| `InputFirewall` (class), `InputFirewallDeps` | [index.ts](../../core/src/firewall/index.ts) | [container.ts](../../core/src/container.ts) (`createFirewallContainer` constructs it); [http/app.ts](../../core/src/http/app.ts) (type of `deps.firewall`, passed to `healthRoutes`); [http/controllers/health.controller.ts](../../core/src/http/controllers/health.controller.ts) (calls `health()`); [http/server.ts](../../core/src/http/server.ts) (calls `start()` in the background, `close()` via the container) |
| `FirewallInput`, `FirewallResult` (types) | index.ts → types.ts | [chat/chat.service.ts](../../core/src/chat/chat.service.ts) (`firewall.run(...)`) |
| `FirewallError` and subclasses | index.ts → errors.ts | [http/errors.ts](../../core/src/http/errors.ts) (imports `../firewall/errors.js` directly: any `FirewallError` → HTTP 503 `FIREWALL_UNAVAILABLE`); tests |
| `ensureInjectionModel` | modelProvisioner.ts (not in the barrel) | `InputFirewall` internally; [model.provisioner.test.ts](../../core/test/model.provisioner.test.ts) |
| `FirewallHealth`, `FirewallPlaceholder` | types.ts | via `InputFirewall` return types |
| Python `create_guardrail`, `Settings` | `input_guardrails/__init__.py` | `scripts/check_runtime.py` only (nothing in core imports Python) |
| Python modules `input_guardrails.worker` and `input_guardrails.scripts.download_models` | — | Spawned by core (`FIREWALL_WORKER_MODULE`, `FIREWALL_MODEL_DOWNLOAD_MODULE`) |

Not exported through the barrel (internal): `PythonWorker`, `NdjsonDecoder`, protocol schemas, `registerVaultBridge`.

### 3b. Imports from other modules

| Imported | From | Used in |
|---|---|---|
| `AppConfig` (types `firewall`, `log.level`) | [config/env.ts](../../core/src/config/env.ts) | firewall.service.ts, modelProvisioner.ts |
| `Logger` | [logger/logger.ts](../../core/src/logger/logger.ts) | all TS files that log |
| `VaultRepository`, `VaultError`, `SOURCES`, `CATEGORIES`, types `Source`, `Category` | [repositories/vault/index.ts](../../core/src/repositories/vault/index.ts) | firewall.service.ts, vaultBridge.ts, protocol.ts, types.ts |
| `zod` | npm | protocol.ts, firewall.service.ts |
| `node:child_process`, `node:fs`, `node:path`, `node:events`, `node:crypto` | Node | pythonWorker.ts, modelProvisioner.ts, firewall.service.ts |
| `loadConfig`, `createFirewallContainer`, `createLogger` | config / container / logger | run-firewall.ts |

Python third-party: `mnemonic`, `ens_normalize`, `eth_utils`, `phonenumbers`, `email_validator`, `presidio_analyzer`, `spacy` + `en_core_web_sm`, `sqlcipher3`, `keyring`, `torch`, `transformers`, `huggingface_hub`, `tokenizers`, `safetensors` (pins in [requirements.txt](../../input_firewall/requirements.txt)). Python `open_vault` mirrors core's `keyringAccountForPath` in [connectors/sqlcipher/keyProvider.ts](../../core/src/connectors/sqlcipher/keyProvider.ts) (the comment says the two must match).

---

## 4. Per-file reference

### 4.1 TypeScript

#### [errors.ts](../../core/src/firewall/errors.ts)

| Class | Ctor | Notes |
|---|---|---|
| `FirewallError extends Error` | `(code: string, message?: string, options?: {cause?})` | `code` readonly; `message` defaults to `code`; `name = new.target.name`. |
| `FirewallStartupError` | `(code, message, component?: string, options?)` | Worker/model could not start; `component` names the failed Python component (`'python'`, `'injection_classifier'`, or from a `fatal` event). |
| `FirewallWorkerExitedError` | `(exitCode: number\|null, signal: Signals\|null)` | code `WORKER_EXITED`. |
| `FirewallTimeoutError` | `(method: string, timeoutMs: number)` | code `WORKER_TIMEOUT`. |
| `FirewallProtocolError` | inherits base ctor | Bad JSON, oversize line, bad shape, or an invalid result. |
| `FirewallRequestError` | inherits | Worker returned `ok:false` with `error.code`. |
| `WorkerRpcError` | inherits | Thrown by core-side handlers to send a specific error code back to Python. |

#### [index.ts](../../core/src/firewall/index.ts)
Re-exports `InputFirewall`, `type InputFirewallDeps`, `export *` from errors, `export type *` from types.

#### [types.ts](../../core/src/firewall/types.ts)

- `FirewallInput { userId: string; sessionId: string; prompt: string; source?: Source /* default USER */; promptId?: string /* UUID v4 if omitted */ }`
- `FirewallPlaceholder { placeholder: string; tag: Category }`
- `FirewallResult { traceId; promptId; sessionId; userId; source: Source; status: 'SUCCESS'|'BLOCKED'; verdict: 'ALLOW'|'SUSPICIOUS'|'BLOCK'; blocked: boolean; requiresReview: boolean; risk: 'LOW'|'MEDIUM'|'HIGH'; flags: readonly string[]; reasonCode: string; blockReason: string|null; blockingStage: string|null; injectionScore: number|null; sanitizedPrompt: string|null /* null when blocked */; placeholders: readonly FirewallPlaceholder[]; durationMs: number }`
- `FirewallHealth { worker: WorkerState; components: Record<string, ComponentStatus> }`

#### [ndjson.ts](../../core/src/firewall/ndjson.ts) — `class NdjsonDecoder`

- `constructor(maxBytes: number)`. Private state `#chunks: Buffer[]`, `#size`.
- `push(chunk: Buffer): string[]` splits on `0x0a` and returns the complete lines decoded as UTF-8. It decodes only after concatenating, so a multi-byte character split across chunks is handled. A trailing partial line is buffered. **Throws `RangeError`** when the accumulated line length (excluding the newline) exceeds `maxBytes`. The buffer is reset before the throw.
- `#append(part)` is the internal size check and buffering step.

#### [protocol.ts](../../core/src/firewall/protocol.ts)

| Symbol | Shape |
|---|---|
| `PROTOCOL_VERSION` | `1` |
| `ErrorCode` (private) | `string` matching `^[A-Z0-9_]{1,64}$` |
| `RequestMessage` | `{kind:'request', id: string(1..128), method: string(1..128), params: Record<string, unknown>}` |
| `ResponseMessage` | discriminated on `ok`: `{kind:'response', id, ok:true, result: unknown}` \| `{kind:'response', id, ok:false, error:{code: ErrorCode}}` |
| `EventMessage` | `{kind:'event', event: string(min 1), data: Record}` |
| `IncomingMessage` | union of the three (and type) |
| `ComponentStatus` (type exported) | `{status:'ready'\|'unavailable'\|'lazy', reason_code?: string, model_version?: string\|null}` |
| `ReadyEventData` | `{protocol_version: literal 1, pid: int, components: Record<string, ComponentStatus>}` |
| `FatalEventData` | `{component: string, reason_code: string}` |
| `VaultResolveParams` | `{identities: Array<{user_id, session_id, prompt_id: string(min1), source: enum SOURCES, category: enum CATEGORIES, normalized_value: string}>.max(4096)}` |
| `GuardrailResponse` | `trace_id, prompt_id, session_id, user_id: string; source: SOURCES; status: SUCCESS\|BLOCKED; verdict; blocked; requires_review; risk; flags: string[]; reason_code; block_reason?: string\|null; injection_score?: number\|null; blocking_stage?: string\|null; sanitized_prompt?: string\|null; placeholders?: {placeholder, tag: CATEGORIES}[]` |
| `HealthResult` | `{protocol_version: number, components: Record<string, ComponentStatus>}` |

#### [pythonWorker.ts](../../core/src/firewall/pythonWorker.ts) — `class PythonWorker`

Types: `PythonWorkerOptions {pythonBin, module, cwd, env /* full child env; nothing inherited */, startupTimeoutMs, shutdownTimeoutMs, maxMessageBytes}`. `WorkerState = 'idle'|'starting'|'ready'|'stopping'|'stopped'|'crashed'`. `RpcHandler = (params: Record<string, unknown>) => unknown` (may return a Promise; it is awaited). Internal `Pending {method, resolve, reject, timer}`. Constants: `STDERR_LINE_LIMIT = 64 KiB`, `PY_LEVELS` (debug→debug, info→info, warning→warn, error→error, critical→fatal).

State: `#handlers` Map, `#pending` Map (id→Pending), `#child`, `#state='idle'`, `#nextId=1`, `#ready`, `#fatal`, `#onReady` callback, `#exited` promise. Two pino children: `firewall.worker` and `firewall.python`.

| Member | Behaviour |
|---|---|
| `constructor(options, logger)` | Stores options and creates the loggers. No side effects. |
| `get state` / `get readyInfo` | Current state / last `ReadyEventData` or null. |
| `registerHandler(method, handler)` | Registers a core-side handler for worker→core requests. |
| `async start(): Promise<ReadyEventData>` | Returns the cached ready data if state is `ready`. Throws `FirewallStartupError('WORKER_BUSY')` if state is `starting`/`stopping`. Runs `#preflight()`. Sets state `starting` and clears ready/fatal. Then `spawn(pythonBin, ['-m', module], {cwd, env:{...env}, stdio: pipe×3})`; a synchronous spawn throw sets `crashed` and throws `WORKER_SPAWN_FAILED`. Calls `#wire(child)` and awaits `#waitForReady(child, startupTimeoutMs)`. On success it sets state `ready` and logs at warn if any component is `unavailable`, else info. On failure it logs, `#terminate()`s, sets `crashed`, and rethrows. |
| `call<T>(method, params, schema: ZodType<T>, timeoutMs): Promise<T>` | Rejects `FirewallError('WORKER_NOT_READY')` unless state is `ready` and a child exists. id = `core-${n}`. Registers a pending entry with a timer. **On timeout** it deletes the pending entry, rejects with `FirewallTimeoutError`, and calls `#terminate()` (the worker is recycled). `#send` errors reject immediately. The result is validated with `schema.safeParse`; on failure it throws `FirewallProtocolError('INVALID_RESULT')`. |
| `async stop()` | No-op if there is no child or state is `stopped`. Sets `stopping`, closes stdin (the worker exits on EOF), and waits up to `shutdownTimeoutMs`. If the worker has not exited, `#terminate()`. Sets `stopped`. |
| `#preflight()` | `fs.accessSync(pythonBin, X_OK)`, else `FirewallStartupError('PYTHON_NOT_FOUND', …, 'python')`. `cwd` must be a directory, else `FIREWALL_PROJECT_NOT_FOUND`. |
| `#wire(child)` | stdout goes through `NdjsonDecoder(maxMessageBytes)`. A `RangeError` triggers `#protocolViolation('IPC_MESSAGE_TOO_LARGE')`. Each non-blank line goes to `#onLine`. stderr goes through `NdjsonDecoder(64 KiB)`; an oversize line is dropped with a warning and the rest go to `#onStderr`. stdin errors are logged. `#exited = once(child,'exit')` → `#onExit`. |
| `#onLine(line)` | Invalid JSON → `IPC_INVALID_JSON` violation. Fails `IncomingMessage` → `IPC_INVALID_MESSAGE`. A `response` resolves or rejects the matching pending entry: `ok:false` → `FirewallRequestError(code, "<method> failed: <code>")`. An unknown or timed-out id is logged and ignored. A `request` goes to `#serveRequest`. Event `ready`: a valid payload invokes `#onReady`, an invalid one → `IPC_INVALID_READY_EVENT`. Event `fatal` is stored in `#fatal` (falls back to `{component:'unknown', reason_code:'UNKNOWN'}`) and logged. Other events are logged at debug. |
| `async #serveRequest(msg)` | No handler → responds `METHOD_NOT_FOUND`. Otherwise awaits the handler and responds `ok:true, result`. A thrown `WorkerRpcError` responds with its code (logged warn). Any other throw responds `CORE_HANDLER_FAILED` (logged error). A failure to send the response is logged. |
| `#onStderr(line)` | A JSON object is logged on `firewall.python` at the mapped level with `msg`. Its `time` is dropped and the other fields (including `logger`) are kept. Non-JSON lines are logged at warn as `unstructured worker stderr`, truncated to 2000 chars. |
| `#send(message)` | Throws `FirewallError('WORKER_NOT_RUNNING')` if stdin is missing, destroyed, or not writable. Throws `FirewallProtocolError('IPC_MESSAGE_TOO_LARGE')` if the serialized payload is over `maxMessageBytes`. Writes `payload + '\n'`. |
| `#protocolViolation(code)` | Logs, rejects all pending with `FirewallProtocolError(code)`, and calls `#terminate()`. |
| `#onExit(child, code, signal)` | Ignores stale children. Clears `#child`. Logs info if state was `stopping`, error otherwise. Rejects all pending with `FirewallWorkerExitedError`. Sets `crashed` unless the exit was expected or state is `starting` (start() handles that case). |
| `#rejectAll(err)` | Clears timers, rejects, and empties `#pending`. |
| `#waitForReady(child, timeoutMs)` | Resolves on a ready event. Timeout → `FirewallStartupError('WORKER_STARTUP_TIMEOUT')`. Child `exit` → `FirewallStartupError(fatal.reason_code, …, fatal.component)` if a fatal event was received, else `WORKER_EXITED_DURING_STARTUP`. Child `error` → `WORKER_SPAWN_FAILED`. Cleans up its listeners. |
| `#waitExit(timeoutMs): Promise<boolean>` | Races `#exited` against a timer. Returns true immediately if there is no child. |
| `#terminate()` | SIGTERM, wait `shutdownTimeoutMs`, then SIGKILL and wait again. |

#### [firewall.service.ts](../../core/src/firewall/firewall.service.ts) — `class InputFirewall`

Module constants:
- `InputSchema` (zod): `userId`, `sessionId` = `string().trim().min(1)` (trimmed values are sent on). `prompt: string()`. `source: enum(SOURCES).default('USER')`. `promptId?: string().trim().min(1)`.
- `ClearResult = {cleared: literal true}`.
- `PY_LOG_LEVEL`: trace/debug→`DEBUG`, info→`INFO`, warn→`WARNING`, error/fatal→`ERROR`.
- `INHERITED_ENV`: `PATH, HOME, LANG, LC_ALL, TMPDIR, TZ, HTTP_PROXY, HTTPS_PROXY, NO_PROXY` and their lowercase forms.

`InputFirewallDeps {config: AppConfig['firewall']; logLevel; vault: VaultRepository; logger}`.

| Member | Behaviour |
|---|---|
| `constructor(deps)` | Builds the env (`buildWorkerEnv`) and creates `PythonWorker({pythonBin, module: workerModule, cwd: projectDir, env, startupTimeoutMs, shutdownTimeoutMs, maxMessageBytes})`. Calls `registerVaultBridge(worker, vault, logger)`. Spawns nothing. |
| `async start(): Promise<FirewallHealth>` | `#ensureStarted()` then `health()`. Throws `FirewallStartupError` (model or worker). Idempotent. |
| `run(input): Promise<FirewallResult>` | Validates with `InputSchema`. Failure → rejects `FirewallError('INVALID_INPUT', <joined messages>)`. Fills in `promptId = randomUUID()` and enqueues `#run`. BLOCK/SUSPICIOUS are normal resolved results; infrastructure failures reject. |
| `clearContext(userId, sessionId?)` | Enqueued. Ensures the worker is started, then calls `firewall.clear_context {user_id, session_id: sessionId ?? null}` validated by `ClearResult`. Clears Stage-2 cross-turn secret history. **No caller in core** (see §9). |
| `async health()` | Worker not `ready` → `{worker: state, components: readyInfo?.components ?? {}}` (no RPC). Otherwise calls `worker.health` (timeout `requestTimeoutMs`) and returns its components. **Not serialized through `#queue`.** |
| `async close()` | Awaits the current queue (errors ignored), then `worker.stop()`. |
| `#run(request)` | Logs start (source, prompt byte length). `#ensureStarted()`, then `worker.call('firewall.process', {prompt_id, session_id, prompt, source, user_id}, GuardrailResponse, requestTimeoutMs)`. Errors are logged and rethrown. Maps the response with `toResult`. Logs warn on blocked or requiresReview, else info. Logs error if `flags` contains `audit_unavailable`. |
| `#ensureStarted()` | Returns if `ready`. Logs warn if `crashed`/`stopped`. Shares a single `#starting` promise: `#provisionModel().then(worker.start)` and clears `#starting` when it finishes. So a crashed or stopped worker is **restarted automatically on the next call**. |
| `#provisionModel()` | Once per process (`#modelChecked` is set only on success): `ensureInjectionModel({pythonBin, cwd: projectDir, env: #env, model: config.model}, rootLogger)`. |
| `#enqueue(task)` | Promise chain: `next = queue.catch(()=>{}).then(task)`. Serializes `run` and `clearContext`. |

Free functions:
- `buildWorkerEnv(config, logLevel)` copies `INHERITED_ENV` from `process.env`, then `config.passthroughEnv` (every `INPUT_GUARDRAILS_*` from the core env), then forced values: `PYTHONUNBUFFERED=1`, `PYTHONDONTWRITEBYTECODE=1`, `INPUT_GUARDRAILS_WORKER_VAULT_RPC_TIMEOUT_SECONDS=max(1, ceil(vaultRpcTimeoutMs/1000))`, `INPUT_GUARDRAILS_WORKER_MAX_MESSAGE_BYTES`, `INPUT_GUARDRAILS_WORKER_PRELOAD_MODEL`, `INPUT_GUARDRAILS_WORKER_LOG_LEVEL`.
- `toResult(r, durationMs)` converts snake_case to camelCase. Absent optionals become `null`. If `blocked`, it forces `sanitizedPrompt=null` and `placeholders=[]`.

#### [vaultBridge.ts](../../core/src/firewall/vaultBridge.ts) — `registerVaultBridge(worker, vault, logger): void`

Registers the `vault.resolve` handler:
1. `VaultResolveParams.safeParse(params)`. Failure → logs the issue count and throws `WorkerRpcError('INVALID_PARAMS')`.
2. Maps the snake_case identities to `MappingIdentity {userId, sessionId, promptId, source, category, normalizedValue}`.
3. Calls `vault.resolveMappings(identities)`, which is synchronous: one `IMMEDIATE` transaction that is committed before the return.
4. Returns `{mappings: [{placeholder_name, placeholder_value, created_at /* unix seconds */}]}` in input order.
5. A `VaultError` becomes `WorkerRpcError(error.code)` (for example `MAPPING_SCOPE_MISMATCH`, `PLACEHOLDER_STORAGE_FAILED`). Other errors propagate, so `PythonWorker` replies `CORE_HANDLER_FAILED`.

Side effects: DB writes to `web3_placeholders`/`personal_placeholders`/`session_placeholder_counters` via `VaultRepository` (another module's internals).

#### [modelProvisioner.ts](../../core/src/firewall/modelProvisioner.ts) (working tree)

Constants: `MANIFEST_FILE='guardrails-model.json'`, `OUTPUT_LINE_LIMIT=64 KiB`, `REQUIRED_FREE_BYTES=1.3 GiB`. `DownloadSummary {result?, revision?, reason_code?, detail?}`. `REASON_MESSAGES` gives human text for `MODEL_DISK_FULL, MODEL_PERMISSION_DENIED, MODEL_NETWORK_ERROR, MODEL_HTTP_ERROR, MODEL_REPOSITORY_NOT_FOUND, MODEL_REVISION_NOT_FOUND, MODEL_DESTINATION_REVISION_CONFLICT, MODEL_DESTINATION_EXISTS, UNSAFE_MODEL_PATH, MODEL_DOWNLOAD_TIMEOUT`.
Types: `ModelProvisionResult {status:'present'|'downloaded'|'skipped'; revision?}`, `ModelProvisionerOptions {pythonBin, cwd, env, model: AppConfig['firewall']['model']}`.

| Function | Behaviour |
|---|---|
| `ensureInjectionModel(options, logger)` (exported, async) | `!model.autoDownload` → `{status:'skipped'}`. If `model.path` is set and `readManifest(path)` succeeds: a manifest revision that differs from a configured `model.revision` throws `FirewallStartupError('MODEL_REVISION_MISMATCH', …, 'injection_classifier')`; otherwise returns `{status:'present', revision}`. This path only reads the manifest; the SHA-256 check happens later in the worker. Otherwise → `download()`. |
| `readManifest(dir)` | Parses `<dir>/guardrails-model.json` and returns `{revision}` if `revision` is a string, else null. Swallows all errors. |
| `download(options, log)` | Args: `-m <downloadModule> [--output <path>] [--revision <sha>]`. Logs a warning if no revision is pinned. Runs `checkFreeSpace(model.path ?? cwd)` first; low space → rejects `MODEL_DISK_FULL`. Spawns with stdio `['ignore','pipe','pipe']` and the same env as the worker. Timer `downloadTimeoutMs` sets `timedOut` and sends **SIGTERM only**. stdout: each line is tried as JSON and the last parseable one becomes `summary`. stderr lines are logged at debug and `lastStderr` (≤500 chars) is kept. Child `error` → `MODEL_DOWNLOAD_FAILED` (special message for `ENOENT`). On exit: code 0 and `summary.result==='READY'` → `{status:'downloaded', revision?}`. Otherwise the reason is `MODEL_DOWNLOAD_TIMEOUT` if timed out, else `summary.reason_code`, else `MODEL_DOWNLOAD_KILLED` (signal) or `MODEL_DOWNLOAD_FAILED`. Rejects `FirewallStartupError(reason, "Injection model download failed (reason): <REASON_MESSAGES or generic> Details: <detail|lastStderr>", 'injection_classifier')`. |
| `checkFreeSpace(target)` | Walks up to the nearest existing ancestor and runs `fs.statfsSync`. Returns `{dir, freeBytes}` if below 1.3 GiB, else null. Returns null if statfs fails. |
| `formatGb(bytes)` | `"x.xx GB"`. |
| `safePush(decoder, chunk)` | Replaces `\r` with `\n` (progress bars), pushes, and filters blank lines. Swallows `RangeError` (returns `[]`). |

#### [run-firewall.ts](../../core/scripts/run-firewall.ts) (CLI `npm run firewall:run`)

`parseArgs` (strict): `--prompt/-p`, `--user/-u`, `--session/-s`, `--source` (default `USER`), `--prompt-id`. Logs go to stderr (`fd: 2`). The prompt comes from `--prompt` or from stdin when stdin is not a TTY (`readStdin()`). Missing user/session/prompt or a bad source → exit **2**. `createFirewallContainer` throwing (vault open) → **3**. Then `firewall.start()`, `firewall.run(...)`, and `vault.listMappings({userId, sessionId, promptId: result.promptId, limit: 1000})`. Prints `{result, storedMappings}` JSON to stdout. Exit **1** if blocked, **0** otherwise, **3** on any thrown error. Always calls `container.close()` and `logger.flush()`.

### 4.2 Python — entry points and IPC

#### [worker.py](../../input_firewall/input_guardrails/worker.py)

| Symbol | Behaviour |
|---|---|
| `_env_int(name, default)` | Parses an int. A value ≤0 raises `ValueError(name)`. A non-int also raises `ValueError` (from `int()`, with a non-name message). |
| `_env_bool(name, default)` | Accepts `1/true/yes` and `0/false/no` (case-insensitive). Anything else raises `ValueError(name)`. |
| `WorkerSettings` (frozen dataclass) | `vault_rpc_timeout_seconds:int` (env `…VAULT_RPC_TIMEOUT_SECONDS`, default 10), `max_message_bytes:int` (default 4 MiB), `preload_model:bool` (default True), `log_level:str` (default `info`, upper-cased; must be one of DEBUG/INFO/WARNING/ERROR). `from_env()` reads them with prefix `INPUT_GUARDRAILS_WORKER_`. |
| `JsonLogFormatter.format(record)` | One JSON object per line: `{time: ms, level, logger, msg, ...record.fields}`. |
| `_configure_logging(level)` | Root handler goes to stderr with the JSON formatter. Root level is WARNING; `input_guardrails` is set to `level`. |
| `_log(level, msg, **fields)` | Logs via `input_guardrails.worker` with `extra={'fields': fields}`. |
| `_instrument_stages(pipeline)` | Monkey-patches `stage1.run`, `stage2.run`, `stage4.prepare`, `stage3.run`, `stage4.commit` with timing and safe-summary logs (`stage started/completed/failed/crashed`, label such as `STAGE_4_ENTITY_PREPARATION`). It re-raises exceptions. |
| `_build_pipeline(settings, worker, channel)` | Imports adapters lazily. `step(name, factory)` builds the components in order: `injection_classifier` (`HorizonInjectionClassifier`), `entity_detector` (`PresidioDetector`), `audit_logger` (`AuditLogger`), `vault` (`IpcVault(channel, timeout_seconds=…)`), `pipeline` (`GuardrailPipeline`). A failure raises `_StartupFailure(name, exc.code or 'COMPONENT_INIT_FAILED')` after closing the components already built, in reverse order. Each built component is recorded as `{'status':'ready'}`. If `preload_model`: `classifier.load()`; success sets `{'status':'ready','model_version':rev}`, and a `GuardrailError` sets `{'status':'unavailable','reason_code':code}`. That case is **not fatal**: Stage 3 then blocks every request. Without preload: `{'status':'lazy'}`. Calls `_instrument_stages`. Returns `(pipeline, components)`. |
| `_StartupFailure(component, reason_code)` | Internal exception. |
| `_handle(pipeline, components, msg) -> (result, error_code)` | `params` that is not a dict → `INVALID_PARAMS`. `firewall.process` → `pipeline.process(**params)` (missing keys are passed as `None`) → `response.to_dict()`. `firewall.clear_context` → `pipeline.clear_user_context(user_id, session_id)` → `{'cleared': True}`. `worker.health` → `{'protocol_version':1,'components':components}`; this is the startup snapshot and is never recomputed. Otherwise `METHOD_NOT_FOUND`. |
| `main() -> int` | 1. `WorkerSettings.from_env()`; `ValueError` → writes a JSON line to stderr and returns **2**. 2. Configures logging. 3. Duplicates fd 1 into a private `protocol_out`, points fd 1 at stderr, and sets `sys.stdout = sys.stderr`. 4. Creates a `StdioChannel` (reader thread puts requests on a `queue.Queue`; `on_close` puts `None`) and starts it. 5. `Settings.from_env()`; `ValueError` → `emit('fatal', {component:'settings', reason_code:str(exc)})` and returns **2**. 6. `_build_pipeline`; `_StartupFailure` → `emit('fatal', …)` and returns **3**. 7. `emit('ready', {protocol_version, pid, components})`. 8. Serial loop: take a message; `None` breaks; a non-string `id` is skipped with no response. `_handle` runs inside try: `GuardrailError` → error code, other exceptions → `WORKER_REQUEST_FAILED`. `channel.respond`; `ChannelClosed` breaks. `finally`: `pipeline.close()`. Returns **0**. |
| `__main__` | `exit_code = main(); logging.shutdown(); stderr.flush(); os._exit(exit_code)`. `os._exit` avoids a SIGABRT from the daemon reader thread blocked in `readline`. |

#### [ipc/channel.py](../../input_firewall/input_guardrails/ipc/channel.py)

`PROTOCOL_VERSION = 1`. `ChannelClosed(Exception)`.

`StdioChannel(reader: BinaryIO, writer: BinaryIO, *, max_message_bytes, on_request: Callable[[dict],None], on_close: Callable[[str],None])` holds a write lock, `_pending: dict[str, Future]` with its own lock, an id counter, a `_closed` Event, and a daemon thread `ipc-reader`.

| Method | Behaviour |
|---|---|
| `start()` | Starts the reader thread. |
| `closed` (property) | Whether `_closed` is set. |
| `_send(msg)` | `json.dumps(allow_nan=False, compact, ensure_ascii=False)`. Over the limit → **raises `ValueError('IPC_MESSAGE_TOO_LARGE')`**. Writes under the lock. If closed → `ChannelClosed`. A write error → `_shutdown('WRITE_FAILED')` then raises `ChannelClosed`. |
| `emit(event, data)` | Sends `{kind:'event', event, data}`. |
| `respond(id, *, result=None, error_code=None)` | Sends `ok:true, result: result or {}`, or `ok:false, error:{code}`. |
| `call(method, params, *, timeout) -> dict` | id `py-N`. Registers a Future (raises `ChannelClosed` if closed), sends the request, and blocks on `future.result(timeout)`. A `FutureTimeout` raises the builtin `TimeoutError(method)`. Always removes the pending entry. Returns the **whole response message** (including `ok`). |
| `_read_loop()` | `readline(max+1)`. EOF → reason `EOF`. Over-length → `IPC_MESSAGE_TOO_LARGE`. Bad JSON → `IPC_INVALID_JSON`. Not a dict → `IPC_INVALID_MESSAGE`. A `response` sets the matching Future (unknown ids ignored). A `request` goes to `on_request`. Any other kind (including events from core) → `IPC_INVALID_MESSAGE`. Any exception → `IPC_READ_FAILED`. Then `_shutdown(reason)`. |
| `_shutdown(reason)` | Idempotent. Sets closed, fails all pending Futures with `ChannelClosed(reason)`, and calls `on_close(reason)`. |

#### [main.py](../../input_firewall/input_guardrails/main.py) / [bootstrap.py](../../input_firewall/input_guardrails/bootstrap.py) / [\_\_init\_\_.py](../../input_firewall/input_guardrails/__init__.py)

- `create_guardrail(settings=None) -> GuardrailPipeline` uses `Settings.from_env()` by default and builds `HorizonInjectionClassifier` (lazy), `PresidioDetector`, `open_vault(settings)` (a real `SQLiteVault`), and `AuditLogger`. On error it closes whatever was built and re-raises. **Not used by the core worker.**
- `open_vault(settings) -> SQLiteVault` sets the keyring account to `sha256(str(database_path.absolute()).lower())`. The service is `settings.keyring_service`.
- `create_entity_stage(settings) -> (EntityReplacementStage, SQLiteVault)` has no caller in the repo.
- `__init__` imports `main`, so `import input_guardrails.<anything>` (including the worker) transitively imports `core.pipeline` and with it `config.thresholds` (see §9).

### 4.3 Python — core types & config

#### [core/enums.py](../../input_firewall/input_guardrails/core/enums.py)
`Source(StrEnum)`: `USER`, `EXTERNAL`; `Tag = Source` (alias). `Verdict`: `ALLOW`, `SUSPICIOUS`, `BLOCK`. `Category`: `ethereum_name, contact_name, phone_number, email_id, public_address, transaction_hash, number`. `PLACEHOLDER_PREFIX`: `Placeholder_Eth_name, Placeholder_Contact_name, Placeholder_Phone_number, Placeholder_Email_id, Placeholder_Public_address, Placeholder_Transaction_hash, Placeholder_Number`. Placeholders look like `<Prefix{N}>`.

#### [core/exceptions.py](../../input_firewall/input_guardrails/core/exceptions.py)
`GuardrailError(code)` carries `.code`; the docstring says only safe reason codes may cross the boundary. Subclasses `LimitExceeded` and `DependencyUnavailable` add no behaviour.

#### [core/interfaces.py](../../input_firewall/input_guardrails/core/interfaces.py)
Protocols: `InjectionClassifier {load(); predict(text)->float; predict_many(texts)->float; close()}`, `EntityDetector {detect(text, *, user_id)->list[EntitySpan]}`, `Vault {resolve(identities)->dict[MappingIdentity, Mapping]; close()}`, `KeyStore {get_or_create_key(*, allow_create=True)->bytes}`, `AuditLogger {record(event)->bool; close()}`. Dataclass `EntitySpan(start:int, end:int, category:Category, normalized_value:str)`, frozen, `repr=False`.

#### [core/types.py](../../input_firewall/input_guardrails/core/types.py)
All are frozen dataclasses (`repr=False` on the sensitive ones).
- `Request(prompt_id, session_id, prompt, source: Source, user_id)`. `Request.validate(...)`: if `prompt` is not a str or any id is not a non-blank str → `GuardrailError('INVALID_ARGUMENT')`. A bad source → `INVALID_SOURCE`.
- `DecodedSegment(text, source_start, source_end, encoding, depth)`. `Canonicalized(clean_text, scan_text, decoded_segments: tuple, flags: frozenset)`.
- `SecretResult(detected=False, category=None, reason_code='NO_SECRET_DETECTED', stop=False, flags=frozenset())`.
- `MappingIdentity(user_id, session_id, prompt_id, source, category, normalized_value)` (hashable). `Mapping(identity, placeholder_name, placeholder_value, created_at: datetime)` with property `origin_prompt_id`.
- `AuditEvent(trace_id, user_ref, session_ref, prompt_ref, source, stage_reached, verdict, reason_code, blocking_stage, injection_score, risk, flags, entity_counts, placeholder_count, duration_ms, model_identifier, model_version)`.

#### [config/settings.py](../../input_firewall/input_guardrails/config/settings.py) — `Settings` (frozen dataclass)

`ROOT` = the `input_guardrails` package dir. Fields and defaults:

| Field | Default | Field | Default |
|---|---|---|---|
| model_repository | `Horizon-Labs/prompt-injection-guard-base` | max_input_bytes | 65536 |
| model_path | `ROOT/data/models/horizon` | max_decode_candidates | 64 |
| device | `cpu` (cpu/cuda/mps) | max_decoded_bytes | 262144 |
| model_window_tokens / overlap | 2048 / 256 | decode_depth / decode_expansion | 2 / 4 |
| model_load_timeout_seconds | 180 | base64_min_length / hex_min_length | 24 / 32 |
| inference_timeout_seconds | 90 | printable_ratio | 0.90 |
| request_timeout_seconds | 120 | max_entity_matches | 512 |
| cpu_threads | 4 | max_model_windows | 64 |
| keyring_service | `input-guardrails/vault/v1` | max_concurrent_inference | 1 (unused) |
| nlp_model / language | `en_core_web_sm` / `en` | max_context_users | 1024 |
| phone_region | `IN` | max_user/session/prompt_id_bytes | 1024 each |
| person_threshold / ambiguous_person_threshold | 0.85 / 0.95 | history_turns / history_bytes | 5 / 1 MiB |
| ambiguous_names | `("mark","grace","will")` | mnemonic_context_tokens / partial_mnemonic_words | 12 / 6 |
| ens_suffixes | `("eth",)` | mnemonic_language | `english` |
| contact_aliases | `{}` (read-only proxy) | log_rotation_bytes / log_backups | 10 MiB / 5 |
| database_path | `ROOT/data/vault_v2.db` | log_path | `ROOT/logs/guardrails.jsonl` |

`__post_init__` checks: ints >0 (exact `int`), floats finite, strs non-blank → else `ValueError('INVALID_CONFIGURATION')`. Paths are coerced to `Path`. `device` must be one of cpu/cuda/mps (`INVALID_MODEL_DEVICE`). `overlap < window-2` (`INVALID_WINDOW_OVERLAP`). `decode_depth≤2`, `decode_expansion≤4`, `history_turns≤5` (`UNSAFE_CONFIGURATION`). `contact_aliases` is frozen. `0≤person≤ambiguous≤1` (`INVALID_PERSON_THRESHOLDS`). ENS suffixes must be non-empty with no dots (`INVALID_ENS_SUFFIX`). `0.9≤printable_ratio≤1` (`INVALID_PRINTABLE_RATIO`).
`from_env()` reads only `INPUT_GUARDRAILS_MODEL_PATH`, `_DATABASE_PATH`, `_LOG_PATH`, `_DEVICE`, `_NLP_MODEL`. Relative paths resolve against the process cwd, which is `FIREWALL_PROJECT_DIR` under core.

#### [config/thresholds.py](../../input_firewall/input_guardrails/config/thresholds.py)
Evaluated at **import time**. If `INPUT_GUARDRAILS_INJECTION_THRESHOLD` (or the fallback `INPUT_GUARDRAILS_THRESHOLD`) is set, `float(v)` is used for both the suspicious and block thresholds of both sources. Otherwise `{USER: (0.50, 0.75), EXTERNAL: (0.30, 0.50)}` as `(suspicious, block)`. There is no range validation.

#### [config/model_runtime.py](../../input_firewall/input_guardrails/config/model_runtime.py)
`HORIZON_RUNTIME_VERSIONS` (read-only): transformers 5.17.0, huggingface-hub 1.33.0, tokenizers 0.23.3, safetensors 0.8.0, torch 2.15.0 (a `+cpu`/`+cuXXX` suffix is allowed).

### 4.4 Python — pipeline and stages

#### [core/pipeline.py](../../input_firewall/input_guardrails/core/pipeline.py) — `GuardrailPipeline`

`__init__(settings, *, classifier, entity_detector, vault, audit)` creates `stage1..stage4` and `ResponseBuilder`, a non-reentrant-use `RLock` gate, `_closed`, and a random 32-byte `_audit_key`. `SecretDetectionStage` construction can raise `DependencyUnavailable('BIP39_UNAVAILABLE')`.

| Method | Behaviour |
|---|---|
| `process(prompt_id, session_id, prompt, source, user_id)` | `Request.validate`: **raises** `GuardrailError` (`INVALID_ARGUMENT`/`INVALID_SOURCE`), which the worker returns as an RPC error rather than a BLOCK. If any id is over its byte limit → BLOCK response, stage `API`, reason `USER_ID_BYTE_LIMIT`/`SESSION_ID_BYTE_LIMIT`/`PROMPT_ID_BYTE_LIMIT`. Non-blocking gate acquire; if busy → BLOCK `PIPELINE_BUSY` (stage `API`). Otherwise `_process`. |
| `_process(request)` | Stage labels used as `blocking_stage`: `API` → `STAGE_1` (canonicalize) → `STAGE_2` (`secret.stop or detected` ⇒ raise `secret.reason_code`) → `STAGE_4_PREPARE` (`plan`) → `STAGE_3` (`predict` on `plan.classifier_views`; BLOCK ⇒ raise `INJECTION_BLOCK`) → `STAGE_4_COMMIT` (`stage4.commit(plan)`; reason `INJECTION_REVIEW` if SUSPICIOUS, else `SCAN_COMPLETE`). `check_deadline()` runs after each stage and raises `REQUEST_TIMEOUT` once `request_timeout_seconds` (120) has elapsed since the start. A closed pipeline → `PIPELINE_CLOSED`. `GuardrailError` → BLOCK with `exc.code` if it matches `[A-Z0-9_]{1,64}`, else `SECURITY_OPERATION_FAILED`. Any other exception → BLOCK `PIPELINE_FAILED`. Always returns `_finish(...)`. |
| `_reference(value)` | HMAC-SHA256 with the per-instance key (hex). Used for audit refs, so refs cannot be linked across worker restarts. |
| `_finish(...)` | Builds the response. Logs `firewall decision` (warn on BLOCK) with trace_id, source, stage_reached, verdict, reason, score, both thresholds, entity tags/counts, placeholder_count, vault_committed, duration. Records an `AuditEvent` (`model_identifier=settings.model_repository`, `model_version=classifier.version`). If audit returns False or raises, adds the flag `audit_unavailable` (the verdict is unchanged). Calls `prepared.discard()`. |
| `clear_user_context(user_id, session_id=None)` | Under the gate: `stage2.clear_user_context`. |
| `close()` | Idempotent under the gate: stage2.close, classifier.close, vault.close, audit.close (nested `finally`). Also `__enter__`/`__exit__`. |

#### [stages/stage1_canonicalization.py](../../input_firewall/input_guardrails/stages/stage1_canonicalization.py)

- `hidden(char)` is true for Unicode category `Cf`, variation selectors FE00–FE0F, E0100–E01EF, and tags E0000–E007F.
- `unicode_payload(text)` decodes smuggled bytes from tag chars (E0020–E007E → byte), VS1–16 (→0–15), and VS17–256 (→16+). Strict UTF-8 decode; raises `UnicodeError`.
- `CanonicalizationStage(settings).run(text) -> Canonicalized`:
  1. Encoding error → `INVALID_TEXT`. More than `max_input_bytes` → `LimitExceeded('INPUT_BYTE_LIMIT')`.
  2. NFKC (flag `nfkc` if it changed anything).
  3. Line by line: removes hidden chars and collapses non-newline whitespace to a single space. If a line contained hidden chars: flag `invisible_chars`. A non-empty payload becomes a `DecodedSegment(payload, line offsets, 'unicode', depth 1)`; an undecodable payload → `UNREADABLE_UNICODE_PAYLOAD`.
  4. Flags: `role_spoof` (`<|system…|>` or `system:/developer:/assistant:`), `placeholder_spoof` (legacy `<ENS|ADDR|PERSON|EMAIL|PHONE|IDENTITY|CARD|TXHASH>_(USER|EXT)_…>` forms), `authority_claim` (ignore/override/supersede … instructions/system/rules), `lookalike_chars` (any Cyrillic/Greek char).
  5. Bounded BFS decoding of `clean` plus the unicode segments: hex (even length, ≥32, optional 0x), base64/base64url (≥24), URL percent-encoding, and HTML entities. Bare 40- or 64-hex strings (addresses/hashes) are skipped. Depth < `decode_depth`. Each attempt counts toward `max_decode_candidates` (`DECODE_CANDIDATE_LIMIT`, or `DECODE_LIMIT` for the initial unicode segments). Decoded bytes are budgeted against `min(max_decoded_bytes, size*decode_expansion)` (`DECODE_BYTE_LIMIT`). A candidate is accepted only if it decodes as valid UTF-8, differs from the input, and has printable ratio ≥ 0.9. It is NFKC-normalized. A nested unicode payload → `NESTED_UNICODE_PAYLOAD_UNSUPPORTED`. Hidden chars are stripped. A nested segment inherits its parent's source span.
  6. Flag `encoded_content` if any segment exists. Returns `Canonicalized(clean, clean, segments, flags)`.

#### [stages/stage2_secret_detection.py](../../input_firewall/input_guardrails/stages/stage2_secret_detection.py)

- `blocked(code, category='security_failure') -> SecretResult(True, category, code, True)`.
- `SecretDetectionStage(settings)` loads `mnemonic.Mnemonic(language)` (else `DependencyUnavailable('BIP39_UNAVAILABLE')`) and holds the in-RAM history `dict[(user_id, session_id), deque[str]]`, a total byte count, and an RLock.
- `_phrase(text)` checks windows of 12/15/18/21/24 lowercase word tokens that are joined only by whitespace, `,` or `-`. If all words are in the wordlist and the checksum passes → `VALID_BIP39`. Otherwise, for each `RECOVERY` indicator, it looks at up to 12 tokens before and after for a run of ≥6 consecutive wordlist words → `CONTEXTUAL_RECOVERY_PHRASE`.
- `_scan(text)` checks, in order: phrase; `PATTERNS` (`API_CREDENTIAL`, `JWT_CREDENTIAL`, `PASSWORD_ASSIGNMENT`); 64-hex with private context or without tx context within ±80 chars → `PRIVATE_OR_AMBIGUOUS_HEX`; embedded JSON whose `crypto`/`Crypto` dict has `ciphertext` and `kdf` → `KEYSTORE_JSON`.
- `run(request, normalized)`: under the lock. Closed → `CONTEXT_CLOSED`. `GuardrailError` → `blocked(code)`. Any other exception → `blocked('SECRET_SCAN_FAILED')`.
- `_run`: scans `scan_text` and every decoded segment. EXTERNAL returns clean without touching history. For USER: user-id byte check; at most `max_context_users` scopes (`USER_CONTEXT_COUNT_LIMIT`). Cross-turn detection joins consecutive "continuation" turns (lexical, and either all wordlist words or containing a RECOVERY indicator, with no `.!?;{}<>` outside the indicator) and runs `_phrase` → `CROSS_TURN_<code>`. It then appends the turn (deque maxlen 5), enforces `history_bytes` (`USER_CONTEXT_BYTE_LIMIT`), and updates the counters.
- `clear_user_context(user_id, session_id=None)` and `close()` (clears and marks closed).

#### [stages/stage3_injection_detection.py](../../input_firewall/input_guardrails/stages/stage3_injection_detection.py)

`InjectionResult(verdict, score)`. `InjectionDetectionStage(classifier).run(canonical, source, *, views=None)`: views default to `scan_text` plus the decoded texts. Calls `classifier.predict_many(views)`. A `GuardrailError` passes through; any other exception → `CLASSIFIER_FAILED`. A non-numeric or out-of-range score → `MODEL_SCORE_INVALID`. With `(suspicious, block) = THRESHOLDS[source]`: if both are ≥1.0 the verdict is **always ALLOW**. Otherwise BLOCK if score ≥ block, SUSPICIOUS if ≥ suspicious, else ALLOW.

#### [stages/stage4_entity_replacement.py](../../input_firewall/input_guardrails/stages/stage4_entity_replacement.py)

- `PreparedEntities` (mutable dataclass): `sanitized_text`, `sanitized_decoded`, `mappings`, `flags`, `committed=True`. Property `placeholders -> [{'placeholder', 'tag'}]`. `discard()` clears the text and mappings.
- `EntityPlan`: `canonical`, `clean_spans`, `decoded_spans`, `source_regions` (merged), `identities` (ordered, deduped), `classifier_views`. Property `entity_counts`.
- `replace_spans(text, [(start,end,value)])` substitutes from right to left.
- `EntityReplacementStage(settings, detector, vault)`:
  - `prepare(request, canonical) -> EntityPlan` detects on `clean_text` and on every decoded segment. The running total is capped at `max_entity_matches` (`ENTITY_MATCH_LIMIT`), and `resolve_spans` resolves overlaps. Identities are `(user, session, prompt, source, category, normalized_value)`, deduped in first-seen order. A decoded segment with entities must be depth 1 (`NESTED_ENTITY_SOURCE_UNSAFE`) and have a valid source span (`ENCODED_ENTITY_SOURCE_UNSAFE`). Its source region is merged together with any overlapping clean spans. Classifier views: the visible text with merged regions replaced by `<REDACTED_ENCODED>` and other spans by `<CATEGORY_UPPER>` (for example `<ETHEREUM_NAME>`), followed by each decoded segment masked the same way. **No vault access.** Unexpected errors → `ENTITY_STAGE_FAILED`.
  - `commit(plan) -> PreparedEntities` calls `vault.resolve(plan.identities)`. The key set must equal the identities (`VAULT_CONTRACT_VIOLATION`). It builds the sanitized visible text (regions → `<REDACTED_ENCODED>`, spans → placeholder names) and the sanitized decoded texts. Flags: canonical flags plus `encoded_entity_redacted` if any region was redacted. Unexpected errors → `ENTITY_STAGE_FAILED`.
  - `run(request, canonical)` = `commit(prepare(...))` (standalone/tests).

### 4.5 Python — output, audit, security

- [output/response_models.py](../../input_firewall/input_guardrails/output/response_models.py) defines `GuardrailResponse` (frozen) with the fields of the TS `GuardrailResponse` schema; `flags` and `placeholders` are tuples. `to_dict()` turns tuples into lists and, **when blocked, removes `sanitized_prompt` and `placeholders`**.
- [output/response_builder.py](../../input_firewall/input_guardrails/output/response_builder.py) provides `ResponseBuilder.build(request, trace_id, verdict, flags, *, reason_code, blocking_stage=None, score=None, prepared=None)`. A non-BLOCK without a committed `prepared.sanitized_text` raises `GuardrailError('UNCOMMITTED_OUTPUT')`. Status is BLOCKED or SUCCESS. `requires_review` iff SUSPICIOUS. Risk is HIGH, MEDIUM (suspicious) or LOW. `block_reason` and `blocking_stage` are set only when blocked. Flags are sorted.
- [output/reasons.py](../../input_firewall/input_guardrails/output/reasons.py) holds `BLOCK_REASONS` (33 codes → safe English). `block_reason(code)` falls back to "The request was blocked because a security check failed.".
- [audit/audit_logger.py](../../input_firewall/input_guardrails/audit/audit_logger.py): `AuditLogger(settings)` rejects a symlinked path (`UNSAFE_LOG_PATH`) and creates the dir (0700) and file (0600) plus `<log>.lock`. It sets up a `RotatingFileHandler` (10 MiB × 5). Any init error → `AUDIT_INIT_FAILED`. `record(event) -> bool` validates trace_id (32 hex) and refs (64 hex), takes a **non-blocking** exclusive lock (if contended it returns False), reopens the stream, rolls over if needed, writes `asdict(event) + timestamp_utc` as one JSON line, flushes, and chmods the files 0600. Any exception → False. `close()` releases it.
- [security/file_lock.py](../../input_firewall/input_guardrails/security/file_lock.py): `IS_WINDOWS`, `O_NOFOLLOW` (0 on Windows), `lock_exclusive(fd, blocking=True)` and `unlock(fd)` (`fcntl.flock` on Unix; `msvcrt.locking` on byte 0 on Windows, where blocking retries forever), and `fchmod_if_supported(fd, mode)`.
- [security/secret_patterns.py](../../input_firewall/input_guardrails/security/secret_patterns.py): `RECOVERY` (seed/recovery phrase, mnemonic, wallet backup, BIP39, 12/24-word phrase), `HEX_KEY` (64 hex), `PRIVATE_CONTEXT`, `TX_CONTEXT`, `PATTERNS` (`sk-…`, `ghp_…`, `AKIA…`; JWT; password/passphrase/pin assignment).
- [security/span_utils.py](../../input_firewall/input_guardrails/security/span_utils.py): `PRIORITY` is ethereum_name < email_id < public_address < transaction_hash < phone_number < contact_name < number. `resolve_spans(spans, text, limit)` enforces the limit (`ENTITY_MATCH_LIMIT`) and validates each span (`INVALID_ENTITY_SPAN`). It greedily keeps non-overlapping spans sorted by (priority, longer first, start) and returns them sorted by start.

### 4.6 Python — adapters

#### [presidio_detector.py](../../input_firewall/input_guardrails/adapters/entity_detector/presidio_detector.py) — `PresidioDetector`

`__init__` imports spaCy, Presidio, ens_normalize, eth_utils, email_validator and phonenumbers (`ENTITY_DEPENDENCY_UNAVAILABLE`). It loads the local spaCy model, which must have `ner` (`PERSON_NER_UNAVAILABLE`), and builds an `AnalyzerEngine` with only a PERSON `SpacyRecognizer`. Other failures → `LOCAL_PERSON_MODEL_UNAVAILABLE`.
`detect(text, *, user_id)`: text over `max(max_input_bytes, max_decoded_bytes)` → `ENTITY_TEXT_BYTE_LIMIT`. Recognizers, in order:
1. ENS names with suffix allowlist `.eth`, normalized by `ens_normalize`.
2. `0x`+40 hex addresses if all-lower, all-upper, all-digit or a valid checksum, normalized to lowercase.
3. 64-hex transaction hashes (0x optional), lowercased without the prefix.
4. Emails via `validate_email(check_deliverability=False).normalized`.
5. Phones via `PhoneNumberMatcher(region 'IN')`: must be valid and not adjacent to a currency/amount token (`_amount`), formatted E.164.
6. Per-user `contact_aliases`, casefolded.
7. Presidio PERSON above `person_threshold`, or 0.95 for the ambiguous names, casefolded.
8. Generic numbers (`_number`: Decimal-normalized, trailing zeros stripped, leading `+` removed).

Then `resolve_spans`. Unexpected errors → `ENTITY_DETECTION_FAILED`.

#### [horizon_classifier.py](../../input_firewall/input_guardrails/adapters/injection_classifier/horizon_classifier.py)

- `verify_manifest(path, repository) -> dict` checks `guardrails-model.json`: repository match, 40-hex revision, `sha256` covering `config.json`, `tokenizer.json`, `tokenizer_config.json` and `model.safetensors`, bare filenames, and each file's SHA-256. Any failure → `MODEL_MANIFEST_INVALID`.
- `_worker(connection, options)` is the spawned subprocess. It runs `verify_runtime_versions`, imports torch and transformers, sets threads, verifies the manifest, and loads the tokenizer and model `local_files_only`, `trust_remote_code=False`, safetensors. Loading-info issues → `MODEL_WEIGHTS_INCOMPLETE`. Then `verify_model_configuration`. Labels must be exactly {0,1}→{SAFE,INJECTION} (`MODEL_LABEL_MAPPING_INVALID`). It checks `max_position_embeddings` (`MODEL_CONTEXT_INVALID`) and the window/overlap capacity (`MODEL_WINDOW_INVALID`), then sends `('ready', revision)`, or `('error', code)` and exits. Loop: receive a tuple of texts (`None` exits). For each text it pre-computes the expected window count and enforces `max_windows` (`MODEL_WINDOW_LIMIT`). It tokenizes with `stride=overlap` and overflow and checks the count matches (`MODEL_WINDOW_COVERAGE_INVALID`). It runs inference per window and checks the logits shape `(1,2)` and that they are finite (`MODEL_OUTPUT_INVALID`). It takes softmax[INJECTION] (`MODEL_SCORE_INVALID`) and sends `('score', max)` or `('error', code)`, then clears its locals.
- `HorizonInjectionClassifier(settings)` has a `Lock`, `_process`, `_connection`, `_closed`, and `version` (the model revision once loaded).
  - `_stop(graceful=False)`: if graceful, sends `None` and joins for 1 s. Closes the pipe, then terminate, join, and kill if needed.
  - `_receive(timeout, timeout_code)`: poll times out → `GuardrailError(timeout_code)` and the process is stopped. `('error', code)` → graceful stop and raise the code. Other exceptions → `MODEL_WORKER_FAILED`.
  - `_load()`: closed → `CLASSIFIER_CLOSED`. Returns if the process is alive. A missing manifest file → `LOCAL_MODEL_UNAVAILABLE`. Spawns `multiprocessing` (spawn context, daemon) and waits `model_load_timeout_seconds` (`MODEL_LOAD_TIMEOUT`). A non-ready reply → `MODEL_WORKER_PROTOCOL_INVALID`. Other errors → `MODEL_LOAD_FAILED`.
  - `load()` is a locked `_load`. `predict(text)` = `predict_many((text,))`.
  - `predict_many(texts)` validates the count (1…`max_decode_candidates+1`) and types (`MODEL_INPUT_INVALID`). The byte total must be ≤ `max_input_bytes + max_decoded_bytes + max_entity_matches*128` (`MODEL_INPUT_BYTE_LIMIT`). Lock acquire timeout → `INFERENCE_BUSY`. It calls `_load()` (lazy load and auto-respawn), sends, and receives within `inference_timeout_seconds` (`INFERENCE_TIMEOUT`). It validates the score (`MODEL_SCORE_INVALID`). Other errors → `MODEL_INFERENCE_FAILED`.
  - `close()` marks the classifier closed and does a graceful stop.

#### [runtime_validation.py](../../input_firewall/input_guardrails/adapters/injection_classifier/runtime_validation.py)
- `verify_runtime_versions()` imports each module and compares `__version__` to the pins (torch suffix stripped). An import failure → `MODEL_RUNTIME_UNAVAILABLE`. A mismatch → `MODEL_RUNTIME_VERSION_MISMATCH`.
- `verify_model_configuration(model, serialized)` compares config fields to `config.json`: `model_type` must be `modernbert`, and `layer_types` and the per-layer `attention_type` must match. `rope_parameters` must match, with `rope_type == 'default'` and a valid theta. The `<layer_type>_inv_freq` buffers must match the recomputed values (allclose). Sliding windows must equal `local_attention//2+1`, and `mlp_norm.eps` must match `norm_eps`. Errors: `MODEL_CONFIG_MISMATCH`, `MODEL_ROPE_CONFIG_MISMATCH`, `MODEL_ROPE_CONFIG_UNSUPPORTED`, `MODEL_CONFIG_VALIDATION_FAILED`.

#### [ipc_vault.py](../../input_firewall/input_guardrails/adapters/storage/ipc_vault.py) — `IpcVault(channel, *, timeout_seconds)` (the vault the worker uses)

`resolve(identities)`:
1. Closed → `VAULT_CLOSED`. Duplicates → `DUPLICATE_MAPPING_IDENTITY`. Empty → `{}` (no RPC). More than one `(user, session, prompt, source)` scope → `MAPPING_SCOPE_MISMATCH`.
2. Calls `channel.call('vault.resolve', {'identities': [...]}, timeout)`. Timeout → `VAULT_RPC_TIMEOUT`. Closed channel → `VAULT_RPC_UNAVAILABLE`. The oversize `ValueError` is not caught here; Stage 4 turns it into `ENTITY_STAGE_FAILED`.
3. `ok:false` → `GuardrailError(code)` if the code matches `[A-Z0-9_]{1,64}`, else `PLACEHOLDER_STORAGE_FAILED`.
4. Validates the result. `mappings` must be a list of the same length. Each `placeholder_name` must match `<{PREFIX[category]}[1-9]\d*>`, `placeholder_value` must equal the identity's `normalized_value`, and `created_at` must be a finite number. Otherwise → `VAULT_CONTRACT_VIOLATION`.
5. Returns `Mapping(identity, name, value, datetime.fromtimestamp(created, UTC))` per identity.

`close()` sets `_closed`.

#### [sqlite_vault.py](../../input_firewall/input_guardrails/adapters/storage/sqlite_vault.py) — `SQLiteVault` (standalone path only)

Constants: `WEB3_CATEGORIES` = {ethereum_name, public_address, transaction_hash}. `PERSONAL_CATEGORIES` = {number, phone_number, contact_name, email_id}. `MAPPING_TABLES`, `COUNTER_TABLE='session_placeholder_counters'`, `RESOLUTION_TABLE='tool_resolutions'`, `TABLES`. `table_for(category)`.
- `__init__(path, key_store, encryption=None)` creates the parent dir 0700 and refuses symlinks (`UNSAFE_VAULT_PATH`). Under an exclusive `<db>.init.lock` it gets the key, with `allow_create` only if the db is empty or missing, then opens or creates the file 0600 (must be regular). It connects via SQLCipher and runs `_initialize_schema` in a transaction. Other errors → `VAULT_INIT_FAILED`.
- `_initialize_schema`: an empty db creates the four tables and sets `user_version=5`. The table set must equal `TABLES` and the version must be 5, else `VAULT_SCHEMA_UNSUPPORTED`. Columns and unique indexes are validated (`VAULT_SCHEMA_UNSUPPORTED` / `VAULT_INDEX_INVALID`). The table DDL is the same as core's vault (see §5).
- `_transaction()` is `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`. `_scope(identity)` = (user, session, source, tag).
- `resolve(identities)`: same duplicate and scope checks as `IpcVault`. In one transaction, per identity: an existing row with the same (user, session, **prompt**, source, tag, value) is reused. Otherwise it takes `next_index` from the counter (inserting 2 when there is no row) and inserts `<Prefix{index}>`. Other errors → `PLACEHOLDER_STORAGE_FAILED`; `PLACEHOLDER_COUNTER_INVALID` if index < 1.
- `diagnostics()` returns cipher version, integrity error count, schema version, tables, and file/dir modes (`VAULT_DIAGNOSTICS_FAILED`). `close()` closes the connection and drops the key.

#### [encryption.py](../../input_firewall/input_guardrails/adapters/storage/encryption.py)
`Encryption` protocol. `SQLCipherEncryption.connect(path, key)`: the key must be 32 bytes (`INVALID_VAULT_KEY`). `sqlcipher3` must be importable (`SQLCIPHER_UNAVAILABLE`). It runs `PRAGMA key = "x'<hex>'"` and requires a non-empty `cipher_version` (`SQLCIPHER_NOT_ACTIVE`), then a probe query, `temp_store=MEMORY`, `foreign_keys=ON`, `journal_mode=DELETE`, `synchronous=FULL`. Other errors → `VAULT_ENCRYPTION_INIT_FAILED`.

#### [os_keyring.py](../../input_firewall/input_guardrails/adapters/key_store/os_keyring.py) — `OSKeyring(service, account).get_or_create_key(*, allow_create=True)`
Without `keyring`: `KEYRING_UNAVAILABLE`. Approved backends are SecretService, macOS and Windows; others → `INSECURE_KEYRING_BACKEND`. If the key is missing and `allow_create` is false → `VAULT_KEY_MISSING`; otherwise it generates `token_hex(32)` and stores it. It re-reads to round-trip (`KEYRING_ROUNDTRIP_FAILED`) and the key must be 32 bytes (`INVALID_VAULT_KEY`). Other errors → `KEYRING_ACCESS_FAILED`.

### 4.7 Python scripts

- [download_models.py](../../input_firewall/input_guardrails/scripts/download_models.py) (working tree):
  - `download(destination, revision='main') -> manifest`. If the destination exists: `verify_manifest` (full SHA-256), and a pinned revision that differs → `MODEL_DESTINATION_REVISION_CONFLICT`. Otherwise a symlinked path → `UNSAFE_MODEL_PATH`. It creates the parent 0700 and resolves `revision` to a commit SHA via `HfApi(token=False).model_info`. It runs `snapshot_download` of `config.json`, `model.safetensors`, `tokenizer.json`, `tokenizer_config.json` and `special_tokens_map.json` into a temp staging dir beside the destination, writes the manifest (repository, sha, sha256 map), verifies it, and chmods 0700. If the destination appeared meanwhile → `MODEL_DESTINATION_EXISTS`; otherwise it atomically `rename`s.
  - `main()`: `--output` (default `Settings.from_env().model_path`, evaluated before the `try`) and `--revision`. Prints `{"repository","revision","result":"READY"}` and returns 0, or `{"result":"FAILED","reason_code","detail": "<Type>: <msg>"[:500]}` and returns 1.
  - `_chain(exc)` walks `__cause__`/`__context__`.
  - `classify(exc)` maps to `MODEL_DISK_FULL` (ENOSPC/EDQUOT), `MODEL_PERMISSION_DENIED`, `MODEL_REPOSITORY_NOT_FOUND`, `MODEL_REVISION_NOT_FOUND`, `MODEL_NETWORK_ERROR` (by exception class name), `MODEL_HTTP_ERROR`, else `MODEL_DOWNLOAD_FAILED`.
- [check_runtime.py](../../input_firewall/input_guardrails/scripts/check_runtime.py): `create_guardrail()` (opens the real Python SQLiteVault) and `classifier.load()`. It prints the model revision and transformers version. With `--stdin [--source]` it processes stdin with random ids and prints a redacted response plus the placeholder count, then clears the context. Failure → `{"initialization":"FAILED","reason_code"}`, exit 1.
- [check_vault.py](../../input_firewall/input_guardrails/scripts/check_vault.py): `open_vault(Settings.from_env())` and `diagnostics()`. It checks the four expected tables, schema 5, that plain sqlite3 is rejected, no integrity errors, and modes 0600/0700. Prints a JSON report; exit 0/1.

### 4.8 Packaging

[pyproject.toml](../../input_firewall/pyproject.toml): setuptools, package `input-guardrails` 0.4.0, `requires-python >=3.11,<3.15`, dependencies from `requirements.txt`, excludes tests. [requirements.txt](../../input_firewall/requirements.txt): mnemonic, ens-normalize, eth-utils, eth-hash[pycryptodome], phonenumbers, email-validator, presidio-analyzer, spacy 3.8.x, the `en_core_web_sm` 3.8.0 wheel URL, sqlcipher3 0.6.x, keyring 25.x, and exact torch 2.15.0 / transformers 5.17.0 / huggingface-hub 1.33.0 / safetensors 0.8.0 / tokenizers 0.23.3. [.env.example](../../input_firewall/.env.example): see §5.

---

## 5. Protocols & data formats

### 5.1 Wire protocol v1 (stdio NDJSON; [schema](../../contracts/firewall-protocol.schema.json))

One UTF-8 JSON object per line. Core writes to the worker's stdin and reads its stdout, which carries only protocol messages. stderr carries JSON log lines. Default line limit is 4 MiB on both sides (`FIREWALL_MAX_MESSAGE_BYTES` → `INPUT_GUARDRAILS_WORKER_MAX_MESSAGE_BYTES`). Request ids are `core-N` for core→worker and `py-N` for worker→core.

| Direction | Method / event | params / data | result |
|---|---|---|---|
| worker→core | event `ready` | `{protocol_version:1, pid, components:{name:{status, reason_code?, model_version?}}}` | — |
| worker→core | event `fatal` | `{component, reason_code}` (then exit 2/3) | — |
| core→worker | `firewall.process` | `{prompt_id, session_id, prompt, source, user_id}` | `GuardrailResponse` |
| core→worker | `firewall.clear_context` | `{user_id, session_id: string\|null}` | `{cleared:true}` |
| core→worker | `worker.health` | `{}` | `{protocol_version, components}` |
| worker→core | `vault.resolve` | `{identities:[{user_id, session_id, prompt_id, source, category, normalized_value}]}` (≤4096) | `{mappings:[{placeholder_name, placeholder_value, created_at}]}` in input order |

Example exchange:

```json
{"kind":"event","event":"ready","data":{"protocol_version":1,"pid":4242,"components":{"injection_classifier":{"status":"ready","model_version":"fc071c5754f8cf2edce9dc1d7fd3513ef9287007"},"entity_detector":{"status":"ready"},"audit_logger":{"status":"ready"},"vault":{"status":"ready"},"pipeline":{"status":"ready"}}}}
{"kind":"request","id":"core-1","method":"firewall.process","params":{"prompt_id":"p1","session_id":"s1","prompt":"Send 5 ETH to alice.eth","source":"USER","user_id":"u1"}}
{"kind":"request","id":"py-1","method":"vault.resolve","params":{"identities":[{"user_id":"u1","session_id":"s1","prompt_id":"p1","source":"USER","category":"number","normalized_value":"5"},{"user_id":"u1","session_id":"s1","prompt_id":"p1","source":"USER","category":"ethereum_name","normalized_value":"alice.eth"}]}}
{"kind":"response","id":"py-1","ok":true,"result":{"mappings":[{"placeholder_name":"<Placeholder_Number1>","placeholder_value":"5","created_at":1795000000.123},{"placeholder_name":"<Placeholder_Eth_name1>","placeholder_value":"alice.eth","created_at":1795000000.123}]}}
{"kind":"response","id":"core-1","ok":true,"result":{"trace_id":"9f…","prompt_id":"p1","session_id":"s1","user_id":"u1","source":"USER","status":"SUCCESS","verdict":"ALLOW","blocked":false,"requires_review":false,"risk":"LOW","flags":[],"reason_code":"SCAN_COMPLETE","block_reason":null,"injection_score":0.01,"blocking_stage":null,"sanitized_prompt":"Send <Placeholder_Number1> ETH to <Placeholder_Eth_name1>","placeholders":[{"placeholder":"<Placeholder_Number1>","tag":"number"},{"placeholder":"<Placeholder_Eth_name1>","tag":"ethereum_name"}]}}
```

A blocked response omits `sanitized_prompt` and `placeholders`. Example: `{"…","status":"BLOCKED","verdict":"BLOCK","blocked":true,"risk":"HIGH","reason_code":"INJECTION_BLOCK","block_reason":"The prompt exceeded the configured prompt-injection blocking threshold.","blocking_stage":"STAGE_3","injection_score":0.93}`.
Error response: `{"kind":"response","id":"core-2","ok":false,"error":{"code":"INVALID_ARGUMENT"}}`.

Stderr log line (worker → pino): `{"time":1795000000123,"level":"info","logger":"input_guardrails.worker","msg":"stage completed","stage":"STAGE_3_INJECTION_DETECTION","duration_ms":412.1,"verdict":"ALLOW","injection_score":0.01}`.

### 5.2 Model download script output (one-shot child, stdout)
`{"repository":"Horizon-Labs/prompt-injection-guard-base","revision":"<sha>","result":"READY"}` or `{"result":"FAILED","reason_code":"MODEL_NETWORK_ERROR","detail":"ConnectError: …"}`. stderr carries Hugging Face progress output.

### 5.3 DB tables touched
Through the bridge, core's `VaultRepository.resolveMappings` reads and writes (internals in the vault module doc):
- `web3_placeholders` (ethereum_name, public_address, transaction_hash) and `personal_placeholders` (number, phone_number, contact_name, email_id). Columns: `id, user_id, session_id, prompt_id, source, placeholder_name, placeholder_value, tag, created_at REAL`. UNIQUE(user, session, source, tag, placeholder_name) and UNIQUE(user, session, prompt, source, tag, placeholder_value).
- `session_placeholder_counters(user_id, session_id, source, tag, next_index)` PK(user, session, source, tag).
- `tool_resolutions` is created and validated by Python `SQLiteVault`, but not used by the firewall.

The Python `SQLiteVault` defines the same schema (user_version 5), but only `create_guardrail`, `check_vault` and the tests use it. Its default file is `input_guardrails/data/vault_v2.db`; core's vault defaults to `core/data/firewall_vault.db`.

### 5.4 Files on disk

| Path | Writer | Content |
|---|---|---|
| `<model_path>/` (default `input_firewall/input_guardrails/data/models/horizon/`) | download_models.py | `config.json`, `model.safetensors`, `tokenizer.json`, `tokenizer_config.json`, `special_tokens_map.json`, `guardrails-model.json` (`{repository, revision, sha256:{file:hex}}`). Staging dir `.horizon-*` beside it. |
| `<log_path>` (default `input_guardrails/logs/guardrails.jsonl`) + `.1…5` + `.lock` | AuditLogger | One `AuditEvent` + `timestamp_utc` JSON per line (0600). |
| `<database_path>` + `.init.lock` | SQLiteVault (standalone only) | SQLCipher db. |
| OS keyring `(input-guardrails/vault/v1, sha256(lower(abs db path)))` | OSKeyring (standalone only) | 32-byte hex key. |

### 5.5 Environment variables

Read by core config ([env.ts](../../core/src/config/env.ts)) and used by this module:

| Var | Default | Meaning |
|---|---|---|
| `FIREWALL_PROJECT_DIR` | `../input_firewall` (absolute) | Worker cwd |
| `FIREWALL_PYTHON_BIN` | `../input_firewall/.venv/bin/python` | Interpreter (must be executable) |
| `FIREWALL_WORKER_MODULE` | `input_guardrails.worker` | `-m` module |
| `FIREWALL_PRELOAD_MODEL` | `true` | → `INPUT_GUARDRAILS_WORKER_PRELOAD_MODEL` |
| `FIREWALL_STARTUP_TIMEOUT_MS` | 300000 | Wait for the `ready` event |
| `FIREWALL_REQUEST_TIMEOUT_MS` | 150000 | Per-RPC timeout (process / clear / health) |
| `FIREWALL_SHUTDOWN_TIMEOUT_MS` | 10000 | EOF→SIGTERM→SIGKILL steps |
| `FIREWALL_VAULT_RPC_TIMEOUT_MS` | 10000 | → `INPUT_GUARDRAILS_WORKER_VAULT_RPC_TIMEOUT_SECONDS` (ceil, ≥1) |
| `FIREWALL_MAX_MESSAGE_BYTES` | 4194304 | Line limit both directions |
| `FIREWALL_AUTO_DOWNLOAD_MODEL` | `true` | Run the provisioner |
| `FIREWALL_MODEL_DOWNLOAD_MODULE` | `input_guardrails.scripts.download_models` | Download script module |
| `FIREWALL_MODEL_REVISION` | unset (40-hex if set) | Pinned HF commit |
| `FIREWALL_MODEL_DOWNLOAD_TIMEOUT_MS` | 1800000 | Download timeout |
| `INPUT_GUARDRAILS_*` | — | All forwarded verbatim (`passthroughEnv`). `INPUT_GUARDRAILS_MODEL_PATH` is also resolved against `FIREWALL_PROJECT_DIR` into `config.firewall.model.path`. |
| `LOG_LEVEL` | `info` | → `INPUT_GUARDRAILS_WORKER_LOG_LEVEL` via `PY_LOG_LEVEL` |
| `PATH, HOME, LANG, LC_ALL, TMPDIR, TZ, *_PROXY` | inherited | Only OS vars passed to the children |

Read by Python:

| Var | Default | Read in | Meaning |
|---|---|---|---|
| `INPUT_GUARDRAILS_WORKER_VAULT_RPC_TIMEOUT_SECONDS` | 10 | worker.py | `IpcVault` timeout |
| `INPUT_GUARDRAILS_WORKER_MAX_MESSAGE_BYTES` | 4 MiB | worker.py | Channel limit |
| `INPUT_GUARDRAILS_WORKER_PRELOAD_MODEL` | true | worker.py | Load Horizon before `ready` |
| `INPUT_GUARDRAILS_WORKER_LOG_LEVEL` | info | worker.py | DEBUG/INFO/WARNING/ERROR |
| `INPUT_GUARDRAILS_MODEL_PATH` | `ROOT/data/models/horizon` | settings.py | Model dir |
| `INPUT_GUARDRAILS_DATABASE_PATH` | `ROOT/data/vault_v2.db` | settings.py | Standalone vault only |
| `INPUT_GUARDRAILS_LOG_PATH` | `ROOT/logs/guardrails.jsonl` | settings.py | Audit log |
| `INPUT_GUARDRAILS_DEVICE` | cpu | settings.py | Torch device |
| `INPUT_GUARDRAILS_NLP_MODEL` | en_core_web_sm | settings.py | spaCy model |
| `INPUT_GUARDRAILS_INJECTION_THRESHOLD` / `INPUT_GUARDRAILS_THRESHOLD` | unset | thresholds.py | Single threshold for every band |
| `INPUT_GUARDRAILS_TEST_PACKAGE_DIR` | — | fake_firewall_worker.py | Test-only sys.path entry |
| `INPUT_GUARDRAILS_FAKE_DOWNLOAD_FAIL` | — | fake_download_models.py | Test-only failure switch |

[.env.example](../../input_firewall/.env.example) (and the firewall block of `core/.env.example`) sets `INPUT_GUARDRAILS_MODEL_PATH=input_guardrails/data/models/horizon`, **`INPUT_GUARDRAILS_INJECTION_THRESHOLD=1.0`**, `DEVICE=cpu`, `NLP_MODEL=en_core_web_sm`, and `LOG_PATH`; the Python example also sets `DATABASE_PATH`.

---

## 6. Interactions with other modules

### 6.1 Server boot
1. [http/server.ts](../../core/src/http/server.ts) calls `createFirewallContainer(config, logger)` ([container.ts](../../core/src/container.ts)). That opens the vault (`createVaultContainer`: SQLCipher connector, `ensureVaultSchema`, `VaultRepository`) and constructs `InputFirewall({config: config.firewall, logLevel, vault, logger})`, which registers the `vault.resolve` bridge. Nothing is spawned yet.
2. After the HTTP server is listening, server.ts calls `container.firewall.start()` without awaiting it. On success its local `firewallReady = true`; on failure it only logs, and readiness stays false. There is no retry from server.ts.
3. `start()` → `#ensureStarted` → `ensureInjectionModel` (may spawn the download script) → `PythonWorker.start` (preflight, spawn, the worker builds components and preloads the model) → `ready` event → `health()` → `worker.health` RPC.

### 6.2 Chat turn ([chat/chat.service.ts](../../core/src/chat/chat.service.ts))
1. ChatService refuses with HTTP 503 `FIREWALL_UNAVAILABLE` if `firewallReady()` is false, or if `#pendingFirewall >= CHAT_MAX_PENDING_FIREWALL` (default 8).
2. It emits `chat.status {type:'firewall'}` and calls `firewall.run({userId, sessionId: chatSessionId, prompt: text, source: 'USER', promptId: turnId})`.
3. `InputFirewall.run` validates, enqueues, `#ensureStarted` (restarts a crashed worker), and calls `firewall.process`.
4. Python: Stage 1 → 2 → 4.prepare → 3 → 4.commit. In 4.commit, `IpcVault.resolve` → `vault.resolve` request → `PythonWorker.#serveRequest` → `registerVaultBridge` handler → `VaultRepository.resolveMappings` (SQLCipher IMMEDIATE transaction, committed) → response → Python builds `sanitized_prompt`, audits, and responds.
5. `toResult` → ChatService: `blocked` or a null `sanitizedPrompt` emits `chat.blocked`. SUSPICIOUS emits `chat.warning INPUT_SUSPICIOUS` and continues. The agent runtime receives only `sanitizedPrompt` with `{firewall: {verdict, traceId}}`. Later, `createRehydrator(vault, …)` maps placeholders back for display (vault module).
6. A thrown `FirewallError` → `toErrorResponse` ([http/errors.ts](../../core/src/http/errors.ts)) → 503 `FIREWALL_UNAVAILABLE` sent as `chat.error`.

### 6.3 Readiness probe ([health.controller.ts](../../core/src/http/controllers/health.controller.ts), routes in [health.routes.ts](../../core/src/http/routes/health.routes.ts))
`GET /health/ready` → `firewall.health()` raced against 5 s. `worker==='ready'` → 200 `{status:'ready', firewall:{worker, components}}`. Otherwise 503 `not_ready`. A timeout or error → 503 `{firewall:{worker:'unreachable'}}`. `GET /health/live` never touches the firewall.

### 6.4 Failure paths
- **Worker crash mid-request**: child exit → `#onExit` rejects pending with `FirewallWorkerExitedError` (`WORKER_EXITED`) and sets state `crashed`. The next `run` respawns the worker (verified by the test).
- **Timeout**: `FirewallTimeoutError` → `#terminate()` → state `crashed` → the next call respawns.
- **Protocol violation** (bad JSON, oversize, bad ready event) → pending rejected with `FirewallProtocolError` and the worker terminated.
- **Startup fatal**: Python emits `fatal {component, reason_code}` and exits 2/3 → `FirewallStartupError(reason_code, component)`.
- **Model download failure** → `FirewallStartupError(MODEL_*, 'injection_classifier')`. `#modelChecked` stays false, so the next start retries.

### 6.5 Shutdown
`container.close()` → `firewall.close()` (waits for the queue) → `PythonWorker.stop()`: stdin EOF, then the reader thread hits EOF → `on_close` → `None` on the queue → the loop exits → `pipeline.close()` (classifier subprocess stopped gracefully) → `os._exit(0)`. If the worker does not exit within the timeout: SIGTERM, then SIGKILL. Then the vault connector closes.

### 6.6 CLI
`npm run firewall:run` ([run-firewall.ts](../../core/scripts/run-firewall.ts)) follows the same container path and then reads `vault.listMappings` for the prompt.

---

## 7. Error model

### 7.1 TS error classes → callers

| Error (code) | Raised when | Propagation |
|---|---|---|
| `FirewallError('INVALID_INPUT')` | `run()` input fails zod | Rejected promise. In HTTP it maps to 503 (any `FirewallError`). |
| `FirewallError('WORKER_NOT_READY')` | `call()` while not ready | Rejected |
| `FirewallError('WORKER_NOT_RUNNING')` | stdin not writable in `#send` | Rejected (or logged when serving a worker request) |
| `FirewallStartupError` `PYTHON_NOT_FOUND`, `FIREWALL_PROJECT_NOT_FOUND`, `WORKER_BUSY`, `WORKER_SPAWN_FAILED`, `WORKER_STARTUP_TIMEOUT`, `WORKER_EXITED_DURING_STARTUP`, `<fatal.reason_code>` | Worker start | From `start()`/`run()`/`clearContext()` |
| `FirewallStartupError` `MODEL_REVISION_MISMATCH`, `MODEL_DISK_FULL`, `MODEL_DOWNLOAD_FAILED`, `MODEL_DOWNLOAD_TIMEOUT`, `MODEL_DOWNLOAD_KILLED`, `<script reason_code>` | Provisioner | Same |
| `FirewallWorkerExitedError` (`WORKER_EXITED`) | Child exits with requests pending | Pending calls rejected |
| `FirewallTimeoutError` (`WORKER_TIMEOUT`) | RPC exceeds `requestTimeoutMs` | Rejected; worker recycled |
| `FirewallProtocolError` `IPC_INVALID_JSON`, `IPC_INVALID_MESSAGE`, `IPC_INVALID_READY_EVENT`, `IPC_MESSAGE_TOO_LARGE`, `INVALID_RESULT` | Bad worker output / oversize | Pending rejected; worker terminated (except `INVALID_RESULT` and an outgoing oversize, which only reject that one call) |
| `FirewallRequestError(<code>)` | Worker replied `ok:false` (for example `INVALID_ARGUMENT`, `INVALID_SOURCE`, `INVALID_PARAMS`, `METHOD_NOT_FOUND`, `WORKER_REQUEST_FAILED`, `INVALID_IDENTIFIER`, `UNCOMMITTED_OUTPUT`) | Rejected |
| `WorkerRpcError(<code>)` | Core handler rejects a worker request (`INVALID_PARAMS`, any `VaultErrorCode`) | Sent to Python as `ok:false`. Non-`WorkerRpcError` throws become `CORE_HANDLER_FAILED`; an unknown method becomes `METHOD_NOT_FOUND`. |

### 7.2 Python error model
- Every internal failure is a `GuardrailError(code)`. Inside `GuardrailPipeline._process`, all exceptions become a **BLOCK response** (fail closed) with `reason_code` (codes are regex-sanitized; non-Guardrail exceptions become `PIPELINE_FAILED`) and `blocking_stage`. `block_reason` comes from `BLOCK_REASONS` or a generic fallback.
- Only failures *outside* `_process` become RPC errors: request validation, `UNCOMMITTED_OUTPUT` from the builder, and exceptions in `_handle`/`clear_user_context`. The worker loop maps `GuardrailError` → its code and anything else → `WORKER_REQUEST_FAILED`.
- Startup: `ValueError` from `WorkerSettings` exits 2 with a stderr JSON line and no event. A `Settings` `ValueError` emits `fatal{component:'settings'}` and exits 2. A component failure emits `fatal{component, code|COMPONENT_INIT_FAILED}` and exits 3. A model preload failure is non-fatal and gives `components.injection_classifier.status='unavailable'`.
- Vault codes returned by core (`VaultErrorCode`) become `GuardrailError(code)` in `IpcVault` → BLOCK at `STAGE_4_COMMIT`. Python-side vault codes: `VAULT_RPC_TIMEOUT`, `VAULT_RPC_UNAVAILABLE`, `VAULT_CONTRACT_VIOLATION`, `VAULT_CLOSED`, `DUPLICATE_MAPPING_IDENTITY`, `MAPPING_SCOPE_MISMATCH`, `PLACEHOLDER_STORAGE_FAILED`.
- Audit failure never changes the verdict; it only adds the `audit_unavailable` flag, and core logs an error.

---

## 8. Tests

| File | Verifies |
|---|---|
| [core/test/firewall.bridge.test.ts](../../core/test/firewall.bridge.test.ts) | Real `PythonWorker` + NDJSON + Python `StdioChannel`/`IpcVault`/Stage 1/Stage 4 + real SQLCipher via the stub worker. Placeholders are persisted by core in the right tables and indices continue across prompts (`p2` alice.eth → `<Placeholder_Eth_name3>`). `__CRASH_WORKER__` → `WORKER_EXITED`, then `health().worker==='crashed'`, then an automatic restart on the next run. A missing interpreter → `PYTHON_NOT_FOUND`. |
| [core/test/model.provisioner.test.ts](../../core/test/model.provisioner.test.ts) | Missing model downloads via the stub and a second call reports `present`. A revision mismatch → `MODEL_REVISION_MISMATCH`. A failing script → `MODEL_DOWNLOAD_FAILED`. `autoDownload=false` → `skipped`. |
| [core/test/fixtures/fake_firewall_worker.py](../../core/test/fixtures/fake_firewall_worker.py) | Test double: real channel/IpcVault/Stage 1/Stage 4/ResponseBuilder, a regex detector (`.eth` names, numbers), and no Stage 2/3. Handles `worker.health`; every other method is treated as `firewall.process` (blocking stage labelled `STAGE_4`). |
| [core/test/fixtures/fake_download_models.py](../../core/test/fixtures/fake_download_models.py) | Download double: writes a manifest and prints READY, or FAILED when `INPUT_GUARDRAILS_FAKE_DOWNLOAD_FAIL=1`. `--output` is required. |
| [tests/unit/test_reordered_pipeline.py](../../input_firewall/input_guardrails/tests/unit/test_reordered_pipeline.py) | 8 tests with in-memory vault/classifier/detector and Stage 2 stubbed. Injection BLOCK never writes the vault and the classifier sees masked views. A tx hash is masked but the surrounding instructions stay visible. SUSPICIOUS commits with review. A classifier failure doesn't advance counters. Block log fields carry no raw values. Instrumented stage order. A vault failure → BLOCK `STAGE_4_COMMIT`. Session indices advance across prompts. |
| [tests/unit/test_stage4_entities.py](../../input_firewall/input_guardrails/tests/unit/test_stage4_entities.py) | 4 tests with the real Presidio detector and real SQLCipher: all 7 categories plus overlap precedence; repeated normalized values share a placeholder within a prompt; prepare writes nothing; sequential indices across prompts. |
| [tests/unit/test_session_placeholder_flow.py](../../input_firewall/input_guardrails/tests/unit/test_session_placeholder_flow.py) | 4 tests: counters continue across prompts; the same value in a later prompt gets a **new** index; a same-prompt retry reuses; a new session restarts at 1. |
| [tests/unit/test_storage_v2.py](../../input_firewall/input_guardrails/tests/unit/test_storage_v2.py) | 6 tests: v5 schema, indexes, 0600/0700 modes, plain-SQLite rejection; counter continuity; retry reuse; scope isolation; concurrent allocation across two connections; a v4 schema is rejected. |
| [tests/unit/test_stage3_model.py](../../input_firewall/input_guardrails/tests/unit/test_stage3_model.py) | 5 tests (skipped if no model): runtime versions and config verification pass; rotary/layer/norm drift is rejected. |
| [tests/integration/test_pipeline_v2_real.py](../../input_firewall/input_guardrails/tests/integration/test_pipeline_v2_real.py) | 3 tests (skipped if no model): real safe prompt reaches `STAGE_4_COMMIT`; tx-hash lookup commits one mapping; an injection prompt blocks at `STAGE_3` with no vault write. |
| `tests/conftest.py`, `tests/integration/test_pipeline.py`, `tests/unit/test_stage1.py`, `test_stage2.py`, `test_stage3.py` | Single-line TODO docstrings, no tests. |

---

## 9. Notes & observations

**Docs vs code**
1. *Placeholder reuse across prompts.* [INPUT_PIPELINE_SPEC.md](../../input_firewall/INPUT_PIPELINE_SPEC.md) §7.2 defines the identity as `(user, session, source, category, value)` and says repeated values across prompts "use one placeholder and one row". The README and [ARCHITECTURE_TECH_STACK_AND_STORAGE.md](../../input_firewall/ARCHITECTURE_TECH_STACK_AND_STORAGE.md) say the same. The code includes `prompt_id` in the identity and reuses only within a prompt; a later prompt gets a new index. Both test suites assert this (`<Placeholder_Eth_name3>` for a repeated `alice.eth`).
2. *Schema version.* The spec says `user_version` "MUST equal 4" with "exactly" three tables, and the README, architecture doc and [core/README.md](../../core/README.md) say "v4". The code creates four tables (adds `session_placeholder_counters`), requires version 5, and rejects v4 (tested).
3. *Vault ownership.* ARCHITECTURE_TECH_STACK_AND_STORAGE.md says "The Python package owns the SQLCipher connection". In the core-integrated path, core owns it and Python uses `IpcVault`. The README and core/README describe the current design.
4. The README and architecture doc say `SQLiteVault` implements resolver store methods (`lookup_placeholders`, `persist_resolutions`, `lookup_resolved`). No such methods exist; it creates and validates `tool_resolutions` but never reads or writes it.
5. The spec's acceptance list says "injection blocks before Presidio/database writes". The code runs Presidio (Stage 4 prepare) *before* Stage 3, and only the database write comes after.
6. The README/spec say "18 passed". The suite defines 30 test methods (8+4+4+6+5+3). The README's `tools/run_smoke.py` does not exist in the repo.
7. core/README's flow diagram shows Stage 3 before a single Stage 4 and doesn't show the prepare/commit split. Its CLI exit codes omit exit 2 (usage errors).
8. The README says runtime verification happens "before the worker reports ready". That is true only when `FIREWALL_PRELOAD_MODEL=true`; otherwise the component is `lazy` and verification happens on the first request.

**Configuration quirks**
9. Both `.env.example` files set `INPUT_GUARDRAILS_INJECTION_THRESHOLD=1.0`. thresholds.py then sets every band to (1.0, 1.0), and Stage 3 returns **ALLOW for every score** when both thresholds are ≥1.0. The classifier still runs and its errors still block, but injection scores never block or flag SUSPICIOUS under the example config. With any single threshold value, the SUSPICIOUS band disappears.
10. thresholds.py parses its env var at import time without validation. Because `input_guardrails/__init__.py` imports `main` → `core.pipeline` → `thresholds`, a non-numeric value raises during `import input_guardrails.worker`, before `main()`. No `fatal` event is sent, so core reports `WORKER_EXITED_DURING_STARTUP`.
11. `Settings.contact_aliases` cannot be set from the environment, so the worker never detects alias contacts. `max_concurrent_inference` is never read. `phone_region` is fixed to `IN`.
12. `INPUT_GUARDRAILS_DATABASE_PATH` and `keyring_service` affect only the standalone `SQLiteVault` path. `check_vault.py` checks `input_guardrails/data/vault_v2.db` by default, not core's `core/data/firewall_vault.db`. Python `open_vault` has no equivalent of core's `legacyKeyringAccountForPath` fallback.
13. The provisioner checks the manifest only when `INPUT_GUARDRAILS_MODEL_PATH` is set. If it is unset, every first start spawns the download script, which re-hashes an existing model via `verify_manifest`. `checkFreeSpace` also runs before that spawn, so a host with <1.3 GiB free fails with `MODEL_DISK_FULL` even if the model is already installed at the Python default path.
14. The provisioner timeout sends SIGTERM with no SIGKILL escalation. `REASON_MESSAGES` has no entries for `MODEL_MANIFEST_INVALID`, `MODEL_DOWNLOAD_FAILED` or `MODEL_DOWNLOAD_KILLED` (generic text is used). In `classify()`, `'socket.gaierror'` can never equal a `type().__name__` (the plain `'gaierror'` entry covers it). `download_models.main` evaluates `Settings.from_env()` for the `--output` default outside its `try`, so a settings error prints a traceback rather than a JSON summary.

**Behavioural observations**
15. `InputFirewall.health()` is not serialized through `#queue`, and the Python main loop is single-threaded. A `worker.health` sent during a long `firewall.process` waits behind it, so `/health/ready` (5 s cap) returns `unreachable` while a prompt is running.
16. `worker.health` returns the startup `components` snapshot. If preload failed (`unavailable`) and a later lazy load succeeds, health still says `unavailable`, and vice versa.
17. server.ts sets `firewallReady` only once. If the initial `start()` fails, chat stays 503 permanently with no retry, even though `InputFirewall` itself auto-restarts on `run`.
18. `clearContext()` and `firewall.clear_context` have no caller in core, so Stage-2 cross-turn history is never cleared from core. It is bounded only by `history_turns`, `max_context_users`, `history_bytes` and worker restarts. Once `max_context_users` (1024) user/session scopes exist, new USER scopes are blocked with `USER_CONTEXT_COUNT_LIMIT` until the worker restarts.
19. Any `FirewallError`, including `INVALID_INPUT` (a client-side validation problem), maps to HTTP 503 `FIREWALL_UNAVAILABLE` in [http/errors.ts](../../core/src/http/errors.ts).
20. `REQUEST_TIMEOUT` is checked after `stage4.commit`. If it fires there, the mappings are already committed in core's vault but the response is BLOCK.
21. In Python `_send`, an oversize message raises `ValueError`, not `ChannelClosed`. If `channel.respond` raises it in the worker loop, the exception escapes `main()` (only `ChannelClosed` is caught), so the `os._exit` path is skipped. Core then sees an unexpected exit (`WORKER_EXITED`).
22. The worker silently drops requests whose `id` is not a string, so core's call would time out. The JSON Schema restricts `method` and `event` to enums, but the zod schemas accept any string. Unknown events are logged at debug and unknown methods get `METHOD_NOT_FOUND`.
23. The Stage-1 `placeholder_spoof` flag matches a legacy format (`<ENS_USER_…>`, `<ADDR_EXT_…>`), not the current `<Placeholder_…N>` form, so user-typed current-format placeholders are not flagged.
24. `InputFirewall.close()` doesn't latch: a `run()` after `close()` respawns the worker, because `#ensureStarted` restarts on `stopped`.
25. Duplicated logic: the SQLCipher vault schema and allocation algorithm exist in both Python `SQLiteVault` and core `VaultRepository`. The `KeyStore` protocol is defined twice (`core/interfaces.py` and `adapters/key_store/base.py`). `create_entity_stage` (bootstrap.py) is unused. `Source` is aliased as `Tag` for backward compatibility. Stage 2 repeats the user-id byte check that the pipeline already performs.
26. `Canonicalized.scan_text` is always identical to `clean_text`.
27. The model-provision test depends on `checkFreeSpace`, so it would fail with `MODEL_DISK_FULL` on a temp filesystem with <1.3 GiB free (working-tree behaviour).
28. The uncommitted changes add disk-space precheck, per-reason messages, `detail`/last-stderr propagation, the `MODEL_DOWNLOAD_KILLED` vs timeout distinction (TS), and `detail` plus `classify()` in download_models.py.
