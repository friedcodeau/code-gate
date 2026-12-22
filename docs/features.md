# Features, Configuration & Architecture

This document covers the full feature set, CLI options, `.codegate.json` policy schema, editor settings, and codebase architecture for **AI Quality Gate**.

## Features

- **1-Command Coding Agent Guardrails (`init` + `hook`)** — installs native hooks for **Claude Code** (`PostToolUse`, `PreToolUse`, `Stop`), **Cursor** (`beforeShellExecution`, `afterFileEdit`), and **git pre-commit**. Blocks unsafe edits and malicious `npm install` commands *before* they execute and feeds concise fixes back to the agent.
- **Real npm Slopsquatting Defense** — the editor, CLI, hooks, and GitHub Action inspect newly added `package.json` dependencies (and shell `npm`/`pnpm`/`yarn`/`bun` install commands) against the npm registry + weekly downloads API to catch nonexistent packages, brand-new low-adoption packages, and suspicious `preinstall`/`install`/`postinstall` scripts. The registry check fails open when offline and does not block editing.
- **AI-Shortcut ("Cheat") & Weak-Security AST Rules** — catches newly introduced `@ts-ignore` / `@ts-nocheck` / bare `@ts-expect-error`, `as any` casts, blanket `eslint-disable`, skipped/focused tests (`.skip`, `.only`), `rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED = '0'`, `cors({ origin: '*' })`, `dangerouslySetInnerHTML`, dynamic `.innerHTML`, `eval()` / `new Function()`, interpolated/concatenated `exec`/`execSync`, silent empty `catch` blocks, and AI placeholder stubs.
- **Secret Detection + Quote-Aware Quick Fix** — flags provider credentials wherever they appear (classic and hyphenated OpenAI `sk-` / `sk-proj-` keys, Anthropic `sk-ant-`, Stripe `sk_live_` / `sk_test_` / `rk_live_`, GitHub, AWS, Slack, Google, private keys), including backtick strings, `process.env` fallbacks, unquoted `.env` lines, and JSON `"api_key"` values, plus high-entropy credential assignments. Includes a quote-aware `process.env.*` Quick Fix in the editor.
- **Monorepo & Alias-Aware Import Checks** — flags undeclared imports while honoring monorepo workspaces, `tsconfig.json`/`jsconfig.json` `paths` & `baseUrl`, `#` subpath imports, and Node builtins.
- **Project Policy (`.codegate.json`) & Reason-Required Suppressions** — configure `extends` (`recommended` | `strict`), `ignore` globs, per-rule severities, `allowPackages`, and slopsquat thresholds. Inline suppressions require a justification (`// code-gate-ignore <rule>: <reason>`).
- **Managed Pro ($10/mo + Opt-In PAYG) & BYOK Semantic Layer** — run zero-setup deep reviews powered by **`gemini-4-neon` (`thinking_level: "high"`)** via `https://api.codegate.friedcode.au` with diff-scoped prompts (cutting token usage by 70–90%), $10/month included credits, opt-in Pay-As-You-Go overage with a user-set monthly spend cap, and **zero code retention** — or Bring Your Own Key for Claude, OpenAI, or Gemini 4 (`gemini-4-hydrogen`).
- **Workspace & Unopened Git-Diff Auditing + Status Bar Control Center** — audit all modified/untracked files (even unopened ones touched by coding agents) or scan the entire workspace directly into the VS Code **Problems** panel, trigger manual **Deep Review File / Selection**, and monitor audit scope and live credit balance from the Status Bar.
- **Expanded Quick Fixes** — one-click quote-aware secret-to-`process.env.*` fixes, reason-required `code-gate-ignore` / `code-gate-ignore-file` insertions, `as any` -> `as unknown` & `.only` removal, `package.json` dependency removal, `.codegate.json` `allowPackages` updates, and **Copy Fix Prompt for Coding Agent**.

## CLI Reference

```bash
# Audit git diffs (default: working-tree vs HEAD)
npx -y @friedcodeau/code-gate
npx -y @friedcodeau/code-gate --staged
npx -y @friedcodeau/code-gate --base origin/main
npx -y @friedcodeau/code-gate --all src/app.ts --format sarif

# Run diff-scoped Managed Pro reviews in CI / pre-commit
CODE_GATE_TOKEN=cg_live_... npx -y @friedcodeau/code-gate --staged --llm

# Vet npm packages directly for slopsquatting risk
npx -y @friedcodeau/code-gate check-pkg zod express

# Install hooks & config
npx -y @friedcodeau/code-gate init [--claude] [--cursor] [--pre-commit] [--config] [--all] [--force]

# Run agent hook handler (reads JSON payload from stdin)
npx -y @friedcodeau/code-gate hook <claude-post-edit|claude-pre-bash|claude-stop|cursor-pre-shell|cursor-after-edit>
```

Flags: `--all`, `--staged`, `--base <ref>`, `--config <path>`, `--no-secrets`, `--no-slopsquat`, `--offline`, `--llm`, `--provider <managed|claude|openai|gemini>`, `--model <name>`, `--format <pretty|json|sarif>`, `--fail-on <error|warning|info|never>`.

## Configuration (`.codegate.json`)

```json
{
  "extends": "recommended",
  "ignore": ["dist/**", "build/**", "coverage/**"],
  "rules": {
    "ai-cheat/ts-ignore": "error",
    "ai-cheat/as-any": "warning",
    "ai-cheat/localhost": "off"
  },
  "allowPackages": [],
  "slopsquat": {
    "enabled": true,
    "minAgeDays": 30,
    "minWeeklyDownloads": 1000,
    "flagInstallScripts": true
  }
}
```

### Inline Suppressions (Reason Required)

To prevent agents from silently disabling checks, every suppression must include `: <reason>`:

```ts
// code-gate-ignore ai-cheat/as-any: third-party SDK returns untyped JSON payload
const payload = raw as any;

/* code-gate-ignore-file ai-cheat/localhost: local development mock fixture */
```

## Editor Settings & Commands

| Setting / Command | Default | Description |
| --- | --- | --- |
| `AI Quality Gate: Open Controls Menu` | — | Opens the Status Bar Control Center QuickPick. |
| `AI Quality Gate: Deep Review Current File (AI)` | — | Triggers an immediate AI semantic review on the active file. |
| `AI Quality Gate: Deep Review Selection (AI)` | — | Reviews only the highlighted selection plus imports & context. |
| `AI Quality Gate: Audit Changed Files (Git Diff)` | — | Scans all modified/untracked files (including unopened ones) into Problems. |
| `AI Quality Gate: Audit Entire Workspace` | — | Runs local AST, secret & slopsquat checks across the workspace. |
| `AI Quality Gate: Copy Fix Prompt for Coding Agent` | — | Copies structured file findings to clipboard for Claude Code / Cursor / Copilot. |
| `AI Quality Gate: Sign In / Subscribe to Managed Pro ($10/mo)` | — | Authenticates via browser OAuth (or manual token) for Managed Pro. |
| `AI Quality Gate: Manage Pro Billing & Pay-As-You-Go Cap` | — | Opens Stripe Checkout/Portal or configures opt-in PAYG spend cap. |
| `AI Quality Gate: Set BYOK API Key` | — | Stores your BYOK LLM API key securely in VS Code `SecretStorage`. |
| `AI Quality Gate: Clear BYOK API Key` | — | Removes the stored BYOK API key from `SecretStorage`. |
| `aiQualityGate.llmProvider` | `none` | `managed`, `claude`, `openai`, `gemini`, or `none` (local checks only). |
| `aiQualityGate.llmModel` | `""` | Override default model (`gemini-4-neon` High for Managed Pro, `claude-sonnet-4-6`, `gpt-4o-mini`, `gemini-4-hydrogen`). |
| `aiQualityGate.cloudEndpoint` | `""` | Override provider API URL (Managed Pro defaults to `https://api.codegate.friedcode.au`). |
| `aiQualityGate.auditMode` | `fullDocument` | `fullDocument`, `changedLines`, or `gitDiff`. |
| `aiQualityGate.debounceMs` | `400` | Debounce delay before auditing edits. |
| `aiQualityGate.llmTrigger` | `onSave` | Dispatch LLM calls `onSave` (default), `onChange`, or `manual`. |
| `aiQualityGate.minChangedLinesForAutoLlm` | `3` | Min changed non-empty lines before automatic `onSave`/`onChange` calls fire in Managed Pro mode. |
| `aiQualityGate.apiKey` *(deprecated)* | `""` | Legacy plaintext setting; use `AI Quality Gate: Set BYOK API Key` instead. |

## Architecture

- [`client/src/extension.ts`](../client/src/extension.ts) — LSP client, OAuth URI handler, `SecretStorage` credentials, commands, and billing UI.
- [`client/src/statusBar.ts`](../client/src/statusBar.ts) — Status Bar control item displaying audit scope, review activity, and Pro/PAYG credit balance.
- [`server/src/server.ts`](../server/src/server.ts) — LSP server: debounced auditing, `.codegate.json` watcher, `package.json` slopsquat checks, unopened workspace/git-diff requests, LLM caching, expanded Quick Fixes.
- [`server/src/workspaceAudit.ts`](../server/src/workspaceAudit.ts) — git-diff and full-workspace scanner for unopened files.
- [`server/src/cli.ts`](../server/src/cli.ts) — headless CLI (`audit`, `init`, `hook`, `check-pkg`) with `CODE_GATE_TOKEN` support.
- [`server/src/checks.ts`](../server/src/checks.ts) — unified local analysis pipeline, secret/entropy/placeholder/repetition scanners.
- [`server/src/astChecks.ts`](../server/src/astChecks.ts) — `@typescript-eslint/typescript-estree` structural security & AI-cheat rules.
- [`server/src/config.ts`](../server/src/config.ts) — `.codegate.json` loader, glob ignore matcher, and reason-required inline suppressions.
- [`server/src/slopsquat.ts`](../server/src/slopsquat.ts) — npm registry + weekly downloads slopsquatting detector and shell install parser.
- [`server/src/hooks.ts`](../server/src/hooks.ts) — stdin JSON hook handlers for Claude Code and Cursor.
- [`server/src/init.ts`](../server/src/init.ts) — non-destructive 1-command hook & config installer.
- [`server/src/diff.ts`](../server/src/diff.ts) — positional Myers line-diff engine + diff/selection-scoped numbered prompt builders.
- [`server/src/quickFix.ts`](../server/src/quickFix.ts) — quote-aware Secret Quick Fix, suppression, `package.json` / `.codegate.json`, AI-cheat, and agent prompt builders.
- [`server/src/packageInfo.ts`](../server/src/packageInfo.ts) — monorepo dependency, `tsconfig` path alias, and `#` subpath import resolver.
- [`server/src/report.ts`](../server/src/report.ts) — CLI arg parser, exit-code logic, and Pretty / JSON / SARIF 2.1.0 formatters.
- [`server/src/llm.ts`](../server/src/llm.ts) — Managed Pro + BYOK Claude / OpenAI / Gemini 4 (`v1/interactions`) client.
- [`cloud/`](../cloud) — Cloudflare Worker + D1 micro-USD ledger + Stripe Billing ($10/mo + metered PAYG) + `gemini-4-neon` (High) proxy.
- [`action.yml`](../action.yml) — reusable composite GitHub Action with SARIF upload.
