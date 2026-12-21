// Web Crypto API token generation, SHA-256 constant-time verification, and GitHub OAuth flow.

export interface AuthenticatedUser {
  id: string;
  github_id: string;
  email: string;
  stripe_customer_id: string | null;
  token_id: string;
}

const ALLOWED_EDITOR_SCHEMES = new Set([
  'vscode',
  'vscode-insiders',
  'cursor',
  'windsurf',
  'vscodium',
  'antigravity',
]);

export function sanitizeEditorScheme(raw: string | null): string {
  const s = (raw ?? 'vscode').trim().toLowerCase();
  return ALLOWED_EDITOR_SCHEMES.has(s) ? s : 'vscode';
}

export function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(hashA, hashB);
}

export async function issueApiToken(
  db: D1Database,
  userId: string
): Promise<{ token: string; tokenId: string }> {
  const token = `cg_live_${randomHex(32)}`;
  const tokenHash = await sha256Hex(token);
  const tokenId = crypto.randomUUID();
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO api_tokens (id, user_id, token_hash, token_prefix, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(tokenId, userId, tokenHash, token.slice(0, 14), now)
    .run();

  return { token, tokenId };
}

export async function authenticateBearer(
  request: Request,
  db: D1Database,
  ctx: ExecutionContext
): Promise<AuthenticatedUser | null> {
  const auth = request.headers.get('Authorization') ?? '';
  if (!auth.startsWith('Bearer ')) {
    return null;
  }
  const rawToken = auth.slice('Bearer '.length).trim();
  if (!rawToken.startsWith('cg_live_') || rawToken.length < 24) {
    return null;
  }

  const tokenHash = await sha256Hex(rawToken);
  const row = await db
    .prepare(
      `SELECT u.id, u.github_id, u.email, u.stripe_customer_id, t.id AS token_id, t.token_hash
       FROM api_tokens t
       INNER JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ? AND t.revoked_at IS NULL`
    )
    .bind(tokenHash)
    .first<AuthenticatedUser & { token_hash: string }>();

  if (!row) {
    return null;
  }

  const matches = await timingSafeEqualString(tokenHash, row.token_hash);
  if (!matches) {
    return null;
  }

  ctx.waitUntil(
    db
      .prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?')
      .bind(new Date().toISOString(), row.token_id)
      .run()
  );

  return {
    id: row.id,
    github_id: row.github_id,
    email: row.email,
    stripe_customer_id: row.stripe_customer_id,
    token_id: row.token_id,
  };
}

export async function upsertGithubUser(
  db: D1Database,
  githubId: string,
  email: string,
  includedMonthlyMicros: number,
  defaultPaygCapMicros: number
): Promise<{ userId: string }> {
  const existing = await db
    .prepare('SELECT id FROM users WHERE github_id = ?')
    .bind(githubId)
    .first<{ id: string }>();

  const now = new Date().toISOString();
  if (existing) {
    if (email) {
      await db.prepare('UPDATE users SET email = ? WHERE id = ?').bind(email, existing.id).run();
    }
    return { userId: existing.id };
  }

  const userId = crypto.randomUUID();
  await db.batch([
    db
      .prepare('INSERT INTO users (id, github_id, email, created_at) VALUES (?, ?, ?, ?)')
      .bind(userId, githubId, email, now),
    db
      .prepare(
        `INSERT INTO subscriptions (
          user_id, status, included_grant_micros, included_used_micros,
          payg_enabled, payg_cap_micros, payg_used_micros, updated_at
        ) VALUES (?, 'inactive', ?, 0, 0, ?, 0, ?)`
      )
      .bind(userId, includedMonthlyMicros, defaultPaygCapMicros, now),
  ]);

  return { userId };
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderAuthCallbackHtml(params: {
  editorScheme: string;
  token: string;
  clientState: string;
  isProActive: boolean;
  appBaseUrl: string;
}): string {
  const deepLink = `${params.editorScheme}://friedcode.ai-quality-gate/auth-callback?token=${encodeURIComponent(params.token)}&state=${encodeURIComponent(params.clientState)}`;
  const safeDeepLink = escapeHtml(deepLink);
  const safeToken = escapeHtml(params.token);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>AI Quality Gate — Signed In</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1117; color: #e6edf3; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
    .card { max-width: 520px; width: 100%; background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 28px; box-shadow: 0 12px 32px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { color: #8b949e; line-height: 1.5; font-size: 14px; }
    .btn { display: inline-block; background: #238636; color: #fff; text-decoration: none; padding: 10px 16px; border-radius: 6px; font-weight: 600; font-size: 14px; margin-top: 8px; }
    .token-box { background: #0d1117; border: 1px solid #30363d; border-radius: 6px; padding: 10px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; word-break: break-all; margin: 14px 0; color: #79c0ff; }
    .note { font-size: 12px; color: #8b949e; margin-top: 16px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Signed in to AI Quality Gate</h1>
    <p>Redirecting back to your editor automatically. If the editor did not open, click the button below or paste your token manually.</p>
    <a class="btn" href="${safeDeepLink}">Return to Editor</a>
    <div class="token-box">${safeToken}</div>
    <p class="note">${
      params.isProActive
        ? 'Your Pro subscription ($10/mo · Gemini 4 Neon High) is active.'
        : 'Once back in VS Code, click the Gate Status Bar to activate Pro ($10/mo + opt-in PAYG).'
    } Zero source code is ever retained on our servers.</p>
  </div>
  <script>window.location.href = ${JSON.stringify(deepLink)};</script>
</body>
</html>`;
}
