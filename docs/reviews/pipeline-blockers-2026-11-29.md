# Pipeline blocker review — 2026-11-29

Read-only audit of why queue items rarely make it through the pipelines. No
code, configuration, database rows or queue state were changed. Every query
ran in a `BEGIN READ ONLY` transaction against the shared Postgres. The window
is the 30 days up to 2026-11-29.

Project names are left out on purpose. Runs are identified by the first eight
characters of their run ID.

## 1. Where items ended

### Runs (440 started in the window)

| Workflow group | Completed | Failed | Blocked | Cancelled |
|---|---:|---:|---:|---:|
| `code-review` (scheduled file reviews) | 102 | 43 | 0 | 0 |
| `provider-smoke` | 46 | 3 | 0 | 5 |
| `partner-recovery-*` (Queue Partner children) | 10 | 49 | 4 | 8 |
| `repair-blocked-item` | 29 | 0 | 8 | 90 |
| `agent-task-*` (user delivery tasks) | 8 | 3 | 18 | 1 |
| `dynamic-feature-delivery-*` (user feature requests) | 0 | 0 | 7 | 1 |
| Other one-offs | 2 | 1 | 1 | 1 |

Nothing is currently queued, leased or running, and there are no expired
leases. Every open item is parked in `blocked` or `failed`.

### Families

A family is one request plus its retries, grouped by `run_set_id`. There are
154 families outside `code-review` and `provider-smoke`.

| Outcome | Families | Runs | Avg attempts |
|---|---:|---:|---:|
| Completed with no block | 36 | 41 | 1.1 |
| Blocked or failed, **then completed** | 12 | 33 | 2.8 |
| Blocked or failed, **never completed** | 65 | 84 | 1.3 |
| Cancelled by a human with no block | 41 | 83 | 2.0 |

- Of the families that hit a gate, **16% got through and 84% died there**.
- Every blocked→queued recovery in the window (16 transitions) was made by a
  human. No automatic path took a blocked item forward.
- Most blocked runs are marked finished within minutes of starting. They then
  sit untouched:
  - the median idle time for an open blocked delivery item is about 18 days;
  - the oldest have been idle 28–30 days.
- User delivery work (`agent-task-*` and `dynamic-feature-delivery-*`) finished
  8 out of 38 runs. None of the 7 feature-delivery runs completed.

### Approvals and policy prompts

Source: `action_approvals`.

- **48 project-policy change requests** (41 executed, 7 rejected). Almost all
  of them add one exact command string to `actions.allowed_commands`. The
  longest waited 18.5 h.
- **176 local-command approvals were dismissed** rather than decided. The
  longest waited 44 h.
- Of 1,005 local-command approvals that were decided, 979 were approved.

## 2. Top 10 blockers, ranked by impact (items stopped × time lost)

### 1. Prepared-source admission gates, found one at a time after the run leases

**What fires:** `run-preparation.ts` checks these one after another, and each
throws on its own:
1. Repair-commit capability: `packages/workflow-engine/src/run-preparation.ts:117`,
   which calls `packages/run-environments/src/repair-checkpoint.ts:38-41`.
2. Declared environment profiles: `packages/run-environments/src/workspace.ts:18`.
3. A literal behavioral verification command: `run-preparation.ts:157`.
4. Environment readiness: `run-preparation.ts:170`.

**Evidence:**
- 15 delivery runs, including 11 of the 13 delivery runs from 2026-11-28 and
  2026-11-29:
  - "Repair commits are not enabled by the owning project's exact capability":
    7 runs (`03b9de5e`, `14cf44a1`, `5aca731c`, `83e1256b`, `56f8398a`, …).
  - "needs a literal declared behavioral verification command": 2 runs
    (`63a7b724`, `148cb3c9`, idle 19 days).
  - "needs declared environment profiles": 1 run (`e547d8a8`).
  - "Run environments require the exact project capability": 1 run.
- One frontend request on 2026-11-28 was re-queued six times. Each attempt
  tripped a different preparation gate in turn:
  1. `03b9de5e`: repair commit capability.
  2. `e547d8a8`: environment profiles.
  3. `c9af9f12`: Docker unreachable.
  4. `8007631e`: image build timeout.
  5. `da0f7ee7`: no verification evidence.
  6. `f7eaff0b`: the test suite fails.

**Protects against:** model-driven source edits that have no reproducible
environment, no behavioral check, or no way to check-point and roll back the
candidate.

**Heavy-handed?** Yes, in how it fails.
- It is checked after the run is queued and leased, not when the item is
  admitted.
- It reports only the first missing piece.
- The repair-commit message names neither the config key
  (`execution.repair_commits.enabled`) nor the exact allowlist entry it needs.
- Existing projects created before 2026-11-28 have none of this, so every
  delivery request against them blocks on the first stage.
- The six-attempt example is a human playing whack-a-mole against the gates.

**Lighter but still safe:**
- Run all four checks as a single preflight when an item is queued (and from
  `npm run doctor`). Reject at admission with one message that lists every
  missing piece and the exact YAML or command that fixes it. Do not lease a run
  that cannot pass preparation.
- Offer `init-project --upgrade-environment`, a reviewed merge of the new
  native default profile, so existing Node/Python projects get the same safe
  default. Keep it owner-approved, because it changes policy.
- Keep the gates themselves. They are what makes source runs reproducible.

### 2. A red full suite blocks scoped work it didn't cause

**What fires:**
- "Verification command failed: …" at `packages/model-providers/src/quality.ts:288`.
- "Required verification has no successful evidence for the current governed
  source" at `packages/workflow-engine/src/verification-freshness.ts:27`.
- Agent-written blocks of the form "focused tests passed but the full project
  gate failed".

**Evidence:** about 15 runs, idle 7–28 days.
- `f9c50e63`, `4d58dbb3`, `ff9b230c`: the same failing unittest module,
  3 times.
- `81a977d5`, `f7eaff0b`, `0dde60cd`, `da0f7ee7`, `96a2ef0a`.
- `33315bad`: 21 of 21 focused tests passed, but the full suite failed.
- `47f3a027`.
- Repair items `31859603` and `6d4930b5`: the fix was already present and
  focused tests passed, but "the full project gate failed".

**Protects against:** declaring work done while the project's tests fail.

**Heavy-handed?** Yes.
- When the baseline is already red, every item in that project blocks. That
  includes docs-only items such as `96a2ef0a`.
- Nothing compares the failure with the pre-change baseline.
- The retries repeat the same failing command and can never succeed.

**Lighter but still safe:**
- Record a baseline result for the same command at preparation time, which the
  pipeline already prepares.
- Block only on **new** failures: tests that passed at baseline and fail on the
  candidate, or a failure in a file the candidate touched.
- Pass with a "baseline red: N pre-existing failures" annotation, and open one
  shared "repair the baseline" item per project, not one block per item.
- For docs-only scopes, skip the behavioral suite and run only the cheap checks
  (lint, links, boundary).

### 3. Queue Partner cannot recover items that lack full original provenance

**What fires:** `apps/cli/src/commands/queue-coordinator.ts:134-145`.
Automatic recovery needs every one of these:
- a canonical root;
- an immutable original acceptance contract;
- an exact original source scope;
- an explicit original `provider_override` **and** `model_tier_override`;
- a matching source hash.

Missing any of them means a permanent hold.

**Evidence:**
- 13 families were held for about 28 days with `requiresPermission: true`.
  That produced 4,447 hold decisions and 0 recoveries.
- The top reasons are "pending approval; missing immutable original acceptance
  contract; missing exact original source scope; missing explicit original
  provider/tier binding…" (379 decisions), and the same reasons with "family
  already active" (219) or "missing source evidence" (155).

**Protects against:** a recovery lane replaying work with a different scope,
provider or acceptance bar than the human originally approved.

**Heavy-handed?**
- Scope and acceptance: no, these are worth keeping.
- The provider/tier binding: yes. Ordinary user items rarely set an override,
  so they can never qualify, and the hold message does not tell the owner what
  one action would release it.

**Lighter but still safe:**
- Treat a missing provider/tier override as "use the project's current routing
  for that tier" and record the binding at admission.
- When acceptance or scope is missing, emit one actionable request ("confirm
  acceptance for item X: [summary]") instead of re-deciding the hold on every
  pass.

### 4. Provider failures classified as `unknown`: never retried, root cause discarded

**What fires:** `packages/model-providers/src/fallback.ts:50`. Any error the
classifier doesn't recognise becomes "Provider execution failed." with the
original message dropped. Only `provider_outage` and `rate_limited` are retried
(`fallback.ts:161`).

**Evidence:** 88 runs failed with exactly that text.
- They were a daily batch from 2026-11-13 to 2026-11-20 of 5 `code-review` and
  5 `partner-recovery-technical-architect` runs, plus 2026-11-02 and the smoke
  runs.
- Each attempt went like this:
  1. codex-cli failed in about 55 ms.
  2. The fallback provider failed after 55–63 s.
  3. Both were recorded as `failureKind: "unknown"`.
- 0 of these runs recovered.
- The failing `code-review` runs ran on the dashboard's embedded worker
  (`daemon.ts:6883`, `daemon.ts:7368`). The same workflow succeeded on
  `supervised-local` workers before and after.
- A codex failure in 55 ms points to spawn or environment differences in the
  dashboard process, for example PATH or auth. That is a hypothesis only,
  because the evidence was thrown away.

Separately:
- 1 implementation run failed with "Input exceeds the maximum length of 1048576
  characters" (`2ad5709d`).
- 6 failed with Codex service-unavailable, timeout or rate-limit errors that
  were not retried at the run level.

**Protects against:** retrying non-transient failures forever.

**Heavy-handed?** Yes.
- Unknown failures are terminal and cannot be diagnosed.
- The batch kept being created every day while it failed every day.

**Lighter but still safe:**
- Keep a redacted excerpt of the original message in the `unknown` path, as is
  already done for Codex diagnostics.
- Allow one bounded retry for `unknown`.
- Open the provider circuit per worker host after N identical unknown failures.
- Pause a recurring batch after two failed days.
- Check the prompt size before the call, and trim or split the context
  (the 1 MB case).
- Make the dashboard worker run the same provider preflight as the supervised
  worker, or stop it from claiming model stages.

### 5. Legitimate "already fixed / no change needed" outcomes become blocks

**What fires:**
- `packages/model-providers/src/quality.ts:383` (an implementation stage needs
  a product write).
- `quality.ts:400-402` ("claimed completion while explicitly reporting that the
  requested implementation … was not delivered" / "no files were changed").

**Evidence:** 6 repair items have been idle 28 days:
- `7ae00864`.
- `31859603`, `5ce4cf48`, `6d4930b5`: "the canonical source already contains
  the fix and regression coverage; no edits were necessary".
- `46daebad` and `374bcc53`.

**Protects against:** a model claiming success without doing the work.

**Heavy-handed?** Yes, for repairs and re-checks.
- The check matches on wording.
- When the fix is already on the canonical source, the correct outcome is
  "verified no change". That path exists (`verifiedNoChange`), but it only
  applies when the verification passes, so a red baseline (#2) turns it into a
  block.

**Lighter but still safe:**
- When the source hash matches an already-verified revision, or the focused
  checks for the scoped files pass, close the item as `completed: no change
  needed` and attach the evidence.
- Keep the block only when the item asked for new behavior and nothing changed.

### 6. Exact-string command allowlist creates approval churn

**What fires:** `packages/local-tools/src/command-executor.ts:83`, with
matching at `:325-331`. Only an exact match or a trailing ` *` wildcard
matches.

**Evidence:**
- 20 rejections in 30 days:
  - the same unittest module with an extra `-v` flag: 5;
  - `git diff --check`: 5;
  - `-p` test patterns: 4;
  - and others.
- 48 policy-change approvals asked a human to add one literal command each.
  Most were test-runner variants or read-only `rg`/`git diff` probes.
- Each rejection costs a model turn, and often a stage block.

**Protects against:** arbitrary command execution by the model.

**Heavy-handed?** Partly.
- Read-only inspection commands and argument variants of an already-allowed
  test runner carry no new risk.
- Shell metacharacters, blocked patterns and source-control mutations are
  rejected separately at `command-executor.ts:66-80`, and should stay that way.

**Lighter but still safe:**
- Add a small built-in "read-only probe" tier with no writes or network, for
  example `git diff|status|log|show`, `rg`, `ls` and `cat`, that is allowed
  when the command is inside the workspace.
- Allow flag variants of an allowlisted test-runner prefix, for example
  `-v`, `-k`, `-p` and test selectors, under the same sandbox.
- Keep every other new binary behind approval.

### 7. Environment readiness: infrastructure outages treated as item blocks

**What fires:** `run-preparation.ts:170`. The image build is at
`packages/run-environments/src/index.ts:368`.

**Evidence:** 4 runs.
- Docker was unreachable in two ways: the daemon socket was missing
  (`c9af9f12`), and the configured Docker context did not exist (`91b8a02a`).
  Both used the legacy builder, with a deprecation warning.
- The first `npm ci` image build timed out with exit 143 (`8007631e`).
- A test-inventory self-check failed (`ad750a7d`).

**Protects against:** running a check in an environment that isn't the
declared one.

**Heavy-handed?** Yes. "The Docker daemon is down" is a host condition, not a
problem with the item.
- Each item blocks forever and needs a human to re-queue it.
- The first build of a dependency layer can legitimately take longer than the
  frozen total deadline, which is capped by `actions.command_timeout_ms`.

**Lighter but still safe:**
- Classify engine-unreachable and context-missing as `waiting_on_host`. Hold
  the run with a bounded automatic retry once a Docker health probe passes.
- Surface one host-level alert, not one per item.
- Give the dependency-layer build its own `preparation_timeout_ms` budget on
  first build. It is cached afterwards.

### 8. Write-policy denials with no grant path

**What fires:** the effective project policy has no `allowed_write_paths`, or
the path isn't in it. The model then blocks itself, for example "Documentation
delivery requires a policy grant for the single requested documentation path".

**Evidence:** 3 runs idle 7–28 days (`3d2495e5`, `7490ab31`, `76f5f4d1`), plus
transitions "The effective project action policy allows no file writes" and
"Project action policy has no allowed write paths…".

**Protects against:** writes outside an owner-approved scope.

**Heavy-handed?** Somewhat. The item was admitted into a delivery workflow that
can never write, and the block does not offer the one approval that would
unblock it.

**Lighter but still safe:**
- Check `allowed_write_paths` against the item's declared scope at admission,
  as part of the #1 preflight.
- When a docs path is missing, raise one scoped `file_write` approval for that
  path instead of blocking the stage.

### 9. Patch format rejections

**What fires:** `packages/local-tools/src/file-patcher.ts:193` (hunk-count
mismatch). Also stale-preimage and context-mismatch errors.

**Evidence:** 26 rejected writes across 14 runs, each followed by a scheduled
retry. That is model cost and latency more than terminal blocks.

**Protects against:** applying a patch to the wrong file contents.

**Heavy-handed?** Mildly.
- Hunk counts that are off by one or two, when the context and preimage match,
  carry no risk.
- `*** End Patch` lines leaking into the diff are a formatting artifact.

**Lighter but still safe:**
- Recompute hunk header counts from the hunk body when the preimage hash and
  context match.
- Strip a trailing `*** End Patch` line.
- Keep the stale-preimage rejection.

### 10. Drift and stale-intent holds that need a fresh run but don't create one

**What fires:**
- "Canonical source changed since this run was prepared" at
  `run-preparation.ts:143` (`a5d8ed33`).
- "Acceptance source no longer matches the enrolled subject".
- "Frozen run environment drifted" at
  `packages/run-environments/src/index.ts:191`.
- "Work intent conflicts with active owner codex-default-workflow-rollout-…"
  at `packages/storage/src/reliability.ts:31` (`f30e4823`, idle 28 days,
  against an intent from a rollout that finished long ago).

**Protects against:** applying a candidate to source it wasn't built against,
and two writers working on the same scope.

**Heavy-handed?**
- The checks themselves: no.
- The dead end: yes. Each message says "prepare a new authorized run", but
  nothing does that. The work-intent block names an owner that is no longer
  active.

**Lighter but still safe:**
- On drift, automatically re-prepare once against the new source when the
  item's scope and acceptance are unchanged.
- On an intent conflict, retry after the holder's TTL expires. Flag the item
  only if the same owner keeps renewing.

### Also seen, lower impact

- **Queue Partner re-decision churn.** 8,187 of 9,024 Partner decisions (91%)
  were "Source is historical, superseded or dismissed…"
  (`queue-coordinator.ts:296`), recorded again every pass, about 400–900 per
  day. This is noise, not a block. It inflates `action_receipts` and slows
  `/api/queue-status`.
- **Approval holds.** 8 `stage_approval_held` and 3 "waiting on N required
  actions" (`26aacd05`, idle 28 days). 176 command approvals were dismissed
  rather than decided.

## 3. Safety-critical gates to keep as they are

| Gate | Where | Why it stays |
|---|---|---|
| Blocked commands (`git push *`, deploys, publish) | `command-executor.ts:75-79`, template `blocked_commands` | Changes outside the machine are not reversible by a revert |
| Shell metacharacter rejection | `command-executor.ts:66-68` | Keeps the allowlist meaningful; no command chaining |
| Source-control mutations owned by the runtime | `local_command_rejected`: "Source-control mutations are owned by the prepared runtime" | Checkpoints and rollback depend on it |
| Secret/credential path exclusion | `queue-coordinator.ts:134`, environment source filtering | Prevents leaking `.env`, keys and credentials into prompts or images |
| Open-source boundary validator | `npm run validate-boundary` | Private material must never be committed |
| Deployment, destructive and policy-change approvals | `action_approvals` (`deployment`, `project_policy_change`) | Human judgment on production and trust changes |
| Container isolation (no bind mounts, no network by default) | `docs/run-environments.md` | It is what makes it safe to loosen gates elsewhere |
| Stale-preimage patch rejection | `file-patcher.ts` | Prevents writing over changes the model never saw |

## 4. Other hardening worth doing next

- **Stuck-state detection.** A sweeper that flags any `blocked`/`failed` run
  with no pending approval, no retry and no activity for more than 72 h. Mark
  it `needs-owner`, or move it to a dead-letter state with its reason and the
  fix command. 65 families have died silently this month.
- **"Why is this waiting?" in one place.** Every block should name its gate,
  the config key or approval that clears it, and whether it is item-level,
  project-level or host-level. Today the reason is free text, often written by
  the model.
- **Classify blocks.** Use `host` (Docker or provider down), `project` (policy,
  profile, red baseline) and `item` (scope, acceptance). Host blocks should
  resume automatically, project blocks should collapse into one project task,
  and only item blocks should need per-item human attention.
- **Flaky provider handling.** Preserve error detail, keep a per-host circuit,
  add one bounded retry for `unknown`, run a preflight on every worker that
  claims model stages (including the dashboard's embedded worker), and pause
  recurring batches after repeated failure.
- **Postgres deadlocks.**
  - This host's dashboard log (`.agent-workflow/runtime/launchd/stderr.log`)
    has 39 `deadlock detected` errors, 25 of them as "Queue recovery lane
    failed".
  - The traces point at the dashboard queue action
    `withdrawUnacceptedRunOnClient` (`packages/storage/src/operator-run-withdrawal.ts:97-129`)
    running alongside the recovery lane (`daemon.ts:7336`).
  - Fix: take row locks in a consistent order (for example `workflow_runs` by
    id, then `workflow_tasks`), use `FOR UPDATE SKIP LOCKED` in the lane, and
    retry once on SQLSTATE `40P01`.
  - I could not read the server host's own logs from here, and the local log
    has no timestamps.
- **Partner decision deduplication.** Write a decision receipt only when its
  `semanticDigest` changes for that family. That would remove about 90% of the
  Partner receipts.
- **Recurring-batch guard.** Stop a daily scheduler from creating identical
  failing runs. The `code-review` batch failed for 8 days in a row.
- **Prompt size budget.** Enforce the provider input limit before the call,
  not as a terminal provider error.

## 5. Recommended first changes

1. **Admission preflight with one actionable report** (#1, #7, #8).
   - Run the repair-commit, environment-profile, verification-command,
     write-path and Docker/provider-health checks when an item is queued.
   - Reject or hold with every missing item and its fix in one message. Mark
     host problems `waiting_on_host` with an automatic retry.
   - Add a reviewed upgrade path that gives existing projects the native
     default profile.
2. **Baseline-aware verification** (#2, #5).
   - Block only on new failures, or failures in files the change touched.
   - Close "already fixed" repairs as `completed: no change needed` when the
     focused checks pass.
   - Open one baseline-repair item per project.
3. **Provider failure hygiene** (#4).
   - Keep redacted error detail for `unknown`, add one bounded retry and a
     per-host circuit.
   - Bring the dashboard worker to parity with the supervised worker, or stop
     it from claiming model stages.
   - Check prompt size before the call, and pause recurring batches after two
     failed days.
4. **Queue Partner provenance and churn** (#3).
   - Default a missing provider/tier override to the current tier routing.
   - Turn missing acceptance or scope into one owner request.
   - Write decisions only when they change.
5. **Read-only probe tier and test-runner flag variants** (#6). This removes
   most of the 48 policy-change approvals and 20 command rejections. Blocked
   commands, metacharacter rejection and the sandbox stay unchanged.

## Method and limits

- Sources:
  - `workflow_runs`, `workflow_tasks` and `workflow_run_transitions`.
  - `action_receipts`: `stage_blocked`, `stage_failed`, `model_route_failed`,
    `queue_partner_decision`, `*_rejected` and approval receipts.
  - `action_approvals` and `queue_history_samples`.
  - This host's dashboard and worker logs.
  - Every query ran in `BEGIN READ ONLY` with a statement timeout.
- `workflow_run_transitions` only covers part of the window. Run status and
  receipts were used as the source of truth.
- Approval wait times mix real human latency with batch dismissals.
- The classification of model-written block summaries is manual. Each class
  above lists example runs so it can be checked.
