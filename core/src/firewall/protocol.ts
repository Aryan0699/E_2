/**
 * Wire protocol between core and the Python worker. Keep in sync with
 * contracts/firewall-protocol.schema.json and input_guardrails/ipc/channel.py.
 */
import { z } from 'zod';
import { CATEGORIES, SOURCES } from '../repositories/vault/index.js';

export const PROTOCOL_VERSION = 1;

const ErrorCode = z.string().regex(/^[A-Z0-9_]{1,64}$/);

export const RequestMessage = z.object({
  kind: z.literal('request'),
  id: z.string().min(1).max(128),
  method: z.string().min(1).max(128),
  params: z.record(z.string(), z.unknown()),
});

export const ResponseMessage = z.discriminatedUnion('ok', [
  z.object({ kind: z.literal('response'), id: z.string().min(1), ok: z.literal(true), result: z.unknown() }),
  z.object({
    kind: z.literal('response'),
    id: z.string().min(1),
    ok: z.literal(false),
    error: z.object({ code: ErrorCode }),
  }),
]);

export const EventMessage = z.object({
  kind: z.literal('event'),
  event: z.string().min(1),
  data: z.record(z.string(), z.unknown()),
});

export const IncomingMessage = z.union([RequestMessage, ResponseMessage, EventMessage]);
export type IncomingMessage = z.infer<typeof IncomingMessage>;
export type RequestMessage = z.infer<typeof RequestMessage>;

// ---------------------------------------------------------------- events

const ComponentStatus = z.object({
  status: z.enum(['ready', 'unavailable', 'lazy']),
  reason_code: z.string().optional(),
  model_version: z.string().nullable().optional(),
});
export type ComponentStatus = z.infer<typeof ComponentStatus>;

export const ReadyEventData = z.object({
  protocol_version: z.literal(PROTOCOL_VERSION),
  pid: z.number().int(),
  components: z.record(z.string(), ComponentStatus),
});
export type ReadyEventData = z.infer<typeof ReadyEventData>;

export const FatalEventData = z.object({
  component: z.string(),
  reason_code: z.string(),
});
export type FatalEventData = z.infer<typeof FatalEventData>;

// ---------------------------------------------------------------- vault.resolve (Python -> core)

export const VaultResolveParams = z.object({
  identities: z
    .array(
      z.object({
        user_id: z.string().min(1),
        session_id: z.string().min(1),
        prompt_id: z.string().min(1),
        source: z.enum(SOURCES),
        category: z.enum(CATEGORIES),
        normalized_value: z.string(),
        /** Exact text the user typed; optional because older workers do not send it. */
        display_value: z.string().max(256).optional(),
        wallet_address: z.string().nullable().optional(),
      }),
    )
    .max(4096),
});

// ---------------------------------------------------------------- firewall.process (core -> Python)

export const GuardrailResponse = z.object({
  trace_id: z.string(),
  prompt_id: z.string(),
  session_id: z.string(),
  user_id: z.string(),
  source: z.enum(SOURCES),
  status: z.enum(['SUCCESS', 'BLOCKED']),
  verdict: z.enum(['ALLOW', 'SUSPICIOUS', 'BLOCK']),
  blocked: z.boolean(),
  requires_review: z.boolean(),
  seed_word_count: z.number().int().nonnegative().default(0),
  risk: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  flags: z.array(z.string()),
  reason_code: z.string(),
  block_reason: z.string().nullable().optional(),
  injection_score: z.number().nullable().optional(),
  blocking_stage: z.string().nullable().optional(),
  sanitized_prompt: z.string().nullable().optional(),
  placeholders: z.array(z.object({ placeholder: z.string(), tag: z.enum(CATEGORIES) })).optional(),
});
export type GuardrailResponse = z.infer<typeof GuardrailResponse>;

export const HealthResult = z.object({
  protocol_version: z.number(),
  components: z.record(z.string(), ComponentStatus),
});
