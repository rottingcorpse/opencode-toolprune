/**
 * Whole-pattern matching for protection entries.
 *
 * A protection entry is either an exact tool name or a `*` glob: `*` matches zero or more
 * characters (including `/`), `?` exactly one, everything else literally -- the same simple
 * semantics opencode's own permission patterns use, so a pattern means the same thing in both
 * places. Case-sensitive: tool ids are case-sensitive on every platform opencode runs on.
 */

/** Escape a literal string for use inside a regular expression. */
function escapeLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Compile one protection entry (name or `*`/`?` glob) into a matcher. */
export function compilePattern(pattern: string): (name: string) => boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return (name) => name === pattern;
  }
  let source = "^";
  for (const char of pattern) {
    if (char === "*") source += ".*";
    else if (char === "?") source += ".";
    else source += escapeLiteral(char);
  }
  source += "$";
  const regexp = new RegExp(source);
  return (name) => regexp.test(name);
}

/** True when `name` matches any of the patterns (exact name or glob). */
export function matchesAny(name: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => compilePattern(pattern)(name));
}