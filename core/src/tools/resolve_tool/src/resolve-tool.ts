import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";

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
  type ResolutionMetadata,
  type UnresolvedMetadata,
} from "./types.js";

export const RESOLVE_TOOL_SCHEMA = {
  type: "function",
  name: "resolve",
  description: "Resolve placeholders using authenticated session context.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["prompt", "otherInfo"],
    properties: {
      prompt: { type: "string" },
      otherInfo: { type: ["object", "null"] },
    },
  },
} as const;

const prefixPattern = Object.values(PLACEHOLDER_PREFIX).join("|");
const canonicalPattern = new RegExp(`<(${prefixPattern})([1-9]\\d*)>`, "g");
const resolvedSpoofPattern = /<Resolved[1-9]\d*>/i;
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

function validateArguments(
  value: unknown,
  context: ResolveContext,
  maxPromptBytes: number,
  maxIdentifierBytes: number,
): ResolveArguments {
  if (!isPlainObject(value)) throw new ResolveError("INVALID_RESOLVE_ARGUMENT");
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "otherInfo" || keys[1] !== "prompt") {
    throw new ResolveError("INVALID_RESOLVE_ARGUMENT");
  }
  if (typeof value.prompt !== "string") throw new ResolveError("INVALID_RESOLVE_ARGUMENT");
  if (value.otherInfo !== null && !isPlainObject(value.otherInfo)) {
    throw new ResolveError("INVALID_OTHER_INFO");
  }
  if (Buffer.byteLength(value.prompt, "utf8") > maxPromptBytes) {
    throw new ResolveError("RESOLVE_PROMPT_BYTE_LIMIT");
  }
  if (
    Buffer.byteLength(context.userId, "utf8") > maxIdentifierBytes
    || Buffer.byteLength(context.sessionId, "utf8") > maxIdentifierBytes
  ) {
    throw new ResolveError("RESOLVE_IDENTIFIER_BYTE_LIMIT");
  }
  if (
    value.otherInfo !== null
    && Buffer.byteLength(JSON.stringify(value.otherInfo), "utf8") > 16_384
  ) {
    throw new ResolveError("OTHER_INFO_BYTE_LIMIT");
  }
  return { prompt: value.prompt, otherInfo: value.otherInfo };
}

function extractTokens(prompt: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const match of prompt.matchAll(canonicalPattern)) {
    if (!seen.has(match[0])) {
      seen.add(match[0]);
      tokens.push(match[0]);
    }
  }
  return tokens;
}

export interface ResolveToolOptions {
  readonly providers?: readonly ResolutionProvider[];
  readonly maxPromptBytes?: number;
  readonly maxIdentifierBytes?: number;
  readonly ownsStore?: boolean;
}

export class ResolveTool {
  readonly #store: ResolveStore;
  readonly #providers: readonly ResolutionProvider[];
  readonly #maxPromptBytes: number;
  readonly #maxIdentifierBytes: number;
  readonly #ownsStore: boolean;

  constructor(store: ResolveStore, options: ResolveToolOptions = {}) {
    this.#store = store;
    this.#providers = options.providers ?? [];
    this.#maxPromptBytes = options.maxPromptBytes ?? 65_536;
    this.#maxIdentifierBytes = options.maxIdentifierBytes ?? 1_024;
    this.#ownsStore = options.ownsStore ?? false;
  }

  async #providerValue(
    category: Category,
    value: string,
    context: ResolveContext,
    otherInfo: Record<string, unknown> | null,
  ): Promise<{ value: ResolutionValue | null; failed: boolean }> {
    let failed = false;
    for (const provider of this.#providers) {
      try {
        const result = await provider.resolve(providerInput(category, value, context, otherInfo));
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
    let prompt: string | null = null;
    const resolutions: ResolutionMetadata[] = [];
    const unresolved: UnresolvedMetadata[] = [];
    const warnings: string[] = [];
    let errorCode: string | null = null;
    let status: ResolveResponse["status"] = "ERROR";

    try {
      const context = validateResolveContext(contextValue);
      const args = validateArguments(
        argumentsValue,
        context,
        this.#maxPromptBytes,
        this.#maxIdentifierBytes,
      );
      prompt = args.prompt;
      if (resolvedSpoofPattern.test(prompt)) {
        throw new ResolveError("RESOLVED_PLACEHOLDER_SPOOF");
      }

      const tokens = extractTokens(prompt);
      const stored = await this.#store.lookupPlaceholders({
        userId: context.userId,
        sessionId: context.sessionId,
        source: context.source,
        placeholderNames: new Set(tokens),
      });
      const candidates: ResolutionCandidate[] = [];

      for (const token of tokens) {
        const mapping = stored.get(token);
        if (!mapping) {
          unresolved.push({ placeholder: token, reason: "PLACEHOLDER_NOT_FOUND" });
          continue;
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
            args.otherInfo,
          );
          result = providerResult.value;
          providerFailed = providerResult.failed;
        }

        if (!result) {
          unresolved.push({
            placeholder: token,
            reason: providerFailed ? "PROVIDER_ERROR" : "NO_TRUSTED_RESOLUTION",
            tag: mapping.category,
          });
          continue;
        }
        candidates.push({
          userId: context.userId,
          sessionId: context.sessionId,
          source: context.source,
          sourcePlaceholder: token,
          sourceCategory: mapping.category,
          resolvedValue: result.value,
          resolver: result.resolver,
        });
      }

      const persisted = await this.#store.persistResolutions(candidates);
      const replacements = new Map<string, string>();
      for (const candidate of candidates) {
        const saved = persisted.get(candidate.sourcePlaceholder);
        if (!saved) throw new ResolveError("RESOLVE_STORE_CONTRACT_VIOLATION");
        replacements.set(candidate.sourcePlaceholder, saved.resolvedPlaceholder);
        resolutions.push({
          placeholder: candidate.sourcePlaceholder,
          resolvedPlaceholder: saved.resolvedPlaceholder,
          tag: candidate.sourceCategory,
          resolver: saved.candidate.resolver,
        });
      }

      prompt = prompt.replace(canonicalPattern, (token) => replacements.get(token) ?? token);
      status = tokens.length === 0
        ? "NO_MATCH"
        : resolutions.length > 0 && unresolved.length > 0
          ? "PARTIAL"
          : resolutions.length > 0
            ? "SUCCESS"
            : "UNRESOLVED";
      if (args.otherInfo !== null) warnings.push("OTHER_INFO_IS_UNTRUSTED_HINT_DATA");
    } catch (error) {
      errorCode = error instanceof ResolveError ? error.code : "RESOLVE_TOOL_FAILED";
    }

    return {
      requestId,
      status,
      resolvedPrompt: errorCode ? null : prompt,
      resolutions,
      unresolved,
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
