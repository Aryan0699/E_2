import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";

import { ResolveError } from "./errors.js";
import {
  providerInput,
  type ResolutionProvider,
  type ResolutionValue,
} from "./providers.js";
import type { ResolveStore } from "./store.js";
import {
  Category,
  PLACEHOLDER_PREFIX,
  Source,
  type ResolveArguments,
  type ResolveContext,
  type ResolveResponse,
  type ResolutionCandidate,
} from "./types.js";

export const RESOLVE_TOOL_SCHEMA = {
  type: "function",
  name: "resolve",
  description: "Resolve one typed placeholder using authenticated session context.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["placeholder", "tag"],
    properties: {
      placeholder: { type: "string", minLength: 1, maxLength: 128 },
      tag: { type: "string", enum: Object.values(Category) },
    },
  },
} as const;

const categoryValues = new Set<string>(Object.values(Category));
const resolverNamePattern = /^[a-z0-9_.:-]{1,64}$/;
const directCategories = new Set<Category>([
  Category.NUMBER,
  Category.PHONE_NUMBER,
  Category.EMAIL_ID,
  Category.PUBLIC_ADDRESS,
  Category.TRANSACTION_HASH,
]);

export function validateResolveContext(value: unknown): ResolveContext {
  if (typeof value !== "object" || value === null) {
    throw new ResolveError("INVALID_RESOLVE_CONTEXT");
  }
  const candidate = value as Partial<ResolveContext>;
  if (
    typeof candidate.userId !== "string" || !candidate.userId.trim()
    || typeof candidate.sessionId !== "string" || !candidate.sessionId.trim()
  ) {
    throw new ResolveError("INVALID_RESOLVE_CONTEXT");
  }
  if (candidate.source !== Source.USER && candidate.source !== Source.EXTERNAL) {
    throw new ResolveError("INVALID_SOURCE");
  }
  return {
    userId: candidate.userId,
    sessionId: candidate.sessionId,
    source: candidate.source,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function parseCategory(value: unknown): Category {
  if (typeof value !== "string" || !categoryValues.has(value)) {
    throw new ResolveError("INVALID_PLACEHOLDER_TAG");
  }
  return value as Category;
}

function validateArguments(
  value: unknown,
  context: ResolveContext,
  maxPlaceholderBytes: number,
  maxIdentifierBytes: number,
): ResolveArguments {
  if (!isPlainObject(value)) throw new ResolveError("INVALID_RESOLVE_ARGUMENT");
  const keys = Object.keys(value).sort();
  if (
    keys.length !== 2
    || keys[0] !== "placeholder"
    || keys[1] !== "tag"
  ) {
    throw new ResolveError("INVALID_RESOLVE_ARGUMENT");
  }
  if (typeof value.placeholder !== "string") {
    throw new ResolveError("INVALID_RESOLVE_ARGUMENT");
  }
  const tag = parseCategory(value.tag);
  const prefix = PLACEHOLDER_PREFIX[tag];
  if (!new RegExp(`^<${prefix}[1-9]\\d*>$`).test(value.placeholder)) {
    throw new ResolveError("PLACEHOLDER_TAG_MISMATCH");
  }
  if (Buffer.byteLength(value.placeholder, "utf8") > maxPlaceholderBytes) {
    throw new ResolveError("RESOLVE_PLACEHOLDER_BYTE_LIMIT");
  }
  if (
    Buffer.byteLength(context.userId, "utf8") > maxIdentifierBytes
    || Buffer.byteLength(context.sessionId, "utf8") > maxIdentifierBytes
  ) {
    throw new ResolveError("RESOLVE_IDENTIFIER_BYTE_LIMIT");
  }
  return { placeholder: value.placeholder, tag };
}

export interface ResolveToolOptions {
  readonly providers?: readonly ResolutionProvider[];
  readonly maxPlaceholderBytes?: number;
  readonly maxIdentifierBytes?: number;
  readonly ownsStore?: boolean;
}

export class ResolveTool {
  readonly #store: ResolveStore;
  readonly #providers: readonly ResolutionProvider[];
  readonly #maxPlaceholderBytes: number;
  readonly #maxIdentifierBytes: number;
  readonly #ownsStore: boolean;

  constructor(store: ResolveStore, options: ResolveToolOptions = {}) {
    this.#store = store;
    this.#providers = options.providers ?? [];
    this.#maxPlaceholderBytes = options.maxPlaceholderBytes ?? 128;
    this.#maxIdentifierBytes = options.maxIdentifierBytes ?? 1_024;
    this.#ownsStore = options.ownsStore ?? false;
  }

  async #providerValue(
    category: Category,
    value: string,
    context: ResolveContext,
  ): Promise<{ value: ResolutionValue | null; failed: boolean }> {
    let failed = false;
    for (const provider of this.#providers) {
      try {
        const result = await provider.resolve(providerInput(category, value, context));
        if (result === null) continue;
        if (
          typeof result.value !== "string" || !result.value.trim()
          || Buffer.byteLength(result.value, "utf8") > 2_048
          || !resolverNamePattern.test(result.resolver)
        ) {
          failed = true;
          continue;
        }
        return { value: result, failed };
      } catch {
        failed = true;
      }
    }
    return { value: null, failed };
  }

  async call(argumentsValue: unknown, contextValue: unknown): Promise<ResolveResponse> {
    const requestId = randomUUID().replaceAll("-", "");
    let placeholder: string | null = null;
    let tag: Category | null = null;
    let resolvedPlaceholder: string | null = null;
    let resolver: string | null = null;
    let unresolvedReason: string | null = null;
    const warnings: string[] = [];
    let errorCode: string | null = null;
    let status: ResolveResponse["status"] = "ERROR";

    try {
      const context = validateResolveContext(contextValue);
      const args = validateArguments(
        argumentsValue,
        context,
        this.#maxPlaceholderBytes,
        this.#maxIdentifierBytes,
      );
      placeholder = args.placeholder;
      tag = args.tag;

      const stored = await this.#store.lookupPlaceholders({
        userId: context.userId,
        sessionId: context.sessionId,
        source: context.source,
        placeholderNames: new Set([placeholder]),
      });
      const mapping = stored.get(placeholder);
      if (!mapping) {
        status = "UNRESOLVED";
        unresolvedReason = "PLACEHOLDER_NOT_FOUND";
      } else {
        if (mapping.category !== tag) {
          throw new ResolveError("PLACEHOLDER_CATEGORY_MISMATCH");
        }

        let result: ResolutionValue | null;
        let providerFailed = false;
        if (directCategories.has(mapping.category)) {
          result = { value: mapping.placeholderValue, resolver: "vault_direct" };
        } else {
          const providerResult = await this.#providerValue(
            mapping.category,
            mapping.placeholderValue,
            context,
          );
          result = providerResult.value;
          providerFailed = providerResult.failed;
        }

        if (!result) {
          status = "UNRESOLVED";
          unresolvedReason = providerFailed ? "PROVIDER_ERROR" : "NO_TRUSTED_RESOLUTION";
        } else {
          const candidate: ResolutionCandidate = {
            userId: context.userId,
            sessionId: context.sessionId,
            source: context.source,
            sourcePlaceholder: placeholder,
            sourceCategory: mapping.category,
            resolvedValue: result.value,
            resolver: result.resolver,
          };
          const persisted = await this.#store.persistResolutions([candidate]);
          const saved = persisted.get(placeholder);
          if (!saved) throw new ResolveError("RESOLVE_STORE_CONTRACT_VIOLATION");
          resolvedPlaceholder = saved.resolvedPlaceholder;
          resolver = saved.candidate.resolver;
          status = "SUCCESS";
        }
      }

    } catch (error) {
      errorCode = error instanceof ResolveError ? error.code : "RESOLVE_TOOL_FAILED";
    }

    return {
      requestId,
      status,
      placeholder,
      tag,
      resolvedPlaceholder,
      resolver,
      unresolvedReason,
      warnings: [...new Set(warnings)].sort(),
      errorCode,
    };
  }

  async lookupForExecution(
    resolvedNames: ReadonlySet<string>,
    contextValue: unknown,
  ): Promise<ReadonlyMap<string, string>> {
    const context = validateResolveContext(contextValue);
    const stored = await this.#store.lookupResolved({
      userId: context.userId,
      sessionId: context.sessionId,
      source: context.source,
      resolvedNames,
    });
    return new Map(
      [...stored.entries()].map(([name, item]) => [name, item.candidate.resolvedValue]),
    );
  }

  async close(): Promise<void> {
    if (this.#ownsStore) await this.#store.close();
  }
}
