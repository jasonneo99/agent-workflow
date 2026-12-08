import OpenAI from "openai";
import type { FileSummaryInput, FileSummaryOutput, ModelProvider, StageExecutionInput, StageExecutionOutput } from "./types.js";
import {
  buildFileSummaryPrompt,
  buildStageExecutionOutput,
  buildStagePrompt,
  extractJsonObject,
  normalizeFileSummaryArtifact,
  normalizeStageArtifact,
  type FileSummaryJsonArtifact,
  type StageJsonArtifact
} from "./prompts.js";
import { selectModelFromCatalog } from "./catalog.js";
import type { ModelTier } from "./types.js";
import { logEgress, parseEgressUrl } from "./egress-log.js";
import { classifyProviderFailure } from "./fallback.js";
import { assertNoProviderRefusal } from "./provider-refusal.js";
import { assertCompatibleEndpointAllowed, assertCompatibleDispatchAllowed } from "./dispatch-policy.js";

const AUTO_MODEL = "auto";
const compatibleCatalogCache = new Map<string, Promise<string[]>>();

export class OpenAICompatibleProvider implements ModelProvider {
  id = "openai-compatible";
  private readonly client: OpenAI;
  private readonly model: string;
  private readonly baseURL: string;
  private readonly modelEnv: string;

  constructor(input: { id?: string; baseUrlEnv?: string; modelEnv?: string; apiKeyEnv?: string; apiKeyEnvFallbacks?: string[]; defaultBaseURL?: string; defaultModel?: string; defaultHeaders?: Record<string, string> } = {}) {
    this.id = input.id ?? this.id;
    const baseUrlEnv = input.baseUrlEnv ?? "OPENAI_COMPATIBLE_BASE_URL";
    const legacyBaseURL = input.baseUrlEnv ? undefined : process.env.OPENAI_COMPATIBLE_BASE_URL;
    const baseURL = process.env[baseUrlEnv] ?? legacyBaseURL ?? input.defaultBaseURL;
    if (!baseURL) {
      throw new Error(`${baseUrlEnv} is required when DEFAULT_MODEL_PROVIDER=${this.id}`);
    }

    assertCompatibleEndpointAllowed(this.id, baseURL);
    this.baseURL = baseURL;
    this.modelEnv = input.modelEnv ?? "OPENAI_COMPATIBLE_MODEL";
    this.model = process.env[this.modelEnv] ?? input.defaultModel ?? process.env.OPENAI_COMPATIBLE_MODEL ?? process.env.OPENAI_MODEL ?? AUTO_MODEL;

    const apiKeyEnv = input.apiKeyEnv ?? "OPENAI_COMPATIBLE_API_KEY";
    const apiKey = [apiKeyEnv, ...(input.apiKeyEnvFallbacks ?? []), "OPENAI_COMPATIBLE_API_KEY"]
      .map((envName) => process.env[envName])
      .find(Boolean);
    this.client = new OpenAI({
      apiKey: apiKey || "not-required",
      baseURL,
      // The executor owns retries so each HTTP dispatch has a visible attempt.
      maxRetries: 0,
      defaultHeaders: input.defaultHeaders
    });
  }

  async check(): Promise<{ ready: boolean; details: string[] }> {
    try {
      const modelIds = await this.loadModelCatalog();
      const tierModels = await Promise.all((["fast", "standard", "reasoning"] as const).map(async (tier) => {
        const resolved = await this.resolveModelForTier(tier);
        return `${tier}: ${resolved.model}${resolved.source === "catalog" ? " (auto)" : ""}`;
      }));
      const configuredModels = (["fast", "standard", "reasoning"] as const)
        .map((tier) => this.configuredModelForTier(tier))
        .filter((model) => model !== AUTO_MODEL);
      const hasConfiguredModel = configuredModels.every((model) => modelIds.includes(model));
      return {
        ready: hasConfiguredModel,
        details: hasConfiguredModel
          ? [`Endpoint reachable: ${this.baseURL}`, `Tier models: ${tierModels.join(", ")}`]
          : [
            `Endpoint reachable: ${this.baseURL}`,
            `Configured model was not listed: ${configuredModels.join(", ")}`,
            modelIds.length ? `Available models: ${modelIds.join(", ")}` : "No models listed by endpoint."
          ]
      };
    } catch (error) {
      return {
        ready: false,
        details: [
          `Endpoint check failed: ${error instanceof Error ? error.message : String(error)}`
        ]
      };
    }
  }

  async executeStage(input: StageExecutionInput): Promise<StageExecutionOutput> {
    const model = input.modelOverride ?? (await this.resolveModelForTier(input.modelTier)).model;
    const pinnedDispatch = assertCompatibleDispatchAllowed(this.id, this.baseURL, model);
    const egressStart = Date.now();
    const { host, endpoint } = parseEgressUrl(this.baseURL);
    let response;
    try {
      response = await this.client.chat.completions.create({
      model,
      messages: [
        {
          role: "system",
          content: [
            "You are executing one stage in a durable agent workflow.",
            "Return one valid JSON object only.",
            "Do not claim that files, commands, or external systems changed unless the stage input explicitly includes that evidence."
          ].join(" ")
        },
        {
          role: "user",
          content: buildStagePrompt(input)
        }
      ],
      response_format: { type: "json_object" },
      temperature: 0.2,
      ...(input.maxOutputTokens?{max_tokens:input.maxOutputTokens}:{})
      }, { ...(input.abortSignal ? { signal: input.abortSignal } : {}), ...(pinnedDispatch ? { fetchOptions: { redirect: "error" } } : {}) });
    } catch (error) {
      const failure = classifyProviderFailure(error);
      logEgress({
        providerId: this.id,
        operation: "stage", model, runId: input.runId, taskId: input.taskId, stageId: input.stageId, workflowId: input.workflowId,
        host,
        endpoint: endpoint + "/chat/completions",
        method: "POST",
        durationMs: Date.now() - egressStart,
        error: failure.kind,
        statusCode: failure.status,
      });
      throw error;
    }
    let refusal: unknown;
    try { assertNoProviderRefusal(response, "chat"); } catch (error) { refusal = error; }
    const usage = response.usage as typeof response.usage & { prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } };
    logEgress({
      providerId: this.id,
      operation: "stage", model, runId: input.runId, taskId: input.taskId, stageId: input.stageId, workflowId: input.workflowId,
      host,
      endpoint: endpoint + "/chat/completions",
      method: "POST",
      promptTokens: usage?.prompt_tokens,
      completionTokens: usage?.completion_tokens,
      durationMs: Date.now() - egressStart,
      ...(refusal ? { error: "refusal" } : {}),
    });

    if (refusal) throw refusal;
    const parsed = normalizeStageArtifact(extractJsonObject(response.choices[0]?.message.content ?? "") as StageJsonArtifact);

    return { ...buildStageExecutionOutput(input, parsed, {
        provider: this.id,
        model,
        modelTier: input.modelTier ?? "standard",
        responseId: response.id
    }), usage: { inputTokens: usage?.prompt_tokens, cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens, reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens, outputTokens: usage?.completion_tokens, totalTokens: usage?.total_tokens } };
  }

  async summarizeFile(input: FileSummaryInput): Promise<FileSummaryOutput> {
    const { model } = await this.resolveModelForTier("fast");
    const pinnedDispatch = assertCompatibleDispatchAllowed(this.id, this.baseURL, model);
    const egressStart = Date.now();
    const { host, endpoint } = parseEgressUrl(this.baseURL);
    let response;
    try {
      response = await this.client.chat.completions.create({
      model,
      messages: [
        {
          role: "system",
          content: [
            "Summarize one project file for future coding-agent context retrieval.",
            "Return one valid JSON object only.",
            "Emphasize purpose, public interfaces, commands, constraints, and when an agent should read this file."
          ].join(" ")
        },
        {
          role: "user",
          content: buildFileSummaryPrompt(input)
        }
      ],
      response_format: { type: "json_object" },
      temperature: 0.1
      }, pinnedDispatch ? { fetchOptions: { redirect: "error" } } : undefined);
    } catch (error) {
      const failure = classifyProviderFailure(error);
      logEgress({ providerId: this.id, operation: "summary", model, host,
        endpoint: endpoint + "/chat/completions", method: "POST",
        durationMs: Date.now() - egressStart, error: failure.kind, statusCode: failure.status });
      throw error;
    }
    let parsed: FileSummaryJsonArtifact;
    try {
      assertNoProviderRefusal(response, "chat");
      parsed = normalizeFileSummaryArtifact(extractJsonObject(response.choices[0]?.message.content ?? "") as FileSummaryJsonArtifact);
      if (!parsed.summary.trim()) throw new Error("Missing summary.");
    } catch (error) {
      logEgress({ providerId: this.id, operation: "summary", model, host,
        endpoint: endpoint + "/chat/completions", method: "POST", error: classifyProviderFailure(error).kind === "refusal" ? "refusal" : "invalid_output",
        durationMs: Date.now() - egressStart,
        promptTokens: response.usage?.prompt_tokens, completionTokens: response.usage?.completion_tokens });
      if (classifyProviderFailure(error).kind === "refusal") throw error;
      throw Object.assign(new Error("Compatible provider returned an empty or invalid file summary."), {
        code: "PROVIDER_SUMMARY_INVALID", retryable: false
      });
    }
    logEgress({ providerId: this.id, operation: "summary", model, host,
      endpoint: endpoint + "/chat/completions", method: "POST",
      durationMs: Date.now() - egressStart,
      promptTokens: response.usage?.prompt_tokens, completionTokens: response.usage?.completion_tokens });

    const summary = [
      parsed.summary,
      parsed.keyFacts.length ? `Key facts: ${parsed.keyFacts.join(" | ")}` : "",
      parsed.likelyUseWhen.length ? `Use when: ${parsed.likelyUseWhen.join(" | ")}` : ""
    ].filter(Boolean).join("\n");

    return {
      summary,
      artifact: {
        provider: this.id,
        model,
        responseId: response.id,
        sourceUri: input.sourceUri,
        refined: true,
        keyFacts: parsed.keyFacts,
        likelyUseWhen: parsed.likelyUseWhen
      }
    };
  }

  private configuredModelForTier(tier: ModelTier | undefined): string {
    if (!tier) {
      return this.model;
    }
    const tierEnv = this.modelEnv.replace(/(?:MODEL|MODEL_NAME)$/u, `MODEL_${tier.toUpperCase()}`);
    return process.env[tierEnv] || this.model;
  }

  private async resolveModelForTier(tier: ModelTier | undefined): Promise<{ model: string; source: "env" | "catalog" }> {
    const configured = this.configuredModelForTier(tier);
    if (configured !== AUTO_MODEL) {
      return { model: configured, source: "env" };
    }
    const catalog = await this.loadModelCatalog();
    const selected = selectModelFromCatalog(catalog, tier ?? "standard", { provider: "compatible" });
    if (!selected) {
      throw new Error(`${this.modelEnv}=auto could not select a model because the endpoint model catalog was empty or unavailable.`);
    }
    return { model: selected, source: "catalog" };
  }

  private async loadModelCatalog(): Promise<string[]> {
    const pinnedDispatch = assertCompatibleEndpointAllowed(this.id, this.baseURL);
    const cacheKey = `${this.id}:${this.baseURL}:${this.modelEnv}`;
    let cached = compatibleCatalogCache.get(cacheKey);
    if (!cached) {
      cached = this.client.models.list(pinnedDispatch ? { fetchOptions: { redirect: "error" } } : undefined).then((models) =>
        [...new Set(models.data.map((model) => model.id).filter(Boolean))].sort((a, b) => a.localeCompare(b))
      );
      compatibleCatalogCache.set(cacheKey, cached);
    }
    return cached;
  }
}

export function openAICompatibleConfigStatus(): { ready: boolean; details: string[] } {
  const details: string[] = [];
  if (!process.env.OPENAI_COMPATIBLE_BASE_URL) {
    details.push("OPENAI_COMPATIBLE_BASE_URL is missing");
  }
  return {
    ready: details.length === 0,
    details
  };
}
