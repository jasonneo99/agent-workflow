# Release Guide

This guide separates contributor checks from maintainer-only publishing. Releases are explicit, signed, and published through GitHub Actions Trusted Publishing.

## Contributor Checks

Contributors can verify a checkout without release credentials:

```bash
npm run check
```

For release-specific readiness checks:

```bash
npm run release:check -- --allow-current-version
```

For faster local iteration:

```bash
npm run release:check -- --allow-current-version --skip-tests
```

This command is read-only. It checks repository state, bundle metadata, package contents, Trusted Publisher workflow setup, npm published-version readiness, local npm auth status, and the normal validation commands.

Maintainers can also enforce a project-local evaluation gate before promotion:

```bash
npm run release:check -- \
  --allow-current-version \
  --gate-run <candidate-run-id> \
  --gate-project .
```

Add `--baseline-run <baseline-run-id>` to enforce regression budgets against a
pinned prior run. A failing gate fails the release check.

## Maintainer Release Prep

Maintainers prepare a release locally because the bundle signature requires a private signing key. Do not commit private keys, npm tokens, generated `.env` files, or machine-specific release paths.

```bash
AGENTFLOW_RELEASE_SIGNING_KEY=/secure/release-private.pem \
AGENTFLOW_RELEASE_SIGNER=release@example.com \
  npm run release:prepare
```

`release:prepare` defaults to a patch bump. It updates package metadata, refreshes the bundle manifest, signs the bundle, and runs validation.

Release preparation always creates a signed payload from npm's actual package
inventory and packs its exact archive with lifecycle scripts disabled. Use
`--stage-dir /tmp/agentflow-reviewed-stage` to choose the output location;
otherwise a unique temporary location is reported. The directory must not already
exist and must be outside the checkout. Staging runs after the existing checks,
with npm lifecycle scripts disabled for inventory collection. It copies only
selected regular files, adds the matching dependency record, and signs an
explicit payload manifest. Signing keys and symlinked files are refused as
payload inputs.

The same operation is available as `agentflow bundle-stage --out <directory>
--private-key <file> --signer <id>`. Its result remains `valid-untrusted` until
the signer is independently trusted; staging neither installs nor publishes
the package and does not transfer execution authority. After reviewing the
archive, attach it to the matching `vX.Y.Z` GitHub release. Dispatch **Publish
Package** with that release tag. CI downloads only that repository's release
asset, checks the full payload signature against the signer pinned in the
reviewed default-branch checkout, and compares every payload file to that source,
fresh build and dependency lock. Definitions-only signatures cannot publish.
CI publishes the same verified archive with lifecycle scripts disabled and npm
provenance enabled. It never signs again or requires a new CI signing credential.
Uploading an asset, tagging, dispatching and publication remain separate
maintainer actions under the existing protected publishing environment.
Publishing runs only from the repository's default branch. The release tag
selects an asset, never the verifier or its trust pin. If the branch changed
since preparation, regenerate and review the archive rather than bypassing the
source comparison. Rotating or removing the current signer pin prevents older
keys from satisfying this publishing path.
The command reports whether a signing key is configured, but it does not print
the local signing-key path.

Use an explicit bump when needed:

```bash
npm run release:prepare -- minor --signing-key /secure/release-private.pem --signer release@example.com
npm run release:prepare -- 1.2.3 --signing-key /secure/release-private.pem --signer release@example.com
```

Preview the plan without credentials or file changes:

```bash
npm run release:prepare -- --dry-run
```

When preparing a release from a checkout that already contains unrelated local
project-template work, use the read-only checker first and keep the dirty-state
override explicit:

```bash
npm run release:check -- --allow-current-version --allow-dirty
npm run release:prepare -- --dry-run
```

Those commands should pass before a maintainer performs the real signed prep.
The real prep still requires a private signing key and signer id:

```bash
AGENTFLOW_RELEASE_SIGNING_KEY=/secure/release-private.pem \
AGENTFLOW_RELEASE_SIGNER=release@example.com \
  npm run release:prepare -- patch --allow-dirty
```

Use `--allow-dirty` only when the dirty files are unrelated local project
fixtures and have been inspected. Otherwise commit or stash them first.

After release prep succeeds:

```bash
git add package.json package-lock.json agent-workflow.bundle.json agent-workflow.bundle.sig.json
git commit -m "Prepare vX.Y.Z package release"
git push origin master
```

## Signing key rotation

The `0.3.0` release intentionally rotated the local Ed25519 bundle signer after the previous private key could no longer be located. The prior public fingerprint was `53c94168605f9e51499c14832d9a85da19ef8d9aeae3db117e42d4ca3d4bf8cf`; the replacement `agent-workflow-release` fingerprint is `045a466ce5d9a8f6cbcd43b9a7af68dbd238c6ca4061f83479a46970fdc344c0`. The replacement private key remains outside the repository under the maintainer's protected Agent Workflow configuration directory. Managed trust stores using `require` policy must approve the replacement public key before adopting `0.3.0` or later.

## Trusted Publishing

The npm package uses GitHub Actions Trusted Publishing, so GitHub receives a short-lived OIDC token instead of storing a long-lived npm token.

Configure npm package settings with:

```text
Publisher: GitHub Actions
Organization or user: jasonneo99
Repository: agent-workflow
Workflow filename: publish.yml
Environment name: npm-publish
Allowed actions: Allow npm publish
```

Then run the `Publish Package` workflow from GitHub Actions.

## Release Boundaries

Keep release machinery lightweight and auditable:

- Do not store private signing keys in this repository.
- Do not store npm tokens in this repository.
- Do not add maintainer-specific local paths to docs or scripts.
- Do not publish from contributor forks.
- Do not publish a package version that is already on npm.
- Do not publish unsigned or stale-signed bundle metadata.

Package consumers should receive the runtime, agent/workflow definitions, templates, and docs. Maintainer helper scripts can live in the source repository without becoming part of the installed runtime surface.
