# Features

AI Quality Gate shares one analysis engine across the editor, CLI, agent hooks,
pre-commit, and GitHub Actions.

## Coding agent guardrails

`npx -y @friedcodeau/code-gate init --all` installs:

- `.claude/settings.json` — `PostToolUse` (`Edit|Write`), `PreToolUse` (`Bash` slopsquat block), and `Stop` hooks
- `.cursor/hooks.json` — `beforeShellExecution` (slopsquat deny) and `afterFileEdit` hooks
- `.git/hooks/pre-commit` — staged diff gate
- `.codegate.json` — starter repository policy

Hooks block unsafe edits and suspicious `npm install` commands before they run, then
feed concise fixes back to the agent.

## npm slopsquatting defense

The editor, CLI, hooks, and GitHub Action inspect newly added `package.json`
dependencies and shell `npm` / `pnpm` / `yarn` / `bun` install commands against the
npm registry and weekly downloads API. Checks flag nonexistent packages, brand-new
low-adoption packages, and suspicious `preinstall` / `install` / `postinstall`
scripts. Registry lookups fail open when offline and do not block editing.

## AST rules

Catches newly introduced:

- `@ts-ignore` / `@ts-nocheck` / bare `@ts-expect-error`
- `as any` casts and blanket `eslint-disable`
- skipped or focused tests (`.skip`, `.only`)
- `rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED = '0'`
- `cors({ origin: '*' })`, `dangerouslySetInnerHTML`, dynamic `.innerHTML`
- `eval()` / `new Function()`, interpolated or concatenated `exec` / `execSync`
- silent empty `catch` blocks and AI placeholder stubs

## Secret detection

Flags provider credentials wherever they appear, including classic and hyphenated
OpenAI `sk-` / `sk-proj-` keys, Anthropic `sk-ant-`, Stripe `sk_live_` / `sk_test_` /
`rk_live_`, GitHub, AWS, Slack, Google, and private keys. Also covers backtick
strings, `process.env` fallbacks, unquoted `.env` lines, JSON `"api_key"` values,
and high-entropy credential assignments. The editor offers a quote-aware
`process.env.*` Quick Fix.

## Imports

Flags undeclared imports while honoring monorepo workspaces, `tsconfig.json` /
`jsconfig.json` `paths` and `baseUrl`, `#` subpath imports, and Node builtins.

## Project policy

Configure `.codegate.json`:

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

Every inline suppression must include `: <reason>`:

```ts
// code-gate-ignore ai-cheat/as-any: third-party SDK returns untyped JSON payload
const payload = raw as any;
```

## Semantic review

- **Managed Pro ($10/mo + opt-in PAYG):** `gemini-4-neon` (`thinking_level: "high"`)
  via `https://api.codegate.friedcode.au`, diff-scoped prompts, $10/month included
  credits, optional spend cap, and zero code retention.
- **BYOK:** Claude, OpenAI, or Gemini 4 (`gemini-4-hydrogen`). Store the key with
  **AI Quality Gate: Set BYOK API Key** (`SecretStorage`).

## Editor commands and settings

| Setting / Command | Default | Description |
| --- | --- | --- |
| `AI Quality Gate: Open Controls Menu` | — | Status Bar Control Center QuickPick. |
| `AI Quality Gate: Deep Review Current File (AI)` | — | Semantic review of the active file. |
| `AI Quality Gate: Deep Review Selection (AI)` | — | Review the selection plus imports and context. |
| `AI Quality Gate: Audit Changed Files (Git Diff)` | — | Scan modified/untracked files, including unopened ones. |
| `AI Quality Gate: Audit Entire Workspace` | — | Local AST, secret, and slopsquat checks across the workspace. |
| `AI Quality Gate: Copy Fix Prompt for Coding Agent` | — | Copy structured findings for Claude Code / Cursor / Copilot. |
| `AI Quality Gate: Sign In / Subscribe to Managed Pro ($10/mo)` | — | Browser OAuth or manual token for Managed Pro. |
| `AI Quality Gate: Manage Pro Billing & Pay-As-You-Go Cap` | — | Stripe Checkout/Portal or PAYG spend cap. |
| `AI Quality Gate: Set BYOK API Key` | — | Store a BYOK LLM key in VS Code `SecretStorage`. |
| `AI Quality Gate: Clear BYOK API Key` | — | Remove the stored BYOK key. |
| `aiQualityGate.llmProvider` | `none` | `managed`, `claude`, `openai`, `gemini`, or `none`. |
| `aiQualityGate.llmModel` | `""` | Override the default model. |
| `aiQualityGate.cloudEndpoint` | `""` | Override the provider API URL. |
| `aiQualityGate.auditMode` | `fullDocument` | `fullDocument`, `changedLines`, or `gitDiff`. |
| `aiQualityGate.debounceMs` | `400` | Debounce delay before auditing edits. |
| `aiQualityGate.llmTrigger` | `onSave` | `onSave`, `onChange`, or `manual`. |
| `aiQualityGate.minChangedLinesForAutoLlm` | `3` | Minimum changed lines before automatic Managed Pro calls. |
| `aiQualityGate.apiKey` *(deprecated)* | `""` | Legacy plaintext setting; use SecretStorage instead. |

## CLI

```bash
npx -y @friedcodeau/code-gate
npx -y @friedcodeau/code-gate --staged
npx -y @friedcodeau/code-gate --base origin/main
npx -y @friedcodeau/code-gate --all src/app.ts --format sarif
CODE_GATE_TOKEN=cg_live_... npx -y @friedcodeau/code-gate --staged --llm
npx -y @friedcodeau/code-gate check-pkg zod express
npx -y @friedcodeau/code-gate init [--claude] [--cursor] [--pre-commit] [--config] [--all] [--force]
npx -y @friedcodeau/code-gate hook <claude-post-edit|claude-pre-bash|claude-stop|cursor-pre-shell|cursor-after-edit>
```

Flags: `--all`, `--staged`, `--base <ref>`, `--config <path>`, `--no-secrets`,
`--no-slopsquat`, `--offline`, `--llm`, `--provider <managed|claude|openai|gemini>`,
`--model <name>`, `--format <pretty|json|sarif>`, `--fail-on <error|warning|info|never>`.

## Quick Fixes

Quote-aware secret-to-`process.env.*` fixes, reason-required suppressions,
`as any` → `as unknown`, `.only` removal, `package.json` dependency removal,
`.codegate.json` `allowPackages` updates, and **Copy Fix Prompt for Coding Agent**.

## Architecture

- [`client/src/extension.ts`](../client/src/extension.ts) — LSP client, OAuth, SecretStorage, commands, billing UI
- [`client/src/statusBar.ts`](../client/src/statusBar.ts) — Status Bar control item
- [`server/src/server.ts`](../server/src/server.ts) — LSP server
- [`server/src/cli.ts`](../server/src/cli.ts) — headless CLI
- [`server/src/checks.ts`](../server/src/checks.ts) — secret, entropy, placeholder, and repetition scanners
- [`server/src/astChecks.ts`](../server/src/astChecks.ts) — structural security and AI-cheat rules
- [`server/src/slopsquat.ts`](../server/src/slopsquat.ts) — npm slopsquatting detector
- [`action.yml`](../action.yml) — reusable GitHub Action
