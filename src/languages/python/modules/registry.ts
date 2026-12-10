// The registry of the Python code graph's modules (README.md, "The module contract"): the modules
// the tool asks, and how their parts are put together. Adding a module is one folder beside this
// file and one line here. The tool imports this file alone of the folder.
import type { FileOverlay, ModuleContribution, ModuleInput, PythonModule } from "./contract.ts";
import { pytestModule } from "./pytest/index.ts";
import type { MayEdgeRule, MustEdgeRule } from "../rules/contract.ts";

export type { FileOverlay, ModuleContribution, ModuleInput, PythonModule } from "./contract.ts";

/** The modules, in the order the tool asks them: the first one's copy of a file is the one kept. */
export const PYTHON_MODULES: readonly PythonModule[] = [pytestModule];

/** Every settings file the modules read, by its path from the repo's top. */
export function moduleConfigFiles(modules: readonly PythonModule[]): ReadonlySet<string> {
  return new Set(modules.flatMap((m) => [...m.configFiles]));
}

/**
 * Every module's part, put together: each module asked in order; its copy of a file kept unless a
 * module before it gave one, else dropped (PythonModule); every module's rules, in the modules'
 * order. Then pyright is shown the copies kept, so it reads those whatever a later module showed;
 * with one module, that is what it was left reading.
 */
export function moduleContributions(modules: readonly PythonModule[], given: ModuleInput): ModuleContribution {
  const overlays = new Map<string, FileOverlay>();
  const mustEdgeRules: MustEdgeRule[] = [];
  const mayEdgeRules: MayEdgeRule[] = [];
  for (const module of modules) {
    const part = module.contribute(given);
    for (const [file, overlay] of part.overlays) if (!overlays.has(file)) overlays.set(file, overlay);
    mustEdgeRules.push(...part.mustEdgeRules);
    mayEdgeRules.push(...part.mayEdgeRules);
  }
  given.facts.show(new Map([...overlays].map(([file, overlay]) => [file, overlay.render()])));
  return { overlays, mustEdgeRules, mayEdgeRules };
}
