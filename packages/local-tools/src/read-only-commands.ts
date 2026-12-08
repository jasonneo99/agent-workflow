/** Built-in command admission that never widens what a command can change.
 *
 * Two kinds of command are admitted without their own allowlist entry:
 *
 * - a curated read-only probe tier (Git observations, listings, file reads,
 *   searches and `test` existence checks) whose path arguments must pass the
 *   project's file-read policy; and
 * - flag-only variants of a test command the project already allows, such as
 *   `python3 -m pytest -x -q` when `python3 -m pytest` is allowed.
 *
 * Callers still apply shell-metacharacter rejection, the long-running-server
 * check and every blocked pattern first, and execution keeps the scoped write
 * sandbox and environment selection. Nothing here admits installs, pushes,
 * deploys, publishes or code evaluation. */

import path from "node:path";
import fs from "node:fs/promises";

import type { ProjectConfig } from "../../agent-registry/src/schemas.js";
import { assertFileReadAllowed } from "./file-reader.js";

const GIT_READS = new Set(["status", "diff", "log", "show"]);
const GIT_UNSAFE = /^(?:--no-index|--ext-diff|--textconv|--filters|--output|--output-directory|-o|--exec|--upload-pack|--receive-pack|--git-dir|--work-tree|--config-env|-c)(?:=|$)/u;
const TEST_PREDICATES = new Set(["-e", "-f", "-d", "-s", "-r"]);

function safeRelativePath(value: string): boolean {
  if (!value || value.startsWith("-") || path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || value.startsWith("~")) return false;
  if (/[\\:\u0000-\u001f\u007f*?]/u.test(value)) return false;
  const parts = value.replace(/\/+$/u, "").split("/");
  return parts.every(part => part && part !== ".." && part.toLowerCase() !== ".git") || value === ".";
}

function readable(value: string, project: ProjectConfig): boolean {
  if (!safeRelativePath(value)) return false;
  if (value === ".") return true;
  try { assertFileReadAllowed(value.replace(/\/+$/u, ""), project); return true; } catch { return false; }
}

/** The path arguments of a probe that execution must confirm are regular files. */
export function readOnlyProbeFileArguments(argv: readonly string[]): string[] | null {
  const [tool] = argv;
  if (tool === "cat") return argv.slice(1).filter(arg => arg !== "--");
  if (tool === "grep" || tool === "rg") {
    const operands = argv.slice(1).filter(arg => !arg.startsWith("-"));
    return operands.slice(1);
  }
  return null;
}

/** True when argv is one of the curated read-only probes for this project. */
export function readOnlyProbeAllowed(argv: readonly string[], project: ProjectConfig): boolean {
  const [tool, ...args] = argv;
  if (!tool || args.length > 64) return false;
  if (tool === "git") {
    const [sub, ...rest] = args;
    if (!sub || !GIT_READS.has(sub)) return false;
    let afterSeparator = false;
    for (const arg of rest) {
      if (arg === "--") { afterSeparator = true; continue; }
      if (GIT_UNSAFE.test(arg)) return false;
      if (arg.startsWith("-")) { if (afterSeparator) return false; continue; }
      if (path.isAbsolute(arg) || arg.startsWith("../") || arg.includes("/../") || arg === "..") return false;
      if (afterSeparator) { if (!readable(arg, project)) return false; continue; }
      // `rev:path` reads that path; it must be readable by policy.
      if (arg.includes(":")) { const file = arg.slice(arg.indexOf(":") + 1); if (file && !readable(file, project)) return false; continue; }
      // A revision range such as main..HEAD.
      if (arg.includes("..")) { if (!/^[\w./@^~-]*\.\.\.?[\w./@^~-]*$/u.test(arg)) return false; continue; }
      // Anything path-shaped must be readable; plain revisions pass through.
      if (/[/.]/u.test(arg) && !readable(arg, project)) return false;
    }
    return true;
  }
  if (tool === "ls") return args.every(arg => /^-[a-zA-Z1]+$/u.test(arg) || readable(arg, project));
  if (tool === "cat") {
    const files = args.filter(arg => arg !== "--");
    return files.length > 0 && args.every(arg => arg === "--" || readable(arg, project)) && files.every(file => file !== ".");
  }
  if (tool === "grep" || tool === "rg") {
    // Searches read exactly the named files: no recursion, no pattern files,
    // no preprocessors, no following symlinks, no reading standard input.
    const shortUnsafe = tool === "rg" ? /^-[a-zA-Z]*[rRdDfzL][a-zA-Z]*$/u : /^-[a-zA-Z]*[rRdDf][a-zA-Z]*$/u;
    if (args.some(arg => shortUnsafe.test(arg) || /^--(?:recursive|dereference-recursive|directories|devices|file|exclude-from|pre|pre-glob|search-zip|follow|files|type-add|ignore-file|replace)(?:=|$)/u.test(arg))) return false;
    const operands = args.filter(arg => !arg.startsWith("-"));
    const files = operands.slice(1);
    return operands.length >= 2 && files.every(file => file !== "." && readable(file, project));
  }
  if (tool === "test") return args.length === 2 && TEST_PREDICATES.has(args[0]!) && readable(args[1]!, project);
  return false;
}

/** Execution-time check: probe file operands are existing regular files inside cwd. */
export async function assertReadOnlyProbeFiles(argv: readonly string[], cwd: string): Promise<void> {
  const files = readOnlyProbeFileArguments(argv);
  if (!files) return;
  const root = await fs.realpath(cwd);
  for (const file of files) {
    let stat;
    try { stat = await fs.lstat(path.join(root, file)); } catch { throw Error(`Read-only probe file does not exist: ${file}`); }
    if (!stat.isFile()) throw Error(`Read-only probes read named regular files only, not directories or links: ${file}`);
  }
}

/** Git observations admitted by the probe tier never run external diff or textconv programs. */
export function hardenedReadOnlyProbeArgv(argv: readonly string[]): string[] {
  return argv[0] === "git" && ["diff", "show", "log"].includes(argv[1] ?? "") ? [argv[0], argv[1]!, "--no-ext-diff", "--no-textconv", ...argv.slice(2)] : [...argv];
}

const TEST_RUNNER = /^(?:npm (?:test|run test(?::[\w:-]+)?)|(?:npm exec -- )?node (?:[\w=.-]+ )*--test(?: .*)?|python3? (?:-B )?-m (?:pytest|unittest)(?: .*)?|pytest(?: .*)?|go test(?: .*)?|cargo test(?: .*)?|swift test(?: .*)?)$/u;
// Flags that evaluate code, load extra modules or change where results go.
const EVALUATING_FLAG = /^(?:-e|--eval|-p|--print|-c|-r|--require|--import|--loader|--experimental-loader|--env-file|--inspect|--inspect-brk|--rootdir|--confcutdir|--basetemp|-o|--override-ini|--pyargs|--exec|--toolexec|-toolexec|-exec|--config|--target-dir|--manifest-path|--package-path|--scratch-path)(?:=|$)|^-p\S/u;

/** True when commandLine is an allowed test command plus extra flags only. */
export function testFlagVariantAllowed(commandLine: string, argv: readonly string[], project: ProjectConfig): boolean {
  for (const pattern of project.actions.allowed_commands) {
    const base = pattern.trim().replace(/\s+/gu, " ");
    if (base.endsWith(" *") || !TEST_RUNNER.test(base) || commandLine === base || !commandLine.startsWith(`${base} `)) continue;
    const baseLength = base.split(" ").length;
    const extra = argv.slice(baseLength);
    if (extra.length && extra.length <= 16 && extra.every(arg => arg === "--" || (arg.startsWith("-") && arg.length <= 200 && !EVALUATING_FLAG.test(arg)))) return true;
  }
  return false;
}

const OBSERVATION_TOOLS = new Set(["cat", "ls", "grep", "rg", "test", "head", "tail", "wc"]);
const GIT_OBSERVATIONS = new Set(["status", "diff", "show", "log", "rev-parse", "ls-files", "ls-tree", "cat-file", "check-attr", "check-ignore",
  "for-each-ref", "describe", "merge-base", "version", "grep", "blame", "shortlog"]);

/** True when a requested command could only have observed the checkout, had it run: a plain listing, file read,
 * search or Git observation with no shell operators. Used to decide that refusing it loses information but
 * leaves no required effect undone. It grants nothing; admission is decided elsewhere. */
export function observationOnlyCommand(commandLine: string): boolean {
  if (/[;&|<>`$(){}\n\r\\]/u.test(commandLine)) return false;
  const argv = commandLine.trim().split(/\s+/u);
  if (OBSERVATION_TOOLS.has(argv[0] ?? "")) return true;
  if (argv[0] !== "git") return false;
  const sub = argv[1] === "-C" ? argv.slice(3) : argv.slice(1);
  return GIT_OBSERVATIONS.has(sub[0] ?? "") || (sub[0] === "submodule" && sub[1] === "status");
}
