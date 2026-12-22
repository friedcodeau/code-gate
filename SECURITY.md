# Security Policy

## Supported Versions

Security fixes are released on the latest `0.2.x` minor version of **AI Quality Gate** (both the VS Code / Open VSX extension `friedcode.ai-quality-gate` and the `@friedcodeau/code-gate` CLI).

| Version | Supported |
| --- | --- |
| `0.2.x` | Yes |
| `< 0.2.0` | No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately using [GitHub Security Advisories](https://github.com/friedcodeau/code-gate/security/advisories/new) on `friedcodeau/code-gate`.

Please include:
- A clear description of the vulnerability and affected component (CLI, LSP/extension, GitHub Action, or `cloud/` Worker)
- Steps to reproduce or a minimal proof of concept
- Any suggested mitigation or fix

We aim to acknowledge reports within **48 hours** and coordinate a fix and disclosure timeline with you.

## Scope & Privacy Notes

- Local AST, secret, import, and slopsquatting checks run entirely on your machine (slopsquatting queries public npm registry metadata and fails open offline).
- BYOK API keys and Managed Pro tokens are stored in VS Code `SecretStorage`, never in workspace files.
- The Managed Pro backend (`cloud/`) passes `store: false` to Gemini and retains zero source code or findings.
