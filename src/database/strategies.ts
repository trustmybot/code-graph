// The two resolution strategies that make the code graph's edges (CODE_GRAPH.md, "Name-based and
// type-based resolution"): name-based resolution, and type-based resolution by the language's own checker. The
// setting `graph_resolution` picks one per repo, and every edge records the resolver that made it, its
// provenance. This file names the strategies and nothing else, so the settings and the graph share
// them without loading the graph's parsers.

export const RESOLUTION_STRATEGIES = ["name-based", "type-based"] as const;
export type ResolutionStrategy = (typeof RESOLUTION_STRATEGIES)[number];

/** Name-based resolution: the syntax tree and code-graph's own lookup rules. */
export const NAME_BASED: ResolutionStrategy = "name-based";
/** Type-based resolution: the language's compiler or indexer. */
export const TYPE_BASED: ResolutionStrategy = "type-based";
/**
 * The strategy a repo's graph is built by when its setting names none: type-based, where the
 * language has a checker. A language with none, or whose checker cannot run, is resolved by name
 * all the same, and the layer's note says so (trustmybot/tmb#337).
 */
export const DEFAULT_RESOLUTION_STRATEGY: ResolutionStrategy = TYPE_BASED;
