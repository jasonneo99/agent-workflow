# Autonomy Policy

Autonomy is explicit and project-scoped.

| Level | Meaning |
| --- | --- |
| 0 | Advisory only |
| 1 | Draft artifacts |
| 2 | Edit local files |
| 3 | Run local commands and tests |
| 4 | Update external systems with approval |
| 5 | Trusted scheduled automation |
| wide-open | All configured local and external actions are allowed |

`wide-open` is intended for owners who want maximum automation. It should still write receipts for every action. Shared projects can disable it by setting `allow_wide_open: false`.

## Execution policy profiles

Execution policy profiles describe how cautiously Agent Workflow may operate
against a target environment. They do not select or isolate Agent Workflow's
Postgres, Redis, or object storage.

Four profiles are built in:

| Profile | Behavior |
| --- | --- |
| `local` | Preserve the project's configured autonomy, commands, and write paths. |
| `staging` | Cap autonomy at 2, disable wide-open operation, and require approvals and receipts. |
| `production` | Cap autonomy at 1 and disable commands and file writes. |
| `trusted-personal` | Single trusted owner: autonomy 3, ordinary dev work pre-authorized, hard gates on push/deploy/external sends/spend/deletes. See [Chat Mode](chat-mode.md). |

Projects select a default in `.agent-workflow/project.yaml`:

```yaml
execution:
  policy_profile: local
  policy_profiles: {}
```

Use `--policy-profile staging` or `--policy-profile production` on `compile`,
`run`, `run-and-watch`, or `agent-task` to override the project default for one
operation. A project can define a named override under `policy_profiles`; a
project-defined profile takes precedence over a built-in profile of the same
name.

Each enterprise workflow run stores the selected profile, the fully resolved
policy snapshot, and a SHA-256 snapshot hash. Workers execute against that
immutable snapshot, so later edits to project configuration do not change the
policy of an already queued run.

Projects can add narrowly scoped `actions.approval_rules` for recurring
low-risk local commands or file writes. Approval rules do not expand policy:
the action must still pass allowed and blocked command/path checks first. A
matching `auto_execute` rule lets the worker execute the action immediately
while preserving normal receipts and artifacts.

For project-wide risk-based behavior, `actions.auto_approve_max_risk` accepts
`none`, `low`, `medium`, or `high`. Eligible actions at or below the configured
threshold execute in the worker before the stage can block. This threshold
never overrides command/path blocklists, byte limits, secret-bearing path
checks, or the hard gates for destructive, deployment, provider, server, and
network actions. The dashboard Learning setting persists this project policy.

Risk tiers are data in `packages/policy-engine/src/approval-tiers.ts`:

- **protected** (always a human, at every threshold): git push and package
  publish, deploys and deploy config, destructive commands (`rm`, `git reset`,
  `git clean`, branch deletion, database drops), policy changes
  (`.agent-workflow/project.yaml`, CI workflows, `AGENTS.md`, `CODEOWNERS`),
  secrets, and anything outside the project (network tools, `~`, `..`,
  absolute paths).
- **low**: read-only commands (`git status`, `git diff`, `git show`, `ls`, …),
  test/build/lint commands, and docs-only writes up to 20,000 bytes.
- **medium**: everything else. Executor adapters are never auto-approved by
  risk.

A project can add protected patterns with `actions.protected_command_patterns`
and `actions.protected_write_paths` (globs); it cannot remove a built-in one.
Explicit `actions.approval_rules` still take precedence over the tiers, so an
exact rule remains the way to allow one specific action.

Storage isolation remains an optional deployment concern. Teams that require
separate infrastructure for production can run a separate Agent Workflow
deployment, but the policy-profile feature does not require it.
