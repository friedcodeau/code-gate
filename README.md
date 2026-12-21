# AI Quality Gate

> Deterministic guardrail for coding agents (Claude Code, Cursor, Windsurf), pre-commit,
> and CI — stops hardcoded secrets, AI shortcuts, unsafe patterns, hallucinated imports,
> and slopsquatted npm packages **before code ever reaches a PR.**

AI coding agents ship hundreds of lines in seconds — and quietly slip in leaked secrets,
`@ts-ignore` / `as any` / `.skip` shortcuts, weakened security defaults, or hallucinated
packages that attackers register (**slopsquatting**). **AI Quality Gate** runs one shared
AST + supply-chain engine across **agent hooks, your editor, git pre-commit, and GitHub
Actions**, so coding agents self-correct immediately instead of dumping noisy PRs on human
reviewers.

## Features

- 🤖 **1-command Coding Agent Guardrails (`init` + `hook`)** — installs native hooks for
  **Claude Code** (`PostToolUse`, `PreToolUse`, `Stop`), **Cursor**
  (`beforeShellExecution`, `afterFileEdit`), and **git pre-commit**. Blocks unsafe edits
  and malicious `npm install` commands *before* they execute and feeds concise fixes back
  to the agent.
- 🛡️ **Real npm Slopsquatting Defense** — the editor, CLI, hooks, and GitHub Action
  inspect newly added `package.json` dependencies (and shell `npm`/`pnpm`/`yarn`/`bun`
  install commands) against the npm registry + weekly downloads API to catch nonexistent
  packages, brand-new low-adoption packages, and suspicious `preinstall`/`install`/`postinstall`
  scripts. The registry check fails open when offline and does not block editing.
- 🚫 **AI-Shortcut ("Cheat") & Weak-Security AST Rules** — catches newly introduced
  `@ts-ignore` / `@ts-nocheck` / bare `@ts-expect-error`, `as any` casts, blanket
  `eslint-disable`, skipped/focused tests (`.skip`, `.only`), `rejectUnauthorized: false`,
  `NODE_TLS_REJECT_UNAUTHORIZED = '0'`, `cors({ origin: '*' })`, `dangerouslySetInnerHTML`,
  dynamic `.innerHTML`, `eval()` / `new Function()`, interpolated/concatenated
  `exec`/`execSync`, silent empty `catch` blocks, and AI placeholder stubs.
- 🔒 **Secret Detection + Quote-Aware Quick Fix** — flags provider credentials wherever
  they appear (classic and hyphenated OpenAI `sk-` / `sk-proj-` keys, Anthropic `sk-ant-`,
  Stripe `sk_live_` / `sk_test_` / `rk_live_`, GitHub, AWS, Slack, Google, private keys),
  including backtick strings, `process.env` fallbacks, unquoted `.env` lines, and JSON
  `"api_key"` values, plus high-entropy credential assignments. Quote-aware
  `process.env.*` Quick Fix in the editor.
- 📦 **Monorepo & Alias-Aware Import Checks** — flags undeclared imports while honoring
  monorepo workspaces, `tsconfig.json`/`jsconfig.json` `paths` & `baseUrl`, `#` subpath
  imports, and Node builtins.
- ⚙️ **Project Policy (`.codegate.json`) & Reason-Required Suppressions** — configure
  `extends` (`recommended` | `strict`), `ignore` globs, per-rule severities,
  `allowPackages`, and slopsquat thresholds. Inline suppressions require a justification
  (`// code-gate-ignore <rule>: <reason>`).
- 🧠 **Managed Pro ($10/mo + Opt-In PAYG) & BYOK Semantic Layer** — run zero-setup deep
  reviews powered by **`gemini-4-neon` (`thinking_level: "high"`)** via
  `https://api.codegate.friedcode.au` with diff-scoped prompts (cutting token usage by
  70–90%), $10/month included credits, opt-in Pay-As-You-Go overage with a user-set monthly
  spend cap, and **zero code retention** — or Bring Your Own Key for Claude, OpenAI, or
  Gemini 4 (`gemini-4-hydrogen`).
- 🔍 **Workspace & Unopened Git-Diff Auditing + Status Bar Control Center** — audit all
  modified/untracked files (even unopened ones touched by coding agents) or scan the entire
  workspace directly into the VS Code **Problems** panel, trigger manual **Deep Review
  File / Selection**, and monitor audit scope and live credit balance from the Status Bar.
- ⚡ **Expanded Quick Fixes** — one-click quote-aware secret-to-`process.env.*` fixes,
  reason-required `code-gate-ignore` / `code-gate-ignore-file` insertions, `as any` →
  `as unknown` & `.only` removal, `package.json` dependency removal, `.codegate.json`
  `allowPackages` updates, and **Copy Fix Prompt for Coding Agent**.

Works on JavaScript / TypeScript, JSX / TSX, and `package.json`.

> **Status:** v0.2.0 — Agent Guardrail + Managed Pro release (`init`, Claude Code / Cursor
> hooks, `.codegate.json`, AI-cheat rules, npm slopsquatting defense, workspace/git-diff
> editor audits, expanded Quick Fixes, reusable GitHub Action, and Cloudflare Worker billing
> & Gemini 4 Neon proxy in `cloud/`).

## Quick Start

`@friedcode/code-gate` is **not published to npm**. `npx @friedcode/code-gate` does not
work. Use a local checkout for the CLI, and the editor extension from a marketplace
or a VSIX you build yourself.

### 1. Build the CLI and install hooks from a checkout

```bash
git clone https://github.com/friedcodeau/code-gate.git
cd code-gate
npm install
npm run compile
node dist/cli.js init --all
```

`init` writes hook commands that call `npx -y @friedcode/code-gate`. Those commands
will fail until the npm package exists. For a hook that works today, point it at
this checkout instead, for example `node /absolute/path/to/code-gate/dist/cli.js`.

This non-destructively configures:
- `.claude/settings.json` — `PostToolUse` (`Edit|Write`), `PreToolUse` (`Bash` slopsquat block), and `Stop` hooks
- `.cursor/hooks.json` — `beforeShellExecution` (slopsquat deny) and `afterFileEdit` hooks
- `.git/hooks/pre-commit` — staged diff gate
- `.codegate.json` — starter repository policy

### 2. Install the editor extension

Install `friedcode.ai-quality-gate` from the **VS Code Marketplace** or **Open VSX**
(for Cursor, Windsurf, and VS Code forks), or package from source:

```bash
git clone https://github.com/friedcodeau/code-gate.git
cd code-gate
npm install
npm run package          # produces ai-quality-gate-0.2.0.vsix
code --install-extension ai-quality-gate-0.2.0.vsix
```

To enable semantic AI reviews in your editor:
- **Managed Pro ($10/mo + Opt-In PAYG):** Click the **Gate** Status Bar item (or run
  **`AI Quality Gate: Sign In / Subscribe to Managed Pro ($10/mo)`**). Includes $10/month
  of retail credits on `gemini-4-neon` (`thinking_level: "high"`), falls back safely to
  local checks when exhausted unless you opt into PAYG with a spend cap, and retains zero
  source code or findings on our servers.
- **BYOK (Free):** Set `aiQualityGate.llmProvider` to `claude`, `openai`, or `gemini`, then
  run **`AI Quality Gate: Set BYOK API Key`** from the Command Palette to save your key in
  VS Code `SecretStorage`.

### 3. Gate pull requests with the GitHub Action

```yaml
name: AI Quality Gate
on: pull_request
permissions:
  contents: read
  security-events: write
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: friedcodeau/code-gate@v0.2.0
        with:
          fail-on: error
          upload-sarif: true
```

## CLI Usage

Run the CLI from a checkout after `npm install` and `npm run compile`. There is no
published npm package, so these commands use `node dist/cli.js` rather than `npx`.

```bash
# Audit git diffs (default: working-tree vs HEAD)
node dist/cli.js
node dist/cli.js --staged
node dist/cli.js --base origin/main
node dist/cli.js --all src/app.ts --format sarif

# Run diff-scoped Managed Pro reviews in CI / pre-commit
CODE_GATE_TOKEN=cg_live_... node dist/cli.js --staged --llm

# Vet npm packages directly for slopsquatting risk
node dist/cli.js check-pkg zod express

# Install hooks & config
node dist/cli.js init [--claude] [--cursor] [--pre-commit] [--config] [--all] [--force]

# Run agent hook handler (reads JSON payload from stdin)
node dist/cli.js hook <claude-post-edit|claude-pre-bash|claude-stop|cursor-pre-shell|cursor-after-edit>
```

Flags: `--all`, `--staged`, `--base <ref>`, `--config <path>`, `--no-secrets`,
`--no-slopsquat`, `--offline`, `--llm`, `--provider <managed|claude|openai|gemini>`,
`--model <name>`, `--format <pretty|json|sarif>`, `--fail-on <error|warning|info|never>`.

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
| `aiQualityGate.minChangedLinesForAutoLlm` | `3` | Min changed lines before automatic `onSave`/`onChange` calls fire in Managed Pro mode. |
| `aiQualityGate.apiKey` *(deprecated)* | `""` | Legacy plaintext setting; use `AI Quality Gate: Set BYOK API Key` instead. |

## Managed Cloud Backend (`cloud/`)

The deployable Cloudflare Worker + D1 + Stripe Billing + Gemini 4 Neon proxy lives in `cloud/`:

```bash
cd cloud
npm install
npm run cf-typegen           # regenerate worker-configuration.d.ts from wrangler.jsonc
npm run typecheck
npm test                     # Vitest + @cloudflare/vitest-plugin runtime & D1 tests

# Provision & deploy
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

**Privacy:** The Worker passes `store: false` to the Gemini Interactions API and logs/stores only user IDs, token counts, and micro-USD ledger amounts—never source code or findings.

## Development

```bash
npm install
npm run compile      # build dist/
npm run watch        # rebuild on change
npm test             # run unit & CLI integration tests
npm run build:npm    # build a local @friedcode/code-gate folder into dist-npm/ (not published)
npm run package      # build publishable .vsix
```

## Architecture

- [`client/src/extension.ts`](client/src/extension.ts) — LSP client, OAuth URI handler, `SecretStorage` credentials, commands, and billing UI.
- [`client/src/statusBar.ts`](client/src/statusBar.ts) — Status Bar control item displaying audit scope, review activity, and Pro/PAYG credit balance.
- [`server/src/server.ts`](server/src/server.ts) — LSP server: debounced auditing, `.codegate.json` watcher, `package.json` slopsquat checks, unopened workspace/git-diff requests, LLM caching, expanded Quick Fixes.
- [`server/src/workspaceAudit.ts`](server/src/workspaceAudit.ts) — git-diff and full-workspace scanner for unopened files.
- [`server/src/cli.ts`](server/src/cli.ts) — headless CLI (`audit`, `init`, `hook`, `check-pkg`) with `CODE_GATE_TOKEN` support.
- [`server/src/checks.ts`](server/src/checks.ts) — unified local analysis pipeline, secret/entropy/placeholder/repetition scanners.
- [`server/src/astChecks.ts`](server/src/astChecks.ts) — `@typescript-eslint/typescript-estree` structural security & AI-cheat rules.
- [`server/src/config.ts`](server/src/config.ts) — `.codegate.json` loader, glob ignore matcher, and reason-required inline suppressions.
- [`server/src/slopsquat.ts`](server/src/slopsquat.ts) — npm registry + weekly downloads slopsquatting detector and shell install parser.
- [`server/src/hooks.ts`](server/src/hooks.ts) — stdin JSON hook handlers for Claude Code and Cursor.
- [`server/src/init.ts`](server/src/init.ts) — non-destructive 1-command hook & config installer.
- [`server/src/diff.ts`](server/src/diff.ts) — positional Myers line-diff engine + diff/selection-scoped numbered prompt builders.
- [`server/src/quickFix.ts`](server/src/quickFix.ts) — quote-aware Secret Quick Fix, suppression, `package.json` / `.codegate.json`, AI-cheat, and agent prompt builders.
- [`server/src/packageInfo.ts`](server/src/packageInfo.ts) — monorepo dependency, `tsconfig` path alias, and `#` subpath import resolver.
- [`server/src/report.ts`](server/src/report.ts) — CLI arg parser, exit-code logic, and Pretty / JSON / SARIF 2.1.0 formatters.
- [`server/src/llm.ts`](server/src/llm.ts) — Managed Pro + BYOK Claude / OpenAI / Gemini 4 (`v1/interactions`) client.
- [`cloud/`](cloud) — Cloudflare Worker + D1 micro-USD ledger + Stripe Billing ($10/mo + metered PAYG) + `gemini-4-neon` (High) proxy.
- [`action.yml`](action.yml) — reusable composite GitHub Action with SARIF upload.

## Publishing

A `vX.Y.Z` tag that matches `package.json` `version` publishes the extension to the
**VS Code Marketplace** and **Open VSX**, then creates a GitHub Release with the VSIX.
It does not publish to npm. `@friedcode/code-gate` is not on npm, and `npx` will not
install it.

The extension root is `"private": true` and `prepublishOnly` exits with an error, so
`npm publish` in this repository is rejected (current npm only enforces `private` for
workspaces). That protects the taken name `ai-quality-gate`.

The job publishes nothing until every check below succeeds:

1. Create the Open VSX namespace `friedcode` at <https://open-vsx.org/user-settings/namespaces>.
   The namespace does not exist until someone creates it; the workflow only verifies it.
2. On the VS Code Marketplace, add a Trusted Publishing policy for publisher `friedcode`,
   repository `friedcodeau/code-gate`, and workflow `.github/workflows/release.yml`.
   The release job requests an OpenID Connect token (`permissions: id-token: write`) and
   runs `npx @vscode/vsce publish --packagePath *.vsix --oidc --skip-duplicate`.
   There is no `VSCE_PAT`. Azure DevOps personal access tokens are not used.
3. Add the GitHub Actions secret `OVSX_PAT` — an Open VSX token that can publish to
   namespace `friedcode`.
4. Push the tag. The job checks the tag, the test suite, that this job can request a
   Marketplace OIDC token, the Open VSX namespace, and `OVSX_PAT` before any upload.
   `NPM_TOKEN` is not required.

If a publish step fails after an earlier registry accepted the version, re-run the failed
workflow. Marketplace publish uses `--skip-duplicate`, and Open VSX skips a version that
is already listed, so the version does not have to be bumped to finish the release.

To publish the CLI to npm later, set the Actions variable `PUBLISH_NPM` to `true` and
add an `NPM_TOKEN` secret that can publish `@friedcode/code-gate`. The release workflow
then builds `dist-npm` and publishes that scoped package. Leave the variable unset to
keep npm out of the release.

## License

[MIT](LICENSE) © Fried Code
