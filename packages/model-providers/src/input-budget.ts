import type { StageExecutionInput } from "./types.js";

/** One section shortened or removed so a stage input fits its character budget. */
export interface StageInputTrim {
  section: "fileReads" | "priorStageArtifacts" | "memoryContext" | "priorReceipts";
  key: string;
  removedChars: number;
  reason: "superseded" | "largest-first" | "oldest-first";
}

export interface StageInputBudgetResult {
  input: StageExecutionInput;
  budget: number;
  beforeChars: number;
  afterChars: number;
  trims: StageInputTrim[];
}

/** Recent file reads the agent is most likely acting on; trimmed only after everything else. */
const PROTECTED_RECENT_READS = 3;
const PROTECTED_RECENT_RECEIPTS = 20;

export function serializedStageInputSize(input: StageExecutionInput): number {
  try { return JSON.stringify(input, (key, value) => key === "abortSignal" ? undefined : value)?.length ?? 0; } catch { return 0; }
}

/** Default budget sits below the provider limit so prompt framing and tool schemas keep headroom. */
export function stageInputBudget(providerLimit: number): number {
  const configured = Number(process.env.AGENTFLOW_STAGE_INPUT_BUDGET_CHARS);
  const fallback = Math.floor(providerLimit * 0.9);
  return Number.isInteger(configured) && configured >= 10_000 ? Math.min(configured, providerLimit) : fallback;
}

const basePath = (readPath: string) => readPath.replace(/#L\d+(?:-L?\d+)?$/u, "");
const omittedNote = (readPath: string, chars: number) =>
  `[Omitted to fit the stage input budget (${chars} characters). Read ${basePath(readPath)} again with a file read if it is still needed.]`;

/**
 * Shrinks only re-fetchable or historical context. The task, agent prompt, stage goal, compiled brief,
 * project policy, acceptance contract and required verification commands are never changed.
 * Order: superseded file reads, then the largest older file reads, prior-stage artifacts (summaries kept),
 * memory context, old receipts, and finally the most recent file reads.
 */
export function fitStageInputToBudget(input: StageExecutionInput, budget: number): StageInputBudgetResult {
  const beforeChars = serializedStageInputSize(input);
  if (beforeChars <= budget) return { input, budget, beforeChars, afterChars: beforeChars, trims: [] };
  const next: StageExecutionInput = {
    ...input,
    ...(input.fileReads ? { fileReads: input.fileReads.map((read) => ({ ...read })) } : {}),
    ...(input.priorStageArtifacts ? { priorStageArtifacts: input.priorStageArtifacts.map((stage) => ({ ...stage })) } : {}),
    ...(input.memoryContext ? { memoryContext: [...input.memoryContext] } : {}),
    ...(Array.isArray(input.priorReceipts) ? { priorReceipts: [...input.priorReceipts] } : {})
  };
  const trims: StageInputTrim[] = [];
  let size = beforeChars;
  const over = () => size > budget;
  const remeasure = () => { size = serializedStageInputSize(next); };

  const reads = next.fileReads ?? [];
  const omitRead = (index: number, reason: StageInputTrim["reason"]) => {
    const read = reads[index]!;
    if (read.content.startsWith("[Omitted to fit the stage input budget")) return;
    const removed = read.content.length;
    if (removed < 200) return;
    reads[index] = { ...read, content: omittedNote(read.path, removed), truncated: true };
    trims.push({ section: "fileReads", key: read.path, removedChars: removed, reason });
    remeasure();
  };

  // 1. Earlier copies or ranges of a file that was read again later.
  const lastIndexByFile = new Map(reads.map((read, index) => [basePath(read.path), index]));
  for (let index = 0; index < reads.length && over(); index++) {
    if (lastIndexByFile.get(basePath(reads[index]!.path)) !== index) omitRead(index, "superseded");
  }
  // 2. Largest older reads, keeping the most recent few for last.
  const older = reads.map((read, index) => ({ index, size: read.content.length }))
    .slice(0, Math.max(0, reads.length - PROTECTED_RECENT_READS)).sort((a, b) => b.size - a.size);
  for (const { index } of older) { if (!over()) break; omitRead(index, "largest-first"); }
  // 3. Prior-stage artifacts: keep each stage's summary, drop the full artifact.
  const stages = next.priorStageArtifacts ?? [];
  for (const index of stages.map((_, i) => i).sort((a, b) => serializedSize(stages[b]!.artifact) - serializedSize(stages[a]!.artifact))) {
    if (!over()) break;
    const removed = serializedSize(stages[index]!.artifact);
    if (removed < 200) continue;
    stages[index] = { ...stages[index]!, artifact: { omittedToFitInputBudget: true, removedChars: removed } };
    trims.push({ section: "priorStageArtifacts", key: stages[index]!.stageId, removedChars: removed, reason: "largest-first" });
    remeasure();
  }
  // 4. Memory context (advisory past context).
  if (over() && next.memoryContext?.length) {
    const removed = serializedSize(next.memoryContext);
    next.memoryContext = [];
    trims.push({ section: "memoryContext", key: "memoryContext", removedChars: removed, reason: "largest-first" });
    remeasure();
  }
  // 5. Old receipts beyond the most recent ones.
  if (over() && Array.isArray(next.priorReceipts) && next.priorReceipts.length > PROTECTED_RECENT_RECEIPTS) {
    const dropped = next.priorReceipts.length - PROTECTED_RECENT_RECEIPTS;
    const removed = serializedSize(next.priorReceipts.slice(0, dropped));
    next.priorReceipts = next.priorReceipts.slice(dropped);
    trims.push({ section: "priorReceipts", key: `${dropped} oldest receipts`, removedChars: removed, reason: "oldest-first" });
    remeasure();
  }
  // 6. Last resort: the most recent reads, largest first.
  const recent = reads.map((read, index) => ({ index, size: read.content.length }))
    .slice(Math.max(0, reads.length - PROTECTED_RECENT_READS)).sort((a, b) => b.size - a.size);
  for (const { index } of recent) { if (!over()) break; omitRead(index, "largest-first"); }

  return { input: next, budget, beforeChars, afterChars: size, trims };
}

/** Names the biggest sections of an input that still does not fit, so the owner knows what to shrink. */
export function largestStageInputSections(input: StageExecutionInput, count = 4): Array<{ section: string; chars: number }> {
  return Object.entries(input).filter(([key]) => key !== "abortSignal")
    .map(([section, value]) => ({ section, chars: serializedSize(value) }))
    .sort((a, b) => b.chars - a.chars).slice(0, count);
}

function serializedSize(value: unknown): number {
  try { return JSON.stringify(value)?.length ?? 0; } catch { return 0; }
}
