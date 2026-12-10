// The contract of the Python code graph's modules (README.md, "The module contract"). A module is
// the code for one framework: it tells the tool what the framework decides at run time and the code
// alone does not say, such as which pytest fixture fills a test's parameter. The tool asks each
// module the registry lists (registry.ts) for its part before any call is asked, and names no
// module; a module names no other module.
import type { PythonFacts } from "../facts.ts";
import type { MayEdgeRule, MustEdgeRule } from "../rules/contract.ts";

/**
 * A file's in-memory copy a module gives pyright in place of the commit's text: what pyright reads
 * of the file (`render`), and where an offset of the file as the commit holds it is in the copy
 * (`toOverlay`), so the tool finds a call the graph recorded in the commit's text where the copy
 * moved it.
 */
export type FileOverlay = {
  render(): string;
  toOverlay(offset: number): number;
};

/** What a module is given: the commit's files of the language, the facts over the program, and the settings files the tool read (configFiles among them). */
export type ModuleInput = {
  files: ReadonlyMap<string, string>;
  facts: PythonFacts;
  configs: ReadonlyMap<string, string>;
};

/**
 * What a module gives the tool: its copies of files, by file, which pyright is left reading; and
 * the rules it adds, by the two rule contracts (rules/contract.ts). A rule holds the module's own
 * reading, as a closure or a field of the rule object, never through the rule context.
 */
export type ModuleContribution = {
  overlays: ReadonlyMap<string, FileOverlay>;
  /** Asked in the must edge rules' module place (rules/registry.ts, mustEdgeRules), in this order. */
  mustEdgeRules: readonly MustEdgeRule[];
  /** Asked after the registry's own may edge rules of their pass, in this order. */
  mayEdgeRules: readonly MayEdgeRule[];
};

/**
 * A module: its name, for a reader; the settings files of the commit it reads, by their path from
 * the repo's top, which the tool asks for beside its own; and `contribute`, which the tool calls
 * once per program, before any call is asked.
 *
 * Several modules: the tool asks them in the registry's order. A module may show pyright copies
 * while it works (PythonFacts.show), each shown over the commit's text; once every module has given
 * its part, the tool shows pyright the copies it kept. Two modules that give a copy of one file do
 * not merge: the first registered module's copy is kept, every later one's for that file is
 * dropped, and a later module's rules read that file as the first module's copy.
 */
export type PythonModule = {
  name: string;
  configFiles: ReadonlySet<string>;
  contribute(given: ModuleInput): ModuleContribution;
};
