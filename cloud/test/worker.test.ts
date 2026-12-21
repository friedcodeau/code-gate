import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker, { type AppEnv } from '../src/index';
import { calculateNeonCostMicros } from '../src/ledger';
import { issueApiToken, upsertGithubUser } from '../src/auth';
import { verifyStripeWebhookSignature } from '../src/stripe';

const MIGRATION_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    github_id TEXT UNIQUE NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    stripe_customer_id TEXT UNIQUE,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_states (
    state_hash TEXT PRIMARY KEY,
    editor_scheme TEXT NOT NULL,
    client_state TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT UNIQUE NOT NULL,
    token_prefix TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    stripe_subscription_id TEXT UNIQUE,
    status TEXT NOT NULL DEFAULT 'inactive',
    period_start TEXT,
    period_end TEXT,
    included_grant_micros INTEGER NOT NULL DEFAULT 10000000,
    included_used_micros INTEGER NOT NULL DEFAULT 0,
    payg_enabled INTEGER NOT NULL DEFAULT 0,
    payg_cap_micros INTEGER NOT NULL DEFAULT 25000000,
    payg_used_micros INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS usage_events (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    model TEXT NOT NULL,
    thinking_level TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    thought_tokens INTEGER NOT NULL DEFAULT 0,
    upstream_cost_micros INTEGER NOT NULL DEFAULT 0,
    retail_cost_micros INTEGER NOT NULL DEFAULT 0,
    charged_included_micros INTEGER NOT NULL DEFAULT 0,
    charged_payg_micros INTEGER NOT NULL DEFAULT 0,
    stripe_meter_identifier TEXT
  )`,
];

function buildTestEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    ...(env as unknown as AppEnv),
    GEMINI_API_KEY: 'test-gemini-key',
    STRIPE_SECRET_KEY: 'sk_test_mock',
    STRIPE_WEBHOOK_SECRET: 'whsec_test_secret',
    STRIPE_PRICE_ID_PRO_MONTHLY: 'price_pro_10',
    GITHUB_CLIENT_ID: 'gh_client',
    GITHUB_CLIENT_SECRET: 'gh_secret',
    ...overrides,
  };
}

async function signStripeHeader(body: string, secret: string, timestampSec: number): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestampSec}.${body}`));
  const hex = Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, '0')).join('');
  return `t=${timestampSec},v1=${hex}`;
}

async function resetDb(db: D1Database): Promise<void> {
  for (const stmt of MIGRATION_STATEMENTS) {
    await db.prepare(stmt).run();
  }
  await db.batch([
    db.prepare('DELETE FROM usage_events'),
    db.prepare('DELETE FROM api_tokens'),
    db.prepare('DELETE FROM subscriptions'),
    db.prepare('DELETE FROM oauth_states'),
    db.prepare('DELETE FROM users'),
  ]);
}

describe('Gemini 4 Neon pricing & Cloudflare Worker billing lifecycle', () => {
  beforeEach(async () => {
    await resetDb(env.DB);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calculates exact micro-USD cost for Gemini 4 Neon input, cached, output, and thought tokens', () => {
    // 1000 input (400 cached -> 600 uncached * 3 = 1800; 400 * 0.15 = 60)
    // 200 output + 800 thought = 1000 * 15 = 15000
    // upstream = 16860 micros; retail at 1.35x = ceil(16860 * 1.35) = 22761 micros ($0.022761)
    const cost = calculateNeonCostMicros(
      { inputTokens: 1000, cachedTokens: 400, outputTokens: 200, thoughtTokens: 800 },
      13500
    );
    expect(cost.upstreamCostMicros).toBe(16_860);
    expect(cost.retailCostMicros).toBe(22_761);
  });

  it('enforces subscription, burns $10 included credits, blocks at 402 without PAYG, then bills PAYG up to spend cap with zero code retention', async () => {
    const testEnv = buildTestEnv();
    const { userId } = await upsertGithubUser(testEnv.DB, 'gh-42', 'dev@friedcode.au', 10_000_000, 25_000_000);
    const { token } = await issueApiToken(testEnv.DB, userId);

    const meterCalls: Array<{ url: string; body: string }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/interactions')) {
        const reqBody = JSON.parse(String(init?.body ?? '{}'));
        expect(reqBody.model).toBe('gemini-4-neon');
        expect(reqBody.store).toBe(false);
        expect(reqBody.generation_config?.thinking_level).toBe('high');
        return Response.json({
          id: 'int_mock',
          status: 'completed',
          output_text: JSON.stringify({
            findings: [{ severity: 1, line: 1, endLine: 1, message: 'Unhandled null check' }],
          }),
          usage: {
            total_input_tokens: 10_000,
            total_cached_tokens: 0,
            total_output_tokens: 10_000,
            total_thought_tokens: 40_000,
          },
        });
      }
      if (url.includes('/v1/billing/meter_events')) {
        meterCalls.push({ url, body: String(init?.body ?? '') });
        return Response.json({ identifier: 'ok' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 1. Inactive subscription -> 402 subscription_required.
    let ctx = createExecutionContext();
    let res = await worker.fetch(
      new Request('https://api.codegate.friedcode.au/v1/review', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: 'app.ts', code: '1: const secretCode = 1;', lineCount: 1 }),
      }),
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(402);
    expect(((await res.json()) as any).code).toBe('subscription_required');

    // 2. Activate Pro via signed Stripe webhook (`checkout.session.completed`).
    const checkoutPayload = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cus_test_1',
          subscription: 'sub_test_1',
          client_reference_id: userId,
        },
      },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const sig = await signStripeHeader(checkoutPayload, testEnv.STRIPE_WEBHOOK_SECRET!, nowSec);
    ctx = createExecutionContext();
    res = await worker.fetch(
      new Request('https://api.codegate.friedcode.au/webhooks/stripe', {
        method: 'POST',
        headers: { 'Stripe-Signature': sig, 'Content-Type': 'application/json' },
        body: checkoutPayload,
      }),
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);

    // 3. Successful review deducts from $10 included pool (upstream = 10k*3 + 50k*15 = 780,000 -> retail = 1,053,000 micros).
    ctx = createExecutionContext();
    res = await worker.fetch(
      new Request('https://api.codegate.friedcode.au/v1/review', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: 'secret.ts',
          code: '1: const SUPER_SENSITIVE_SOURCE_MARKER = 1;',
          lineCount: 1,
        }),
      }),
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    const reviewBody = (await res.json()) as any;
    expect(reviewBody.findings).toHaveLength(1);
    expect(reviewBody.quota.includedUsedMicros).toBe(1_053_000);
    expect(reviewBody.quota.paygUsedMicros).toBe(0);
    expect(meterCalls).toHaveLength(0);

    // Zero code retention check: verify usage_events contains only token & billing metadata.
    const storedEvents = await testEnv.DB.prepare('SELECT * FROM usage_events').all();
    expect(storedEvents.results).toHaveLength(1);
    expect(JSON.stringify(storedEvents.results)).not.toContain('SUPER_SENSITIVE_SOURCE_MARKER');

    // 4. Exhaust included pool with PAYG disabled -> 402 quota_exceeded.
    await testEnv.DB.prepare(
      'UPDATE subscriptions SET included_used_micros = included_grant_micros WHERE user_id = ?'
    )
      .bind(userId)
      .run();

    ctx = createExecutionContext();
    res = await worker.fetch(
      new Request('https://api.codegate.friedcode.au/v1/review', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: 'app.ts', code: '1: const a = 1;', lineCount: 1 }),
      }),
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(402);
    expect(((await res.json()) as any).code).toBe('quota_exceeded');

    // 5. Enable opt-in PAYG with a $1.00 (1_000_000 micros) cap, run review -> charges PAYG & emits Stripe meter event.
    ctx = createExecutionContext();
    res = await worker.fetch(
      new Request('https://api.codegate.friedcode.au/v1/billing/payg', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ paygEnabled: true, paygCapMicros: 1_000_000 }),
      }),
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);

    ctx = createExecutionContext();
    res = await worker.fetch(
      new Request('https://api.codegate.friedcode.au/v1/review', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: 'app.ts', code: '1: const a = 1;', lineCount: 1 }),
      }),
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(meterCalls).toHaveLength(1);
    expect(meterCalls[0].body).toContain('payload%5Bvalue%5D=1053000');

    // 6. Next review is blocked at 402 payg_cap_reached (1_053_000 >= 1_000_000 cap).
    ctx = createExecutionContext();
    res = await worker.fetch(
      new Request('https://api.codegate.friedcode.au/v1/review', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: 'app.ts', code: '1: const a = 1;', lineCount: 1 }),
      }),
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(402);
    expect(((await res.json()) as any).code).toBe('payg_cap_reached');

    // 7. Monthly renewal `invoice.paid` webhook resets both included and PAYG usage counters to 0.
    const invoicePayload = JSON.stringify({
      type: 'invoice.paid',
      data: {
        object: {
          customer: 'cus_test_1',
          lines: { data: [{ period: { start: nowSec, end: nowSec + 2592000 } }] },
        },
      },
    });
    const invoiceSig = await signStripeHeader(invoicePayload, testEnv.STRIPE_WEBHOOK_SECRET!, nowSec);
    ctx = createExecutionContext();
    res = await worker.fetch(
      new Request('https://api.codegate.friedcode.au/webhooks/stripe', {
        method: 'POST',
        headers: { 'Stripe-Signature': invoiceSig, 'Content-Type': 'application/json' },
        body: invoicePayload,
      }),
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);

    ctx = createExecutionContext();
    res = await worker.fetch(
      new Request('https://api.codegate.friedcode.au/v1/quota', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    const refreshedQuota = ((await res.json()) as any).quota;
    expect(refreshedQuota.includedUsedMicros).toBe(0);
    expect(refreshedQuota.paygUsedMicros).toBe(0);

    expect(fetchSpy).toHaveBeenCalled();
  });

  it('rejects replayed or forged Stripe webhook signatures', async () => {
    const secret = 'whsec_test';
    const body = '{"type":"invoice.paid"}';
    const oldTs = Math.floor(Date.now() / 1000) - 600;
    const oldSig = await signStripeHeader(body, secret, oldTs);
    expect(await verifyStripeWebhookSignature(body, oldSig, secret)).toBe(false);
    expect(await verifyStripeWebhookSignature(body, 't=123,v1=deadbeef', secret)).toBe(false);
  });

  it('serves an HTML landing page to browsers and JSON info to API clients on GET /', async () => {
    const testEnv = buildTestEnv();
    let ctx = createExecutionContext();
    let res = await worker.fetch(
      new Request('https://api.codegate.friedcode.au/', {
        headers: { Accept: 'text/html,application/xhtml+xml' },
      }),
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('AI Quality Gate Cloud API');
    expect(html).toContain('Zero Code Retention');

    ctx = createExecutionContext();
    res = await worker.fetch(
      new Request('https://api.codegate.friedcode.au/', {
        headers: { Accept: 'application/json' },
      }),
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.ok).toBe(true);
    expect(json.privacy).toBe('zero-code-retention');
  });
});
