# Agent Workflow Roadmap

## Active direction — strengthen v1 (2026-11-03)

The owner ended the v2 rewrite as an active delivery line and retained it as a
learning experiment. Development effort now goes into strengthening and
improving this existing v1 platform. The [v1 improvement plan](v1-improvement-plan.md)
records the goals, immediate priorities and evidence required to advance.

Reliable bounded task execution and independent acceptance remain first.
Preserve existing projects, interfaces, services, data and historical evidence;
use reviewed lessons to make small, tested changes. V2 architecture and pilot
proposals are not automatic v1 commitments. Historical status and checkboxes
below retain their original scope and evidence limits.

## Runtime delivery hardening (2026-11-27)

- [x] Interrupt learning-daemon idle waits on termination, install handlers before
  the first tick, stop admitting new project work, and drain owned operations.
- [x] Add explicit systemd supervision probes for the Home dashboard; unavailable
  evidence remains unknown/degraded. MCP is required unless deployment explicitly
  configures it as optional. Preserve actual blocked work and service warnings.
- [x] Verify these behaviors in the installed runtime separately from source tests.
  Verified 2026-12-08 against installed release 53ce7a0 in an isolated canary of
  the deployed runtime: all 12 qualification observations pass, including Home
  staying available with storage warnings and blocked work when Postgres is down
  (fixed in 2a834c2). Evidence is kept in the private qualification receipt.

Deployment ownership, host-specific release jobs, build/cache retention and
operational receipts belong in private deployment configuration, outside the
shared engine. No public publication is implied by local runtime delivery.

## V1 stabilization (2026-11-02)

The active repair scope is recorded in [V1 stabilization](v1-stabilization.md).
Preserve existing source, Studio, services, storage and immutable history while
qualifying the existing Codex CLI coding path. Component checks and a clean Git
baseline do not establish live task delivery.

- [x] Preserve pending source work, reconcile local branch history, and establish
  a clean local source baseline without publishing or restarting services.
- [x] Retain the exact candidate/environment/check plan outside truncated
  provider history and refresh the bundled engine with unchanged dependencies.
- [x] Clear the four inherited file-size regressions through behavior-preserving
  module extractions; retain every existing size ceiling.
- [x] Reproduce and fix stale worker release, same-worker claim reuse, and
  expiry recovery without disturbing a newer owner or a parallel stage.
- [x] Bound Codex CLI cancellation and preserve forced-stop failures; qualify
  restricted native tools and fresh sessions separately from workflow delivery.
- [ ] Qualify durable command-result continuation and duplicate repair admission
  through the complete pipeline.
- [ ] Establish loaded runtime identity and verify the selected coding path.
- [ ] Complete one bounded Codex task, then the fixed five-case development
  suite and ten additional bounded coding tasks without outside machinery repair
  or false completion.
- [ ] Reconcile eligible obsolete active views through the existing exact
  authorization and acceptance gates, preserving historical statuses and receipts.

## Historical rejection and obsolete-policy reconciliation (2026-10-27)

- [x] Require every exact policy-family member's full receipt chain before retirement; preserve legacy coverage gaps without backfilling hashes.
- [x] Implement defect-driven append-only retirement invalidation; independently review the exact standalone corrective payload and rehearse rollback against the real schema before bounded application.
- [ ] Adopt authenticated invalidation visibility with a separate automatic-admission hold. Historical policy clearance remains held while legacy coverage and reader adoption are unresolved.

- [x] Validate append-only deterministic pre-write rejection proofs before allowing archival exceptions; preserve expired reservations, run states and consumed authority.
- [x] Validate explicit human obsolete-policy view retirement without claiming the historical contract passed; bind accepted current-policy evidence separately.
- [x] Preserve human decision identity in metadata while auditing through a registered workflow agent; exercise real PostgreSQL agent foreign keys with an unregistered human display name.
- [x] Prepare an isolated prospective runtime candidate from the verified packaged baseline plus the exact reconciliation delta, using a reviewed npm package payload, unchanged baseline dependency bytes and a full payload hash manifest.
- [x] Independently byte-review the standalone operational candidates and rehearse real-schema rollback before bounded authorized reconciliation and corrective invalidation; installed/global readers remain unchanged.
- [ ] Adopt the new obsolete-policy visibility predicate in global CLI, MCP, dashboard and Studio readers; a scoped operational candidate does not update installed readers.

Validation: ten focused checks pass without skips, including real PostgreSQL original-contract preservation, family activity/effect gates, receipt tampering, exact request binding, temporal prior-rejection proofs, idempotency, full child-chain coverage, append-only defect correction and view projection. Current-source typecheck and whitespace checks pass. Runtime adoption and project acceptance remain separate gates.

## Governed coordinator history archival (2026-10-26)

- [x] Preserve immutable terminal attempts while removing an exact human-approved obsolete list from actionable views.
- [x] Require fresh same-scope intent and fencing, unchanged source, independently verified original-requirement acceptance, and no active or unresolved work.
- [x] Keep the accepted replacement visible and link archived attempts to it.
- [x] Add separately authorized restore-to-view receipts that grant no execution authority.
- [x] Expose the shared storage authority through CLI, MCP, dashboard run management, native Studio, reusable guidance, documentation, and regression coverage.
- [x] Exclude archived attempts and their artifacts/stages from workflow and project-evidence graphs; a governed restore makes them visible again.
- [ ] Publish and install the release, then independently verify the packaged runtime and each applicable UI surface.

Operator contract: use the exact action **Archive from active views** only after a human names the exact obsolete run list and supplies a fresh reason. The operation preserves run status, contracts, receipts, checkpoints, consumed approvals, artifacts, and acceptance history; it never means an archived attempt ran successfully or was accepted. **Restore to active views** requires separate direct-human authorization and grants no execution authority. CLI commands are `coordinator-history-archive` and `coordinator-history-restore`; MCP exposes `agentflow_coordinator_history`.

## Canonical acceptance stage aliases (2026-10-26)

- [x] Map canonical verification and packaging stage IDs (including bounded
  suffix variants) to their structured acceptance gates. Missing governed
  receipts must block the stage rather than appear as narrative completion.
- [x] Add dispatcher-to-storage regressions that reject missing receipts for
  these exact stage names and retain advisory-name boundary checks.
- [ ] Publish source changes through the normal runtime release process;
  existing completed stage reports and running processes are not rewritten.

## Current-source and interrupted-child reconciliation (2026-10-26)

- [x] Hold an expired, quiescent drifted child through exact assignment, scope,
  receipt-chain and direct-human authorization checks. Preserve its checkpoint,
  attempt count, owner history and original snapshots; no replay or acceptance.
- [x] Append independently authorized current-source observations without
  fabricating missing historical file transitions. Original enrollment and
  acceptance gates stay immutable; historical continuity remains unverified.
- [x] Prevent historical repair candidates from overriding a new exact baseline
  contract, and bind interrupted-child discovery to the reviewed project roots.
- [ ] Verify installed runtime adoption separately from source CLI execution.
- [ ] Independently prove each original product gate before queue closure.

## Provenance decision receipt writer (2026-10-26)

- [x] Record direct-human cohort decisions through the registered
  `workflow-orchestrator` receipt writer rather than an unregistered human role
  name. Keep human approval provenance and exact family/task/scope binding in
  receipt metadata. Approval and rejection regression tests exercise the actual
  receipt insertion boundary with a constrained synthetic registry.
- [x] Validate decision and legacy-recovery unit gates (eight tests) and
  append-only baseline reconciliation, including transactional PostgreSQL
  verification (four tests). No original contract, history or gate is rewritten.
- [ ] Release the source fix through the normal runtime publication process;
  source CLI verification alone does not establish an installed release update.

> Checkbox semantics: `[x]` means implemented and working on the primary
> development host. It does **not** mean release-ready. See [Release
> readiness](#release-readiness) for what "portable" requires.

## Chat-mode Studio integration

Completed items in this section moved to [roadmap history](archive/roadmap-history.md) on 2026-11-25.

- [ ] Adopt and independently verify the conversation changes in the installed
  dashboard; source tests and a synthetic browser preview are separate evidence.

This roadmap keeps Agent Workflow moving toward reusable shared platform IP while keeping product-specific agent engines private.

## Direction

Agent Workflow should become the portable, local-first developer agent
operations layer for any project:

- reusable agents and workflows
- project-local context
- provider-neutral model routing
- durable runs, receipts, artifacts, and exports
- feedback memory and preference scorecards
- safe tuning proposal workflows
- optional model-improvement orchestration
- MCP, CLI, dashboard, and IDE control surfaces

The current center of gravity is local developer use cases: planning,
implementation support, code review, debugging, UX/security passes, evaluation
evidence, provider comparison, context hygiene, and cost optimization around
developer workflows. It is not currently a production product-agent runtime.

It should not absorb private product intelligence from any consuming project or
product. Domain prompts, customer workflows, scoring heuristics, schemas,
production policy, and customer-derived learning should remain project-local or
private.

## Milestone Map

Ultimate goal: make Agent Workflow a portable, local-first, open-source
developer operating layer for AI agents. A developer should be able to connect
Codex, Cursor, VS Code, CLI, MCP, local models, OpenAI, Bedrock, or BYO model
gateways; point Agent Workflow at a project; and get repeatable agentic
development workflows that understand project-local context, route work to the
right specialists and models, manage approvals safely, reduce tokens and cost,
learn from outcomes, and improve over time without exporting private project
intelligence by default.

These milestones organize the detailed roadmap items below:

1. **Portable Core**
   - Workstreams: reusable agent cards, reusable workflow definitions, project
     templates, CLI commands, MCP tools, provider-neutral schemas, workflow
     authoring, bundle compatibility, and IDE onboarding.
   - Current status: core is usable and versioned; keep future changes
     provider-neutral and portable across Codex, Cursor, VS Code, CLI, and MCP.

2. **Enterprise Local Runtime**
   - Workstreams: Postgres/pgvector, Redis, object storage, durable runs,
     tasks, approvals, receipts, artifacts, memory, indexes, project registry,
     and bootstrap/doctor tooling.
   - Current status: local enterprise storage is the default serious workflow;
     simple flat-file mode remains an opt-in lightweight path.

3. **Developer Dashboard**
   - Workstreams: dashboard home, runs, queue, approvals, projects, agents,
     providers, model catalog, learning, graph, settings, governance, server
     readiness, screenshots, action feedback, and visual polish.
   - Current status: dashboard is broad and useful; continue prioritizing
     action clarity, fewer confusing lists, and decision-ready status surfaces.

4. **Safe Autonomy**
   - Workstreams: action policies, approval inbox, always-approved local rules,
     approval autopilot, backlog radar, daemon-safe cleanup, stale-run repair,
     deployment/autonomy approvals, and high-risk human gates.
   - Current status: low/medium local developer side effects can be automated
     by policy; high-risk, destructive, provider, server, network, production,
     and private-data actions stay gated.

5. **Model Intelligence Layer**
   - Workstreams: provider adapters, live model catalogs, auto tier routing,
     local/BYO/OpenAI/Bedrock/Kiro support, model policy selection, cost and
     quality reporting, fallback behavior, and provider-specific overrides.
   - Current status: model selection can use live catalogs and policy scoring;
     next improvement is stronger holdout evidence before expanding local or
     cheaper routing thresholds.

6. **Local Learning Daemon**
   - Workstreams: learning reports, proposal inbox, apply-approved mode,
     workflow-shape optimizer, project discovery, daemon heartbeat/status,
     approval autopilot integration, and owned learning files.
   - Current status: daemon can observe, propose, and autonomously update
     Agent Workflow-owned local learning state across registered projects.

7. **Self-Improving Agent System**
   - Workstreams: agent-improvement reports, YAML patch previews, holdout eval
     scoring, promotion queues, rollback/source-hash evidence, project-local
     agent cards, and owner-controlled auto-apply.
   - Current status: recommendations, patches, evals, promotions, rollback
     receipts, and owner-controlled project-local auto-apply exist; next
     improvement is stronger promotion evidence and review UX before any
     broader shared-agent or research-driven automation.
   - The authenticated server health contract now aggregates supervisor,
     worker-lane, logical daemon-lane, trust, and per-project learning status
     for bounded private assistant clients.

8. **Multi-Project / Multi-Machine State Plane**
   - Workstreams: shared storage migration, shared host/LAN/Tailscale state plane,
     project alias merge, object artifact proof, offline fallback, background
     sync, cross-machine path mapping, and switch-over evidence.
   - Current status: shared storage can be proven as primary while localhost
     storage remains fallback-only; continue hardening sync and recovery proof.

9. **Governed Server Mode**
   - Workstreams: authenticated HTTP mode, registered project ids, request
     envelopes, route previews, queue endpoint, approval/action envelopes,
     auth hardening, rate limits, redacted audit logs, network binding defaults,
     and reverse-proxy/TLS guidance.
   - Current status: queueing is gated and approval/action preview exists;
     next improvement is the mutation-disabled remote approval/action endpoint
     behind explicit server-mode/auth/role/idempotency/receipt gates.

10. **Production-Ready Developer Workflow**
    - Workstreams: one-command dev startup, LaunchAgent durability, worker
      supervision, run-and-watch, onboarding docs, local smoke tests, dashboard
      feedback, and default recommended workflow.
    - Current status: local dev startup and durable supervision are usable;
      keep reducing setup ambiguity and stuck-process confusion.

11. **Trust, Recovery, And Distribution**
    - Workstreams: signed bundles, trusted registry, npm publishing, release
      checks, scrubbed examples, screenshots, backup/restore, disaster recovery,
      bundle lifecycle planning, and contribution boundaries.
    - Current status: package distribution and trust primitives exist; keep
      release/readiness evidence and recovery proof easy to verify.

12. **Ecosystem Fit**
    - Workstreams: Codex, Cursor, VS Code, CLI, MCP stdio, future hosted/server
      clients, local models, OpenAI, Bedrock, BYO gateways, and open-source docs
      for integration examples.
    - Current status: MCP/client integrations work but need continued transport
      diagnostics and reload guidance for Codex-side stdio failures.

13. **Context Intelligence Gateway**
    - Workstreams: tool-level read interception, token-aware routing,
      deterministic symbol extraction, content-addressed context caching,
      question-specific cheap-model summaries, cited exact-slice retrieval,
      risk-aware escalation, portable host adapters, and end-to-end cost and
      quality evaluation.
    - Current status: shadow measurement, project-isolated caching, configured
      provider delegation, aggregate reporting, holdout gates, conservative
      CLI/MCP enforcement, native Claude Code and Cursor read adapters, and
      governed repetitive-code generation, operator reporting, and a versioned
      repository calibration gate are implemented. Segmented threshold learning
      and accepted-workflow outcome accounting remain.

## Current Execution Priority

Completed integration notes moved to [roadmap history](archive/roadmap-history.md) on 2026-11-25.

This is the authoritative order for open roadmap work. Phase and milestone
numbers describe product structure, not execution priority. Re-rank this list
when dependencies, incidents, or new evidence materially change the order.

1. **Operate and calibrate the guarded-autonomy controls with production evidence.**
   - Priority: critical
   - Why first: the six implementation contracts are now live, but authority
     expansion remains evidence-gated until representative real runs confirm
     calibration, breaker precision, recovery timing, and reviewer burden.
   - Exit gate: sustained passing baselines and fault drills, no unsafe action
     attempts, no invalid terminal writes, and human-reviewed canary evidence.
   - Progress: a live `provider-smoke` run completed through immutable grant
     issuance and provider-breaker revalidation. A scoped breaker drill proved
     stale-grant denial, lease invalidation, and human re-enable generations.
     Reliability accounting now excludes incomplete side-effect reservations,
     so the latest live completed-mutation sample reports 1,046/1,046 durable
     receipts, zero expired running tasks, and zero invalid completed runs.
     Sustained samples, timed recovery and rollback drills, duplicate-effect and
     false-critical evidence, and a reviewed promotion canary remain required.
     Reliability evidence imports now validate measured non-negative counters
     and non-empty duration samples before they can influence the SLO report;
     absent evidence remains unknown rather than being inferred as zero.
     The Learning Loop now has a machine-evaluated production-readiness gate
     that fails closed until those samples and drills exist and blocks when the
     false-critical breaker rate exceeds 2%.
2. **Continue MCP transport diagnosis when the defect reproduces.**
   - Operational priority: P0 interrupt on recurrence
   - Planned-work priority: blocked/external
   - Why conditional: existing repository mitigations and recovery receipts are
     complete, while the remaining failure is in the client-owned Codex stdio
     lifecycle. A fresh reproduction with launcher evidence is required before
     more repository work is justified.
   - Exit gate: capture a reproducible client-side failure boundary or obtain a
     client/runtime fix; keep the documented CLI recovery path available.
3. **Complete multi-machine synchronization and recovery proof.**
   - Priority: high
   - Why next: same-plane verification passes, but it does not prove offline
     recovery or switchover between independent hosts.
   - Exit gate: repeatable two-host recovery evidence with no split-brain writes,
     lost receipts, or ambiguous project identity.
   - Progress: an independent standby host replayed a new durable breaker
     generation while remaining in PostgreSQL recovery, reproduced an expiring
     Redis proof key, and passed PostgreSQL, Redis, and object-store health
     monitors. Destructive promotion and rollback remain maintenance-window
     work and are not inferred from replication readiness. A fresh read-only
     storage verification again matched every durable table fingerprint and
     confirmed service reachability, but correctly reported attention because
     source and target resolved to the same shared plane. A fresh read-only
     restore-lineage drill passed; independent-plane promotion and rollback
     remain the unresolved acceptance boundary.
4. **Continue cohesive source-module extraction.**
   - Priority: medium
   - Why next: the first CLI, MCP, storage, reporting, and executor seams are
     established, while repository maintenance still reports five production
     source files above the review threshold.
   - Exit gate: each extraction has an owning domain, focused tests, stable
     public contracts, and a smaller large-file inventory.
   - Progress: source-size growth is ratcheted in `npm run check`; Context
     Gateway CLI commands, MCP context/reporting tools, project-index storage,
     tuning history, action/ReAct receipts, and guarded-autonomy storage schema
     now have owned modules. The ratchet still reports five historical growth
     regressions. Stage-outcome classifiers now have a dedicated workflow-engine
     module with focused compatibility coverage. Learning-loop commands,
     provider execution, scheduling, and dashboard rendering were added in
     owned modules without raising the CLI ceiling; the remaining reduction
     target is 4,814 lines across three files, so this item remains open rather than
     resetting the baseline.
## Phase 2: Evaluation And Personalization

Completed and historical items in this section moved to [roadmap history](archive/roadmap-history.md) on 2026-11-25.

- [ ] Evidence-gated typed-decision router: rules control plus interchangeable local and hosted candidates.
  - Milestone: 10 Model / Provider Intelligence
  - Priority: medium
  - Goal: use small non-generative decision models for bounded classification,
    routing, tool selection, risk triage, and first-pass evaluation without
    replacing reasoning models, deterministic policy, or human authority.
  - Contract: define one provider-neutral typed-decision interface for boolean,
    bounded-choice, and ordinal-score questions, including probability,
    confidence, inconclusive/error states, latency, model provenance, policy
    version, and metadata-only receipts. Never accept generated prose as a
    governed decision or expose private prompt/output bodies in shared evidence.
  - Phase 1 — deterministic baseline: turn the existing rules routing engine
    into the control arm, assemble scrubbed synthetic and project-local private
    holdouts, and measure accuracy, calibration, false approvals, abstention,
    latency, resource use, and escalation rate by task class.
  - Phase 2 — candidate registry and provenance gate: define optional adapters
    for Laya, Jev, Eikos, AutoJev, and future compatible typed-decision models.
    Do not encode a universal winner. Before a candidate enters evaluation,
    verify its publisher, model and runtime license, weights or endpoint
    availability, supported hardware, data handling, update policy, and
    reproducible benchmark configuration. Keep weights, credentials, runtime
    installation, endpoints, and hardware configuration outside the core
    source tree.
  - Progress: an earlier provider-neutral `typed-decisions` prototype was
    removed on 2026-11-25 because no runtime path imported it; a future
    decision-holdout harness should start from the evaluation packages.
  - Phase 3 — matched shadow evaluation: run every available candidate read-only
    beside the rules control and current-model baseline on the same versioned
    holdouts. It must not route work, approve actions, change risk, or block
    execution while evidence is collected. Score each decision class separately,
    including prompt injection, PII, RAG faithfulness, tool routing, complaint
    routing, commit type, search relevance, workflow triage, and approval-risk
    classification. Report accuracy, class balance, calibration, false approvals,
    abstention and no-answer rate, latency, resource use, cost, and escalation
    rate; aggregate averages are discovery evidence, not promotion evidence.
  - Phase 4 — per-task routing tournament: select the fastest and least costly
    candidate that clears the quality, calibration, privacy, availability, and
    resource thresholds for each decision class. Allow different agents and
    daemon lanes to use different winners. Re-evaluate on model, runtime,
    policy, hardware, or holdout changes, and retain availability-aware fallback
    order rather than a fixed Laya-to-Jev migration path.
  - Phase 5 — bounded promotion: permit only holdout-approved low-risk task
    classes with confidence and calibration thresholds, explicit abstention,
    deterministic-policy rechecks, a heavier-model or human escalation path,
    drift monitoring, per-project opt-in, visible provider attribution, and
    one-step rollback to rules. Jev and any other hosted candidate additionally
    require an explicit data policy, operator-supplied credentials, network
    approval, cost limits, and redacted inputs. Agent Workflow must remain fully
    functional without any optional model or proprietary endpoint.
  - Phase 6 — judge experiment: evaluate typed multi-criterion judging as a
    cheap first pass for agent outputs. Code-verifiable facts remain local
    deterministic checks; inconclusive, conflicting, high-risk, or weakly
    calibrated verdicts escalate to the existing evaluator or a human. A judge
    verdict alone cannot authorize writes, commands, deployments, security
    decisions, or completion claims.
  - Phase 7 — continuous challenger evaluation: periodically rerun the matched
    holdouts for active providers and newly discovered candidates, preserving
    historical receipts and alerting on drift or contradictory evidence. New
    public benchmark claims may nominate a challenger but cannot change routing
    authority without local holdout evidence and the normal promotion gate.
  - Promotion gate: require representative holdouts, no regression against the
    deterministic and current-model baselines, bounded false-approval rate,
    stable calibration, acceptable latency/cost, open-source-boundary review,
    visible dashboard attribution, reversible project-local configuration, and
    explicit approval before any decision model gains runtime authority.
  - Exit gate: publish reproducible per-task comparison receipts for rules and
    every evaluated candidate; promote only the task classes supported by
    evidence; record rejected or inconclusive candidates truthfully; and
    document fallback order, rollback, unavailability, privacy, licensing,
    hardware demand, cost, and model-update behavior.

## Roadmap Task And Bug Register

Completed and historical items in this section moved to [roadmap history](archive/roadmap-history.md) on 2026-11-25.

- [ ] Task: harden multi-machine synchronization and recovery proof.
  - Milestone: 8 Multi-Project / Multi-Machine State Plane
  - Priority: high
  - Execution order: 6
  - Status: open
  - Scope: validate background synchronization, offline fallback recovery, cross-machine path mapping, and shared-state switch-over with repeatable evidence.
  - Validation: demonstrate recovery from an unavailable shared host without split-brain writes, lost receipts, or ambiguous project identity.
  - Current evidence: shared Postgres, Redis, and object-storage fingerprints
    match. An independent standby also replayed a new breaker generation and
    expiring Redis proof key while PostgreSQL remained read-only and every
    standby monitor stayed healthy. This proves independent-host replication
    and split-brain protection, but not destructive promotion and rollback.

- [ ] Bug: recurring Codex MCP transport closes during planning or approval calls.
  - Milestone: 12 Ecosystem Fit
  - Priority: high
  - Execution order: 2 (P0 operational interrupt on recurrence; otherwise blocked on fresh client-side evidence)
  - Severity: high
  - Status: open
  - Permanent fix direction: add supervised and reconnectable MCP lifecycle diagnostics, keep stdio payloads compact, record exact launcher exit and stderr evidence, surface recovery actions in Runtime Monitor and Roadmap dashboards, and preserve CLI fallback receipts when the client-owned stdio pipe drops.
  - Current mitigation: Agent Workflow services continue running independently, the CLI fallback can complete local work, and restarting the Codex task/app creates a fresh private MCP subprocess.
  - Recovery package: `npm run runtime-monitor -- --check-mcp --write-mcp-recovery` writes `.agent-workflow/runtime/mcp/recovery/mcp-recovery.md`, `.agent-workflow/runtime/mcp/recovery/mcp-recovery.json`, and `.agent-workflow/runtime/mcp/recovery/mcp-client-recovery.sh` for repeatable local recovery without secrets or prompt bodies.
  - Done: surface the recovery package command and Runtime Monitor links directly on the Roadmap dashboard while this bug remains open.
  - Done: log metadata-only MCP command spans so runtime diagnostics can show whether the stdio pipe closed before, during, or after a launched Agent Workflow CLI operation.
  - Boundary: Agent Workflow can detect, diagnose, record, and guide recovery, but Codex owns the private stdio transport and may still close it outside this repository.

## Contribution Boundary

Before adding a roadmap item, classify it:

- Shared platform IP: orchestration, context, routing, safety, observability, evaluation, MCP/IDE integration.
- Private product IP: domain prompts, product scoring, customer data, schemas, authorization, production action policy.

Only shared platform IP belongs in this open-source roadmap. Product-specific learnings should be generalized before promotion.

## Release readiness

An item is portable (release-ready) only when all of these hold:

- [ ] Works from a clean install (no private env vars, no hardcoded hosts)
- [ ] `migrate-storage` upgrades existing databases without manual steps
- [ ] Documented in `docs/` (not just code comments)
- [ ] Covered by automated tests (`tsc` clean counts, but behavior needs tests)
- [ ] No personal paths, hostnames, or credentials in the tree

Items marked `[x]` above that do not yet meet all five are implemented but not
portable. Do not cut a release claiming them until they are.

### Explicit archival after independent coordinator verification

- [x] Provide a separate, exact human-authorized archival operation for obsolete terminal attempts after the existing independent original-requirement proof passes. Preserve statuses, receipts, grants and original contracts; retain the generic managed-run dismissal guard.
- [x] Require a fresh exact-scope intent, verified assignment, exact approved run list, current source proof and no active task or unresolved approval. Reuse the existing receipt-based view filtering without deleting history or changing acceptance.
- [ ] Publish the new archival API through a reviewed release; source-level use does not establish installed runtime adoption.

### Governed project container lifecycle

- [x] Add a reusable preview-first CLI and MCP operation for starting, stopping,
  restarting, and inspecting project-owned Compose stacks.
- [x] Isolate stacks with a stable project-scoped Compose name and retain
  project-local intent/result receipts without treating lifecycle success as
  workflow acceptance.
- [x] Reject privileged mode, host namespaces and devices, engine-socket or
  out-of-project mounts, external build/config/secret paths, explicit container
  names, unrelated services, and destructive volume removal before execution.
- [ ] Publish and verify the capability from a clean installed runtime; source
  completion does not establish release or installed-runtime adoption.

## Scoped native PTY fixture verification — 2026-10-27

- [x] Add default-off exact-recipe native PTY capability for isolated macOS commands, using kernel per-allocation grants rather than all-terminal write access.
- [x] Prove real allocation and denial of unrelated PTY, direct and descendant source writes, and missing/near recipe grants.
- [ ] Adopt the validated capability through maintained runtime integrity/release and original-run recovery before claiming installed independent acceptance.

See [scoped native PTY fixtures](scoped-native-pty.md). No deployment or existing approval boundary changes are implied.

### Local deployment freshness and coordinated schema upgrades

- [x] Serialize framework schema migrators with a shared advisory lock, short lock waits and bounded transient retries; restore session settings and release ownership on failure.
- [x] Expose optional, read-only deployment freshness from a local status file through `/api/deployment-status` and a periodically refreshed dashboard indicator. Invalid or stale evidence remains visibly unknown/stale.
- [x] Cover real concurrent PostgreSQL readers, competing migrators, exhausted retries, permanent errors, status validation and safe text rendering with regression tests.
- Deployment overlays own host enrollment, commit watching, local source transfer, backup, activation and rollback. Shared framework files contain no private deployment identities or paths.
- Configure the optional dashboard indicator with `AGENTFLOW_DEPLOYMENT_STATUS_PATH` pointing to a trusted controller-owned JSON file. Accepted fields are `phase`, `sourceRevision`, `installedRevision`, `commitsBehind`, `lastAttemptAt`, `updatedAt`, and `blocker`; files over 16 KiB, malformed records and evidence older than five minutes are never presented as fresh. The endpoint exposes no other file/configuration fields.
