import type { CliContext } from "../lib/context.js";
import type { Command } from "commander";
import { writeProjectBundleState } from "../lib/builders-bundle.js";
import { buildBundleManifest, bundleIntegrityRoots, compareBundleManifests, loadCommittedBundleManifest } from "../../../../packages/agent-registry/src/manifest.js";
import { prepareBundlePayload } from "../../../../packages/bundle-trust/src/stage.js";
import { execFileSync } from "node:child_process";
import os from "node:os";
import { type ProjectBundleState, bundleTrustStorePath, publicKeyFingerprint, readBundleTrustStore, signBundleManifest, writeBundleTrustStore } from "../../../../packages/bundle-trust/src/index.js";
import fs from "node:fs/promises";
import path from "node:path";

export function registerBundleCommands(program: Command, ctx: CliContext): void {
  program.command("bundle-stage")
    .description("Stage an explicitly signed package payload without installation or publication")
    .requiredOption("--out <directory>", "new output directory outside the source package")
    .requiredOption("--private-key <file>", "external PEM signing key; never included in the payload")
    .requiredOption("--signer <id>", "signer identity; does not add trust")
    .option("--dependency-record <file>", "matching dependency lock record",path.join(ctx.rootDir,"package-lock.json"))
    .action(async(options:{out:string;privateKey:string;signer:string;dependencyRecord:string})=>{
      const inventoryDir=await fs.mkdtemp(path.join(os.tmpdir(),"agentflow-bundle-inventory-"));
      let packed:{files:Array<{path:string}>};
      try{
        for(const name of ["user.npmrc","global.npmrc"])await fs.writeFile(path.join(inventoryDir,name),"");
        packed=JSON.parse(execFileSync("npm",["pack","--dry-run","--ignore-scripts","--offline","--json","--userconfig",path.join(inventoryDir,"user.npmrc"),"--globalconfig",path.join(inventoryDir,"global.npmrc"),"--cache",path.join(inventoryDir,"cache")],{cwd:ctx.rootDir,encoding:"utf8",maxBuffer:16*1024*1024,timeout:30000,env:{PATH:process.env.PATH,LANG:"C",LC_ALL:"C"}}))[0];
      }finally{await fs.rm(inventoryDir,{recursive:true,force:true});}
      const result=await prepareBundlePayload({sourceDir:ctx.rootDir,outputDir:options.out,files:packed.files.map((file:{path:string})=>file.path),dependencyRecordPath:path.resolve(options.dependencyRecord),privateKeyPath:path.resolve(options.privateKey),signerId:options.signer});
      console.log(JSON.stringify(result,null,2));
    });
  program
    .command("bundle-adopt")
    .description("Record the current reusable bundle as adopted by a project")
    .requiredOption("-p, --project <dir>", "project directory")
    .option("--force", "overwrite an existing .agent-workflow/bundle-state.json")
    .option("--json", "print machine-readable adoption output")
    .action(async (options: { project: string; force?: boolean; json?: boolean }) => {
      const projectDir = path.resolve(process.cwd(), options.project);
      const result = await writeProjectBundleState(ctx, projectDir, Boolean(options.force));
      const statePath = path.join(projectDir, result.relativePath);
      const state = await ctx.readJsonFile<ProjectBundleState>(statePath);
      const output = { projectDir, statePath, status: result.status, state };
      if (options.json) {
        console.log(JSON.stringify(output, null, 2));
        return;
      }
      console.log(`${result.status === "written" ? "Recorded" : "Skipped existing"} bundle state: ${statePath}`);
      if (result.status === "skipped") console.log("Use --force after reviewing bundle-upgrade-preview to replace the recorded baseline.");
    });

  program
    .command("bundle-sign")
    .description("Create a detached Ed25519 signature using an external private key")
    .requiredOption("--private-key <file>", "PEM Ed25519 private key file")
    .requiredOption("--signer <id>", "signer identity")
    .option("--expires-at <timestamp>", "optional ISO-8601 expiration")
    .option("--out <file>", "signature output", path.join(ctx.rootDir, "agent-workflow.bundle.sig.json"))
    .action(async (options: { privateKey: string; signer: string; expiresAt?: string; out: string }) => {
      if (options.expiresAt && !Number.isFinite(Date.parse(options.expiresAt))) throw new Error("--expires-at must be an ISO-8601 timestamp");
      const manifest = await loadCommittedBundleManifest(ctx.rootDir);
      if (!manifest) throw new Error("Bundle manifest is missing.");
      const current = await buildBundleManifest(ctx.rootDir, { integrityRoots: bundleIntegrityRoots(manifest) });
      const drift = compareBundleManifests(manifest, current);
      if (drift.length) throw new Error(`Refusing to sign a modified bundle: ${drift.join("; ")}`);
      const signature = signBundleManifest({ manifest, privateKey: await fs.readFile(path.resolve(options.privateKey), "utf8"), signerId: options.signer, expiresAt: options.expiresAt });
      const output = path.resolve(options.out);
      await fs.writeFile(output, `${JSON.stringify(signature, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
      console.log(`Wrote ${output}`);
      console.log(`Signer fingerprint: ${signature.signer.keyFingerprint}`);
    });

  program
    .command("bundle-trust")
    .description("List, add, or remove trusted bundle signer public keys")
    .option("--public-key <file>", "PEM public key to trust")
    .option("--signer <id>", "signer identity for the trusted key")
    .option("--remove <fingerprint>", "remove a trusted fingerprint")
    .option("--json", "print trust store JSON")
    .action(async (options: { publicKey?: string; signer?: string; remove?: string; json?: boolean }) => {
      const store = await readBundleTrustStore();
      if (options.publicKey) {
        if (!options.signer) throw new Error("--signer is required with --public-key");
        const publicKey = await fs.readFile(path.resolve(options.publicKey), "utf8");
        const fingerprint = publicKeyFingerprint(publicKey);
        store.keys = [...store.keys.filter((key) => key.fingerprint !== fingerprint), { fingerprint, signerId: options.signer, publicKey, trustedAt: new Date().toISOString() }];
        await writeBundleTrustStore(store);
      }
      if (options.remove) {
        store.keys = store.keys.filter((key) => key.fingerprint !== options.remove);
        await writeBundleTrustStore(store);
      }
      if (options.json) console.log(JSON.stringify(store, null, 2));
      else {
        console.log(`Bundle trust store: ${bundleTrustStorePath()}`);
        console.log(store.keys.length ? store.keys.map((key) => `- ${key.signerId}: ${key.fingerprint}`).join("\n") : "- No trusted signer keys.");
      }
    });

}
