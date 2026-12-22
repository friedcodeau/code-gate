# AGENTS.md

Instructions for AI coding agents working in `friedcodeau/code-gate`.

## Project Overview

**AI Quality Gate** is a TypeScript monorepo containing:
- `client/` — VS Code / Open VSX extension (`friedcode.ai-quality-gate`), LSP client, Status Bar, `SecretStorage` auth, and billing commands.
- `server/` — Shared Language Server Protocol (LSP) engine, headless CLI (`@friedcodeau/code-gate`), AST/secret/slopsquatting analyzers, Claude Code & Cursor hook handlers, `.codegate.json` config loader, and Quick Fix generators.
- `cloud/` — Standalone Cloudflare Worker + D1 + Stripe Billing + Gemini 4 Neon proxy (has its own `package.json` and `vitest` test suite).
- `action.yml` — Reusable composite GitHub Action.

## Build, Type-Check & Test

Run all commands from the repository root (Node.js 20+):

```bash
npm ci                                 # Install root dependencies
npx tsc --noEmit -p tsconfig.json      # Type-check client + server
npm run compile                        # Bundle dist/client.js, dist/server.js, dist/cli.js
npm test                               # Build and run Node built-in test runner (dist/checks.test.js)
```

Run the self-audit (must exit `0` — this is enforced by `.github/workflows/quality-gate.yml`):

```bash
mapfile -t FILES < <(git ls-files '*.ts' '*.js' | grep -v '\.test\.ts$')
node dist/cli.js --all --fail-on error "${FILES[@]}"
```

If you modify anything under `cloud/`:

```bash
cd cloud
npm ci
npm run typecheck
npm test
```

## Packaging & Release Safety

- **Never** run `npm publish` from the repository root. The root `package.json` is `"private": true` and `prepublishOnly` intentionally aborts to protect the `ai-quality-gate` package name.
- To verify the npm CLI package locally, run `npm run build:npm` (outputs to `dist-npm/`).
- To verify the VS Code extension package locally, run `npm run package`.

## Code & Contribution Conventions

1. **No AI shortcuts**: Do not introduce `@ts-ignore`, `@ts-nocheck`, bare `@ts-expect-error`, `as any`, blanket `eslint-disable`, empty `catch` blocks, or `.skip`/`.only` in tests.
2. **Reason-required suppressions**: If an inline ignore is genuinely unavoidable, use `// code-gate-ignore <rule-id>: <clear reason>`. Prefer fixing false positives in the detector (`server/src/checks.ts` or `server/src/astChecks.ts`) over adding suppressions.
3. **Tests for every rule change**: Add regression tests in `server/src/*.test.ts` (note: `esbuild.js --test` bundles all `server/src/*.test.ts` entrypoints via `server/src/checks.test.ts` or its test entry — verify your new test actually runs in `npm test`).
4. **No secrets in source**: Keep synthetic credential test fixtures strictly inside `*.test.ts` files. Never commit `.env`, `.dev.vars`, or real API keys.
5. **Keep names stable**: Do not rename the repository, README title (`AI Quality Gate`), npm scope (`@friedcodeau/code-gate`), or Marketplace ID (`friedcode.ai-quality-gate`).
