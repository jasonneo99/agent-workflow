import { createHash, randomUUID } from "node:crypto";
import { APIConnectionTimeoutError } from "openai";
import fs from "node:fs/promises";
import path from "node:path";
import type { ModelProvider, StageExecutionInput, StageExecutionOutput } from "./types.js";
import { fitStageInputToBudget, largestStageInputSections, stageInputBudget, type StageInputBudgetResult } from "./input-budget.js";

export type ProviderFailureKind = "provider_outage" | "rate_limited" | "model_unavailable" | "authentication" | "account_quota" | "configuration" | "input_too_large" | "refusal" | "unverified_output" | "unknown";
export interface ProviderFallbackCandidate { provider: string; model?: string; fleetApproved?: boolean; dataPolicy?: string; }
export interface ProviderFallbackAttempt { provider: string; model?: string; attempt: number; attemptId: string; latencyMs?: number; outcome: "completed" | "failed" | "skipped"; failureKind?: ProviderFailureKind; reason?: string; }
export interface ProviderFallbackPolicy { chains: Record<string, ProviderFallbackCandidate[]>; maxRetries: number; circuitFailureThreshold: number; circuitCooldownMs: number; allowQuotaFallback: boolean; }
export interface ProviderFallbackResult { output: StageExecutionOutput; requestedProvider: string; actualProvider: string; actualModel?: string; fallbackUsed: boolean; attempts: ProviderFallbackAttempt[]; }

type CircuitState = { failures: number; openedAt?: number; failureKind?: ProviderFailureKind };
const circuits = new Map<string, CircuitState>();
const loadedCircuitPaths = new Set<string>();
let circuitWrite = Promise.resolve();

export class ProviderExecutionError extends Error {
  attempts: ProviderFallbackAttempt[] = [];
  /** An unclassified failure that may be transient: retried once and counted
   * toward this host's circuit. Typed diagnostics never set it. */
  transient = false;
  constructor(public readonly kind: ProviderFailureKind, message: string, public readonly status?: number, public readonly code?: string) {
    super(message);
    this.name = "ProviderExecutionError";
  }
}

export function classifyProviderFailure(error: unknown): ProviderExecutionError {
  if (error instanceof ProviderExecutionError) return error;
  const candidate = error as { status?: unknown; statusCode?: unknown; code?: unknown; error?: { code?: unknown; type?: unknown }; message?: unknown; retryable?: unknown; diagnostic?: unknown };
  const status = numberValue(candidate?.status ?? candidate?.statusCode);
  const code = stringValue(candidate?.code ?? candidate?.error?.code ?? candidate?.error?.type).toLowerCase();
  const message = stringValue(candidate?.message ?? error).toLowerCase();
  const label = `${code} ${message}`;
  if (["content_policy_violation", "content_filter", "safety_violation"].includes(code)) return new ProviderExecutionError("refusal", "Provider explicitly refused this request; operator review is required.", status, code);
  const codexDiagnostic = readCodexDiagnostic(candidate?.diagnostic);
  if (codexDiagnostic) {
    const kind = codexDiagnosticKind(codexDiagnostic.category);
    // The executor records failure.message in the run receipt: carry the
    // redacted stderr excerpt so the evidence survives instead of being
    // hashed away (2026-10-01 Codex diagnostic).
    const exitInfo = codexDiagnostic.exitCode !== undefined
      ? ` [exit ${codexDiagnostic.exitCode}]`
      : codexDiagnostic.signal ? ` [${codexDiagnostic.signal}]` : "";
    const detail = kind !== "unverified_output" && codexDiagnostic.stderrExcerpt ? ` Detail: ${codexDiagnostic.stderrExcerpt.slice(0, 500)}` : "";
    return new ProviderExecutionError(kind, `Codex CLI ${codexDiagnostic.category.replaceAll("_", " ")}${exitInfo} (diagnostic ${codexDiagnostic.digest.slice(0, 12)}).${detail}`, status, code);
  }
  if (error instanceof APIConnectionTimeoutError) return new ProviderExecutionError("provider_outage", "Provider request timed out.", status, code);
  if (status === 401 || status === 403 || /invalid[_ -]?api[_ -]?key|unauthorized|authentication|credential/.test(label)) return new ProviderExecutionError("authentication", "Provider authentication failed.", status, code);
  if (status === 402 || /billing_not_configured|billing verification failed|insufficient_quota|billing[_ -]?hard[_ -]?limit|credit balance|exceeded.*quota|quota.*exhaust/.test(label)) return new ProviderExecutionError("account_quota", "Provider billing is not configured or account quota is exhausted.", status, code);
  if (status === 429 || /rate[_ -]?limit|too many requests|throttl/.test(label)) return new ProviderExecutionError("rate_limited", "Provider rate limit was reached.", status, code);
  if (status === 404 || /model.*(not found|unavailable|does not exist|unsupported)|deployment.*not found/.test(label)) return new ProviderExecutionError("model_unavailable", "Requested provider model is unavailable.", status, code);
  if (candidate?.retryable === true || (status !== undefined && status >= 500) || /econnreset|econnrefused|enotfound|etimedout|connection error|fetch failed|socket hang up|service unavailable/.test(label)) return new ProviderExecutionError("provider_outage", "Provider service is unavailable.", status, code);
  if (/required when default_model_provider|is not configured|required environment|missing configuration|unsupported provider adapter/.test(label)) return new ProviderExecutionError("configuration", "Provider configuration is incomplete.", status, code);
  // Keep a bounded, redacted excerpt of the underlying error so the receipt
  // says what failed; secrets, credentials, emails and host paths are removed.
  const rawCode = stringValue(candidate?.code ?? candidate?.error?.code ?? candidate?.error?.type);
  const rawDetail = [rawCode ? `code ${rawCode}` : "", status !== undefined ? `status ${status}` : "", stringValue(candidate?.message ?? error)]
    .filter(Boolean).join("; ");
  const detail = redactProviderDetail(rawDetail);
  const unknown = new ProviderExecutionError("unknown", `Provider execution failed.${detail ? ` Detail: ${detail}` : ""}`, status, code);
  unknown.transient = true;
  return unknown;
}

/** A bounded provider error excerpt without credentials, emails or host paths. */
export function redactProviderDetail(value: string, maxLength = 300): string {
  return value
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, "[email]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 [redacted]")
    .replace(/\b(api[_-]?key|access[_-]?token|token|secret|password|passwd|authorization|cookie|session)(["']?\s*[:=]\s*["']?)[^\s"',;]+/giu, "$1$2[redacted]")
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{6,}/gu, "[redacted]")
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/gu, "[redacted]")
    .replace(/(?:[A-Za-z]:\\|~\/|\/(?:Users|home|private|var|tmp|opt|etc|root|Volumes|mnt|srv)\/)[^\s'"`)]*/gu, "[path]")
    .replace(/\s+/gu, " ").trim().slice(0, maxLength);
}

/** Provider input budget in characters of serialized stage input. */
export function providerInputCharacterLimit(): number {
  return boundedInteger(process.env.AGENTFLOW_PROVIDER_MAX_INPUT_CHARS, 1_000_000, 10_000, 20_000_000);
}


const codexDiagnosticCategories = new Set(["spawn_unavailable", "timeout", "output_limit", "authentication", "account_quota", "rate_limited", "model_unavailable", "configuration", "transport", "service_unavailable", "schema_or_usage", "process_exit"]);

function readCodexDiagnostic(value: unknown): { category: string; digest: string; stderrExcerpt?: string; exitCode?: number; signal?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.source !== "codex-cli" || typeof record.category !== "string" || !codexDiagnosticCategories.has(record.category)) return undefined;
  if (typeof record.digest !== "string" || !/^[a-f0-9]{64}$/u.test(record.digest)) return undefined;
  const stderrExcerpt = typeof record.stderrExcerpt === "string" && record.stderrExcerpt ? record.stderrExcerpt.slice(0, 2000) : undefined;
  const exitCode = typeof record.exitCode === "number" ? record.exitCode : undefined;
  const signal = typeof record.signal === "string" ? record.signal : undefined;
  return {
    category: record.category,
    digest: record.digest,
    ...(stderrExcerpt ? { stderrExcerpt } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal ? { signal } : {})
  };
}

function codexDiagnosticKind(category: string): ProviderFailureKind {
  if (category === "authentication") return "authentication";
  if (category === "account_quota") return "account_quota";
  if (category === "rate_limited") return "rate_limited";
  if (category === "model_unavailable") return "model_unavailable";
  if (category === "configuration") return "configuration";
  if (["spawn_unavailable", "timeout", "transport", "service_unavailable"].includes(category)) return "provider_outage";
  if (["schema_or_usage", "process_exit", "output_limit"].includes(category)) return "unverified_output";
  return "unknown";
}

export function providerFallbackPolicyFromEnv(): ProviderFallbackPolicy {
  const parsed = parsePolicy(process.env.AGENTFLOW_PROVIDER_FALLBACK_POLICY);
  return {
    chains: parsed?.chains ?? legacyChains(),
    maxRetries: boundedInteger(parsed?.maxRetries ?? process.env.AGENTFLOW_PROVIDER_MAX_RETRIES, 1, 0, 3),
    circuitFailureThreshold: boundedInteger(parsed?.circuitFailureThreshold ?? process.env.AGENTFLOW_PROVIDER_CIRCUIT_FAILURES, 3, 1, 20),
    circuitCooldownMs: boundedInteger(parsed?.circuitCooldownMs ?? process.env.AGENTFLOW_PROVIDER_CIRCUIT_COOLDOWN_MS, 60_000, 1_000, 3_600_000),
    allowQuotaFallback: parsed?.allowQuotaFallback === true || process.env.AGENTFLOW_ALLOW_QUOTA_FALLBACK === "true"
  };
}

export async function executeWithProviderFallback(input: {
  providerId: string;
  stageInput: StageExecutionInput;
  policy?: ProviderFallbackPolicy;
  /** A factory may carry onInputTrimmed so every call made with it receipts trimming without per-call wiring. */
  providerFactory: ((providerId: string) => ModelProvider) & { onInputTrimmed?: (result: StageInputBudgetResult) => Promise<void> | void };
  /** Called before any provider sees an input that had to be trimmed, so the caller can record a receipt. */
  onInputTrimmed?: (result: StageInputBudgetResult) => Promise<void> | void;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
  circuitStatePath?: string | null;
}): Promise<ProviderFallbackResult> {
  const policy = input.policy ?? providerFallbackPolicyFromEnv();
  const now = input.now ?? Date.now;
  const delay = input.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const circuitStatePath = input.circuitStatePath === undefined
    ? path.resolve(process.env.AGENTFLOW_PROVIDER_CIRCUIT_STATE ?? ".agent-workflow/runtime/provider-circuits.json")
    : input.circuitStatePath;
  if (circuitStatePath) await loadCircuits(circuitStatePath);
  const candidates = uniqueCandidates([{ provider: input.providerId,model:input.stageInput.modelOverride }, ...(policy.chains[input.providerId] ?? policy.chains["*"] ?? [])]);
  const attempts: ProviderFallbackAttempt[] = [];
  let lastError: ProviderExecutionError | undefined;
  // Re-fetchable and historical context is trimmed to the stage budget first; an input that still
  // does not fit fails before any provider call, naming what to shrink.
  const inputLimit = providerInputCharacterLimit();
  const fitted = fitStageInputToBudget(input.stageInput, stageInputBudget(inputLimit));
  if (fitted.trims.length) {
    input = { ...input, stageInput: fitted.input };
    await (input.onInputTrimmed ?? input.providerFactory.onInputTrimmed)?.(fitted);
  }
  const inputSize = fitted.afterChars;
  if (inputSize > inputLimit) {
    const largest = largestStageInputSections(input.stageInput).map((section) => `${section.section} ${section.chars}`).join(", ");
    const failure = new ProviderExecutionError("input_too_large", `Stage input is ${inputSize} characters, over the ${inputLimit}-character provider input limit `
      + `after trimming ${fitted.beforeChars - inputSize} characters of re-fetchable context; largest sections: ${largest}. `
      + "Narrow the task or its source scope, or raise AGENTFLOW_PROVIDER_MAX_INPUT_CHARS on this host. No provider was called.");
    throw attachAttempts(failure, [attemptRecord(input.stageInput, candidates[0]!, 0, "skipped", "input_too_large", failure.message)]);
  }

  for (const [candidateIndex, candidate] of candidates.entries()) {
    if (lastError?.kind === "account_quota" && (!policy.allowQuotaFallback || !candidate.fleetApproved || !candidate.dataPolicy)) {
      attempts.push(attemptRecord(input.stageInput, candidate, 0, "skipped", lastError.kind, "Quota fallback requires an explicitly fleet-approved provider and data policy."));
      continue;
    }
    const circuitKey = `${candidate.provider}:${candidate.model ?? "tier-default"}`;
    const circuit = circuits.get(circuitKey);
    if (circuit?.openedAt && now() - circuit.openedAt < policy.circuitCooldownMs) {
      const kind=circuit.failureKind??'provider_outage';
      lastError=new ProviderExecutionError(kind,'Provider circuit is cooling down.');
      attempts.push(attemptRecord(input.stageInput, candidate, 0, "skipped", kind, lastError.message));
      continue;
    }
    let provider: ModelProvider;
    try {
      provider = input.providerFactory(candidate.provider);
      if (circuit?.openedAt && provider.check) {
        const health = await provider.check();
        if (!health.ready) {
          attempts.push(attemptRecord(input.stageInput, candidate, 0, "skipped", "provider_outage", "Provider health probe did not pass."));
          continue;
        }
        circuits.delete(circuitKey);
        if (circuitStatePath) await persistCircuits(circuitStatePath);
      }
    } catch (error) {
      const failure = classifyProviderFailure(error);
      attempts.push(attemptRecord(input.stageInput, candidate, 0, "failed", failure.kind, failure.message));
      if (failure.kind === "authentication" || failure.kind === "configuration" || failure.kind === "refusal" || failure.kind === "unverified_output") throw attachAttempts(failure, attempts);
      lastError = failure;
      continue;
    }
    for (let retry = 0; retry <= policy.maxRetries; retry += 1) {
      const invocationStarted = performance.now();
      try {
        const output = await provider.executeStage({ ...input.stageInput, modelOverride: candidate.model });
        const latencyMs = performance.now() - invocationStarted;
        circuits.delete(circuitKey);
        if (circuitStatePath) await persistCircuits(circuitStatePath);
        attempts.push({ ...attemptRecord(input.stageInput, candidate, retry, "completed"), latencyMs });
        const artifactModel = typeof output.artifact?.model === "string" ? output.artifact.model : undefined;
        return { output, requestedProvider: input.providerId, actualProvider: candidate.provider, actualModel: candidate.model ?? artifactModel, fallbackUsed: candidateIndex > 0, attempts };
      } catch (error) {
        const failure = classifyProviderFailure(error);
        attempts.push({ ...attemptRecord(input.stageInput, candidate, retry, "failed", failure.kind, failure.message), latencyMs: performance.now() - invocationStarted });
        lastError = failure;
        if (failure.kind === "authentication" || failure.kind === "configuration" || failure.kind === "refusal" || failure.kind === "unverified_output") throw attachAttempts(failure, attempts);
        const state = circuits.get(circuitKey) ?? { failures: 0 };
        // An unclassified failure gets one retry and counts toward this
        // host's circuit (the shared account-wide availability is unchanged).
        const transientUnknown = failure.kind === "unknown" && failure.transient;
        const retryable = failure.kind === "provider_outage" || failure.kind === "rate_limited" || (transientUnknown && retry === 0);
        if (retryable || transientUnknown || failure.kind === 'account_quota') {
          state.failures += 1;
          state.failureKind=failure.kind;
          if (failure.kind === 'account_quota' || state.failures >= policy.circuitFailureThreshold) state.openedAt = now();
          circuits.set(circuitKey, state);
          if (circuitStatePath) await persistCircuits(circuitStatePath);
        }
        if (!retryable || retry >= policy.maxRetries) break;
        await delay(Math.min(2 ** retry * 250, 2_000));
      }
    }
  }
  throw attachAttempts(lastError ?? new ProviderExecutionError("unknown", "No provider candidate completed the request."), attempts);
}

export function resetProviderFallbackCircuits(): void { circuits.clear(); loadedCircuitPaths.clear(); }

function attemptRecord(input: StageExecutionInput, candidate: ProviderFallbackCandidate, attempt: number, outcome: ProviderFallbackAttempt["outcome"], failureKind?: ProviderFailureKind, reason?: string): ProviderFallbackAttempt {
  const attemptId = createHash("sha256").update(JSON.stringify({ runId: input.runId, taskId: input.taskId, provider: candidate.provider, model: candidate.model ?? null, attempt, invocation: randomUUID() })).digest("hex");
  return { provider: candidate.provider, ...(candidate.model ? { model: candidate.model } : {}), attempt, attemptId, outcome, ...(failureKind ? { failureKind } : {}), ...(reason ? { reason } : {}) };
}

function attachAttempts(error: ProviderExecutionError, attempts: ProviderFallbackAttempt[]): ProviderExecutionError {
  error.attempts = attempts;
  return error;
}
function uniqueCandidates(values: ProviderFallbackCandidate[]): ProviderFallbackCandidate[] { return [...new Map(values.map((item) => [`${item.provider}:${item.model ?? ""}`, item])).values()]; }
function parsePolicy(value?: string): Partial<ProviderFallbackPolicy> | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as Partial<ProviderFallbackPolicy>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    if (parsed.chains !== undefined && (!parsed.chains || typeof parsed.chains !== "object" || Array.isArray(parsed.chains))) throw new Error();
    for (const candidates of Object.values(parsed.chains ?? {})) {
      if (!Array.isArray(candidates) || candidates.some((candidate) => !candidate || typeof candidate.provider !== "string" || !candidate.provider.trim())) throw new Error();
    }
    return parsed;
  } catch { throw new ProviderExecutionError("configuration", "AGENTFLOW_PROVIDER_FALLBACK_POLICY must be valid policy JSON."); }
}
function legacyChains(): Record<string, ProviderFallbackCandidate[]> { const fallback = process.env.AGENTFLOW_FALLBACK_PROVIDER?.trim(); return fallback ? { "*": [{ provider: fallback }] } : {}; }
function boundedInteger(value: unknown, fallback: number, min: number, max: number): number { const parsed = Number(value); return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback; }
function numberValue(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
function stringValue(value: unknown): string { return typeof value === "string" ? value : value instanceof Error ? value.message : ""; }

async function loadCircuits(file: string): Promise<void> {
  if (loadedCircuitPaths.has(file)) return;
  loadedCircuitPaths.add(file);
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, CircuitState>;
    for (const [key, state] of Object.entries(parsed)) {
      if (state && Number.isFinite(state.failures) && (state.openedAt === undefined || Number.isFinite(state.openedAt))) circuits.set(key, state);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new ProviderExecutionError("configuration", "Provider circuit state is unreadable.");
  }
}

async function persistCircuits(file: string): Promise<void> {
  circuitWrite = circuitWrite.catch(() => undefined).then(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temp, `${JSON.stringify(Object.fromEntries(circuits), null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await fs.rename(temp, file);
  });
  await circuitWrite;
}
