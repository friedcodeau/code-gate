# Publishing & Releases

A `vX.Y.Z` tag that matches `package.json` `version` publishes the extension to the **VS Code Marketplace** and **Open VSX**, optionally publishes `@friedcodeau/code-gate` to **npm** (when Actions variable `PUBLISH_NPM` is `true`), and creates a GitHub Release with the VSIX.

The extension root is `"private": true` and `prepublishOnly` exits with an error, so `npm publish` in this repository is rejected (current npm only enforces `private` for workspaces). That protects the taken name `ai-quality-gate`.

## Release Prerequisites

The release workflow ([`.github/workflows/release.yml`](../.github/workflows/release.yml)) publishes nothing until every check below succeeds:

1. Create the Open VSX namespace `friedcode` at <https://open-vsx.org/user-settings/namespaces>.
2. On the VS Code Marketplace, add a Trusted Publishing policy for publisher `friedcode`, repository `friedcodeau/code-gate`, and workflow `.github/workflows/release.yml`. Publishing uses OpenID Connect (`permissions: id-token: write`).
3. Add the GitHub Actions secret `OVSX_PAT` (publish rights for namespace `friedcode`).
4. To publish the CLI (`@friedcodeau/code-gate`) to npm on release:
   - Set the GitHub Actions repository variable `PUBLISH_NPM` to `true`.
   - Add the GitHub Actions repository secret `NPM_TOKEN` (a granular npm Access Token with Read and Write permission for `@friedcodeau` packages, bypassing 2FA for automation).
5. Push the tag `vX.Y.Z`.

## Recovering from Partial Publish Failures

If a publish step fails after an earlier registry accepted the version, re-run the failed workflow. Marketplace, Open VSX, and npm steps all skip versions that are already published, so the version does not have to be bumped to finish the release.
