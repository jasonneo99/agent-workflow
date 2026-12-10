import { recordRunAction } from "../../storage/src/postgres.js";
import { attributeVerifyCommandFailure } from "./command-failure.js";
import { reconstructRunWriteFootprint } from "./continuation-ownership.js";

export interface EnvironmentalVerifyBlock { summary: string; reason: string; files: string[] }

// Footprint-scoped attribution: when a verify failure is confined to
// pre-existing dirty state the agent never touched, it is environmental --
// block the stage without burning the agent retry budget. The developer's
// working tree is never modified.
export async function environmentalVerifyBlock(input: {
  task: { runId: string; taskId: string; agentId: string };
  commandLine: string;
  commandResult: { exitCode: number | null; timedOut: boolean };
  truncatedOutput: string;
  failureEvidence: string;
  artifactUri: string;
  cwd: string;
  footprintBefore: Set<string> | null;
  event?: (name: string, attributes: Record<string, string>) => void;
}): Promise<EnvironmentalVerifyBlock | null> {
  const { task, commandLine, commandResult } = input;
  const attribution = await attributeVerifyCommandFailure({
    outputLines: input.truncatedOutput.split("\n"),
    cwd: input.cwd,
    footprintBefore: input.footprintBefore,
    ownedFiles: await reconstructRunWriteFootprint(task.runId, input.cwd)
  });
  if (attribution.kind !== "environmental") return null;
  const envFiles = attribution.files.join(", ");
  const summary =
    `ENVIRONMENTAL_VERIFY_FAILURE: verify command \`${commandLine}\` failed on ` +
    `files with pre-existing uncommitted changes outside this run's footprint (${envFiles}); ` +
    `not counted against the agent retry budget.`;
  await recordRunAction({
    runId: task.runId,
    taskId: task.taskId,
    agentId: task.agentId,
    actionType: "local_command_verify_environmental",
    target: commandLine,
    summary,
    artifactKind: "command_output",
    artifactContent: {
      commandLine,
      exitCode: commandResult.exitCode,
      timedOut: commandResult.timedOut,
      environmentalFiles: attribution.files,
      failureEvidence: input.failureEvidence,
      previousArtifactUri: input.artifactUri
    }
  });
  const reason = `Verify failed on pre-existing uncommitted changes outside this run's footprint: ${envFiles}.`;
  input.event?.("agentflow.verify.environmental_block", {
    "agentflow.verify.environmental.reason": reason,
    "agentflow.verify.environmental.files": attribution.files.join(",")
  });
  return { summary, reason, files: attribution.files };
}
