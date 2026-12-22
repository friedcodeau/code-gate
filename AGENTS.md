# AGENTS.md

Instructions for coding agents working in [friedcodeau/code-gate](https://github.com/friedcodeau/code-gate).

## What this repo is

AI Quality Gate is a deterministic guardrail for AI-generated JavaScript and
TypeScript. The same engine runs in the VS Code extension, CLI, Claude Code /
Cursor hooks, git pre-commit, and the GitHub Action.

Do **not** rename the repository, README title (`AI Quality Gate`), npm package
(`@friedcodeau/code-gate`), or Marketplace id (`friedcode.ai-quality-gate`)
unless a maintainer explicitly asks.

## Build and test

```bash
npm ci
npx tsc --noEmit -p tsconfig.json
npm run compile
npm test
```

Cloud Worker (separate package):

```bash
cd cloud
npm install
npm run typecheck
npm test
```

Self-audit (must pass before a PR is done):

```bash
npm run compile
mapfile -t FILES < <(git ls-files '*.ts' '*.js' | grep -v '\.test\.ts$')
node dist/cli.js --all --fail-on error "${FILES[@]}"
```

GitHub Actions run CI (`ci.yml`) and the self-audit (`quality-gate.yml`) on
every pull request.

## Where to edit

| Area | Path |
| --- | --- |
| Secret / entropy / repetition checks | `server/src/checks.ts` |
| AST security and AI-cheat rules | `server/src/astChecks.ts` |
| CLI | `server/src/cli.ts`, `server/src/report.ts` |
| Hooks and `init` | `server/src/hooks.ts`, `server/src/init.ts` |
| Slopsquat detection | `server/src/slopsquat.ts` |
| Editor client | `client/src/extension.ts` |
| Language server | `server/src/server.ts` |
| Managed Pro backend | `cloud/` |
| Tests | `server/src/*.test.ts`, `cloud/test/` |

Keep the editor, CLI, and hooks on the shared `collectLocalFindings` /
`auditLocal` path so results do not drift.

## Contribution rules

- Match existing TypeScript style. Prefer small, reviewable diffs.
- Add or update unit tests for rule changes, including false-positive cases.
- Never commit real secrets. Fake keys belong only in `*.test.ts` fixtures.
- Do not weaken `--fail-on error` in the self-audit workflow to hide findings.
- If a detector flags a non-secret identifier, fix the rule when the pattern is
  systematic; use `code-gate-ignore <rule>: <reason>` only for a justified one-off.
- Do not publish packages, tags, or Marketplace builds from an agent session
  unless a maintainer requested a release.
- Open one pull request per task. Fill in `.github/pull_request_template.md`.

## Docs

User-facing overview: [README.md](README.md). Longer material lives in `docs/`.
Human contributor process: [CONTRIBUTING.md](CONTRIBUTING.md).
