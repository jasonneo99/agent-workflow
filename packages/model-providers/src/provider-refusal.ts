import { ProviderExecutionError } from "./fallback.js";

/** Only protocol fields establish refusal; never infer it from generated prose. */
export function assertNoProviderRefusal(response: unknown, protocol: "responses" | "chat"): void {
  const value = response as any;
  const refused = protocol === "responses"
    ? Array.isArray(value?.output) && value.output.some((item: any) => item?.type === "message"
      && Array.isArray(item.content) && item.content.some((part: any) => part?.type === "refusal"))
    : Array.isArray(value?.choices) && value.choices.some((choice: any) => choice?.finish_reason === "content_filter"
      || (typeof choice?.message?.refusal === "string" && choice.message.refusal.trim().length > 0));
  if (refused) throw new ProviderExecutionError("refusal", "Provider explicitly refused this request; operator review is required.");
}
