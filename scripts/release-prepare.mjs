#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const args = process.argv.slice(2);
const dryRun = takeFlag("--dry-run");
const allowDirty = takeFlag("--allow-dirty");
const skipTests = takeFlag("--skip-tests");
const stageDir = takeOption("--stage-dir") ?? path.join(os.tmpdir(), `agentflow-release-${randomUUID()}`);
const signingKey = takeOption("--signing-key") ?? process.env.AGENTFLOW_RELEASE_SIGNING_KEY ?? null;
const signer = takeOption("--signer") ?? process.env.AGENTFLOW_RELEASE_SIGNER ?? null;
const bump = args.shift() ?? "patch";

if (args.length) {
  fail(`Unknown argument(s): ${args.join(" ")}`);
}

if (!["patch", "minor", "major"].includes(bump) && !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(bump)) {
  fail("Release bump must be patch, minor, major, or an explicit semver version.");
}

main();

function main() {
  process.chdir(rootDir);
  const currentVersion = readPackageVersion();

  console.log(`Agent Workflow release prepare`);
  console.log(`Current version: ${currentVersion}`);
  console.log(`Requested bump: ${bump}`);
  console.log(`Signer: ${signer ?? "not configured"}`);
  console.log(`Signing key: ${signingKey ? "configured" : "not configured"}`);

  if (!signingKey || !signer) {
    const message = "Release signing requires --signing-key and --signer, or AGENTFLOW_RELEASE_SIGNING_KEY and AGENTFLOW_RELEASE_SIGNER.";
    if (!dryRun) fail(message);
    console.log(`\n${message}`);
    console.log("Dry-run output will use placeholder signing values.");
  } else if (!fs.existsSync(signingKey)) {
    fail("Signing key file was not found.");
  }

  if (stageDir) {
    const target = path.resolve(rootDir, stageDir);
    try { fs.lstatSync(target); fail("Staging output must not already exist."); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
    let parent;
    try { parent = fs.realpathSync(path.dirname(target)); }
    catch { fail("Staging parent directory must already exist."); }
    const relative = path.relative(fs.realpathSync(rootDir), path.join(parent, path.basename(target)));
    if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) fail("Staging output must be outside the checkout.");
  }

  const status = gitStatus();
  if (status && dryRun) {
    console.log("\nWorking tree has changes; real release prep will require a clean tree unless --allow-dirty is passed.");
  } else if (status && !allowDirty) {
    fail(`Working tree is not clean. Commit or stash changes first, or pass --allow-dirty.\n${status}`);
  }

  if (dryRun) {
    console.log("\nDry run only. No files were changed.");
    console.log("Would run:");
    printPlan();
    return;
  }

  run("npm", ["version", bump, "--no-git-tag-version"]);
  const nextVersion = readPackageVersion();
  run("npm", ["run", "bundle-manifest", "--", "--write"]);
  run("npm", ["run", "agentflow", "--", "bundle-sign", "--private-key", signingKey, "--signer", signer]);
  run("npm", ["run", "validate"]);
  run("npm", ["run", "validate-examples"]);
  run("npm", ["run", "typecheck"]);
  if (!skipTests) run("npm", ["test"]);
  run("npm", ["run", "pack:check"]);
  if (stageDir) run("npm", ["run", "agentflow", "--", "bundle-stage", "--out", stageDir, "--private-key", signingKey, "--signer", signer]);
  run("npm", ["pack", path.join(path.resolve(rootDir, stageDir), "package"), "--ignore-scripts", "--offline", "--pack-destination", path.resolve(rootDir, stageDir)]);

  console.log("\nRelease preparation complete.");
  console.log(`Prepared version: ${nextVersion}`);
  console.log("\nNext commands:");
  console.log("git add package.json package-lock.json agent-workflow.bundle.json agent-workflow.bundle.sig.json");
  console.log(`git commit -m "Prepare v${nextVersion} package release"`);
  console.log("git push origin master");
  console.log("\nThen run the GitHub Actions workflow: Publish Package");
  console.log(`Review the signed archive in ${stageDir}, attach that exact archive to the matching v${nextVersion} GitHub release, then dispatch Publish Package with that release tag.`);
}

function printPlan() {
  const key = signingKey ? "<configured-signing-key>" : "/secure/release-private.pem";
  const signerId = signer ?? "release@example.com";
  console.log(`npm version ${bump} --no-git-tag-version`);
  console.log("npm run bundle-manifest -- --write");
  console.log(`npm run agentflow -- bundle-sign --private-key ${key} --signer ${signerId}`);
  console.log("npm run validate");
  console.log("npm run validate-examples");
  console.log("npm run typecheck");
  if (!skipTests) console.log("npm test");
  console.log("npm run pack:check");
  if (stageDir) console.log(`npm run agentflow -- bundle-stage --out ${JSON.stringify(stageDir)} --private-key ${key} --signer ${signerId}`);
  console.log(`npm pack <staged-package> --ignore-scripts --offline --pack-destination <stage-directory>`);
}

function readPackageVersion() {
  return JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")).version;
}

function gitStatus() {
  const result = spawnSync("git", ["status", "--porcelain"], { cwd: rootDir, encoding: "utf8" });
  if (result.status !== 0) {
    fail(result.stderr || "Could not read git status.");
  }
  return result.stdout.trim();
}

function run(command, commandArgs) {
  const visibleArgs = commandArgs.map((arg, index) => commandArgs[index - 1] === "--private-key" ? "<configured-signing-key>" : arg);
  console.log(`\n$ ${[command, ...visibleArgs].join(" ")}`);
  const result = spawnSync(command, commandArgs, { cwd: rootDir, stdio: "inherit" });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function takeFlag(name) {
  const index = args.indexOf(name);
  if (index === -1) return false;
  args.splice(index, 1);
  return true;
}

function takeOption(name) {
  const index = args.indexOf(name);
  if (index === -1) return null;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) fail(`${name} requires a value.`);
  args.splice(index, 2);
  return value;
}

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}
