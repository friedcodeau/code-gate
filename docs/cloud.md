# Managed cloud backend (`cloud/`)

The deployable Cloudflare Worker + D1 + Stripe Billing + Gemini 4 Neon proxy lives
in [`cloud/`](../cloud/). It powers Managed Pro reviews. Local AST, secret, and
slopsquat checks do not need this backend.

```bash
cd cloud
npm install
npm run cf-typegen           # regenerate worker-configuration.d.ts from wrangler.jsonc
npm run typecheck
npm test                     # Vitest + @cloudflare/vitest-plugin runtime and D1 tests

# Provision and deploy
npx wrangler d1 create code-gate-billing      # paste database_id into cloud/wrangler.jsonc
npm run db:migrate:remote
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put STRIPE_SECRET_KEY
npx wrangler secret put STRIPE_WEBHOOK_SECRET
npx wrangler secret put STRIPE_PRICE_ID_PRO_MONTHLY
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npm run deploy
```

Secrets belong in Wrangler secret storage or a gitignored `cloud/.dev.vars` file.
Do not commit API keys, Stripe secrets, webhook secrets, or OAuth client secrets.

**Privacy:** The Worker passes `store: false` to the Gemini Interactions API and
logs or stores only user IDs, token counts, and micro-USD ledger amounts — never
source code or findings.
