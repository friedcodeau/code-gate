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
- 🧠 **Optional BYOK LLM Semantic Layer** — sends parseable, line-numbered code directly to
  Claude, OpenAI, or Gemini (keys stored securely in VS Code `SecretStorage`).

Works on JavaScript / TypeScript, JSX / TSX, and `package.json`.

> **Status:** v0.1.0 — Agent Guardrail release (`init`, Claude Code / Cursor hooks,
> `.codegate.json`, AI-cheat rules, npm slopsquatting defense, and reusable GitHub Action).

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
npm run package          # produces ai-quality-gate-0.1.0.vsix
code --install-extension ai-quality-gate-0.1.0.vsix
```

To enable the optional LLM layer in your editor, set `aiQualityGate.llmProvider` to
`claude`, `openai`, or `gemini`, then run **`AI Quality Gate: Set API Key`** from the
Command Palette to save your key in VS Code `SecretStorage`.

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
      - uses: friedcodeau/code-gate@v0.1.0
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

# Vet npm packages directly for slopsquatting risk
node dist/cli.js check-pkg zod express

# Install hooks & config
node dist/cli.js init [--claude] [--cursor] [--pre-commit] [--config] [--all] [--force]

# Run agent hook handler (reads JSON payload from stdin)
node dist/cli.js hook <claude-post-edit|claude-pre-bash|claude-stop|cursor-pre-shell|cursor-after-edit>
```

Flags: `--all`, `--staged`, `--base <ref>`, `--config <path>`, `--no-secrets`,
`--no-slopsquat`, `--offline`, `--llm`, `--provider <claude|openai|gemini>`,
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
| `AI Quality Gate: Set API Key` | — | Stores your LLM API key securely in VS Code `SecretStorage`. |
| `AI Quality Gate: Clear API Key` | — | Removes the stored API key from `SecretStorage`. |
| `aiQualityGate.llmProvider` | `none` | `claude`, `openai`, `gemini`, or `none` (local checks only). |
| `aiQualityGate.llmModel` | `""` | Override default model (`claude-sonnet-4-6`, `gpt-4o-mini`, `gemini-2.0-flash`). |
| `aiQualityGate.cloudEndpoint` | `""` | Override provider API URL (proxies or compatible endpoints). |
| `aiQualityGate.auditMode` | `fullDocument` | `fullDocument`, `changedLines`, or `gitDiff`. |
| `aiQualityGate.debounceMs` | `400` | Debounce delay before auditing edits. |
| `aiQualityGate.llmTrigger` | `onSave` | Dispatch LLM calls `onSave` (default) or `onChange`. |
| `aiQualityGate.apiKey` *(deprecated)* | `""` | Legacy plaintext setting; use `AI Quality Gate: Set API Key` instead. |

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

- [`client/src/extension.ts`](client/src/extension.ts) — thin LSP client + `SecretStorage` API key commands.
- [`server/src/server.ts`](server/src/server.ts) — LSP server: debounced auditing, `package.json` slopsquat checks, `.codegate.json` integration, LLM caching, Quick Fixes.
- [`server/src/cli.ts`](server/src/cli.ts) — headless CLI (`audit`, `init`, `hook`, `check-pkg`).
- [`server/src/checks.ts`](server/src/checks.ts) — unified local analysis pipeline, secret/entropy/placeholder/repetition scanners.
- [`server/src/astChecks.ts`](server/src/astChecks.ts) — `@typescript-eslint/typescript-estree` structural security & AI-cheat rules.
- [`server/src/config.ts`](server/src/config.ts) — `.codegate.json` loader, glob ignore matcher, and reason-required inline suppressions.
- [`server/src/slopsquat.ts`](server/src/slopsquat.ts) — npm registry + weekly downloads slopsquatting detector and shell install parser.
- [`server/src/hooks.ts`](server/src/hooks.ts) — stdin JSON hook handlers for Claude Code and Cursor.
- [`server/src/init.ts`](server/src/init.ts) — non-destructive 1-command hook & config installer.
- [`server/src/diff.ts`](server/src/diff.ts) — positional Myers line-diff engine.
- [`server/src/quickFix.ts`](server/src/quickFix.ts) — quote-aware Secret Quick Fix edit builder.
- [`server/src/packageInfo.ts`](server/src/packageInfo.ts) — monorepo dependency, `tsconfig` path alias, and `#` subpath import resolver.
- [`server/src/report.ts`](server/src/report.ts) — CLI arg parser, exit-code logic, and Pretty / JSON / SARIF 2.1.0 formatters.
- [`server/src/llm.ts`](server/src/llm.ts) — BYOK Claude / OpenAI / Gemini client.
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
