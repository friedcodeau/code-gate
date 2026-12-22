# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.2.x | Yes |
| < 0.2 | No |

## Reporting a vulnerability

Please do **not** open a public GitHub issue for security reports.

Use GitHub's private vulnerability reporting on this repository if it is
enabled: [Security advisories](https://github.com/friedcodeau/code-gate/security/advisories/new).
If that form is unavailable, contact the repository owner through GitHub and
include:

- A description of the issue and its impact
- Steps to reproduce
- Affected versions or commit SHAs
- Any suggested fix

You should receive an acknowledgement within a few days. Please give us time to
investigate and ship a fix before any public disclosure.

## Scope

In scope:

- Secret scanning false negatives that would miss a committed credential
- Hook, CLI, or Action bypasses that skip a failing gate
- The Managed Pro Worker in `cloud/` (auth, billing, token handling, data retention)
- Supply-chain issues in published npm, Marketplace, or Open VSX artifacts

Out of scope:

- Findings that require a compromised maintainer machine
- Denial of service against public npm or GitHub APIs
- Reports that only restate already documented fail-open offline behavior

## Secrets in this repository

Do not commit API keys, Stripe secrets, webhook secrets, OAuth client secrets,
or Wrangler `.dev.vars` files. Cloud credentials are configured with
`wrangler secret put`. Test fixtures may contain clearly fake keys; those files
are excluded from the self-audit workflow.
