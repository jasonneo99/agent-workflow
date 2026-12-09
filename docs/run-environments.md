# Per-run execution environments

An owning project can select a reproducible environment for each run, workflow,
stage or command. Required installations enforce the prepared execution path
for every new run; projects must declare profiles and the exact environment
capability before source execution. A profile
prepares the toolchain and dependencies; it does not authorize an otherwise
blocked command, replay an older run, or accept a product requirement.

See [prepared execution and queue reprocessing](workflow-rollout.md) for rollout,
isolated workspaces and paused preparation entries.

## Default profile for new projects

`npm run init-project -- --project <dir>` (enterprise profile) writes a safe
default when it creates `.agent-workflow/project.yaml` and the project has a
supported behavioral test contract:

| Detected | Test command | Verification format |
|---|---|---|
| `package.json` whose `test` script runs `node --test` | `npm test` | `node-test` |
| Python with pytest (`[tool.pytest…]`, `pytest.ini`, `conftest.py` or `pytest` in requirements) | `python3 -m pytest` | `pytest` |
| Python with `tests/test_*.py` modules and no pytest | `python3 -m unittest discover` | `unittest` |

The default is a `native` profile for this host's exact platform, for example
`darwin/arm64`. It uses the toolchain already installed, inside the existing
command sandbox. It has no setup steps, no build network and no services, and
installs nothing. Its readiness probe is `node --version` or
`python3 --version`. Its source paths are the existing project directories
and the files the project's read policy allows. It becomes `default_profile`.

`actions.allowed_commands` is replaced with only:

- Agent Workflow's `environments` and `repair-checkpoint` capabilities, which
  source-changing workflows require;
- the readiness probe and the test command;
- `npm run build`, `npm run typecheck` and `npm run lint` when those scripts
  exist, or `python3 -m mypy .` and `python3 -m ruff check .` when mypy or
  ruff is configured.

Deploys, publishing, package installs and other scripts are not allowed. The
template's blocked commands, including `git push *`, stay in place. Commands
trusted for every project on a host are still added at load time.

Other stacks get no profile. This includes Jest, Vitest, Go, a missing test
script, or a host without a native platform target. `init-project` prints why
and leaves the policy unchanged. An existing `project.yaml` is never rewritten
unless `--force` replaces it. Declare a profile yourself as described below,
for example a container profile with a pinned image.

## Queue-time admission

A new source-changing item for a project whose pipeline is required is
checked when it is queued, not after a worker leases it. One check covers
every preparation prerequisite:

- the repair-commit capability (`execution.repair_commits.enabled` and the
  exact `repair-checkpoint` allowlist entry);
- a declared `execution.environments` profile;
- the `environments` capability;
- a literal, allowlisted behavioral test command for the default profile;
- at least one `actions.allowed_write_paths` entry.

If any is missing, the item is rejected with one message that lists every
gap and the exact fix for each. Recovery and other internal callers keep their
own admission rules.

Host problems are not item problems. When preparation finds Docker
unreachable or its context missing, the task waits on the host: it is queued
again with a bounded backoff (1, 2, 5, 10 and 20 minutes, then every 30
minutes, about 4.5 hours in all) and resumes automatically when the host
answers. Each wait records a `stage_waiting_on_host` receipt, and the first
wait for a host and issue in six hours records one `host_readiness_alert`.
After the schedule is exhausted the item blocks with the host reason.

## Upgrade an existing project

Projects created before the default profile existed can opt in:

```bash
npm run agentflow -- project upgrade --project <dir>
npm run agentflow -- project upgrade --project <dir> --write
```

Without `--write` it only prints the admission gaps and the planned changes.
With `--write` it adds the native default profile when none is declared,
enables repair commits, and appends the missing capability, readiness and test
commands to `actions.allowed_commands`. It never removes or replaces an
existing allowed command, blocked command, write path or comment, and it
leaves a capability that `blocked_commands` blocks to the owner.

## Configure a profile

Merge an `execution.environments` section into the project's existing
`.agent-workflow/project.yaml`. Use a real immutable base-image digest resolved
from the trusted registry. The digest below is an illustrative placeholder.

```yaml
execution:
  environments:
    docker_context: default
    default_profile: node-tests
    profiles:
      node-tests:
        kind: container
        platform: linux/amd64
        image: node:22-bookworm-slim@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
        source_paths: [src, tests]
        dependency_paths: [package.json, package-lock.json]
        setup:
          - [npm, ci, --ignore-scripts]
        build_network: default
        readiness:
          - argv: [node, --version]
            expect_output: v22.
          - argv: [npm, ls, --omit=optional]
        verification:
          - commands: [node --test tests/example.test.js]
            format: node-test
            minimum_tests: 1
        limits:
          cpus: 2
          memory_mb: 2048
          pids: 256
          timeout_ms: 120000
          preparation_timeout_ms: 600000
    selectors:
      - profile: node-tests
        workflow: build-feature
        stage: verify
        command: node --test *
actions:
  allowed_commands:
    - npm run agentflow -- environments *
    - node --test tests/example.test.js
```

These are merge fragments, not instructions to replace an existing policy.
Preparation and execution share a frozen total deadline capped by the owning
project's `actions.command_timeout_ms`. Every individual operation is also
bounded by the profile timeout. Increase the project budget explicitly when a
dependency build legitimately needs longer; readiness never creates an extra
unbounded execution window.

Profiles can contain Python, Node, browsers, compilers and other tools supported
by their pinned base image and locked setup inputs. For example, a numerical
profile can copy a hash-locked requirements file, run
`[python3, -m, pip, install, --require-hashes, -r, requirements-test.txt]` during
image preparation, and require `[python3, -c, "import numpy; import cv2"]` before
the actual test command. No package is installed on the host.

## Preview and execute

```bash
npm run agentflow -- environments --project templates/project --run example-repair --profile node-tests --command 'node --test tests/example.test.js'
npm run agentflow -- environments --project templates/project --run example-repair --profile node-tests --command 'node --test tests/example.test.js' --execute --json
npm run agentflow -- environments --project templates/project --run example-verifier --reuse-run example-repair --profile node-tests --command 'node --test tests/example.test.js' --verify --execute --json
```

Preview reads only explicitly declared, policy-readable files. It does not
contact Docker, install packages or create runtime files. `--execute` uses the
existing project command allowlist in addition to the environment capability.
The MCP equivalent is `agentflow_environments` with the same fields.

The governed worker supplies the real run, task, workflow and stage identities
when executing requested commands. The first matching selector wins; an explicit
CLI profile overrides selectors, then the default applies. A project can define
an exact `run` selector for an individual task. Undeclared profiles are rejected.
Profiles and selectors are trusted project policy, not free-form model arguments.

Declare every input consumed by the selected verification command. A full
repository suite may read policies, schemas, migration catalogs, evaluation
fixtures and CI definitions outside the implementation directories. Include
those directories in `source_paths`. When `source_extensions` filters binary
assets, list the exact required assets in `fixture_paths`; do not copy private
configuration or the host's Git metadata to make a test pass. Tests that need
Git should create a disposable repository, and tests that mock OS identity
should supply a synthetic identity rather than require a host account entry.
Readiness proves tool and service availability; only the actual test command
proves its collection and assertions. Preserve a failed full-suite result even
when a focused test passes.

Tracked files that `source_extensions` leaves out are listed in the plan and
environment evidence as `excludedSourceFiles`. A container profile refuses to
prepare when the excluded files include a TypeScript declaration (`.d.ts`,
`.d.mts`, `.d.cts`) or a code module that kept code imports by a relative path;
the message names the extension to add.
It also refuses when a kept test file (under `tests/`, `test/` or
`__tests__/`, or named `test_*`, `*_test.*`, `*.test.*` or `*.spec.*`) quotes
the exact project-relative path of an excluded file, such as an extensionless
script a test opens; the message names the file, the test that loads it, and
the fix (list the path in `source_paths`, or add its extension). A path listed
explicitly in `source_paths` is kept and no longer reported as excluded.

Run workspaces check out each Git submodule at the commit the source tree
pins, cloning only from the canonical checkout's local copy (no network fetch,
no change to shared Git configuration). Preparation stops with the command to
run when a pinned commit is not available locally. Tracked files of a
checked-out submodule are source like any other file when they fall under a
profile's `source_paths`; they must match the pin, so a canonical submodule
checked out at another commit is refused rather than copied.

Environment verification patterns select the parser for a literal command;
they are not commands to expand and execute. Prepared authoring and independent
verification both use the source-scoped recipes selected by the runtime. The
candidate prompt lists those literal checks explicitly. A profile catalog must
not add a whole-suite requirement when an exact source recipe applies; an
explicit original requirement to run the full suite remains required.

`baseline_profile` optionally names the source baseline used during prepared
source planning and verification-command selection, including before a task has
identified individual files. It must name a declared profile. It grants no
command fallback: each baseline check still needs a matching command selector
or the existing `default_profile`. A project may set a baseline and exact check
selectors while omitting the default, so unrelated native commands remain
unmatched. When no baseline is declared, existing default behavior is preserved.
Only profiles selected for the required checks receive readiness probes;
declaring another platform profile does not make its toolchain required.

An owner-declared literal verification recipe applies when the task's source
scope intersects its declared source or test paths. Its complete source and test inputs
must be bound to the selected environment, and its commands must remain allowed
and declared behavioral checks there. Unchanged test inputs need no write grant;
the recipe never expands the task's authorized writes. Covered paths use that
runner, while uncovered paths retain focused command inference.

An authoring stage that is neither a verifier nor a repair commit narrows its
required checks to recipes only when declared recipes cover every path the run
has written; Markdown notes carry no behavior and do not count. If any written
code path is uncovered, or nothing has been written yet, the stage keeps the
profile's checks, including any full suite. This lets a project whose full suite
cannot run on a host still author covered changes against focused checks.
The stage prompt's required-verification section lists each usable recipe's
covered paths and focused checks as an exception to the full list, so the agent
knows which checks suffice before it writes.

## Reproducibility and isolation

- The recipe includes the normalized profile, Docker context, pinned base image,
  setup arguments, dependency bytes and executable modes. The first use freezes
  that recipe for its run/profile. A changed dependency or recipe requires a new
  authorized run; an existing recipe is never overwritten.
- Source bytes, paths, sizes and executable modes identify a separate immutable
  candidate snapshot. Source edits generate another candidate image while the
  declared dependency recipe stays fixed. Dependency layers are built before
  source layers so Docker can reuse unchanged installation work.
- Every dependency probe and requested command gets a fresh container from the
  exact inspected image ID. Image labels, OS and CPU architecture must match the
  resolved snapshot. A cache tag alone is insufficient evidence.
- Containers run without host bind mounts, engine sockets, host credentials,
  privileged mode, added capabilities or inherited host variables. CPU, memory,
  PID, time, source size, file count and captured output are bounded. The
  supervisor retains authority and rechecks it before each Docker operation.
- Each command container gets `HOME=/tmp/agentflow-home`, a private in-memory
  tmpfs owned by the sandbox user and sized to half the memory limit, so npm,
  pip and similar tools can write their caches. It is discarded with the
  container; nothing is written to the host. A profile `env` value for `HOME`
  takes precedence.
- Runtime execution has no network by default. Optional pinned test services
  share a new internal network with no published host ports. Profiles may supply
  literal test-only environment values. Host variables are never interpolated.
- Cleanup addresses only the container/network IDs created by this attempt.
  Cleanup failure blocks the result and leaves diagnostic evidence. Cached images
  remain available for exact reproduction; no global image or volume prune runs.

Sources cannot escape through symlinks. Private configuration, `.env` files,
credentials, Git metadata, workflow runtime records and installed dependency
directories are excluded. Project read restrictions still apply. Build inputs
are copied into a bounded temporary context and removed after execution.

## Supporting test services

Add a `services` map to a container profile. Each service needs a pinned image,
an unprivileged numeric `user`, literal test-only `env` values and a readiness
probe. An optional `argv` supplies image command arguments. The map key becomes
the service's DNS alias on the isolated internal network; task `env` values can
refer to that alias. No real production database or host service is attached.

Readiness probes support bounded `attempts` and `interval_ms` fields for startup
latency. The same frozen total deadline applies to every retry. A missing library,
failed version check or unavailable service stops the requested task command.

Required source pipelines run readiness before the first model call of each
stage, using the profiles selected by their literal verification commands.
The same environment lifecycle, scoped native execution, authority checks,
deadlines and owned-resource cleanup apply. A readiness-only receipt records
`operation: readiness`; it executes no candidate command and contains no
verification result. Candidate checks and independent verification still run
fresh. Declare baseline files, dependency manifests and neutral test fixtures
in the existing source, dependency and fixture paths. Readiness probes should
check every required runtime dependency; the framework does not infer imports
or install missing host tools. A new authorized file beneath an existing source
root does not have to exist before an author creates it.

`npm run agentflow` and direct `agentflow` invocations are controller operations,
not model-requestable commands. Exact environment and checkpoint capability
tokens remain required by the runtime but are omitted from worker command lists;
broad command wildcards do not override this boundary. Workers request the
underlying authorized behavioral check and consume supplied workflow evidence.

An optional stage pattern `requires_source_writes: true` declares an authoring
prerequisite without granting writes. It requires a write-capable role and a
nonempty effective write grant before inference. Generated test-authoring stages
declare it; read-only test review and legitimate no-change tasks do not. Existing
snapshots without the optional field remain unchanged. Every actual write still
passes exact task scope, current policy, source binding and ownership checks.

## Matching native platforms

Use `kind: native` and an exact platform such as `darwin/arm64` for tools that
require a matching host. Native profiles require an already installed toolchain;
automatic installation, task environment overrides and container services are
not supported on that backend. Every native readiness command must itself be
project-allowlisted and uses the existing command-write sandbox. A platform
mismatch is a hold, never an unsandboxed fallback from a failed container.

## Evidence and verification

Immutable recipe bindings and per-attempt JSON receipts live under
`.agent-workflow/runtime/run-environments/<run>/<profile>/`. Receipts contain the
source manifest, recipe/dependency hashes, inspected image ID, readiness results,
command output, timing, cleanup status and actual test counts.

Verification contracts support Node test summaries, Python unittest and pytest.
A process exit of zero does not pass a required test contract. Empty, skipped,
failed, cancelled, deselected, todo, ambiguous or truncated collection remains
unverified. An exact `expected_tests` count can additionally pin the collection.
Owner-declared wrapper and absolute-interpreter commands use the selected
profile's declared parser. Stored acceptance recomputes the raw result under the
frozen profile rather than trusting reported passing counts. Pytest warnings
and successful subtests do not increase the primary test count; nonpassing
subtests and unknown or ambiguous summaries remain unverified.
Independent verification uses a fresh attempt/run/task and compares the source
and frozen recipe; a prior run's receipt never grants execution authority.

Container source tests establish source behavior on the declared platform.
Installed, deployed, hardware, native GUI and human acceptance remain separate
requirements. See [repair commit checkpoints](repair-commit-process.md) for
committing candidates before independent verification.

The source preparation artifact describes its source-phase scope and separately
lists delivery capabilities it has not qualified. Its pending deliverables are
copied only from the enrolled acceptance contract; a source-only task acquires
no deployment requirement. Readiness or source success never promotes an
installation, launch or visible-UI requirement to accepted, grants delivery
authority, or replaces the original task's completion gates.

### Pre-change verification baseline

A repair stage's first run of each verification command on its clean parent
revision, before the run has written anything, is that command's baseline. It
costs no extra execution, because it reuses a check the stage already ran.
A prepared source-changing implement stage records the same baseline for its
run's required checks: when its first round would write, those checks run once
on the clean run workspace first, even if the round did not ask for them.
The baseline keeps the failing tests' names and failure lines on the command's
action result (`baselineObservation`). A failing baseline run does not count
against the stage, because it precedes every write. When a command's output
exceeds `max_output_chars` and its middle is cut, the runner still keeps every
line that names a failing test from the full streams (`failureLines`, up to
20,000 characters), locally and in containers, so a long log still gives an
exact list. A baseline that timed out, names no failing test, or whose kept
failure list itself overflowed is recorded as `verification_baseline_unusable`
and waives nothing.

A later failure of the same command is then classified:

- **New failures or failures in touched files** belong to the item and block it
  as before. A unittest name such as `tests.test_app.AppTests.test_x` counts as
  in the touched file `tests/test_app.py`. The block reason names those tests
  and counts the older ones.
- **Only pre-existing failures** are recorded as `preexisting_test_failures`
  and flag the project once per failure set with a
  `project_test_suite_repair_needed` receipt (a "fix the test suite" item; it
  never queues work by itself). The command is waived from the completion
  gates only when another verification command, usually the focused test for
  the touched files, passed for the current source. Without that passing
  evidence the item still blocks, and the reason says the failures pre-date it.
- **Anything that cannot be compared exactly** (no baseline, timeouts,
  cut output whose failure lines were not all kept, failures that cannot be
  identified by test name) stays the item's failure.

An item whose fix is already present, whose focused tests pass and which
changes nothing therefore completes as a verified no-change result even when
the wider suite has unrelated failures. A repair stage that writes before
running a check, or any stage once the run has written, has no baseline for it,
so that check's failures stay the item's.

### Refused commands that do not block a stage

A refused command blocks its stage until it has a successful receipt, with two
exceptions, recorded together in one advisory receipt for the stage:

- a refused read-only command (`read_rejection_advisory`), because nothing it
  could have changed is left undone;
- a refused local Git change that the prepared runtime owns, such as
  `git submodule update`, `add`, `commit`, `checkout`, `reset` or `stash`
  (`runtime_git_rejection_advisory` when it is the only kind). Nothing ran, and
  the runtime checks out submodules and stages, commits and integrates the
  run's writes itself. The agent sees the refusal in its round's results.

A refusal by a project's blocked pattern, a command outside the allowlist, a
remote effect such as `git push`, a global Git option such as `git -c`, and any
pending approval still block.
