import { BedrockProvider } from "./bedrock.js";
import { CodexCliProvider } from "./codex-cli.js";
import { DeepSeekProvider } from "./deepseek.js";
import { GeminiProvider } from "./gemini.js";
import { GroqProvider } from "./groq.js";
import { KiroProvider } from "./kiro.js";
import { MockProvider } from "./mock.js";
import { MuseProvider } from "./muse.js";
import { NvidiaProvider } from "./nvidia.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import { OpenAIProvider } from "./openai.js";
import { OpenRouterProvider } from "./openrouter.js";
import { assertFactoryProviderAllowed } from "./dispatch-policy.js";
import type { ModelProvider } from "./types.js";

export * from "./local-routing-recommendations.js";
export * from "./fallback.js";
export * from "./input-budget.js";
export * from "./adaptive-evidence.js";
export * from "./egress-log.js";

export function providerFromEnv(providerOverride?: string): ModelProvider {
  // Explicit DEFAULT_MODEL_PROVIDER=mock is a hard switch: no override, fallback
  // candidate or route can construct a live provider while it is set.
  if (process.env.DEFAULT_MODEL_PROVIDER?.trim().toLowerCase() === "mock") return new MockProvider();
  const provider = providerOverride ?? process.env.DEFAULT_MODEL_PROVIDER ?? "mock";

  if (provider === "auto") {
    return providerFromEnv(resolveAutoProviderFallback());
  }

  if (provider === "mock") {
    return new MockProvider();
  }

  assertFactoryProviderAllowed(provider);

  if (provider === "openai") {
    return new OpenAIProvider();
  }

  if (provider === "codex-cli") {
    return new CodexCliProvider();
  }

  if (provider === "deepseek") {
    return new DeepSeekProvider();
  }

  if (provider === "anthropic") {
    return new AnthropicProvider();
  }

  if (provider === "muse") {
    return new MuseProvider();
  }

  if (provider === "gemini") {
    return new GeminiProvider();
  }

  if (provider === "groq") {
    return new GroqProvider();
  }

  if (provider === "openrouter") {
    return new OpenRouterProvider();
  }

  if (provider === "nvidia") {
    return new NvidiaProvider();
  }

  if (provider === "openai-compatible") {
    return new OpenAICompatibleProvider();
  }

  if (provider === "byo") {
    return new OpenAICompatibleProvider({
      id: "byo",
      baseUrlEnv: "BYO_MODEL_BASE_URL",
      modelEnv: "BYO_MODEL_NAME",
      apiKeyEnv: "BYO_MODEL_API_KEY"
    });
  }

  if (provider === "local") {
    return new OpenAICompatibleProvider({
      id: "local",
      baseUrlEnv: "LOCAL_MODEL_BASE_URL",
      modelEnv: "LOCAL_MODEL_NAME",
      apiKeyEnv: "LOCAL_MODEL_API_KEY",
      defaultBaseURL: "http://localhost:11434/v1"
    });
  }

  if (provider === "bedrock") {
    return new BedrockProvider();
  }

  if (provider === "kiro") {
    return new KiroProvider();
  }

  throw new Error(`Unsupported provider adapter: ${provider}`);
}

function resolveAutoProviderFallback(): string {
  if (process.env.AGENTFLOW_PROVIDER_STANDARD && process.env.AGENTFLOW_PROVIDER_STANDARD !== "auto") {
    return process.env.AGENTFLOW_PROVIDER_STANDARD;
  }
  if (process.env.BYO_MODEL_BASE_URL) {
    return "byo";
  }
  if (process.env.LOCAL_MODEL_BASE_URL || process.env.LOCAL_MODEL_NAME) {
    return "local";
  }
  if (process.env.OPENAI_API_KEY) {
    return "openai";
  }
  if (process.env.ANTHROPIC_API_KEY) {
    return "anthropic";
  }
  if (process.env.DEEPSEEK_API_KEY) {
    return "deepseek";
  }
  if (process.env.MUSE_API_KEY) {
    return "muse";
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    return "gemini";
  }
  if (process.env.GROQ_API_KEY) {
    return "groq";
  }
  if (process.env.OPENROUTER_API_KEY) {
    return "openrouter";
  }
  if (process.env.NVIDIA_NIM_API_KEY) {
    return "nvidia";
  }
  if (process.env.OPENAI_COMPATIBLE_BASE_URL) {
    return "openai-compatible";
  }
  if (process.env.BEDROCK_MODEL || process.env.AWS_PROFILE || process.env.AWS_REGION || process.env.BEDROCK_REGION) {
    return "bedrock";
  }
  if (process.env.KIRO_API_KEY || process.env.KIRO_AGENT) {
    return "kiro";
  }
  return "mock";
}

export type { ModelProvider, StageExecutionInput, StageExecutionOutput } from "./types.js";
import { AnthropicProvider } from "./anthropic.js";
