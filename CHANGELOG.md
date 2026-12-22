# Changelog

All notable changes to AI Quality Gate are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- High-entropy secret scanning no longer treats SecretStorage key names and LSP
  method identifiers (`aiQualityGate.managedToken`, `aiQualityGate/setManagedToken`)
  as hardcoded credentials. The self-audit workflow on `main` failed on those two
  false positives.

## [0.2.1] - 2026-12-21

### Changed

- Published the CLI to npm as [`@friedcodeau/code-gate`](https://www.npmjs.com/package/@friedcodeau/code-gate).
  `npx -y @friedcodeau/code-gate` is now the documented install path for hooks, pre-commit, and CI.
- Switched the npm package scope from `@friedcode/code-gate` to `@friedcodeau/code-gate`
  in `init`, the GitHub Action comments, tests, and release workflow.
- README, VSIX filename, GitHub Action pin, and SARIF `TOOL_VERSION` now report 0.2.1.

### Notes

- Marketplace and Open VSX still publish the extension as `friedcode.ai-quality-gate`.
- The repository root remains `"private": true`; `npm publish` of `ai-quality-gate` is refused.

## [0.2.0] - 2026-12-21

Agent Guardrail and Managed Pro release.

### Added

- Managed Pro ($10/month plus opt-in pay-as-you-go) with GitHub OAuth, Stripe
  Checkout/Portal, a micro-USD credit ledger, and a Cloudflare Worker + D1 backend
  in `cloud/`.
- Diff-scoped Gemini 4 Neon (`gemini-4-neon`, `thinking_level: "high"`) semantic
  reviews through `https://api.codegate.friedcode.au`, with `CODE_GATE_TOKEN` for
  CLI and CI.
- BYOK providers remain available: Claude, OpenAI, and Gemini 4 (`gemini-4-hydrogen`).
- Status Bar control center showing audit scope, review activity, and Pro/PAYG balance.
- Workspace and unopened git-diff audits that surface findings in the Problems panel.
- Expanded Quick Fixes: quote-aware secret-to-`process.env.*`, reason-required
  suppressions, `as any` / `.only` repairs, `package.json` dependency removal,
  `.codegate.json` `allowPackages` updates, and **Copy Fix Prompt for Coding Agent**.
- Diff and selection prompt builders so LLM reviews send changed lines instead of
  whole files.

### Changed

- Editor settings gained Managed Pro provider, cloud endpoint override, LLM trigger,
  and minimum changed-line threshold for automatic reviews.
- `.vscodeignore` excludes the new `cloud/` tree from the VSIX.

### Security

- The Worker stores user IDs, token counts, and ledger amounts only. Review prompts
  are sent with `store: false`; source code and findings are not retained.

## [0.1.0] - 2026-12-16

### Added

- AST checks, SecretStorage for BYOK keys, Claude Code / Cursor / pre-commit hooks,
  npm slopsquatting defense, `.codegate.json`, and CLI distribution packaging.
- Secret-detection, editor slopsquat, and release-safety fixes from
  [#1](https://github.com/friedcodeau/code-gate/pull/1).
- Marketplace publishing limited to version tags
  ([#2](https://github.com/friedcodeau/code-gate/pull/2)).

## [0.0.2] - 2026-07-04

### Added

- Cached and scoped LLM calls.
- Import, eval, empty-catch, and high-entropy secret checks.

### Fixed

- Gemini API key leak in request URLs.

[Unreleased]: https://github.com/friedcodeau/code-gate/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/friedcodeau/code-gate/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/friedcodeau/code-gate/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/friedcodeau/code-gate/releases/tag/v0.1.0
