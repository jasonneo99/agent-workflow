/** Queue-time admission preflight for prepared source execution.
 *
 * A source-changing run in a project whose pipeline is required needs four
 * project capabilities (repair commits, environment profiles, the environment
 * capability and a declared behavioral test command), at least one write path,
 * and a healthy host for its environment. Preparation checks them one at a
 * time after a worker leases the run. This module checks every one of them in
 * a single pass so an item is rejected once, at enqueue, with every gap and
 * the exact fix, instead of being leased and blocked repeatedly.
 *
 * Project gaps reject the enqueue. Host gaps (Docker unreachable, a missing
 * native tool) do not: a run that meets them during preparation waits on the
 * host and resumes automatically. This module never weakens a gate; it only
 * reports the same conditions earlier and more clearly. */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { ProjectConfig } from "../../agent-registry/src/schemas.js";
import { REPAIR_COMMIT_COMMAND, assertRepairCommitEnabled } from "./repair-checkpoint.js";
import { ENVIRONMENT_COMMAND } from "./schema.js";

export type AdmissionLevel = "project" | "host";
export interface AdmissionGap {
  gate: "repair-commit-capability" | "environment-profiles" | "environment-capability" | "test-contract" | "write-paths" | "environment-health";
  level: AdmissionLevel;
  problem: string;
  fix: string;
}
export interface AdmissionReport { ok: boolean; gaps: AdmissionGap[] }

const upgradeFix = (projectDir: string) => `npm run agentflow -- project upgrade --project ${JSON.stringify(projectDir)} --write`;

function patternMatches(command: string, pattern: string): boolean {
  return new RegExp(`^${pattern.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join(".*")}$`, "u").test(command);
}

/** Project-level gaps: pure checks of the owning project's policy. */
export function projectAdmissionGaps(project: ProjectConfig, projectDir: string): AdmissionGap[] {
  const gaps: AdmissionGap[] = [];
  try { assertRepairCommitEnabled(project); } catch {
    const missing = [
      ...(project.execution.repair_commits?.enabled ? [] : ["set execution.repair_commits.enabled: true"]),
      ...(project.actions.allowed_commands.includes(REPAIR_COMMIT_COMMAND) ? [] : [`add "${REPAIR_COMMIT_COMMAND}" to actions.allowed_commands`]),
      ...(project.actions.blocked_commands.some(pattern => patternMatches(REPAIR_COMMIT_COMMAND, pattern)) ? ["remove the actions.blocked_commands pattern that blocks it"] : [])
    ];
    gaps.push({ gate: "repair-commit-capability", level: "project", problem: "Repair commits are not enabled, so a source candidate cannot be checkpointed or rolled back.",
      fix: `${missing.join("; ")} in .agent-workflow/project.yaml, or run ${upgradeFix(projectDir)}` });
  }
  const environments = project.execution.environments;
  if (!environments) {
    gaps.push({ gate: "environment-profiles", level: "project", problem: "No execution.environments profile is declared, so there is no reproducible place to run checks.",
      fix: `run ${upgradeFix(projectDir)} (Node with node --test, or Python with pytest/unittest), or declare a profile as in docs/run-environments.md` });
  }
  if (!project.actions.allowed_commands.includes(ENVIRONMENT_COMMAND) || project.actions.blocked_commands.some(pattern => patternMatches(ENVIRONMENT_COMMAND, pattern))) {
    gaps.push({ gate: "environment-capability", level: "project", problem: "The run-environment capability is not allowed.",
      fix: `add "${ENVIRONMENT_COMMAND}" to actions.allowed_commands, or run ${upgradeFix(projectDir)}` });
  }
  if (environments) {
    const selected = environments.baseline_profile ?? environments.default_profile;
    const profiles = selected ? [environments.profiles[selected]].filter(Boolean) : Object.values(environments.profiles);
    const literal = profiles.flatMap(profile => profile!.verification.flatMap(rule => rule.commands)).filter(command => !command.includes("*"));
    const recipes = (project.actions.verification_recipes ?? []).flatMap(recipe => recipe.commands).filter(command => !command.includes("*"));
    const allowed = [...literal, ...recipes].filter(command => project.actions.allowed_commands.some(pattern => command === pattern || (pattern.endsWith(" *") && command.startsWith(pattern.slice(0, -1)))));
    if (!allowed.length) {
      gaps.push({ gate: "test-contract", level: "project", problem: "No literal, allowlisted behavioral test command is declared for the default profile.",
        fix: "add a verification entry (for example commands: [npm test], format: node-test) to the default profile and the same command to actions.allowed_commands" });
    }
  }
  if (!project.actions.allowed_write_paths.length) {
    gaps.push({ gate: "write-paths", level: "project", problem: "actions.allowed_write_paths is empty, so no stage can write source.",
      fix: "add the directories this work may change (for example src, tests, docs) to actions.allowed_write_paths" });
  }
  return gaps;
}

export type HostProbe = (argv: string[], timeoutMs: number) => Promise<{ ok: boolean; output: string }>;

export const defaultHostProbe: HostProbe = (argv, timeoutMs) => new Promise(resolve => {
  let output = "";
  let child: ReturnType<typeof spawn>;
  try { child = spawn(argv[0]!, argv.slice(1), { shell: false, stdio: ["ignore", "pipe", "pipe"] }); }
  catch (error) { resolve({ ok: false, output: error instanceof Error ? error.message : String(error) }); return; }
  const timer = setTimeout(() => { child.kill("SIGKILL"); resolve({ ok: false, output: `${argv[0]} did not answer within ${timeoutMs} ms` }); }, timeoutMs);
  child.stdout?.on("data", chunk => { output += String(chunk).slice(0, 2000); });
  child.stderr?.on("data", chunk => { output += String(chunk).slice(0, 2000); });
  child.on("error", error => { clearTimeout(timer); resolve({ ok: false, output: error.message }); });
  child.on("close", code => { clearTimeout(timer); resolve({ ok: code === 0, output: output.trim() }); });
});

function onPath(executable: string): boolean {
  if (executable.includes("/")) return fs.existsSync(executable);
  return (process.env.PATH ?? "").split(path.delimiter).some(directory => directory && fs.existsSync(path.join(directory, executable)));
}

/** Host-level gaps for the profiles a source run would use. */
export async function hostAdmissionGaps(project: ProjectConfig, probe: HostProbe = defaultHostProbe): Promise<AdmissionGap[]> {
  const environments = project.execution.environments;
  if (!environments) return [];
  const gaps: AdmissionGap[] = [];
  const profiles = Object.entries(environments.profiles);
  if (profiles.some(([, profile]) => profile.kind === "container")) {
    const result = await probe(["docker", "--context", environments.docker_context, "version", "--format", "{{.Server.Version}}"], 5000);
    if (!result.ok) gaps.push({ gate: "environment-health", level: "host", problem: `Docker context "${environments.docker_context}" is not reachable: ${result.output.replace(/\s+/gu, " ").slice(0, 300) || "no answer"}`,
      fix: `start Docker (or create the "${environments.docker_context}" context); items wait on this host and resume when it answers` });
  }
  for (const [name, profile] of profiles) {
    if (profile.kind !== "native") continue;
    for (const readiness of profile.readiness) {
      if (!onPath(readiness.argv[0]!)) gaps.push({ gate: "environment-health", level: "host", problem: `Profile ${name} needs ${readiness.argv[0]}, which is not on this host's PATH.`,
        fix: `install ${readiness.argv[0]} on this host; items wait on this host and resume when it is available` });
    }
  }
  return gaps;
}

export class AdmissionPreflightError extends Error {
  constructor(message: string, readonly gaps: AdmissionGap[]) { super(message); this.name = "AdmissionPreflightError"; }
}

export async function admissionPreflight(project: ProjectConfig, projectDir: string, options: { probe?: HostProbe; host?: boolean } = {}): Promise<AdmissionReport> {
  const gaps = [...projectAdmissionGaps(project, projectDir), ...(options.host === false ? [] : await hostAdmissionGaps(project, options.probe))];
  return { ok: !gaps.some(gap => gap.level === "project"), gaps };
}

export function formatAdmissionGaps(gaps: readonly AdmissionGap[], projectName?: string): string {
  const header = `Admission preflight found ${gaps.length} setup gap${gaps.length === 1 ? "" : "s"}${projectName ? ` for ${projectName}` : ""}:`;
  return [header, ...gaps.map((gap, index) => `${index + 1}. [${gap.level}] ${gap.problem} Fix: ${gap.fix}.`)].join("\n");
}

/** Preparation errors that describe the host, not the item. They wait on the
 * host with bounded backoff instead of blocking the item terminally. */
export function hostReadinessIssue(reason: string): string | null {
  const patterns: Array<[RegExp, string]> = [
    [/failed to connect to the docker API|Cannot connect to the Docker daemon|docker\.sock: connect|Is the docker daemon running/iu, "docker-unreachable"],
    [/unable to resolve docker endpoint|context "[^"]+": context not found/iu, "docker-context-missing"],
    [/spawn docker ENOENT|docker: command not found/iu, "docker-missing"]
  ];
  for (const [pattern, issue] of patterns) if (pattern.test(reason)) return issue;
  return null;
}
