# Contributing to AI Quality Gate

Thank you for your interest in contributing to **AI Quality Gate**! Whether you are fixing a false positive, adding a new AST rule, improving agent hooks, or refining documentation, your help is welcome.

## Development Setup

Requirements: **Node.js 20+** and **npm**.

```bash
git clone https://github.com/friedcodeau/code-gate.git
cd code-gate
npm install
```

### Common Commands

```bash
npm run compile                    # Bundle client, server, and CLI into dist/
npm run watch                      # Rebuild automatically on file changes
npx tsc --noEmit -p tsconfig.json  # Type-check without emitting
npm test                           # Run all unit and CLI integration tests
npm run build:npm                  # Build @friedcodeau/code-gate into dist-npm/
npm run package                    # Build a local .vsix extension package
```

To run the project's own self-audit (matching `.github/workflows/quality-gate.yml`):

```bash
mapfile -t FILES < <(git ls-files '*.ts' '*.js' | grep -v '\.test\.ts$')
node dist/cli.js --all --fail-on error "${FILES[@]}"
```

### Cloud Backend (`cloud/`)

If your change touches the Cloudflare Worker billing/proxy backend:

```bash
cd cloud
npm install
npm run typecheck
npm test
```

## Pull Request Guidelines

1. Fork the repository and create a topic branch from `main`.
2. Keep changes focused and well-scoped.
3. Add or update unit tests (e.g., in `server/src/*.test.ts`) for every bug fix or new rule.
4. Make sure type-checking, `npm test`, and the self-audit all pass with zero errors.
5. Never commit real credentials, tokens, or private configuration. If a test fixture needs a realistic-looking fake secret, keep it inside a `*.test.ts` file.
6. Do not run `npm publish` from the repository root (`package.json` is `"private": true` to protect the `ai-quality-gate` package name; the CLI is published from `dist-npm/` as `@friedcodeau/code-gate` via GitHub Actions).

## Reporting Bugs & Requesting Features

Please use the issue templates in [`.github/ISSUE_TEMPLATE/`](.github/ISSUE_TEMPLATE) so we have reproduction steps, rule IDs, and environment details. For security vulnerabilities, see [SECURITY.md](SECURITY.md).

## Code of Conduct

All contributors are expected to follow our [Code of Conduct](CODE_OF_CONDUCT.md).
