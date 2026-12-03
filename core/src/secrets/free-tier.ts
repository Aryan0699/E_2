// free-tier.ts
// The server's own model key is a shared allowance ("free tier") for users who have not added theirs.
//   FREE_TIER_DAILY_TOKENS   unset or empty: unlimited (the default)   0: no free tier, everyone brings a key
//                            N: each user may spend N model tokens per UTC day on the server key
// Usage is read from agent_telemetry model_usage rows, which every runtime records for every turn.

import { queryOne } from '../db/index.js';
import { ConfigError } from '../config/env.js';

export interface FreeTier {
  /** Daily token allowance on the server key; null = unlimited. */
  readonly dailyTokens: number | null;
  /** Tokens this user spent today (UTC). Counts all model use, with or without their own key. */
  usedToday(userId: string): number;
  /** True when the user has no key of their own and today's allowance is used up. */
  exhausted(userId: string): boolean;
}

export function dailyTokenAllowance(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env['FREE_TIER_DAILY_TOKENS']?.trim();
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new ConfigError(['FREE_TIER_DAILY_TOKENS: must be a whole number ≥ 0']);
  return value;
}

export function createFreeTier(deps: { hasOwnModelKey(userId: string): boolean; dailyTokens: number | null; now?: () => number }): FreeTier {
  const now = deps.now ?? Date.now;
  const usedToday = (userId: string): number => {
    const start = new Date(now());
    start.setUTCHours(0, 0, 0, 0);
    const row = queryOne<{ tokens: number | null }>(
      `SELECT SUM(COALESCE(json_extract(data_json, '$.inputTokens'), 0) + COALESCE(json_extract(data_json, '$.outputTokens'), 0)) AS tokens
         FROM agent_telemetry WHERE user_id = ? AND type = 'model_usage' AND created_at >= ?`,
      [userId, start.getTime()],
    );
    return Number(row?.tokens ?? 0);
  };
  return {
    dailyTokens: deps.dailyTokens,
    usedToday,
    exhausted(userId) {
      if (deps.dailyTokens === null || deps.hasOwnModelKey(userId)) return false;
      return deps.dailyTokens === 0 || usedToday(userId) >= deps.dailyTokens;
    },
  };
}
