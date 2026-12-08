#!/usr/bin/env bash
set -euo pipefail

SMOKE_TEMP_ROOT=""
if [[ -n "${AGENTFLOW_SMOKE_PROJECT:-}" ]]; then
  PROJECT_DIR="$AGENTFLOW_SMOKE_PROJECT"
else
  SMOKE_TEMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/agentflow-smoke-project.XXXXXX")"
  PROJECT_DIR="$SMOKE_TEMP_ROOT/project"
  mkdir -p "$PROJECT_DIR"
  cp -R templates/project/. "$PROJECT_DIR/"
fi
trap 'if [[ -n "$SMOKE_TEMP_ROOT" ]]; then rm -rf "$SMOKE_TEMP_ROOT"; fi' EXIT
# Exercise enterprise storage and governed project-artifact writes without
# pretending the generic template has selected a source execution environment.
WORKFLOW="${AGENTFLOW_SMOKE_WORKFLOW:-maintain-context}"
TASK="${AGENTFLOW_SMOKE_TASK:-Smoke test portable agent workflow}"
PROVIDER="${AGENTFLOW_SMOKE_PROVIDER:-mock}"

retry() {
  local attempts="$1"
  local delay_seconds="$2"
  shift 2

  for attempt in $(seq 1 "$attempts"); do
    if "$@"; then
      return 0
    fi

    if [[ "$attempt" == "$attempts" ]]; then
      echo "Command failed after $attempts attempts: $*" >&2
      return 1
    fi

    echo "Command failed, retrying in ${delay_seconds}s ($attempt/$attempts): $*" >&2
    sleep "$delay_seconds"
  done
}

# Bootstrap first: its retry also waits for the services to start, and doctor
# reports unregistered definitions as missing on a fresh database.
echo "==> Bootstrap registry"
retry 10 2 npm run bootstrap-storage

echo "==> Doctor"
retry 10 2 npm run doctor

echo "==> Validate definitions"
npm run validate

echo "==> Index smoke project"
npm run index-project -- --project "$PROJECT_DIR"

echo "==> Compile workflow brief"
npm run compile -- --workflow "$WORKFLOW" --project "$PROJECT_DIR" --task "$TASK" >/tmp/agentflow-smoke-compiled-brief.md

echo "==> Queue workflow run"
RUN_OUTPUT="$(npm run agentflow -- run "$WORKFLOW" --project "$PROJECT_DIR" --task "$TASK" --no-brief)"
echo "$RUN_OUTPUT"
RUN_ID="$(printf '%s\n' "$RUN_OUTPUT" | awk '/Queued workflow run/ {print $4}')"

if [[ -z "$RUN_ID" ]]; then
  echo "Could not parse queued workflow run id." >&2
  exit 1
fi

echo "==> Execute worker with provider: $PROVIDER"
DEFAULT_MODEL_PROVIDER="$PROVIDER" npm run worker -- --limit 12

echo "==> Inspect workflow run"
RUN_STATUS="$(npm run agentflow -- status --run "$RUN_ID" --artifacts)"
echo "$RUN_STATUS"

if ! printf '%s\n' "$RUN_STATUS" | grep -q "^$RUN_ID completed "; then
  echo "Smoke workflow did not complete: $RUN_ID" >&2
  exit 1
fi

echo "==> Template project checks"
npm test --prefix "$PROJECT_DIR"
npm run typecheck --prefix "$PROJECT_DIR"
npm run lint --prefix "$PROJECT_DIR"

echo "==> Export run report"
EXPORT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agentflow-smoke-export.XXXXXX")"
npm run export-run -- --run "$RUN_ID" --out "$EXPORT_DIR"
test -s "$EXPORT_DIR/$RUN_ID.md"
test -s "$EXPORT_DIR/$RUN_ID.json"

echo "Smoke passed: $RUN_ID"
