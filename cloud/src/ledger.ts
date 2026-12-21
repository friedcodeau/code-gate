// Micro-dollar credit ledger and Gemini 4 Neon token pricing math.
// All currency figures are stored as integer micro-USD ($1.00 = 1_000_000 micros).

export interface TokenUsage {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thoughtTokens: number;
}

export interface CostBreakdown {
  upstreamCostMicros: number;
  retailCostMicros: number;
}

export interface SubscriptionRow {
  user_id: string;
  stripe_subscription_id: string | null;
  status: string;
  period_start: string | null;
  period_end: string | null;
  included_grant_micros: number;
  included_used_micros: number;
  payg_enabled: number;
  payg_cap_micros: number;
  payg_used_micros: number;
  updated_at: string;
}

export interface QuotaSnapshot {
  plan: 'free' | 'pro';
  status: string;
  includedGrantMicros: number;
  includedUsedMicros: number;
  paygEnabled: boolean;
  paygCapMicros: number;
  paygUsedMicros: number;
  periodEnd?: string;
}

export interface ChargeSplit {
  chargedIncludedMicros: number;
  chargedPaygMicros: number;
}

export type EligibilityResult =
  | { allowed: true }
  | {
      allowed: false;
      code: 'subscription_required' | 'quota_exceeded' | 'payg_cap_reached';
      message: string;
    };

/**
 * Gemini 4 Neon Paid Tier pricing (micro-USD per token):
 * - Uncached input: $3.00 / 1M tokens  -> 3.00 micros / token
 * - Cached input:   $0.15 / 1M tokens  -> 0.15 micros / token
 * - Output + thought: $15.00 / 1M tokens -> 15.00 micros / token
 *
 * Retail cost applies `markupBps` (e.g. 13500 = 1.35x).
 */
export function calculateNeonCostMicros(
  usage: TokenUsage,
  markupBps = 13500
): CostBreakdown {
  const input = Math.max(0, Math.floor(usage.inputTokens));
  const cached = Math.max(0, Math.min(input, Math.floor(usage.cachedTokens)));
  const uncachedInput = input - cached;
  const outputAndThought =
    Math.max(0, Math.floor(usage.outputTokens)) +
    Math.max(0, Math.floor(usage.thoughtTokens));

  const upstreamCostMicros =
    uncachedInput * 3 +
    Math.ceil(cached * 0.15) +
    outputAndThought * 15;

  const retailCostMicros = Math.ceil((upstreamCostMicros * markupBps) / 10_000);
  return { upstreamCostMicros, retailCostMicros };
}

export function rowToQuotaSnapshot(row: SubscriptionRow | null): QuotaSnapshot {
  if (!row) {
    return {
      plan: 'free',
      status: 'inactive',
      includedGrantMicros: 0,
      includedUsedMicros: 0,
      paygEnabled: false,
      paygCapMicros: 0,
      paygUsedMicros: 0,
    };
  }
  const isPro = row.status === 'active' || row.status === 'trialing';
  return {
    plan: isPro ? 'pro' : 'free',
    status: row.status,
    includedGrantMicros: row.included_grant_micros,
    includedUsedMicros: row.included_used_micros,
    paygEnabled: row.payg_enabled === 1,
    paygCapMicros: row.payg_cap_micros,
    paygUsedMicros: row.payg_used_micros,
    periodEnd: row.period_end ?? undefined,
  };
}

/**
 * Pre-flight eligibility check before dispatching an upstream Gemini 4 Neon call.
 */
export function checkQuotaEligibility(row: SubscriptionRow | null): EligibilityResult {
  if (!row || (row.status !== 'active' && row.status !== 'trialing')) {
    return {
      allowed: false,
      code: 'subscription_required',
      message: 'An active AI Quality Gate Pro subscription ($10/month) is required for managed reviews.',
    };
  }

  const remainingIncluded = row.included_grant_micros - row.included_used_micros;
  if (remainingIncluded > 0) {
    return { allowed: true };
  }

  if (row.payg_enabled !== 1) {
    return {
      allowed: false,
      code: 'quota_exceeded',
      message:
        'Your $10.00 monthly included AI credit pool is exhausted. Enable opt-in Pay-As-You-Go or wait for your next billing cycle.',
    };
  }

  if (row.payg_used_micros >= row.payg_cap_micros) {
    return {
      allowed: false,
      code: 'payg_cap_reached',
      message:
        'Your monthly Pay-As-You-Go spend cap has been reached. Raise your cap in billing settings to continue.',
    };
  }

  return { allowed: true };
}

/**
 * Split a retail charge across remaining included monthly credits first, then PAYG overage.
 */
export function splitCharge(row: SubscriptionRow, retailCostMicros: number): ChargeSplit {
  const remainingIncluded = Math.max(0, row.included_grant_micros - row.included_used_micros);
  const chargedIncludedMicros = Math.min(remainingIncluded, retailCostMicros);
  const chargedPaygMicros = Math.max(0, retailCostMicros - chargedIncludedMicros);
  return { chargedIncludedMicros, chargedPaygMicros };
}

export async function getSubscriptionForUser(
  db: D1Database,
  userId: string
): Promise<SubscriptionRow | null> {
  return db
    .prepare('SELECT * FROM subscriptions WHERE user_id = ?')
    .bind(userId)
    .first<SubscriptionRow>();
}

export async function recordUsageAndDeduct(
  db: D1Database,
  params: {
    userId: string;
    subscription: SubscriptionRow;
    model: string;
    thinkingLevel: string;
    usage: TokenUsage;
    markupBps: number;
  }
): Promise<{
  eventId: string;
  cost: CostBreakdown;
  split: ChargeSplit;
  updatedQuota: QuotaSnapshot;
}> {
  const eventId = crypto.randomUUID();
  const now = new Date().toISOString();
  const cost = calculateNeonCostMicros(params.usage, params.markupBps);
  const split = splitCharge(params.subscription, cost.retailCostMicros);
  const meterIdentifier = split.chargedPaygMicros > 0 ? `cg_evt_${eventId}` : null;

  await db.batch([
    db
      .prepare(
        `UPDATE subscriptions
         SET included_used_micros = included_used_micros + ?,
             payg_used_micros = payg_used_micros + ?,
             updated_at = ?
         WHERE user_id = ?`
      )
      .bind(split.chargedIncludedMicros, split.chargedPaygMicros, now, params.userId),
    db
      .prepare(
        `INSERT INTO usage_events (
          id, user_id, created_at, model, thinking_level,
          input_tokens, cached_tokens, output_tokens, thought_tokens,
          upstream_cost_micros, retail_cost_micros,
          charged_included_micros, charged_payg_micros, stripe_meter_identifier
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        eventId,
        params.userId,
        now,
        params.model,
        params.thinkingLevel,
        params.usage.inputTokens,
        params.usage.cachedTokens,
        params.usage.outputTokens,
        params.usage.thoughtTokens,
        cost.upstreamCostMicros,
        cost.retailCostMicros,
        split.chargedIncludedMicros,
        split.chargedPaygMicros,
        meterIdentifier
      ),
  ]);

  const refreshed = await getSubscriptionForUser(db, params.userId);
  return {
    eventId,
    cost,
    split,
    updatedQuota: rowToQuotaSnapshot(refreshed),
  };
}
