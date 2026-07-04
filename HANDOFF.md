# Session handoff — AI Quality Gate

> Working note for picking up in a fresh session. Not meant for the public repo —
> delete it or add it to `.gitignore` if you don't want it committed.

## What this is

**AI Quality Gate** — a VS Code extension + CLI that audits AI-generated ("vibe
coding") code for hardcoded secrets, hallucination loops, and (via an LLM) deeper
semantic issues. The editor and the CLI share one analysis engine so results never
drift. Works on JS/TS/JSX/TSX.

## Status: v0.0.2 ready to publish (v0.0.1 shipped)

- **Published** to the VS Code Marketplace as `friedcode.ai-quality-gate`
  (publisher portal: marketplace.visualstudio.com/manage/publishers/friedcode).
- **Git repo:** https://github.com/friedcodeau/code-gate — branch `main`,
  latest published commit `5e9d05b`. Commit identity is `Fried Code <hello@friedcode.au>`.
- v0.0.2 (uncommitted as of this note) fixes: Gemini key sent via header not URL;
  LLM calls now content-hash cached + generation-guarded (no stale/out-of-order
  diagnostics) and, by default, only dispatched on save (`llmTrigger` setting,
  default `onSave`) instead of every debounce — cuts LLM spend substantially;
  LLM findings are now diff-scoped in `changedLines`/`gitDiff` modes like local
  findings; `onDidSave` now triggers revalidation immediately; CLI audits files
  with bounded concurrency (5) instead of serially. New local checks: hallucinated
  imports (`server/src/packageInfo.ts` resolves declared deps from the nearest
  package.json, recognizes `vscode` as ambient when `engines.vscode` is set),
  high-entropy generic secret detection, `eval()`, command-injection-shaped
  `exec`/`execSync`, empty catch blocks, AI placeholder-stub markers. Also fixed
  `.vscodeignore` to stop bundling `HANDOFF.md` / `.claude/` into the public `.vsix`.
- 73 unit tests pass (was 48); `tsc --noEmit` clean; self-audit (`--all` on
  the repo's own source, `--fail-on error`) is clean.
- Not yet re-verified live in the VS Code Extension Host for this version —
  do that (F5) before publishing, especially the new `onSave`-only LLM trigger
  and the code actions for the new finding codes (only `secret`/`repetition`
  have quick fixes; `unsafe`/`placeholder`/`import` don't yet, and that's fine —
  no user report expected quick fixes for those).

## Project layout

- `client/src/extension.ts` — thin LSP client (boots the server).
- `server/src/server.ts` — LSP server: debounced auditing, LLM dispatch, quick fixes.
- `server/src/cli.ts` — headless CI / pre-commit gate (git diff + exit codes).
- `server/src/checks.ts` — pure analysis helpers: `collectLocalFindings`,
  `scanSecrets`, `scanEntropySecrets`, `scanEval`, `scanCommandInjection`,
  `scanEmptyCatch`, `scanPlaceholders`, `findUnknownImports`, `scanRepetition`,
  `computeChangedLines`, `parseLlmFindings`, `uriToPath`.
- `server/src/packageInfo.ts` — resolves declared package.json dependencies
  (walking up from a file path, mtime-cached) for the hallucinated-import check.
- `server/src/report.ts` — pure CLI arg parsing + output formatting (pretty/json/sarif).
- `server/src/llm.ts` — Claude / OpenAI / Gemini integration (bring-your-own-key).
- `server/src/checks.test.ts` — unit tests (run via `npm test`).
- `samples/` — `flawed-example.ts` (LLM test fixture), `pre-commit` hook.
- `images/` — `icon.svg` + `icon.png` (Marketplace icon).
- `.github/workflows/` — `ci.yml` (typecheck/build/test) + `quality-gate.yml` (self-audit).
- `cloud-backend-mock/` — legacy Express mock, pre-LLM (no longer used by the extension).

## Settings (contributed by the extension)

`aiQualityGate.llmProvider` (none/claude/openai/gemini), `.apiKey`, `.llmModel`,
`.cloudEndpoint` (URL override), `.auditMode` (fullDocument/changedLines/gitDiff),
`.debounceMs`, `.llmTrigger` (onSave/onChange, default onSave — new in v0.0.2).

## Commands

```bash
npm install
npm run compile        # build dist/ (dev)
npm run watch          # rebuild on change
npm test               # 73 unit tests
npm run package        # build ai-quality-gate-<ver>.vsix (NODE_ENV=production minified)
npm run audit -- ...   # run the CLI gate (node dist/cli.js)
```
Press **F5** in VS Code to launch the Extension Host.

## Next up — 0.0.3 backlog (not started)

1. **Move the API key to `SecretStorage`** — it's currently in plaintext
   `settings.json`. This is the top recommended improvement before a wide launch.
   (The Gemini URL-query-param leak was fixed in v0.0.2; this SecretStorage move
   is the remaining piece — needs a client-side change since SecretStorage only
   exists in the extension host, not the LSP server.)
2. **Auto-publish-on-tag workflow** — run `vsce publish` on a version tag; needs a
   `VSCE_PAT` repo secret.
3. **README status badge** once CI is green.
4. **Publish the CLI to npm** so `npx ai-quality-gate` works for everyone (it's only
   on the VS Code Marketplace, not npm — so the README's `npx` examples don't work yet).
5. Bump `version` in `package.json` before re-publishing (0.0.2 is done, next is 0.0.3).
6. Team/monetization direction discussed but not started: route LLM calls through
   a managed backend (proxy via the existing `cloudEndpoint` setting) instead of
   BYOK, add a findings-telemetry event (metadata only, never source code) behind
   an opt-in endpoint setting, and build a manager dashboard as a separate web app
   (not inside VS Code) — see conversation history for the fuller writeup.

## Conventions / gotchas

- **Commits: do NOT add a `Co-Authored-By: Claude` trailer.** User preference —
  history was already rewritten once to remove it.
- `server/src/checks.test.ts` contains **fake secret fixtures** for the scanner —
  the dogfood workflow excludes it (and `cloud-backend-mock`) so the gate doesn't
  flag its own test data.
- `sharp` was installed with `npm install --no-save` (for icon rasterization). It's
  intentionally NOT in `package.json`; keep it out of `package-lock.json` so `npm ci` stays valid.
- **Git auth:** the machine's default git/SSH identity is `ithadu` (a different
  account). Pushing to `friedcodeau` needs that account's PAT **with `workflow`
  scope** (cached in keychain). Commit identity is set locally to `Fried Code`.
- **Publishing:** web-upload the `.vsix` via the publisher portal, or `vsce publish`
  with a PAT. The `.vsix` is gitignored.
- **Shell quirk:** the harness primary working dir is `/Users/thayyib/www/Fried-Code`
  and the shell resets there between commands — `cd /Users/thayyib/www/Code-Gate`
  (or use absolute paths) for anything here.
- The repetition check compares lines **verbatim** (indentation-sensitive) and skips
  trivial bracket/punctuation lines — don't "simplify" it back to trimming, or nested
  braces will false-positive (this bug was found by dogfooding and fixed).
- `scanEval`/`scanEmptyCatch`/`scanCommandInjection`/`scanImportSpecifiers` in
  `checks.ts` run against `stripComments(text)`, not raw text — otherwise a doc
  comment that mentions `eval(...)` or `catch { }` as prose (like their own JSDoc)
  false-positives on itself. Found by dogfooding this exact codebase for v0.0.2;
  don't drop the strip step. `scanSecrets`/`scanEntropySecrets`/`scanPlaceholders`
  intentionally still scan raw text (secrets in comments still count; placeholder
  markers like `// your logic here` *are* comments).
- `findUnknownImports` needs `engines.vscode` in `package.json` to allow the
  `vscode` virtual module as a "known package" — any VS Code extension using this
  gate needs that field for the check not to self-flag its own `vscode` import.
