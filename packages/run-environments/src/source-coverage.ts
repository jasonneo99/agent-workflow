import path from "node:path";

/** At most this many excluded paths are named in plans and evidence. */
export const EXCLUDED_SOURCE_SAMPLE = 50;

const CODE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const DECLARATION = /\.d\.[cm]?ts$/u;
const RELATIVE_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](\.{1,2}\/[^"'\n]+)["']/gmu;

/**
 * `source_extensions` narrows what a container sees. That is intended for
 * assets, but a type declaration or a code module that kept code imports
 * cannot be dropped without breaking the check that runs inside it, and the
 * resulting failure (for example TS7016) points far from the real cause.
 */
export function assertExcludedSourceCoverage(input: {
  profile: string;
  kept: ReadonlyArray<{ path: string; body: Buffer }>;
  excluded: readonly string[];
}): void {
  if (!input.excluded.length) return;
  const excluded = new Set(input.excluded);
  const required = new Set(input.excluded.filter(file => DECLARATION.test(file)));
  for (const file of input.kept) {
    if (!CODE_EXTENSIONS.includes(path.posix.extname(file.path))) continue;
    for (const match of file.body.toString("utf8").matchAll(RELATIVE_SPECIFIER)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), match[1]!));
      const candidates = path.posix.extname(target) ? [target] : CODE_EXTENSIONS.map(extension => target + extension);
      for (const candidate of candidates) {
        if (excluded.has(candidate) && CODE_EXTENSIONS.includes(path.posix.extname(candidate))) required.add(candidate);
      }
    }
  }
  if (!required.size) return assertTestLoadedSourceCoverage(input.profile, input.kept, excluded);
  const names = [...required].sort();
  const extensions = [...new Set(names.map(name => DECLARATION.exec(name)?.[0].slice(2) ?? path.posix.extname(name)))].sort();
  throw Error(`Environment profile ${input.profile} drops tracked source that its code needs: ${names.slice(0, 10).join(", ")}`
    + `${names.length > 10 ? ` and ${names.length - 10} more` : ""}. Add ${extensions.join(", ")} to source_extensions for this profile.`);
}

const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/)test_[^/]+$|_test\.[^/]+$|\.(?:test|spec)\.[^/]+$/u;
const STRING_LITERAL = /(["'`])([^"'`\n\\]{3,300})\1/gu;

/**
 * A test that opens a project file by its literal path fails inside the
 * container when `source_extensions` drops that file (for example an
 * extensionless script), and the failure reads as a missing file rather than
 * a profile gap. Only exact project-relative literals that name an excluded
 * tracked file count, so prose and computed paths never refuse a plan.
 */
function assertTestLoadedSourceCoverage(profile: string, kept: ReadonlyArray<{ path: string; body: Buffer }>, excluded: ReadonlySet<string>): void {
  const required = new Map<string, string>();
  for (const file of kept) {
    if (!TEST_FILE.test(file.path)) continue;
    for (const match of file.body.toString("utf8").matchAll(STRING_LITERAL)) {
      const literal = match[2]!.replace(/^\.\//u, "");
      if (literal.includes("/") && excluded.has(literal) && !required.has(literal)) required.set(literal, file.path);
    }
  }
  if (!required.size) return;
  const names = [...required.keys()].sort();
  const extensions = [...new Set(names.map(name => path.posix.extname(name)).filter(Boolean))].sort();
  throw Error(`Environment profile ${profile} drops tracked files that its tests load by path: `
    + names.slice(0, 10).map(name => `${name} (loaded by ${required.get(name)})`).join(", ")
    + `${names.length > 10 ? ` and ${names.length - 10} more` : ""}. List each path in this profile's source_paths`
    + `${extensions.length ? `, or add ${extensions.join(", ")} to its source_extensions` : ""}.`);
}
