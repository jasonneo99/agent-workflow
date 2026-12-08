# Durable Provider Fallback

Agent Workflow owns provider fallback inside the workflow engine. Assistant clients,
MCP callers, and dashboards submit one idempotent workflow request; they must not
retry prompts or choose replacement credentials themselves.

## Failure policy

Failures are classified as `provider_outage`, `rate_limited`,
`model_unavailable`, `authentication`, `account_quota`, `configuration`, or
`unknown`. Outages and rate limits receive a bounded retry. Model unavailability
advances to the next configured candidate. Authentication and configuration
failures stop immediately and are never silently routed.

An `unknown` failure that was not classified from a typed diagnostic is
treated as possibly transient: it is retried once (never more, whatever
`maxRetries` says) and counts toward this host's local circuit, so a provider
that keeps failing the same unexplained way cools down on that host instead of
being called for every item. The shared, account-wide availability record is
not changed by unknown failures. Its message keeps a redacted excerpt of the
underlying error (`Provider execution failed. Detail: ...`, at most 300
characters, with credentials, tokens, long secrets, emails and host paths
removed) so the receipt says what went wrong.

Before any provider call, stage input is fitted to a budget of
`AGENTFLOW_STAGE_INPUT_BUDGET_CHARS` characters (default 90% of the provider
limit). Only re-fetchable or historical context is shortened, in this order:
earlier copies or ranges of a file that was read again later, the largest older
file reads, full prior-stage artifacts (their summaries stay), memory context,
older receipts, and last the most recent file reads. Shortened reads are
replaced by a note telling the agent to read the file again if it still needs
it. The task, agent prompt, stage goal, compiled brief, project policy,
acceptance contract and required verification commands are never changed. Each
trim is recorded as a `stage_input_trimmed` receipt with its sections and sizes.

Stage input still larger than `AGENTFLOW_PROVIDER_MAX_INPUT_CHARS` characters of
serialized input (default 1,000,000) after trimming fails as `input_too_large`
before any provider is called, naming its largest sections. It is not retried or
routed; narrow the task or source scope.

The dashboard's built-in worker ("process" and run-and-watch actions) applies
the same provider readiness check as the supervised worker: it only routes to
providers whose readiness probe passed on this host. The probe result is reused
for five minutes.

### Recurring batches

A recurring batch is the same workflow queued for the same project by the same
requester and channel on consecutive days. When it ran on each of the previous
two days and every run failed or blocked, new user items for that batch are
refused at enqueue with the reason and the resume command, until a run of the
batch completes or the owner runs:

```bash
npm run agentflow -- recurring-batch resume --project <dir> --workflow <id>
```

Within a batch, an item whose task text matches (ignoring case and spacing) an
earlier item that is still failed or blocked is not queued again; the refusal
names that run. It counts again once that run is dismissed, withdrawn or
replaced, or once the same task completes in a later run.

Account quota exhaustion is a visible policy condition. It advances only when
`allowQuotaFallback` is explicitly true and the next candidate has both
`fleetApproved: true` and a non-empty `dataPolicy`. This proves policy intent; it
does not provision credentials or approve a new data processor.

```env
AGENTFLOW_PROVIDER_FALLBACK_POLICY={"chains":{"openai":[{"provider":"local","model":"example-model","fleetApproved":true,"dataPolicy":"private-local"},{"provider":"anthropic","fleetApproved":true,"dataPolicy":"approved-hosted"}]},"maxRetries":1,"circuitFailureThreshold":3,"circuitCooldownMs":60000,"allowQuotaFallback":false}
```

`AGENTFLOW_FALLBACK_PROVIDER` remains the compatibility setting for one quality
fallback provider. The JSON policy controls execution failures. Circuit state is
stored as metadata in `.agent-workflow/runtime/provider-circuits.json` by default;
it contains provider/model labels, failure counts, and timestamps, never prompts,
responses, credentials, or provider error bodies. It is local to each host.

Every attempt has a deterministic SHA-256 identity bound to run ID, task ID,
provider, model, and bounded attempt number. Successful and failed `model_route`
receipts report the requested route, actual provider/model, classification,
fallback use, latency, and attempts. The same `StageExecutionInput` is reused for
every attempt, preserving the workflow task and downstream action idempotency
boundary.

## Pinned free/local dispatch qualification

Operators can constrain a qualification worker with
`AGENTFLOW_PROVIDER_DISPATCH_ALLOWLIST`, an array of exact compatible-provider,
base URL and model rules. Leave it unset to preserve existing routing. An empty
array denies every live provider; malformed or blank configuration fails closed.

```env
AGENTFLOW_PROVIDER_DISPATCH_ALLOWLIST=[{"provider":"local","baseURL":"http://localhost:11434/v1","models":["example-local-model"]},{"provider":"openrouter","baseURL":"https://openrouter.ai/api/v1","models":["example/model:free"]}]
```

These are neutral examples, not currently available or qualified models. Pin
models and endpoints only after reviewing the processor and cost evidence.
The setting makes no price, privacy or availability claim. A provider named
`local` is not proof that its configured server is local.

Factory construction rejects unlisted providers, including legacy quality
fallbacks. Compatible adapters also check their endpoint before catalog access
and their resolved model before stage or summary prompts. A tier setting,
model override, automatic catalog choice, approved quota fallback or route
receipt cannot widen the allowlist. Rules are reread for each dispatch, so a
previously constructed adapter cannot retain a revoked rule. Endpoint rules
must use HTTP(S), without credentials, query strings or fragments; model names
must be exact, without wildcards. Pinned calls reject HTTP redirects. Native CLI and other adapters without this
pinning contract are rejected while the setting is enabled. Mock execution
remains available for deterministic checks.

The setting is trusted operator configuration, not a model request field or an
approval grant. Protect its environment and credentials separately. It does not
confine hostile worker code, prove independent monitoring, install policy on
running services, or promote a route. Qualify actual workers and their redacted
dispatch receipts separately before acceptance.

Compatible stage and summary calls record operation, requested model, recipient,
usage and failure category without source bodies. Stage calls also record
run/task/stage/workflow identity. SDK retries are disabled: the executor owns
bounded stage retries, and a summary failure surfaces to its caller.

Compatible summary calls also require a nonblank summary in the parsed response.
Empty or malformed output raises `PROVIDER_SUMMARY_INVALID` rather than returning
an empty refined result. Its single egress observation records `invalid_output`,
the recipient and available usage; it retains no response body. HTTP success
alone is not successful refinement, and this validation starts no hidden retry.

## Assistant client contract

A compatible assistant calls the existing authenticated queue endpoint exactly
once per user intent:

```http
POST /api/server-queue
Authorization: Bearer <server token>
Content-Type: application/json

{
  "projectId": "<registered project id>",
  "workflow": "<allowed workflow id>",
  "task": "<bounded task text>",
  "actor": "<registered actor>",
  "actorRole": "<authorized role>",
  "idempotencyKey": "<stable client-generated key>",
  "execute": true
}
```

The caller retains the same idempotency key when reconnecting or checking the
result. Agent Workflow selects providers, applies retry/fallback policy, records
receipts, and exposes the provider actually used. Provider credentials, fleet
approval, and data-policy configuration remain operator-owned private settings.
