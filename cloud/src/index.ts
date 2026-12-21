// Cloudflare Worker entrypoint for AI Quality Gate Managed Pro ($10/mo + opt-in PAYG).
// Zero code retention: source code and review findings are never logged or stored.

import {
  authenticateBearer,
  issueApiToken,
  randomHex,
  renderAuthCallbackHtml,
  sanitizeEditorScheme,
  sha256Hex,
  upsertGithubUser,
} from './auth';
import { runGeminiNeonReview } from './gemini';
import {
  checkQuotaEligibility,
  getSubscriptionForUser,
  recordUsageAndDeduct,
  rowToQuotaSnapshot,
} from './ledger';
import {
  createBillingPortalSession,
  createCheckoutSession,
  emitStripeMeterEvent,
  ensureStripeCustomer,
  handleStripeWebhookEvent,
  StripeEnvConfig,
  verifyStripeWebhookSignature,
} from './stripe';

const MAX_REVIEW_BODY_BYTES = 256 * 1024; // 256 KiB payload safety cap
const VALID_THINKING_LEVELS = new Set(['low', 'medium', 'high', 'xhigh']);

// Secrets configured via `wrangler secret put` (non-secret bindings/vars come from
// wrangler-generated `Env` in `worker-configuration.d.ts`).
export interface WorkerSecrets {
  GEMINI_API_KEY?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_ID_PRO_MONTHLY?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
}

export type AppEnv = Env & WorkerSecrets;

function parseIntEnv(val: string | undefined, fallback: number): number {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function buildStripeConfig(env: AppEnv): StripeEnvConfig {
  return {
    secretKey: env.STRIPE_SECRET_KEY ?? '',
    webhookSecret: env.STRIPE_WEBHOOK_SECRET ?? '',
    priceIdProMonthly: env.STRIPE_PRICE_ID_PRO_MONTHLY ?? '',
    priceIdPaygMetered: env.STRIPE_PRICE_ID_PAYG_METERED || undefined,
    meterEventName: env.STRIPE_METER_EVENT_NAME || 'code_gate_ai_micros',
    apiBaseUrl: env.STRIPE_API_BASE_URL || 'https://api.stripe.com',
    appBaseUrl: env.APP_BASE_URL || 'https://api.codegate.friedcode.au',
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return Response.json(payload, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function renderSimplePage(title: string, heading: string, body: string): Response {
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" /><title>${title}</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0f1117;color:#e6edf3;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px}.card{max-width:460px;background:#161b22;border:1px solid #30363d;border-radius:12px;padding:28px}h1{margin:0 0 8px;font-size:20px}p{color:#8b949e;line-height:1.5;font-size:14px}</style>
</head><body><div class="card"><h1>${heading}</h1><p>${body}</p></div></body></html>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );
}

function renderLandingPage(model: string, thinkingLevel: string): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>AI Quality Gate API</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0b0e14;
      color: #e6edf3;
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .card {
      max-width: 600px;
      width: 100%;
      background: #131822;
      border: 1px solid #263042;
      border-radius: 14px;
      padding: 32px;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      font-weight: 600;
      color: #3fb950;
      background: rgba(63, 185, 80, 0.12);
      border: 1px solid rgba(63, 185, 80, 0.35);
      border-radius: 999px;
      padding: 4px 12px;
      margin-bottom: 16px;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #3fb950;
    }
    h1 { margin: 0 0 10px; font-size: 24px; letter-spacing: -0.02em; }
    p { margin: 0 0 16px; color: #9aa7b8; line-height: 1.6; font-size: 14px; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 10px;
      margin: 20px 0;
    }
    .stat {
      background: #0d1118;
      border: 1px solid #222b3a;
      border-radius: 10px;
      padding: 12px 14px;
    }
    .stat-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: #6e7b8c; }
    .stat-val { font-size: 14px; font-weight: 600; margin-top: 4px; color: #e6edf3; }
    pre {
      background: #0d1118;
      border: 1px solid #222b3a;
      border-radius: 10px;
      padding: 12px 14px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12.5px;
      color: #79c0ff;
      overflow-x: auto;
      margin: 0 0 20px;
    }
    .links { display: flex; flex-wrap: wrap; gap: 10px; }
    .btn {
      display: inline-block;
      text-decoration: none;
      font-size: 13px;
      font-weight: 600;
      padding: 8px 14px;
      border-radius: 8px;
      border: 1px solid #303b4e;
      color: #e6edf3;
      background: #1b2332;
    }
    .btn-primary { background: #238636; border-color: #2ea043; color: #fff; }
    .btn:hover { filter: brightness(1.1); }
    .footer { margin-top: 22px; font-size: 12px; color: #6e7b8c; }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge"><span class="dot"></span> API Online</div>
    <h1>AI Quality Gate Cloud API</h1>
    <p>Managed Pro backend for the <strong>AI Quality Gate</strong> VS Code / Cursor extension and CLI — deterministic AST guardrails, npm slopsquatting defense, and diff-scoped semantic code reviews.</p>
    <div class="grid">
      <div class="stat">
        <div class="stat-label">Review Model</div>
        <div class="stat-val">${model} (${thinkingLevel})</div>
      </div>
      <div class="stat">
        <div class="stat-label">Managed Pro</div>
        <div class="stat-val">$10/mo + Opt-In PAYG</div>
      </div>
      <div class="stat">
        <div class="stat-label">Privacy</div>
        <div class="stat-val">Zero Code Retention</div>
      </div>
    </div>
    <pre>npx -y @friedcodeau/code-gate init --all</pre>
    <div class="links">
      <a class="btn btn-primary" href="https://marketplace.visualstudio.com/items?itemName=friedcode.ai-quality-gate">VS Code Marketplace</a>
      <a class="btn" href="https://open-vsx.org/extension/friedcode/ai-quality-gate">Open VSX</a>
      <a class="btn" href="https://www.npmjs.com/package/@friedcodeau/code-gate">npm CLI</a>
      <a class="btn" href="https://github.com/friedcodeau/code-gate">GitHub</a>
      <a class="btn" href="/health">Health JSON</a>
    </div>
    <p class="footer">Source code and review findings are never logged or stored on our servers. Local checks and BYOK remain free forever.</p>
  </main>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
  });
}

async function handleAuthStart(request: Request, env: AppEnv): Promise<Response> {
  if (!env.GITHUB_CLIENT_ID) {
    return jsonResponse({ error: 'GitHub OAuth is not configured on this server.' }, 503);
  }
  const url = new URL(request.url);
  const editorScheme = sanitizeEditorScheme(url.searchParams.get('scheme'));
  const clientState = (url.searchParams.get('state') ?? '').slice(0, 128);
  const oauthState = randomHex(24);
  const stateHash = await sha256Hex(oauthState);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  await env.DB.prepare(
    'INSERT INTO oauth_states (state_hash, editor_scheme, client_state, expires_at) VALUES (?, ?, ?, ?)'
  )
    .bind(stateHash, editorScheme, clientState, expiresAt)
    .run();

  const redirectUri = `${env.APP_BASE_URL.replace(/\/+$/, '')}/auth/github/callback`;
  const githubAuthUrl = new URL('https://github.com/login/oauth/authorize');
  githubAuthUrl.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
  githubAuthUrl.searchParams.set('redirect_uri', redirectUri);
  githubAuthUrl.searchParams.set('scope', 'read:user user:email');
  githubAuthUrl.searchParams.set('state', oauthState);

  return Response.redirect(githubAuthUrl.toString(), 302);
}

async function handleGithubCallback(request: Request, env: AppEnv): Promise<Response> {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return jsonResponse({ error: 'GitHub OAuth is not configured on this server.' }, 503);
  }
  const url = new URL(request.url);
  const code = url.searchParams.get('code') ?? '';
  const state = url.searchParams.get('state') ?? '';
  if (!code || !state) {
    return jsonResponse({ error: 'Missing OAuth code or state.' }, 400);
  }

  const stateHash = await sha256Hex(state);
  const stateRow = await env.DB.prepare(
    'SELECT editor_scheme, client_state, expires_at FROM oauth_states WHERE state_hash = ?'
  )
    .bind(stateHash)
    .first<{ editor_scheme: string; client_state: string; expires_at: string }>();

  if (!stateRow || new Date(stateRow.expires_at).getTime() < Date.now()) {
    return jsonResponse({ error: 'Invalid or expired OAuth state.' }, 400);
  }
  await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash = ?').bind(stateHash).run();

  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
    }),
  });
  const tokenData = (await tokenRes.json()) as { access_token?: string };
  if (!tokenData.access_token) {
    return jsonResponse({ error: 'Failed to exchange GitHub authorization code.' }, 401);
  }

  const userRes = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'ai-quality-gate-cloud',
    },
  });
  if (!userRes.ok) {
    return jsonResponse({ error: 'Failed to fetch GitHub user profile.' }, 502);
  }
  const ghUser = (await userRes.json()) as { id?: number | string; email?: string | null };
  if (!ghUser.id) {
    return jsonResponse({ error: 'GitHub profile missing user ID.' }, 502);
  }

  const includedMicros = parseIntEnv(env.INCLUDED_MONTHLY_MICROS, 10_000_000);
  const defaultCapMicros = parseIntEnv(env.DEFAULT_PAYG_CAP_MICROS, 25_000_000);
  const { userId } = await upsertGithubUser(
    env.DB,
    String(ghUser.id),
    ghUser.email ?? '',
    includedMicros,
    defaultCapMicros
  );
  const { token } = await issueApiToken(env.DB, userId);
  const sub = await getSubscriptionForUser(env.DB, userId);

  console.log(JSON.stringify({ event: 'auth_issued', userId }));

  return new Response(
    renderAuthCallbackHtml({
      editorScheme: stateRow.editor_scheme,
      token,
      clientState: stateRow.client_state,
      isProActive: sub?.status === 'active' || sub?.status === 'trialing',
      appBaseUrl: env.APP_BASE_URL,
    }),
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
  );
}

async function handleReview(
  request: Request,
  env: AppEnv,
  ctx: ExecutionContext
): Promise<Response> {
  const user = await authenticateBearer(request, env.DB, ctx);
  if (!user) {
    return jsonResponse(
      { code: 'auth_required', error: 'Invalid or missing AI Quality Gate Pro token.' },
      401
    );
  }

  const contentLength = Number(request.headers.get('Content-Length') ?? 0);
  if (contentLength > MAX_REVIEW_BODY_BYTES) {
    return jsonResponse({ error: 'Review payload exceeds 256 KiB limit.' }, 413);
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_REVIEW_BODY_BYTES) {
      return jsonResponse({ error: 'Review payload exceeds 256 KiB limit.' }, 413);
    }
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  const code = typeof body.code === 'string' ? body.code : '';
  const fileName = typeof body.fileName === 'string' ? body.fileName.slice(0, 255) : 'unknown.ts';
  const lineCount =
    typeof body.lineCount === 'number' && Number.isFinite(body.lineCount) && body.lineCount > 0
      ? Math.floor(body.lineCount)
      : Math.max(1, code.split('\n').length);

  if (!code.trim()) {
    return jsonResponse({ error: 'Code snippet is required.' }, 400);
  }

  const subscription = await getSubscriptionForUser(env.DB, user.id);
  const eligibility = checkQuotaEligibility(subscription);
  if (!eligibility.allowed) {
    const quota = rowToQuotaSnapshot(subscription);
    console.log(
      JSON.stringify({
        event: 'review_blocked',
        userId: user.id,
        reason: eligibility.code,
      })
    );
    return jsonResponse(
      {
        code: eligibility.code,
        error: eligibility.message,
        quota,
      },
      402
    );
  }

  if (!env.GEMINI_API_KEY) {
    return jsonResponse({ error: 'Upstream Gemini API key is not configured.' }, 503);
  }

  const model = env.GEMINI_MODEL || 'gemini-4-neon';
  const requestedThinking =
    typeof body.thinkingLevel === 'string' && VALID_THINKING_LEVELS.has(body.thinkingLevel)
      ? (body.thinkingLevel as 'low' | 'medium' | 'high' | 'xhigh')
      : undefined;
  const defaultThinking = VALID_THINKING_LEVELS.has(env.GEMINI_THINKING_LEVEL)
    ? (env.GEMINI_THINKING_LEVEL as 'low' | 'medium' | 'high' | 'xhigh')
    : 'high';
  const thinkingLevel = requestedThinking ?? defaultThinking;

  const selectionRange =
    body.selectionRange &&
    typeof body.selectionRange === 'object' &&
    typeof (body.selectionRange as any).startLine === 'number' &&
    typeof (body.selectionRange as any).endLine === 'number'
      ? {
          startLine: Math.floor((body.selectionRange as any).startLine),
          endLine: Math.floor((body.selectionRange as any).endLine),
        }
      : undefined;

  const review = await runGeminiNeonReview({
    apiKey: env.GEMINI_API_KEY,
    apiBaseUrl: env.GEMINI_API_BASE_URL || 'https://generativelanguage.googleapis.com/v1',
    model,
    thinkingLevel,
    fileName,
    code,
    lineCount,
    selectionRange,
  });

  const markupBps = parseIntEnv(env.MARKUP_BPS, 13500);
  const ledger = await recordUsageAndDeduct(env.DB, {
    userId: user.id,
    subscription: subscription!,
    model,
    thinkingLevel,
    usage: review.usage,
    markupBps,
  });

  if (ledger.split.chargedPaygMicros > 0 && user.stripe_customer_id && env.STRIPE_SECRET_KEY) {
    const stripeCfg = buildStripeConfig(env);
    ctx.waitUntil(
      emitStripeMeterEvent(stripeCfg, {
        stripeCustomerId: user.stripe_customer_id,
        microsValue: ledger.split.chargedPaygMicros,
        identifier: `cg_evt_${ledger.eventId}`,
      }).catch((err) => {
        console.error(
          JSON.stringify({
            event: 'stripe_meter_error',
            userId: user.id,
            eventId: ledger.eventId,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      })
    );
  }

  // Structured JSON observability log — metadata only, zero source code or findings.
  console.log(
    JSON.stringify({
      event: 'review_completed',
      userId: user.id,
      model,
      thinkingLevel,
      inputTokens: review.usage.inputTokens,
      cachedTokens: review.usage.cachedTokens,
      outputTokens: review.usage.outputTokens,
      thoughtTokens: review.usage.thoughtTokens,
      retailCostMicros: ledger.cost.retailCostMicros,
      chargedIncludedMicros: ledger.split.chargedIncludedMicros,
      chargedPaygMicros: ledger.split.chargedPaygMicros,
      findingsCount: review.findings.length,
    })
  );

  return jsonResponse({
    findings: review.findings,
    quota: ledger.updatedQuota,
    usage: {
      inputTokens: review.usage.inputTokens,
      cachedTokens: review.usage.cachedTokens,
      outputTokens: review.usage.outputTokens,
      thoughtTokens: review.usage.thoughtTokens,
      retailCostMicros: ledger.cost.retailCostMicros,
    },
  });
}

async function handleQuota(
  request: Request,
  env: AppEnv,
  ctx: ExecutionContext
): Promise<Response> {
  const user = await authenticateBearer(request, env.DB, ctx);
  if (!user) {
    return jsonResponse({ code: 'auth_required', error: 'Unauthorized' }, 401);
  }
  const sub = await getSubscriptionForUser(env.DB, user.id);
  return jsonResponse({ quota: rowToQuotaSnapshot(sub) });
}

async function handleBillingSession(
  request: Request,
  env: AppEnv,
  ctx: ExecutionContext,
  kind: 'checkout' | 'portal'
): Promise<Response> {
  const user = await authenticateBearer(request, env.DB, ctx);
  if (!user) {
    return jsonResponse({ code: 'auth_required', error: 'Unauthorized' }, 401);
  }
  const stripeCfg = buildStripeConfig(env);
  if (!stripeCfg.secretKey) {
    return jsonResponse({ error: 'Stripe billing is not configured on this server.' }, 503);
  }
  if (kind === 'checkout' && !stripeCfg.priceIdProMonthly) {
    return jsonResponse({ error: 'Stripe Pro price ID is not configured.' }, 503);
  }

  const customerId = await ensureStripeCustomer(stripeCfg, env.DB, user);
  const session =
    kind === 'checkout'
      ? await createCheckoutSession(stripeCfg, customerId, user.id)
      : await createBillingPortalSession(stripeCfg, customerId);

  return jsonResponse({ url: session.url });
}

async function handleUpdatePayg(
  request: Request,
  env: AppEnv,
  ctx: ExecutionContext
): Promise<Response> {
  const user = await authenticateBearer(request, env.DB, ctx);
  if (!user) {
    return jsonResponse({ code: 'auth_required', error: 'Unauthorized' }, 401);
  }

  let body: { paygEnabled?: unknown; paygCapMicros?: unknown };
  try {
    body = (await request.json()) as { paygEnabled?: unknown; paygCapMicros?: unknown };
  } catch {
    return jsonResponse({ error: 'Invalid JSON body.' }, 400);
  }

  if (typeof body.paygEnabled !== 'boolean') {
    return jsonResponse({ error: 'paygEnabled boolean is required.' }, 400);
  }

  const defaultCap = parseIntEnv(env.DEFAULT_PAYG_CAP_MICROS, 25_000_000);
  const maxCap = 1_000_000_000; // $1,000 hard upper ceiling
  const paygCapMicros =
    typeof body.paygCapMicros === 'number' && Number.isFinite(body.paygCapMicros)
      ? Math.max(0, Math.min(maxCap, Math.floor(body.paygCapMicros)))
      : defaultCap;

  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE subscriptions
     SET payg_enabled = ?, payg_cap_micros = ?, updated_at = ?
     WHERE user_id = ?`
  )
    .bind(body.paygEnabled ? 1 : 0, paygCapMicros, now, user.id)
    .run();

  const updated = await getSubscriptionForUser(env.DB, user.id);
  console.log(
    JSON.stringify({
      event: 'payg_updated',
      userId: user.id,
      paygEnabled: body.paygEnabled,
      paygCapMicros,
    })
  );
  return jsonResponse({ quota: rowToQuotaSnapshot(updated) });
}

async function handleStripeWebhook(request: Request, env: AppEnv): Promise<Response> {
  const rawBody = await request.text();
  const sigHeader = request.headers.get('Stripe-Signature');
  const valid = await verifyStripeWebhookSignature(
    rawBody,
    sigHeader,
    env.STRIPE_WEBHOOK_SECRET ?? ''
  );
  if (!valid) {
    return jsonResponse({ error: 'Invalid Stripe webhook signature.' }, 400);
  }

  let event: Record<string, any>;
  try {
    event = JSON.parse(rawBody) as Record<string, any>;
  } catch {
    return jsonResponse({ error: 'Malformed webhook JSON.' }, 400);
  }

  await handleStripeWebhookEvent(
    env.DB,
    event,
    parseIntEnv(env.INCLUDED_MONTHLY_MICROS, 10_000_000),
    parseIntEnv(env.DEFAULT_PAYG_CAP_MICROS, 25_000_000)
  );

  console.log(JSON.stringify({ event: 'stripe_webhook_processed', stripeEventType: event.type }));
  return jsonResponse({ received: true });
}

export default {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    try {
      if (method === 'GET' && pathname === '/') {
        const model = env.GEMINI_MODEL || 'gemini-4-neon';
        const thinkingLevel = env.GEMINI_THINKING_LEVEL || 'high';
        const accept = request.headers.get('Accept') ?? '';
        if (accept.includes('text/html')) {
          return renderLandingPage(model, thinkingLevel);
        }
        return jsonResponse({
          ok: true,
          service: 'ai-quality-gate-cloud',
          model,
          thinkingLevel,
          privacy: 'zero-code-retention',
          endpoints: {
            health: '/health',
            auth: '/auth/start',
            quota: '/v1/quota',
            review: '/v1/review',
          },
          docs: 'https://github.com/friedcodeau/code-gate',
        });
      }

      if (method === 'GET' && pathname === '/health') {
        return jsonResponse({
          ok: true,
          service: 'ai-quality-gate-cloud',
          model: env.GEMINI_MODEL || 'gemini-4-neon',
          thinkingLevel: env.GEMINI_THINKING_LEVEL || 'high',
        });
      }

      if (method === 'GET' && pathname === '/auth/start') {
        return await handleAuthStart(request, env);
      }
      if (method === 'GET' && pathname === '/auth/github/callback') {
        return await handleGithubCallback(request, env);
      }

      if (method === 'GET' && pathname === '/v1/quota') {
        return await handleQuota(request, env, ctx);
      }
      if (method === 'POST' && pathname === '/v1/review') {
        return await handleReview(request, env, ctx);
      }
      if (method === 'POST' && pathname === '/v1/billing/checkout') {
        return await handleBillingSession(request, env, ctx, 'checkout');
      }
      if (method === 'POST' && pathname === '/v1/billing/portal') {
        return await handleBillingSession(request, env, ctx, 'portal');
      }
      if (method === 'POST' && pathname === '/v1/billing/payg') {
        return await handleUpdatePayg(request, env, ctx);
      }

      if (method === 'POST' && pathname === '/webhooks/stripe') {
        return await handleStripeWebhook(request, env);
      }

      if (method === 'GET' && pathname === '/billing/success') {
        return renderSimplePage(
          'AI Quality Gate Pro — Active',
          'Billing Updated',
          'You can close this tab and return to VS Code. Click the AI Quality Gate Status Bar and select "Refresh Pro Credit Balance" to see your updated status.'
        );
      }
      if (method === 'GET' && pathname === '/billing/cancel') {
        return renderSimplePage(
          'AI Quality Gate Pro — Canceled',
          'Checkout Canceled',
          'No charges were made. Local deterministic checks and BYOK remain completely free in VS Code.'
        );
      }

      return jsonResponse({ error: 'Not found' }, 404);
    } catch (err) {
      console.error(
        JSON.stringify({
          event: 'unhandled_error',
          method,
          path: pathname,
          error: err instanceof Error ? err.message : String(err),
        })
      );
      return jsonResponse({ error: 'Internal server error' }, 500);
    }
  },
} satisfies ExportedHandler<AppEnv>;
