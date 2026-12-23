# Changelog

All notable changes to **AI Quality Gate** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.2] - 2026-12-23

### Fixed
- Fixed `secret/entropy` false positives on dotted/slashed/colon-delimited alphabetic identifier keys (such as VS Code `SecretStorage` keys and LSP method names like `aiQualityGate.managedToken` and `aiQualityGate/setManagedToken`).
- Fixed `samples/pre-commit` to invoke `npx -y @friedcodeau/code-gate` instead of the nonexistent `@friedcode/code-gate` scope.
- Replaced the retired shields.io `visual-studio-marketplace` README badge with live Open VSX Downloads and VS Code Marketplace badges.
- Rewrote relative README links and `images/demo.gif` to absolute GitHub URLs in the published npm CLI package (`scripts/build-npm-pkg.js`).
- Removed inaccurate Windsurf hook claims from `README.md` (Windsurf remains listed under Open VSX editors).

### Added
- Added `cloud-test` job to `.github/workflows/ci.yml` to type-check and test the `cloud/` Cloudflare Worker backend on every push and pull request.
- Terminal demo GIF (`images/demo.gif`) and GitHub social preview (`.github/social-preview.png`).
- Community and contributor docs: `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `AGENTS.md`, `CHANGELOG.md`, issue templates, and PR template.
- Split extended documentation into `docs/features.md`, `docs/cloud.md`, and `docs/publishing.md`.

## [0.2.1] - 2026-12-21

### Changed
- Switched the npm CLI package scope to `@friedcodeau/code-gate` and published `@friedcodeau/code-gate@0.2.1` to npm.
- Updated `init` hook templates, `action.yml`, `scripts/build-npm-pkg.js`, `.github/workflows/release.yml`, and `README.md` to reference `@friedcodeau/code-gate`.

## [0.2.0] - 2026-12-21

### Added
- **Managed Pro ($10/mo + Opt-In PAYG)** powered by `gemini-4-neon` (`thinking_level: "high"`), with diff-scoped prompts (70–90% token reduction) and zero code retention.
- **Managed Cloud Backend (`cloud/`)**: Cloudflare Worker + D1 micro-USD ledger + Stripe Billing ($10/mo subscription + metered PAYG spend cap) + GitHub OAuth + Gemini 4 Neon proxy with Vitest test suite.
- **Unopened Git-Diff & Workspace Auditing** (`server/src/workspaceAudit.ts`): audit all modified/untracked files or the entire workspace directly into the VS Code Problems panel.
- **Status Bar Control Center** (`client/src/statusBar.ts`): live audit scope, review status, and Pro/PAYG credit balance with QuickPick actions.
- **Expanded Quick Fixes** (`server/src/quickFix.ts`): reason-required `code-gate-ignore` / `code-gate-ignore-file` insertions, `as any` -> `as unknown`, `.only` removal, `package.json` dependency removal, `.codegate.json` `allowPackages` updates, and **Copy Fix Prompt for Coding Agent**.
- **CLI `CODE_GATE_TOKEN` support** for running diff-scoped Managed Pro reviews in CI and pre-commit hooks.

## [0.1.0] - 2026-12-16

### Added
- `@typescript-eslint/typescript-estree` AST security and AI-shortcut ("cheat") rules (`@ts-ignore`, `@ts-nocheck`, `as any`, blanket `eslint-disable`, `.skip`/`.only`, weak TLS/CORS, `eval`, command injection, empty `catch`, placeholder stubs).
- Real-time npm slopsquatting defense (`package.json` + shell install command checks against npm registry and weekly downloads).
- One-command `init` and native hook handlers for Claude Code, Cursor, and git `pre-commit`.
- `.codegate.json` policy engine and reason-required inline suppressions.
- VS Code `SecretStorage` credential management, quote-aware secret-to-`process.env.*` Quick Fix, reusable GitHub Action with SARIF upload, and automated Marketplace / Open VSX releases.
