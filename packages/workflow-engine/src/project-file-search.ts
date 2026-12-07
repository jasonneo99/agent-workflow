import fs from "node:fs/promises";
import path from "node:path";

export async function boundedProjectFileSearch(projectRootUri: string, query: string): Promise<string[]> {
  return (await boundedProjectFileSearchResult(projectRootUri, query)).matches;
}

/** Directory entries one search may inspect; large enough to cover a whole mid-size repository. */
export const MAX_SEARCH_INSPECTED_ENTRIES = 20000;
export const MAX_SEARCH_MATCHES = 40;

// Models phrase searches in prose ("tests filenames containing chat or development,
// maximum 20 matches"); these words describe the request, not the path.
const QUERY_FILLER = new Set(["a", "an", "and", "any", "all", "by", "containing", "contains", "directory", "directories", "ending", "file", "filename", "filenames", "files", "folder", "for", "in", "into", "like", "match", "matches", "matching", "max", "maximum", "named", "of", "or", "path", "paths", "source", "the", "under", "with", "within"]);

export function projectSearchTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^a-z0-9._-]+/u)
    .map((term) => term.replace(/^[._-]+$/u, ""))
    .filter((term) => term.length >= 2 && !QUERY_FILLER.has(term) && !/^\d+$/u.test(term)))].slice(0, 6);
}

export async function boundedProjectFileSearchResult(projectRootUri: string, query: string): Promise<{ matches: string[]; truncated: boolean; inspected: number; partial?: boolean }> {
  const terms = projectSearchTerms(query);
  if (!terms.length) return { matches: [], truncated: false, inspected: 0 };
  const matches: string[] = [];
  const partials: Array<{ path: string; score: number }> = [];
  const minimumPartialScore = Math.max(2, Math.ceil(terms.length / 2));
  let inspected = 0;
  let truncated = false;
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > 8 || inspected >= MAX_SEARCH_INSPECTED_ENTRIES || matches.length >= MAX_SEARCH_MATCHES) { truncated = true; return; }
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
    // Runtime receipts must not consume the source-discovery budget before source.
    entries.sort((a, b) => Number(a.name === ".agent-workflow") - Number(b.name === ".agent-workflow") || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (inspected >= MAX_SEARCH_INSPECTED_ENTRIES || matches.length >= MAX_SEARCH_MATCHES) { truncated = true; break; }
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "DerivedData" || entry.name === "build" || entry.name === "dist" || entry.name === "coverage") continue;
      if (entry.name.startsWith(".") && entry.name !== ".agent-workflow") continue;
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(projectRootUri, absolute).replace(/\\/g, "/");
      inspected += 1;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(absolute, depth + 1);
        continue;
      }
      if (/\.(?:env|pem|key|p12|mobileprovision)$/iu.test(entry.name)) continue;
      const haystack = relative.toLowerCase();
      const score = terms.filter((term) => haystack.includes(term)).length;
      if (score === terms.length) matches.push(relative);
      else if (terms.length > 1 && score >= minimumPartialScore) partials.push({ path: relative, score });
    }
  };
  await walk(projectRootUri, 0);
  if (!matches.length && partials.length) {
    // No path holds every term: offer the closest paths rather than a bare "no matches".
    const closest = partials.sort((left, right) => right.score - left.score || left.path.length - right.path.length || left.path.localeCompare(right.path))
      .slice(0, MAX_SEARCH_MATCHES).map((item) => item.path);
    return { matches: closest, truncated, inspected, partial: true };
  }
  return { matches: matches.sort((left, right) => left.length - right.length || left.localeCompare(right)), truncated, inspected };
}
