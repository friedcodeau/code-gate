# Contributing

Thanks for helping improve AI Quality Gate. Please read the
[Code of Conduct](CODE_OF_CONDUCT.md) before opening an issue or pull request.

## Development setup

Requirements: Node.js 20+ and npm.

```bash
git clone https://github.com/friedcodeau/code-gate.git
cd code-gate
npm ci
npm run compile
npm test
```

Useful scripts:

| Command | Purpose |
| --- | --- |
| `npm run compile` | Bundle the extension, language server, and CLI into `dist/` |
| `npm run watch` | Rebuild on change |
| `npm test` | Unit and CLI integration tests |
| `npx tsc --noEmit -p tsconfig.json` | Type-check |
| `npm run build:npm` | Build the `@friedcodeau/code-gate` npm package into `dist-npm/` |
| `npm run package` | Build a `.vsix` |

Cloud backend (optional):

```bash
cd cloud
npm install
npm run typecheck
npm test
```

## Self-audit

This repository dogfoods its own CLI. After compiling:

```bash
mapfile -t FILES < <(git ls-files '*.ts' '*.js' | grep -v '\.test\.ts$')
node dist/cli.js --all --fail-on error "${FILES[@]}"
```

The **AI Quality Gate** GitHub workflow runs the same check on every pull request.
Test files are excluded because they contain fake secret fixtures.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Keep changes focused. Do not rename the repository, README title, or Marketplace
   extension id unless a maintainer asks for that separately.
3. Add or update tests for behavior changes.
4. Run `npm test` and the self-audit command above.
5. Open a pull request using the template. Describe the problem, the change, and
   how you verified it.

CI must pass: type-check, build, unit tests, and the self-audit gate.

## Reporting bugs and ideas

Use [GitHub Issues](https://github.com/friedcodeau/code-gate/issues). Include the
tool surface (CLI, editor, hook, Action), a small reproduction, and expected vs
actual findings. Do not paste live credentials.

Security reports belong in [SECURITY.md](SECURITY.md), not a public issue.

## Coding agents

If you are contributing through Claude Code, Cursor, or another agent, follow
[AGENTS.md](AGENTS.md).
