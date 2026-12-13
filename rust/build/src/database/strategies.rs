//! The two resolution strategies that make the code graph's edges: src/database/strategies.ts. Every
//! edge and layer records the strategy that made it, in its column `strategy`.

/// Name-based resolution: the syntax tree and code-graph's own lookup rules.
pub const NAME_BASED: &str = "name-based";
/// Type-based resolution: the language's compiler or indexer.
pub const TYPE_BASED: &str = "type-based";
/// Both strategies, in the order the TypeScript names them.
pub const RESOLUTION_STRATEGIES: [&str; 2] = [NAME_BASED, TYPE_BASED];
/// The strategy a repo's graph is built by when its setting names none.
pub const DEFAULT_RESOLUTION_STRATEGY: &str = TYPE_BASED;
