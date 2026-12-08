# Cost per independently accepted result

Freeze a real-task cohort before comparing routes. Preserve every related run,
including failed attempts, retries, cancellations, replacement runs and outside
repairs. Record human rework in minutes, including zero only when observed.
Do not turn missing telemetry or subscription allowance into zero USD cost.

`buildCostCohortReport` in `packages/run-reporter/src/cohort-cost.ts` reports a
cohort without discarding unsuccessful work. Callers supply body-free run and
attempt projections with stable frozen task IDs across replacement runs, explicit
inventory/lineage completeness, and run IDs from
canonical independent acceptance verification. Completion, positive feedback,
a candidate's claim and an authorization to review are not independent
acceptance. The reporting function does not authenticate these inputs or grant
execution, acceptance, approval or promotion authority.

Accepted replacement runs for the same task count as one result.
Provider attempt IDs deduplicate repeated receipt snapshots. Conflicting
observations and attempts outside the enrolled runs are rejected. Skipped
routes are counted separately from dispatched attempts. Retry ordinals count
executor retries; a missing ordinal stays unknown. Every dispatched attempt
contributes to the cost numerator, including unsuccessful runs. Reported and
estimated cost coverage are separate. Estimates remain accounting subtotals;
they do not become measured provider cost or a complete baseline. In particular,
API-equivalent pricing for a subscription route is not observed USD spending.
Unknown attempt cost makes the complete
provider total unavailable; known subtotals remain visible. An incomplete
attempt inventory also withholds the complete total.

The provider cost per independently accepted result divides the complete
reported provider total by the independently accepted count only when the cohort lineage
is complete and that count is nonzero. Human rework is reported separately in
minutes per accepted result, with no invented hourly rate. Missing rework
withholds that complete metric. Estimated accounting subtotals are not invoice measurements. A complete baseline
still requires review of the cohort's representativeness and source evidence.

Keep private enrollment, task identities, provider receipts, acceptance evidence
and measured baseline artifacts outside the public source. A useful baseline
records its exact source revision, frozen run list, observation time, verifier
references and known gaps. If acceptance, attempt inventory, replacement lineage
or human effort is missing, publish an incomplete baseline with those gaps;
do not report a savings percentage or silently choose a successful subset.
