# AI Quality Gate

[![CI](https://github.com/friedcodeau/code-gate/actions/workflows/ci.yml/badge.svg)](https://github.com/friedcodeau/code-gate/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@friedcodeau/code-gate.svg)](https://www.npmjs.com/package/@friedcodeau/code-gate)
[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/friedcode/ai-quality-gate.svg)](https://open-vsx.org/extension/friedcode/ai-quality-gate)
[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code%20Marketplace-friedcode.ai--quality--gate-007ACC)](https://marketplace.visualstudio.com/items?itemName=friedcode.ai-quality-gate)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> Deterministic guardrail for coding agents (Claude Code, Cursor), pre-commit, and CI — stops hardcoded secrets, AI shortcuts, unsafe patterns, hallucinated imports, and slopsquatted npm packages **before code ever reaches a PR.**

![AI Quality Gate CLI demo](images/demo.gif)

AI coding agents ship hundreds of lines in seconds — and quietly slip in leaked secrets, `@ts-ignore` / `as any` / `.skip` shortcuts, weakened security defaults, or hallucinated packages that attackers register (**slopsquatting**). **AI Quality Gate** runs one shared AST + supply-chain engine across **agent hooks, your editor, git pre-commit, and GitHub Actions**, so coding agents self-correct immediately instead of dumping noisy PRs on human reviewers.

Works on JavaScript / TypeScript, JSX / TSX, and `package.json`.

## Quick Start

### 1. Install agent & git guardrails (1 command)

```bash
npx -y @friedcodeau/code-gate init --all
```

Non-destructively configures `.claude/settings.json` (Claude Code hooks), `.cursor/hooks.json` (Cursor hooks), `.git/hooks/pre-commit`, and a starter `.codegate.json`.

### 2. Run the CLI

```bash
npx -y @friedcodeau/code-gate --staged                    # audit staged diff
npx -y @friedcodeau/code-gate --base origin/main          # audit branch diff
npx -y @friedcodeau/code-gate check-pkg zod express       # check npm packages for slopsquatting
```

### 3. Install the editor extension

Install `friedcode.ai-quality-gate` from the **[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=friedcode.ai-quality-gate)** or **[Open VSX](https://open-vsx.org/extension/friedcode/ai-quality-gate)** (for Cursor, Windsurf, and VS Code forks).

Optional semantic AI reviews work out of the box with **Managed Pro** ($10/mo + opt-in PAYG, zero code retention, powered by `gemini-4-neon`) or **BYOK (Free)** for Claude, OpenAI, or Gemini via `AI Quality Gate: Set BYOK API Key`.

### 4. Gate pull requests with GitHub Actions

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
      - uses: friedcodeau/code-gate@v0.2.2
        with:
          fail-on: error
          upload-sarif: true
```

## What It Checks

| Category | Examples caught |
| --- | --- |
| **Hardcoded Secrets** | OpenAI (`sk-`, `sk-proj-`), Anthropic (`sk-ant-`), Stripe (`sk_live_`/`rk_live_`), GitHub, AWS, Slack, Google keys, private key blocks, high-entropy credential assignments |
| **npm Slopsquatting** | Nonexistent (404) packages, brand-new low-download packages, and suspicious `preinstall`/`install`/`postinstall` scripts in `package.json` or shell install commands |
| **AI Shortcuts ("Cheats")** | `@ts-ignore`, `@ts-nocheck`, bare `@ts-expect-error`, `as any`, blanket `eslint-disable`, `.skip` / `.only` tests, placeholder stubs |
| **Weak Security & Bugs** | `rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED = '0'`, `cors({ origin: '*' })`, `eval()` / `new Function()`, dynamic `.innerHTML` / `dangerouslySetInnerHTML`, interpolated `exec`/`execSync`, empty `catch` |
| **Hallucinated Imports** | Undeclared packages while honoring monorepo workspaces, `tsconfig` path aliases, `#` subpath imports, and Node builtins |
| **Policy & Suppressions** | `.codegate.json` (`recommended` / `strict`), reason-required inline ignores (`// code-gate-ignore <rule>: <reason>`) |

## Supported Tools

- **Coding Agents:** Claude Code (`PostToolUse`, `PreToolUse`, `Stop`), Cursor (`beforeShellExecution`, `afterFileEdit`)
- **Editors:** VS Code, Cursor, Windsurf, and Open VSX-compatible editors (`friedcode.ai-quality-gate`)
- **CLI & Git:** `@friedcodeau/code-gate` on npm, git `pre-commit` hook, Pretty / JSON / SARIF 2.1.0 output
- **CI / CD:** Reusable GitHub Action (`friedcodeau/code-gate@v0.2.2`) with GitHub Code Scanning SARIF upload

## Documentation

- [Features, CLI Reference, `.codegate.json` & Architecture](docs/features.md)
- [Managed Cloud Backend (`cloud/`) Deployment & Privacy](docs/cloud.md)
- [Publishing & Release Guide](docs/publishing.md)
- [Changelog](CHANGELOG.md)
- [Coding Agent Guide (`AGENTS.md`)](AGENTS.md)

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md), our [Code of Conduct](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md) before opening a pull request.

## License

[MIT](LICENSE) © Fried Code
