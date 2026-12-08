# Signed And Trusted Workflow Bundles

Agent Workflow verifies bundle integrity, origin, compatibility, and signer trust independently from project execution permission. A valid signature proves which key signed an unchanged manifest; it does not grant commands, writes, network access, or wide-open autonomy.

Legacy manifests cover agent and workflow YAML, not the complete runtime,
skills, scripts, or installed dependencies. A trusted legacy signature must not
be presented as verification of those additional files.

The manifest builder accepts explicit payload roots through
`buildBundleManifest(rootDir, { integrityRoots: [...] })`. Its signed
`integrity.scope` is `explicit-payload-v1`. Verification re-enumerates those
roots and binds their file bytes and permission modes, including added or
removed files. Roots must be relative regular files or directories; symlinks
and special files are refused. Review the roots before signing: omitted
payload remains outside the signature's coverage. Signing does not review
script behavior or grant its requested permissions.

Use `agentflow bundle-manifest --integrity-root skills scripts package.json
dependency-record.json --write` against a reviewed staging directory. Later
manifest regeneration preserves the selected roots; signing and verification
use that same scope. This example names a shipped dependency record explicitly;
it does not create or audit one.

Release-pipeline adoption is separate. Generate the manifest against the
actual staged package, including a shipped dependency record; npm normally
omits `package-lock.json`. Do not sign a checkout inventory and assume it
matches the published package. No host skill installation, dependency fetching,
trust-store change, or payload activation occurs during manifest verification.

## Verify

```bash
agentflow bundle-verify
agentflow bundle-verify --policy require --json
```

Check compatibility and migration notes without signer policy:

```bash
agentflow bundle-compat
agentflow bundle-compat --runtime-version 0.2.1 --node-version 26.3.0 --mcp-version 1.29.0 --json
```

Inspect the local trusted bundle registry:

```bash
agentflow bundle-registry
agentflow bundle-registry --json
agentflow bundle-registry --registry /path/to/bundles.json
```

The default registry lives at `registries/bundles.json`. Registry entries are
discovery and governance metadata: bundle id, source, package name, latest
known version, signer fingerprints, install commands, and notes. They do not
install code, change project adoption state, or trust a signer automatically.

Prepare a project-local bundle pin:

```bash
agentflow bundle-pin --project /path/to/project
agentflow bundle-pin --project /path/to/project --version 0.2.3 --write
```

The dry-run output shows the exact bundle id, version, source, and pin file path.
`--write` creates `.agent-workflow/bundle-pin.json`; it does not install a new
package, adopt a bundle, or change execution policy. Use it when a team wants to
record the intended reusable bundle version before reviewing upgrade previews,
definition migrations, and trust status.

Prepare a reviewed upgrade or rollback command plan:

```bash
agentflow bundle-lifecycle-plan --project /path/to/project
agentflow bundle-lifecycle-plan --project /path/to/project --write
agentflow bundle-lifecycle-plan --project /path/to/project --mode rollback --target-version 0.2.2 --write
```

This writes `.agent-workflow/bundle-lifecycle-plan.json` only when `--write` is
passed. The plan lists commands for trust verification, upgrade preview,
package-manager installation, compatibility checks, contract tests, pinning, and
adoption. It does not execute those commands.

Preview migration notes for a project or an explicit source version without
changing files:

```bash
agentflow bundle-upgrade-preview --project /path/to/project
agentflow bundle-upgrade-preview --from-version 0.1.0 --from-checksum <sha256>
```

For concrete definition contract changes, upgrade steps, validation commands,
and rollback guidance, run:

```bash
agentflow definition-migrations --project /path/to/project
```

After reviewing compatibility, trust, and migration notes, record the current
bundle as the project baseline:

```bash
agentflow bundle-adopt --project /path/to/project --force
```

When present, project state is read from
`.agent-workflow/bundle-state.json`. `init-project` and `onboard-project --write`
create this file during adoption:

```json
{
  "schemaVersion": 1,
  "bundle": {
    "id": "agent-workflow-core",
    "version": "0.2.1",
    "checksum": "sha256...",
    "recordedAt": "2026-08-29T00:00:00.000Z"
  }
}
```

Statuses are `trusted`, `valid-untrusted`, `unsigned`, `modified`, `expired`, `incompatible`, and `invalid`. Trust policies are:

- `allow`: unsigned and valid-untrusted bundles may run; modified, invalid, or incompatible bundles are rejected.
- `warn`: the same execution boundary, with warnings for anything not trusted.
- `require`: only a valid signature from a trusted public key is allowed.

Set the default with `AGENTFLOW_BUNDLE_TRUST_POLICY=allow|warn|require`.

During local development, a detached signature from an older manifest checksum is
treated as `unsigned` rather than trusted. The default `allow` policy can run
that local checkout, while `require` and the release checker still block until a
maintainer signs the refreshed manifest.

## Sign

Keep private keys outside the repository and Agent Workflow configuration:

```bash
openssl genpkey -algorithm Ed25519 -out release-private.pem
openssl pkey -in release-private.pem -pubout -out release-public.pem
agentflow bundle-sign --private-key /secure/release-private.pem --signer release@example.com
```

This writes the detached `agent-workflow.bundle.sig.json`. Optional `--expires-at` is included in the signed payload, so expiration metadata cannot be changed without invalidating the signature.

## Trust a signer

```bash
agentflow bundle-trust --public-key release-public.pem --signer release@example.com
agentflow bundle-trust
agentflow bundle-trust --remove <sha256-fingerprint>
```

The trust store contains public keys only at `~/.config/agent-workflow/trusted-bundle-keys.json` by default. Override it with `AGENTFLOW_BUNDLE_TRUST_STORE` for managed environments.

The dashboard exposes `/bundles`, `/api/bundles`, and `/api/bundle-registry`.
Add `?project=/path/to/project` to include project adoption state, upgrade
status, definition migration guidance, registry status, project-local pins, and
mock-provider contract-test readiness. The Bundles page can also generate a
dry-run lifecycle plan from the browser and optionally write
`.agent-workflow/bundle-lifecycle-plan.json` for review. MCP exposes `agentflow_bundle_verify`,
`agentflow_bundle_compat`, `agentflow_bundle_upgrade_preview`, and
`agentflow_bundle_adopt`; trust-store mutations remain explicit CLI actions.
