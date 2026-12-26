// The tools/call cases both MCP parity tests run (docs/RUST_MIGRATION.md): the binary's server
// against the TypeScript one over stdio, and the addon's GraphSession against the TypeScript one in
// process. An answer from each tool and each of its options, a graph behind HEAD, and every refusal.
import type { Repos } from "./cli-binary.ts";

/** A repo of the parity tests, by name. */
export type RepoName = keyof Omit<Repos, "remove">;

/** One tools/call: the tool, its arguments, the repo, and what the TypeScript answer must show. */
export type Call = { tool: string; args?: unknown; repo?: RepoName; shows: string };

export const CALLS: Call[] = [
  // An answer from each tool, and each tool's options.
  { tool: "code_graph_map", args: {}, shows: '"freshness"' },
  { tool: "code_graph_map", args: { path: "src", depth: 1 }, shows: "shop.ts" },
  { tool: "code_graph_map", shows: '"untrusted"' },
  { tool: "code_graph_find", args: { query: "total" }, shows: "src/shop.ts" },
  { tool: "code_graph_find", args: { query: "total", k: 1, area: "billing", skip_areas: ["cart"] }, shows: "total" },
  { tool: "code_graph_find", args: { query: "zzzqqq" }, shows: "Ruby" },
  { tool: "code_graph_symbol", args: { name: "total" }, shows: "checkout" },
  { tool: "code_graph_symbol", args: { name: "handle", path: "src/handlers/b.ts" }, shows: "src/handlers/b.ts" },
  { tool: "code_graph_symbol", args: { name: "nothing" }, shows: "Ruby" },
  { tool: "code_graph_scope", args: { objective: "change the tax" }, shows: '"files"' },
  { tool: "code_graph_scope", args: { objective: "", anchors: ["tax", "src/cart.ts"], k: 3, area: "billing", skip_areas: ["cart"] }, shows: '"files"' },
  { tool: "code_graph_scope", args: { objective: "zzzqqq" }, shows: "Ruby" },
  { tool: "code_graph_stats", args: {}, shows: "typescript" },
  { tool: "code_graph_unresolved", args: {}, shows: "spin" },
  { tool: "code_graph_unresolved", args: { by: "name", reason: "indirect", name: "spin", area: "cart", skip_areas: ["billing"], limit: 2, offset: 0 }, shows: '"groups"' },
  { tool: "code_graph_duplicates", args: {}, shows: "handle" },
  { tool: "code_graph_duplicates", args: { by: "signature", kind: "function", min: 2, area: "billing", skip_areas: ["cart"], limit: 3, offset: 1 }, shows: '"groups"' },
  { tool: "code_graph_dead", args: {}, shows: "unusedHelper" },
  { tool: "code_graph_dead", args: { category: "unused", kind: "function", area: "billing", skip_areas: ["cart"], limit: 5, offset: 3 }, shows: '"rows"' },
  { tool: "code_graph_dead", args: { limit: 200 }, shows: "answer_cut" },
  { tool: "code_graph_dead", args: { limit: 200, offset: 30 }, shows: "answer_cut" },
  { tool: "code_graph_impact", args: { name: "tax" }, shows: "total" },
  { tool: "code_graph_impact", args: { name: "handle", path: "src/handlers/a.ts", depth: 1, include_possible: true, limit: 1, offset: 0 }, shows: "handle" },
  { tool: "code_graph_impact", args: { name: "handle" }, shows: '"candidates"' },
  { tool: "code_graph_impact", args: { name: "nothing" }, shows: "Ruby" },
  { tool: "code_graph_tests_for", args: { names: ["tax", "total"] }, shows: "tests/shop.test.ts" },
  { tool: "code_graph_path", args: { from: "checkout", to: "tax" }, shows: "total" },
  { tool: "code_graph_path", args: { from: "tax", to: "checkout", max_depth: 2 }, shows: '"paths"' },
  { tool: "code_graph_area_list", args: {}, shows: "billing" },
  { tool: "code_graph_area_list", args: { unplaced: 1 }, shows: '"unplaced"' },
  { tool: "code_graph_edges", args: {}, shows: "cart" },
  { tool: "code_graph_edges", args: { from: "cart", to: "billing", kind: "call", limit: 5, offset: 0 }, shows: "src/cart.ts" },
  { tool: "code_graph_concept_list", args: {}, shows: "checkout total" },
  { tool: "code_graph_concept_list", args: { query: "checkout" }, shows: "checkout total" },
  { tool: "code_graph_concept_list", args: { name: "checkout total" }, shows: "checkout sums" },
  // A graph behind HEAD answers, with the lines that say so as a second text.
  { tool: "code_graph_find", args: { query: "total" }, repo: "behind", shows: "behind" },
  { tool: "code_graph_stats", args: {}, repo: "behind", shows: "behind" },
  // The refusals.
  { tool: "code_graph_nope", args: {}, shows: "unknown tool code_graph_nope" },
  { tool: "code_graph_find", args: {}, shows: "needs query" },
  { tool: "code_graph_find", args: { query: "total", z: 1, y: 2 }, shows: "does not take z, y" },
  { tool: "code_graph_stats", args: { z: 1 }, shows: "allowed: no fields" },
  { tool: "code_graph_find", args: { query: "  " }, shows: "text that is not blank" },
  { tool: "code_graph_find", args: { query: 3 }, shows: "must be text that is not blank" },
  { tool: "code_graph_find", args: { query: "total", k: 0 }, shows: "must be an integer from" },
  { tool: "code_graph_find", args: { query: "total", k: 1.5 }, shows: "must be an integer from" },
  { tool: "code_graph_impact", args: { name: "tax", include_possible: "yes" }, shows: "must be true or false" },
  { tool: "code_graph_scope", args: { anchors: "tax" }, shows: "must be a list, each item" },
  { tool: "code_graph_scope", args: { anchors: [" "] }, shows: "must be a list, each item" },
  { tool: "code_graph_unresolved", args: { by: "file" }, shows: "must be one of" },
  { tool: "code_graph_map", args: { path: 3 }, shows: "path must be text" },
  { tool: "code_graph_scope", args: { objective: " " }, shows: "needs an objective or at least one anchor" },
  { tool: "code_graph_tests_for", args: { names: [] }, shows: "at least one name" },
  { tool: "code_graph_find", args: { query: "total", area: "nope" }, shows: "nope" },
  { tool: "code_graph_scope", args: { objective: "tax", skip_areas: ["nope"] }, shows: "nope" },
  { tool: "code_graph_unresolved", args: { area: "nope" }, shows: "code_graph_area_list" },
  { tool: "code_graph_edges", args: { from: "nope" }, shows: "code_graph_area_list" },
  { tool: "code_graph_duplicates", args: { area: "nope" }, shows: "nope" },
  { tool: "code_graph_dead", args: { area: "nope" }, shows: "nope" },
  { tool: "code_graph_concept_list", args: { name: "nope" }, shows: "no concept" },
  { tool: "code_graph_path", args: { from: "nothing", to: "tax" }, shows: "nothing" },
  { tool: "code_graph_map", args: { path: "nowhere" }, shows: "nowhere" },
  { tool: "code_graph_find", args: { query: "total" }, repo: "bare", shows: "no code graph" },
  { tool: "code_graph_find", args: {}, repo: "bare", shows: "needs query" },
  { tool: "code_graph_area_list", args: {}, repo: "plain", shows: "No area is declared" },
  { tool: "code_graph_concept_list", args: {}, repo: "plain", shows: "No concept is declared" },
  { tool: "code_graph_edges", args: { from: "cart", to: "billing" }, repo: "plain", shows: "Areas are what this compares" },
  // code_graph_diff's refusals; its answers are held in rust/cli/src/mcp.rs against code-graph diff --json.
  { tool: "code_graph_diff", args: { base: "nope" }, shows: "nope names no commit" },
  { tool: "code_graph_diff", args: { base: "A..B..C" }, shows: "more than two sides" },
  { tool: "code_graph_diff", args: { strategy: "fast" }, shows: "must be one of" },
];
