import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

// Lists the files the boundary check scans. Inside a git checkout this is exactly `git ls-files`.
// Run containers receive a source snapshot without .git, so there the check walks the tree and
// applies the .gitignore files it finds instead of failing outright.

const alwaysSkipped = new Set([".git", "node_modules"]);

function defaultGit(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", missing: result.error?.code === "ENOENT" };
}

function insideGit(root, git) {
  const probe = git(["rev-parse", "--is-inside-work-tree"], root);
  if (probe.missing) return false;
  if (probe.status === 0) return probe.stdout.trim() === "true";
  if (/not a git repository/iu.test(probe.stderr)) return false;
  throw Error(`git could not inspect ${root}: ${probe.stderr.trim() || `exit ${probe.status}`}`);
}

function globSource(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") { i++; out += "(?:.*/)?"; } else out += ".*";
      } else out += "[^/]*";
    } else if (char === "?") out += "[^/]";
    else if (char === "\\" && i + 1 < glob.length) out += glob[++i].replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
    else out += char.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
  }
  return out;
}

/** Parses one .gitignore (common syntax: comments, !negation, trailing / for directories, anchors, *, **, ?). */
export function parseGitignore(text, base = "") {
  const rules = [];
  for (const raw of text.split(/\r?\n/u)) {
    let line = raw.replace(/(?<!\\)\s+$/u, "");
    if (!line || line.startsWith("#")) continue;
    const negate = line.startsWith("!");
    if (negate) line = line.slice(1);
    const directoryOnly = line.endsWith("/");
    if (directoryOnly) line = line.slice(0, -1);
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (!line) continue;
    const prefix = base ? `${base.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&")}/` : "";
    rules.push({ negate, directoryOnly, regex: new RegExp(`^${prefix}${anchored ? "" : "(?:.*/)?"}${globSource(line)}$`, "u") });
  }
  return rules;
}

/** Last matching rule wins, as in git. Directories that are ignored are not descended into. */
export function isIgnored(rules, relative, isDirectory) {
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) continue;
    if (rule.regex.test(relative)) ignored = !rule.negate;
  }
  return ignored;
}

export function walkSourceFiles(root) {
  const files = [];
  const visit = (relativeDir, inherited) => {
    const absolute = path.join(root, relativeDir);
    let rules = inherited;
    const ignoreFile = path.join(absolute, ".gitignore");
    if (fs.existsSync(ignoreFile)) rules = [...inherited, ...parseGitignore(fs.readFileSync(ignoreFile, "utf8"), relativeDir)];
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      if (alwaysSkipped.has(entry.name)) continue;
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const directory = entry.isDirectory();
      if (isIgnored(rules, relative, directory)) continue;
      if (directory) visit(relative, rules);
      else if (entry.isFile() || entry.isSymbolicLink()) files.push(relative);
    }
  };
  visit("", []);
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function listBoundaryFiles(root, options = {}) {
  const git = options.git ?? defaultGit;
  if (insideGit(root, git)) {
    const listed = git(["ls-files", "-z"], root);
    if (listed.status !== 0) throw Error(`git ls-files failed in ${root}: ${listed.stderr.trim()}`);
    return { source: "git", files: listed.stdout.split("\0").filter(Boolean) };
  }
  return { source: "walk", files: walkSourceFiles(root) };
}
