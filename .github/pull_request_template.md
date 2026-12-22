## Summary

<!-- What does this PR change, and why? -->

## Test plan

- [ ] `npm test`
- [ ] `npx tsc --noEmit -p tsconfig.json`
- [ ] Self-audit: `node dist/cli.js --all --fail-on error` on tracked `.ts`/`.js` files (excluding `*.test.ts`)
- [ ] Cloud tests (`cd cloud && npm test`) if `cloud/` changed

## Checklist

- [ ] Tests cover new rules or bug fixes, including false-positive cases
- [ ] No real secrets, tokens, or `.dev.vars` files
- [ ] README / docs updated if user-facing behavior changed
- [ ] Did not rename the repo, README title, npm package, or Marketplace id
