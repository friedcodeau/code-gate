// Zero-dependency Stripe Billing REST helpers & Web Crypto webhook signature verification.

import { timingSafeEqualString } from './auth';

export interface StripeEnvConfig {
  secretKey: string;
  webhookSecret: string;
  priceIdProMonthly: string;
  priceIdPaygMetered?: string;
  meterEventName: string;
  apiBaseUrl: string;
  appBaseUrl: string;
}

function encodeFormBody(entries: Record<string, string>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(entries)) {
    params.append(k, v);
  }
  return params.toString();
}

async function stripePost<T>(
  cfg: StripeEnvConfig,
  endpointPath: string,
  form: Record<string, string>,
  idempotencyKey?: string
): Promise<T> {
  const base = cfg.apiBaseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.secretKey}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }

  const res = await fetch(`${base}${endpointPath}`, {
    method: 'POST',
    headers,
    body: encodeFormBody(form),
  });
  const data = (await res.json()) as any;
  if (!res.ok) {
    const msg = data?.error?.message ?? `Stripe API error (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

export async function ensureStripeCustomer(
  cfg: StripeEnvConfig,
  db: D1Database,
  user: { id: string; email: string; stripe_customer_id: string | null }
): Promise<string> {
  if (user.stripe_customer_id) {
    return user.stripe_customer_id;
  }
  const created = await stripePost<{ id: string }>(
    cfg,
    '/v1/customers',
    {
      ...(user.email ? { email: user.email } : {}),
      'metadata[code_gate_user_id]': user.id,
    },
    `cg_cust_${user.id}`
  );
  await db
    .prepare('UPDATE users SET stripe_customer_id = ? WHERE id = ?')
    .bind(created.id, user.id)
    .run();
  return created.id;
}

export async function createCheckoutSession(
  cfg: StripeEnvConfig,
  customerId: string,
  userId: string
): Promise<{ url: string }> {
  const base = cfg.appBaseUrl.replace(/\/+$/, '');
  const form: Record<string, string> = {
    mode: 'subscription',
    customer: customerId,
    'line_items[0][price]': cfg.priceIdProMonthly,
    'line_items[0][quantity]': '1',
    ...(cfg.priceIdPaygMetered ? { 'line_items[1][price]': cfg.priceIdPaygMetered } : {}),
    client_reference_id: userId,
    'subscription_data[metadata][code_gate_user_id]': userId,
    success_url: `${base}/billing/success`,
    cancel_url: `${base}/billing/cancel`,
    allow_promotion_codes: 'true',
  };
  const session = await stripePost<{ url: string }>(cfg, '/v1/checkout/sessions', form);
  return { url: session.url };
}

export async function createBillingPortalSession(
  cfg: StripeEnvConfig,
  customerId: string
): Promise<{ url: string }> {
  const base = cfg.appBaseUrl.replace(/\/+$/, '');
  const session = await stripePost<{ url: string }>(cfg, '/v1/billing_portal/sessions', {
    customer: customerId,
    return_url: `${base}/billing/success`,
  });
  return { url: session.url };
}

/**
 * Emit a Stripe Billing Meter Event for PAYG overage usage (reported in micro-USD).
 * Designed to be dispatched via `ctx.waitUntil(...)` so review latency is unaffected.
 */
export async function emitStripeMeterEvent(
  cfg: StripeEnvConfig,
  params: {
    stripeCustomerId: string;
    microsValue: number;
    identifier: string;
    timestampSec?: number;
  }
): Promise<void> {
  if (params.microsValue <= 0) {
    return;
  }
  await stripePost(
    cfg,
    '/v1/billing/meter_events',
    {
      event_name: cfg.meterEventName,
      identifier: params.identifier,
      'payload[stripe_customer_id]': params.stripeCustomerId,
      'payload[value]': String(Math.floor(params.microsValue)),
      ...(params.timestampSec ? { timestamp: String(params.timestampSec) } : {}),
    },
    params.identifier
  );
}

/**
 * Verify Stripe's `Stripe-Signature` header (`t=<ts>,v1=<hmac-sha256>`) using Web Crypto
 * and constant-time comparison, enforcing a 300-second replay window.
 */
export async function verifyStripeWebhookSignature(
  rawBody: string,
  sigHeader: string | null,
  webhookSecret: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (!sigHeader || !webhookSecret) {
    return false;
  }

  let timestamp = '';
  const signatures: string[] = [];
  for (const part of sigHeader.split(',')) {
    const [k, v] = part.split('=', 2);
    if (k?.trim() === 't' && v) {
      timestamp = v.trim();
    } else if (k?.trim() === 'v1' && v) {
      signatures.push(v.trim());
    }
  }

  const tsNum = Number(timestamp);
  if (!timestamp || !Number.isFinite(tsNum) || signatures.length === 0) {
    return false;
  }
  if (Math.abs(nowSec - tsNum) > 300) {
    return false;
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(webhookSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signedPayload = `${timestamp}.${rawBody}`;
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(signedPayload));
  const expectedHex = Array.from(new Uint8Array(mac), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');

  for (const sig of signatures) {
    if (await timingSafeEqualString(sig, expectedHex)) {
      return true;
    }
  }
  return false;
}

export async function handleStripeWebhookEvent(
  db: D1Database,
  event: Record<string, any>,
  includedMonthlyMicros: number,
  defaultPaygCapMicros: number
): Promise<void> {
  const type = String(event?.type ?? '');
  const obj = (event?.data?.object ?? {}) as Record<string, any>;
  const now = new Date().toISOString();

  async function resolveUserId(): Promise<string | null> {
    const metaUserId =
      obj?.metadata?.code_gate_user_id ??
      obj?.subscription_details?.metadata?.code_gate_user_id ??
      obj?.client_reference_id;
    if (typeof metaUserId === 'string' && metaUserId) {
      return metaUserId;
    }
    const customerId = typeof obj?.customer === 'string' ? obj.customer : undefined;
    if (customerId) {
      const user = await db
        .prepare('SELECT id FROM users WHERE stripe_customer_id = ?')
        .bind(customerId)
        .first<{ id: string }>();
      if (user) {
        return user.id;
      }
    }
    return null;
  }

  const toIso = (unixSec: unknown): string | null =>
    typeof unixSec === 'number' && Number.isFinite(unixSec)
      ? new Date(unixSec * 1000).toISOString()
      : null;

  switch (type) {
    case 'checkout.session.completed': {
      const userId = await resolveUserId();
      if (!userId) {
        return;
      }
      const customerId = typeof obj.customer === 'string' ? obj.customer : null;
      const subId = typeof obj.subscription === 'string' ? obj.subscription : null;
      if (customerId) {
        await db
          .prepare('UPDATE users SET stripe_customer_id = ? WHERE id = ?')
          .bind(customerId, userId)
          .run();
      }
      await db
        .prepare(
          `INSERT INTO subscriptions (
            user_id, stripe_subscription_id, status,
            included_grant_micros, included_used_micros,
            payg_enabled, payg_cap_micros, payg_used_micros, updated_at
          ) VALUES (?, ?, 'active', ?, 0, 0, ?, 0, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, subscriptions.stripe_subscription_id),
            status = 'active',
            included_grant_micros = excluded.included_grant_micros,
            updated_at = excluded.updated_at`
        )
        .bind(userId, subId, includedMonthlyMicros, defaultPaygCapMicros, now)
        .run();
      break;
    }

    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const userId = await resolveUserId();
      if (!userId) {
        return;
      }
      const subId = typeof obj.id === 'string' ? obj.id : null;
      const status = type === 'customer.subscription.deleted' ? 'canceled' : String(obj.status ?? 'inactive');
      const periodStart = toIso(obj.current_period_start);
      const periodEnd = toIso(obj.current_period_end);

      await db
        .prepare(
          `INSERT INTO subscriptions (
            user_id, stripe_subscription_id, status, period_start, period_end,
            included_grant_micros, included_used_micros,
            payg_enabled, payg_cap_micros, payg_used_micros, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, 0, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, subscriptions.stripe_subscription_id),
            status = excluded.status,
            period_start = COALESCE(excluded.period_start, subscriptions.period_start),
            period_end = COALESCE(excluded.period_end, subscriptions.period_end),
            updated_at = excluded.updated_at`
        )
        .bind(
          userId,
          subId,
          status,
          periodStart,
          periodEnd,
          includedMonthlyMicros,
          defaultPaygCapMicros,
          now
        )
        .run();
      break;
    }

    case 'invoice.paid': {
      // Reset monthly included and PAYG counters at each paid renewal cycle.
      const userId = await resolveUserId();
      if (!userId) {
        return;
      }
      const linePeriod = obj?.lines?.data?.[0]?.period;
      const periodStart = toIso(linePeriod?.start);
      const periodEnd = toIso(linePeriod?.end);
      await db
        .prepare(
          `UPDATE subscriptions
           SET status = 'active',
               included_grant_micros = ?,
               included_used_micros = 0,
               payg_used_micros = 0,
               period_start = COALESCE(?, period_start),
               period_end = COALESCE(?, period_end),
               updated_at = ?
           WHERE user_id = ?`
        )
        .bind(includedMonthlyMicros, periodStart, periodEnd, now, userId)
        .run();
      break;
    }
  }
}
