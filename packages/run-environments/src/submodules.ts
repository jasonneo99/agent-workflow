import fs from "node:fs/promises";
import path from "node:path";
import type { ProcessResult } from "./index.js";

type Git = (cwd: string, args: string[], allowFailure?: boolean) => Promise<ProcessResult>;
export interface Gitlink { path: string; commit: string; name: string }

/** Submodules pinned by the tree that is checked out at `root` (gitlinks, mode 160000). */
export async function pinnedSubmodules(root: string, git: Git): Promise<Gitlink[]> {
  const entries = (await git(root, ["ls-files", "--stage", "-z"])).stdout.split("\0").filter(Boolean);
  const links = entries.flatMap(entry => {
    const match = /^160000 ([0-9a-f]{40,64}) 0\t(.+)$/u.exec(entry);
    return match ? [{ commit: match[1]!, path: match[2]! }] : [];
  });
  if (!links.length) return [];
  const names = new Map<string, string>();
  const declared = await git(root, ["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"], true);
  for (const line of declared.exitCode === 0 ? declared.stdout.split("\n") : []) {
    const match = /^submodule\.(.+)\.path (.+)$/u.exec(line.trim());
    if (match) names.set(match[2]!, match[1]!);
  }
  return links.map(link => ({ ...link, name: names.get(link.path) ?? link.path }));
}

/** Tracked files inside checked-out submodules, as superproject-relative paths. */
export async function checkedOutSubmoduleFiles(root: string, git: Git): Promise<string[]> {
  const files: string[] = [];
  for (const link of await pinnedSubmodules(root, git)) {
    try { await fs.lstat(path.join(root, link.path, ".git")); } catch { continue; }
    const listed = await git(path.join(root, link.path), ["ls-files", "-z"], true);
    if (listed.exitCode !== 0) continue;
    for (const file of listed.stdout.split("\0").filter(Boolean)) files.push(`${link.path}/${file}`);
  }
  return files;
}

/**
 * Check out every submodule of a run worktree at its pinned commit, cloning
 * only from the canonical checkout's local copy: no network fetch, and no
 * change to the shared repository configuration.
 */
export async function checkoutPinnedSubmodules(input: { canonicalRoot: string; root: string; git: Git }): Promise<Gitlink[]> {
  const links = await pinnedSubmodules(input.root, input.git);
  for (const link of links) {
    // The absorbed module repository, or else the canonical submodule checkout.
    const candidates = [
      { gitDir: (await input.git(input.canonicalRoot, ["rev-parse", "--path-format=absolute", "--git-path", `modules/${link.name}`])).stdout.trim(),
        url: "" },
      { gitDir: path.join(input.canonicalRoot, link.path, ".git"), url: path.join(input.canonicalRoot, link.path) }
    ];
    let local: string | undefined;
    for (const candidate of candidates) {
      const probe = await input.git(input.canonicalRoot, ["--git-dir=" + candidate.gitDir, "cat-file", "-e", `${link.commit}^{commit}`], true);
      if (probe.exitCode === 0) { local = candidate.url || candidate.gitDir; break; }
    }
    if (!local) {
      throw Error(`Submodule ${link.path} is pinned at ${link.commit}, but that commit is not in the canonical checkout's local copy. `
        + `Run \`git submodule update --init -- ${link.path}\` in the canonical checkout, then prepare the run again.`);
    }
    await input.git(input.root, ["-c", "protocol.file.allow=always", "-c", `submodule.${link.name}.url=${local}`, "-c", `submodule.${link.name}.active=true`,
      "submodule", "update", "--checkout", "--", link.path]);
    const head = (await input.git(path.join(input.root, link.path), ["rev-parse", "HEAD"])).stdout.trim();
    if (head !== link.commit) throw Error(`Submodule ${link.path} checked out ${head}, expected its pin ${link.commit}.`);
  }
  return links;
}

export function insideSubmodule(file: string, links: readonly Pick<Gitlink, "path">[]): boolean {
  return links.some(link => file === link.path || file.startsWith(link.path + "/"));
}
