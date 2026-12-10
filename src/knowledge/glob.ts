// The glob patterns an area includes and leaves out files by.
// One compiled matcher per pattern string, returned again for the same pattern: a matcher is a pure
// function of its pattern, so nothing needs invalidating. A project's patterns are few (those of
// its areas and databases), so the kept matchers need no eviction.
const matchers = new Map<string, (path: string) => boolean>();

/** How many distinct patterns have been compiled into matchers so far. */
export function globPatternsCompiled(): number {
  return matchers.size;
}

/** A glob over repo paths: `**` crosses folders, `*` and `?` stay within one; the same pattern gets the same matcher. */
export function globMatcher(pattern: string): (path: string) => boolean {
  let matcher = matchers.get(pattern);
  if (matcher === undefined) {
    matcher = compileGlob(pattern);
    matchers.set(pattern, matcher);
  }
  return matcher;
}

function compileGlob(pattern: string): (path: string) => boolean {
  const clean = pattern.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  let re = "";
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i]!;
    if (c === "*" && clean[i + 1] === "*") {
      // `**/` matches no folder too; a trailing `**` matches everything below.
      if (clean[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  // A pattern that names a folder holds everything in it.
  const regex = new RegExp(`^${re}(?:/.*)?$`);
  return (path) => regex.test(path);
}
