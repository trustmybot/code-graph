// Checks every relative link in the tracked markdown files: the target file exists, and an
// #anchor into a markdown file matches one of its headings. http(s) and mailto links are skipped.
//   bun tests/lint/links.ts     run from anywhere inside the repo; exits 1 on any broken link
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { anchorsOf, proseLines } from "../../src/knowledge/markdown-headings.ts";

// Ported from trustmybot/tmb's tests/lint/links.ts. The heading anchors are the code graph's own
// (src/knowledge/markdown-headings.ts), re-exported for this checker's tests.
export { anchorsOf, slugify } from "../../src/knowledge/markdown-headings.ts";

// [text](target) and ![alt](target); the target may be <bracketed> and carry a "title".
const INLINE_LINK = /!?\[(?:[^\]\\]|\\.)*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
// [label]: target
const REFERENCE_DEFINITION = /^\s{0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/;
const SKIPPED_SCHEME = /^(?:https?:|mailto:)/i;

export type BrokenLink = { file: string; line: number; target: string; reason: string };

function linkTargets(line: string): string[] {
  const withoutCode = line.replace(/`+[^`]*`+/g, "");
  const targets = [...withoutCode.matchAll(INLINE_LINK)].map((match) => match[1] ?? "");
  const reference = REFERENCE_DEFINITION.exec(withoutCode)?.[1];
  if (reference !== undefined) targets.push(reference);
  return targets.map((target) => target.replace(/^<|>$/g, ""));
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Checks the links in the given repo-relative markdown files under root. */
export function checkLinks(root: string, files: string[]): BrokenLink[] {
  const broken: BrokenLink[] = [];
  const anchorCache = new Map<string, Set<string>>();
  const anchorsFor = (absolute: string): Set<string> => {
    let anchors = anchorCache.get(absolute);
    if (!anchors) {
      anchors = anchorsOf(readFileSync(absolute, "utf8"));
      anchorCache.set(absolute, anchors);
    }
    return anchors;
  };

  for (const file of files) {
    const absoluteFile = path.join(root, file);
    for (const { text, line } of proseLines(readFileSync(absoluteFile, "utf8"))) {
      for (const target of linkTargets(text)) {
        if (target === "" || SKIPPED_SCHEME.test(target)) continue;
        const hashAt = target.indexOf("#");
        const pathPart = safeDecode(hashAt === -1 ? target : target.slice(0, hashAt));
        const anchor = hashAt === -1 ? null : safeDecode(target.slice(hashAt + 1));
        const report = (reason: string) => broken.push({ file, line, target, reason });

        const resolved = pathPart === "" ? absoluteFile : path.resolve(path.dirname(absoluteFile), pathPart.split("?")[0]!);
        if (!existsSync(resolved)) {
          report("no such file");
          continue;
        }
        if (anchor === null || anchor === "" || !resolved.toLowerCase().endsWith(".md") || statSync(resolved).isDirectory()) continue;
        if (!anchorsFor(resolved).has(anchor.toLowerCase())) report(`no heading for #${anchor}`);
      }
    }
  }
  return broken;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

if (import.meta.main) {
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  const files = git(root, ["ls-files", "-z", "--", "*.md"]).split("\0").filter(Boolean);
  const broken = checkLinks(root, files);
  for (const link of broken) console.log(`${link.file}:${link.line}: ${link.target} (${link.reason})`);
  console.log(broken.length === 0 ? `links: ${files.length} markdown files, no broken links` : `links: ${broken.length} broken`);
  process.exitCode = broken.length === 0 ? 0 : 1;
}
