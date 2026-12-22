# AI Quality Gate

[![CI](https://github.com/friedcodeau/code-gate/actions/workflows/ci.yml/badge.svg)](https://github.com/friedcodeau/code-gate/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@friedcodeau/code-gate)](https://www.npmjs.com/package/@friedcodeau/code-gate)
[![VS Marketplace installs](https://img.shields.io/visual-studio-marketplace/i/friedcode.ai-quality-gate)](https://marketplace.visualstudio.com/items?itemName=friedcode.ai-quality-gate)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> Deterministic guardrail for coding agents (Claude Code, Cursor, Windsurf), pre-commit,
> and CI — stops hardcoded secrets, AI shortcuts, unsafe patterns, hallucinated imports,
> and slopsquatted npm packages **before code ever reaches a PR.**

AI coding agents ship hundreds of lines in seconds and can quietly introduce leaked
credentials, `@ts-ignore` / `as any` shortcuts, weakened security defaults, or packages
that do not exist on npm. **AI Quality Gate** runs one shared AST + supply-chain engine
across agent hooks, the editor, git pre-commit, and GitHub Actions.

![AI Quality Gate catching a leaked key and a nonexistent npm package](images/demo.gif)

Works on JavaScript / TypeScript, JSX / TSX, and `package.json`. Current release: **v0.2.1**.

## Quick start

### 1. Install agent and git guardrails

```bash
npx -y @friedcodeau/code-gate init --all
```

This non-destructively configures Claude Code hooks, Cursor hooks, a git pre-commit
gate, and a starter `.codegate.json` policy.

### 2. Install the editor extension

Install `friedcode.ai-quality-gate` from the
[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=friedcode.ai-quality-gate)
or [Open VSX](https://open-vsx.org/extension/friedcode/ai-quality-gate)
(for Cursor, Windsurf, and VS Code forks).

### 3. Gate pull requests

```yaml
- uses: friedcodeau/code-gate@v0.2.1
  with:
    fail-on: error
    upload-sarif: true
```

### CLI

```bash
npx -y @friedcodeau/code-gate                 # working tree vs HEAD
npx -y @friedcodeau/code-gate --staged        # pre-commit
npx -y @friedcodeau/code-gate check-pkg zod   # slopsquat lookup
```

## What it checks

| Check | Examples |
| --- | --- |
| Secrets | Provider keys (`sk-`, `sk-ant-`, Stripe, GitHub, AWS, Slack, Google, PEM) and high-entropy credential assignments |
| AI shortcuts | `@ts-ignore`, `as any`, blanket `eslint-disable`, `.skip` / `.only` tests |
| Unsafe patterns | `eval`, interpolated `exec`, TLS verify off, wildcard CORS, `innerHTML`, empty `catch` |
| Imports | Undeclared packages, honoring workspaces, `tsconfig` paths, and Node builtins |
| Slopsquatting | Missing, brand-new, low-download, or install-script npm packages |

Inline suppressions require a reason: `// code-gate-ignore <rule>: <why>`.

## Supported tools

- **Agents:** Claude Code (`PostToolUse`, `PreToolUse`, `Stop`) and Cursor (`beforeShellExecution`, `afterFileEdit`)
- **Editors:** VS Code, Cursor, Windsurf, and other Open VSX hosts
- **Git:** pre-commit hook installed by `init`
- **CI:** reusable GitHub Action with SARIF upload
- **CLI:** `@friedcodeau/code-gate` on npm (`audit`, `init`, `hook`, `check-pkg`)

Optional semantic review: Managed Pro or BYOK Claude / OpenAI / Gemini. Local checks need no API key.

## Docs

- [Features and editor commands](docs/features.md)
- [Cloud backend (`cloud/`)](docs/cloud.md)
- [Publishing](docs/publishing.md)
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)
- [Security](SECURITY.md)
- [Coding agents](AGENTS.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).
Bug reports and feature requests go through [GitHub Issues](https://github.com/friedcodeau/code-gate/issues).

## License

[MIT](LICENSE) © Fried Code
