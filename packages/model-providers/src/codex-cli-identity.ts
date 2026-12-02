import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync, realpathSync, existsSync } from "node:fs";
import path from "node:path";
import { codexCliChildEnvironment } from "./codex-cli-environment.js";
import { assertCodexCliVersion, qualifiedCodexCliVersion } from "./codex-cli-permissions.js";

/**
 * Identity of the code a process actually loaded. The hashes are taken from the
 * module bytes read when this process started, so a later on-disk update does
 * not change what a long-running worker reports. Paths are deliberately omitted.
 */
export interface LoadedRuntimeIdentity {
  processId: number;
  startedAt: string;
  nodeVersion: string;
  platform: string;
  /** SHA-256 of the Codex executor modules as loaded; "unavailable" if unreadable. */
  codexPathHash: string;
}

export interface CodexCodingPathReport {
  provider: "codex-cli";
  /** True only when the environment selects codex-cli as the provider. */
  selected: boolean;
  binaryName: string;
  binaryFound: boolean;
  version?: string;
  qualifiedVersion: string;
  qualified: boolean;
  problem?: string;
  runtime: LoadedRuntimeIdentity;
}

const processStartedAt = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();
const loadedModules = ["codex-cli.ts", "codex-cli-permissions.ts", "codex-cli-environment.ts"];

function hashLoadedModules(): string {
  try {
    const hash = createHash("sha256");
    for (const name of loadedModules) hash.update(name).update(readFileSync(new URL(`./${name}`, import.meta.url)));
    return hash.digest("hex");
  } catch {
    return "unavailable";
  }
}

// Computed once at import: reflects the bytes this process loaded.
const loadedCodexPathHash = hashLoadedModules();

export function loadedRuntimeIdentity(): LoadedRuntimeIdentity {
  return {
    processId: process.pid,
    startedAt: processStartedAt,
    nodeVersion: process.version,
    platform: process.platform,
    codexPathHash: loadedCodexPathHash
  };
}

function resolveBinary(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if (path.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return existsSync(command) ? realpathSync(command) : undefined;
  }
  for (const directory of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, command);
    if (existsSync(candidate)) return realpathSync(candidate);
  }
  return undefined;
}

function defaultRunVersion(binary: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binary, ["--version"], { env: codexCliChildEnvironment(), timeout: 10_000, maxBuffer: 4096 },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

/**
 * Read-only check of the selected Codex coding path: is it the selected
 * provider, is the executable present, and does it report the qualified
 * version. Starts no task and never exposes the executable's path.
 */
export async function verifyCodexCodingPath(options: {
  env?: NodeJS.ProcessEnv;
  runVersion?: (binary: string) => Promise<string>;
} = {}): Promise<CodexCodingPathReport> {
  const env = options.env ?? process.env;
  const command = env.CODEX_CLI_BIN?.trim() || "codex";
  const report: CodexCodingPathReport = {
    provider: "codex-cli",
    selected: env.DEFAULT_MODEL_PROVIDER === "codex-cli",
    binaryName: path.basename(command),
    binaryFound: false,
    qualifiedVersion: qualifiedCodexCliVersion,
    qualified: false,
    runtime: loadedRuntimeIdentity()
  };
  const binary = resolveBinary(command, env);
  if (!binary) return { ...report, problem: "Codex CLI executable was not found." };
  report.binaryFound = true;
  try {
    const output = (await (options.runVersion ?? defaultRunVersion)(binary)).trim();
    report.version = output.replace(/^codex-cli\s+/u, "").slice(0, 40);
    assertCodexCliVersion(output);
    report.qualified = true;
  } catch (error) {
    report.problem = (error as { code?: string }).code === "CODEX_CLI_UNQUALIFIED_VERSION"
      ? (error as Error).message
      : "Codex CLI version could not be read.";
  }
  if (!report.selected && !report.problem) report.problem = "codex-cli is not the selected provider.";
  return report;
}
