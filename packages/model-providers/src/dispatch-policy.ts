import { z } from "zod";
import { ProviderExecutionError } from "./fallback.js";

// These adapters all enforce the resolved model and endpoint before prompt dispatch.
const compatibleProviders = ["local", "byo", "openai-compatible", "openrouter", "groq", "nvidia", "muse", "deepseek", "gemini"] as const;
const ruleSchema = z.object({
  provider: z.enum(compatibleProviders),
  baseURL: z.string().min(1),
  models: z.array(z.string().regex(/^[^\s*?]+$/u)).min(1).max(100)
}).strict();
const policySchema = z.array(ruleSchema).max(100);
type DispatchRule = z.infer<typeof ruleSchema>;

function denied(): never {
  throw new ProviderExecutionError("configuration", "Provider dispatch is outside the operator's pinned allowlist.");
}

function endpoint(value: string): string {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Invalid dispatch endpoint");
  return url.href.replace(/\/+$/u, "");
}

/** Read trusted operator configuration afresh; prompts and route receipts cannot grant access. */
function policy(): DispatchRule[] | undefined {
  const raw = process.env.AGENTFLOW_PROVIDER_DISPATCH_ALLOWLIST;
  if (raw === undefined) return undefined;
  try {
    return policySchema.parse(JSON.parse(raw)).map(rule => ({ ...rule, baseURL: endpoint(rule.baseURL) }));
  } catch {
    throw new ProviderExecutionError("configuration", "AGENTFLOW_PROVIDER_DISPATCH_ALLOWLIST must be a valid pinned compatible-provider allowlist.");
  }
}

/** Reject unqualified adapters before factory construction, including quality and outage fallbacks. */
export function assertFactoryProviderAllowed(provider: string): void {
  if (provider === "mock") return;
  const rules = policy();
  if (rules && !rules.some(rule => rule.provider === provider)) denied();
}

/** Guard direct construction too, before a catalog probe or prompt can reach an unlisted endpoint. */
export function assertCompatibleEndpointAllowed(provider: string, baseURL: string): boolean {
  const rules = policy();
  if (!rules) return false;
  let target: string;
  try { target = endpoint(baseURL); } catch { denied(); }
  if (!rules.some(rule => rule.provider === provider && rule.baseURL === target)) denied();
  return true;
}

/** Model overrides and tier settings are resolved before this check; no catalog choice widens it. */
export function assertCompatibleDispatchAllowed(provider: string, baseURL: string, model: string): boolean {
  const rules = policy();
  if (!rules) return false;
  let target: string;
  try { target = endpoint(baseURL); } catch { denied(); }
  if (!rules.some(rule => rule.provider === provider && rule.baseURL === target && rule.models.includes(model))) denied();
  return true;
}
