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
  if (!required.size) return;
  const names = [...required].sort();
  const extensions = [...new Set(names.map(name => DECLARATION.exec(name)?.[0].slice(2) ?? path.posix.extname(name)))].sort();
  throw Error(`Environment profile ${input.profile} drops tracked source that its code needs: ${names.slice(0, 10).join(", ")}`
    + `${names.length > 10 ? ` and ${names.length - 10} more` : ""}. Add ${extensions.join(", ")} to source_extensions for this profile.`);
}
