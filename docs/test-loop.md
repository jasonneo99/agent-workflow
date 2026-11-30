# Per-Project Test Loop

The test loop runs a small set of workflow cases against your projects,
records how each one went, turns failures into deduplicated fix items for a
human, and reruns the failing cases once a fix item is closed. It ships
**disabled**.

## Safety model

- Every case runs in a **throwaway clone** of the project's committed `HEAD`
  in a temporary directory. The real checkout is only read by `git clone`;
  uncommitted work is never copied, and nothing is written back.
- The clone has **every remote removed**, and any push URL is rewritten to an
  invalid one, so even an explicit `git push <url>` fails. The project's
  command policy still blocks pushes, deploys and publishes as usual.
- Every case gets a **throwaway database** (`agentflow_loop_<uuid>`) on the
  configured server. It is migrated and seeded for the case and dropped
  afterwards. Only that exact name is ever dropped.
- The case's CLI process runs with provider fallback, approval autopilot and
  Queue Partner **off**, and with a private provider circuit file, so it
  cannot spend on a fallback provider, approve its own actions or disturb the
  live worker's circuits.
- Cases run **one at a time**.
- The loop never changes a real project. Fixes are items for you.

## Spend

Spend is the estimated model cost recorded for each model call (the
provider's reported cost when it has one, otherwise the catalog estimate).
It counts toward the caps even when the provider is a subscription or free
tier, so the caps stay conservative.

- `spend.per_run_usd` (default `0.5`): a watchdog stops a case once its
  estimated cost passes this (outcome `cost-capped`).
- `spend.per_day_usd` (default `1`): a case starts only with what is left
  today; once the day's cap is used, remaining cases are recorded as
  `skipped-budget`.

Prefer a subscription or free-tier provider in `provider.env` and record it
in `provider.billing`. Each ledger entry stores its estimated cost, billing
basis and the providers that actually answered.

## Configuration

The config lives at `.agent-workflow/test-loop.yaml` in this checkout. It is
gitignored because it names your projects' paths. A missing file is a
disabled loop with no stages.

```yaml
enabled: false          # the schedule; manual stage runs work while disabled
cadence_hours: 24
required_passes: 3      # passes in a row before the next stage unlocks
timeout_minutes: 30
host_retry_seconds: 120 # a host-level failure is retried once after this
spend:
  per_run_usd: 0.5
  per_day_usd: 1
provider:
  billing: subscription # subscription | free-tier | metered
  env:
    DEFAULT_MODEL_PROVIDER: example-provider
    AGENTFLOW_MODEL_POLICY: lowest-cost
projects:
  example:
    path: /absolute/path/to/example-project
    tasks: {}           # optional per-case task overrides
stages:
  - id: stage-1
    projects: [example]
    cases: [answer-question, review-pr]
  - id: stage-2
    projects: [example]
    cases: [debug-failure, docs-only, build-feature-small]
```

Built-in cases: `answer-question`, `review-pr`, `build-feature-small`,
`debug-failure` and `docs-only`. Add or override cases under `cases:` with a
`workflow` and a `task`. Settings in `.agent-workflow/runtime.env` still
override `provider.env` for the keys they set.

## Commands

```bash
npm run agentflow -- test-loop status
npm run agentflow -- test-loop run --stage stage-1
npm run agentflow -- test-loop fix list
npm run agentflow -- test-loop fix close <id> --note "what was fixed"
npm run agentflow -- test-loop retest
npm run agentflow -- test-loop tick
```

- `run` runs one stage now, even while the schedule is disabled. A stage is
  locked until every case of the previous stage passed `required_passes`
  times in a row.
- `tick` is the scheduled entry point. It does nothing unless `enabled: true`
  and the cadence has elapsed; then it runs retests and the highest unlocked
  stage. Nothing calls it automatically: add it to your scheduler when you
  are ready.

## Monitor

Each case appends one line to `.agent-workflow/test-loop/ledger.jsonl`: the
outcome, run status, the gate that stopped it, its level (host, project or
item), time queued and running per stage, estimated cost and providers. CLI
logs and the run export are kept under `.agent-workflow/test-loop/evidence/`.

The dashboard's `/test-loop` page (and `/api/test-loop`) shows completion
rate, average time per case and per state, the top blockers this week,
estimated spend against the daily cap, open fix items and the rollout state.
It is read-only.

## Fix and retest

- **Host-level** failures (Docker, provider availability): no item; the case
  is retried once after `host_retry_seconds`, and again on the next pass.
- **Project-level** failures (setup gaps, policy, pre-existing test-suite
  failures): one "fix this project" item per project and cause, with the
  `project upgrade` command that lists setup gaps.
- **Code or task** failures: one item per project, case and cause.

Repeated failures with the same cause add an occurrence to the existing item
instead of a new one. Close an item once you have fixed the cause in the real
project; `retest` (and every scheduled pass) reruns its cases, marks the item
`resolved` when they all pass and reopens it when one fails.
