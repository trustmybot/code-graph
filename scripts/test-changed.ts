// The tests a change reaches, for a pull request and for a lane (docs/RELEASE.md, "What runs when"):
//
//   bun run test:changed <base ref>            runs them, each printed first with why it is picked
//   bun run test:changed <base ref> --list     prints them and runs nothing; in a workflow step it
//                                              also writes to $GITHUB_OUTPUT which tools they need
//                                              and which jobs of ci.yml have something to run
//   bun run test:changed <base ref> --crates   runs the `cargo test` of the changed crates alone
//   bun run test:changed <base ref> --shard 2/4
//                                              runs the second of the four shards the picked bun
//                                              tests are split into, each test in one of them
//
// Takes the files changed since the merge base with <base ref>, committed or not. A changed crate
// runs its own `cargo test`. Its bun tests cannot be read off the imports, since a test reaches the
// Rust core through the addon or the command: COVERS names them. Any other file runs the tests that
// import it, and test data the tests that read it. The whole suite runs only in
// release.yml, started by hand before an rc tag.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { cargoOrExit, runCargo } from "./build-native.ts";

const PYTHON_TOOL = ["native/python-tools", "pyrefly-tool", "python-scripts", "python-constructions", "python-narrowing", "python-method-reads"];
const GO_TOOL = ["go-types", "go-helper", "go-may-edges", "go-modules", "go-own-calls", "go-no-module", "go-unresolved-reasons", "go-vendored-modules", "go-field-edges"];
const JAVA_TOOL = ["java-tool", "java-may-edges", "java-type-uses", "java-cross-file-reads", "java-field-edges"];
/**
 * The tests whose saved answers hold each code language and settings format, stylesheets and markup left
 * out: native/build's made-up repo has a file of each; native/resolve's cases and this repo's own code
 * at a frozen commit have one of each but dotenv and INI.
 */
const SAVED_EVERY_LANGUAGE = ["native/resolve", "native/build"];
/** Those, and the one whose saved answers hold the calls of this repo's own code: for the extractor of each language that code makes calls in. */
const SAVED_OWN_CODE = [...SAVED_EVERY_LANGUAGE, "native/knowledge-recheck"];
/** The tests whose saved answers hold what the TypeScript extractor finds: each fails when it finds nothing. */
const SAVED_TYPESCRIPT = [...SAVED_OWN_CODE, "native/build-types", "native/typescript", "native/typescript-tools", "native/cli-build-parity", "native/cli-parity", "native/mcp-parity", "native/graph-session", "native/layer-reads", "native/area-edges", "native/audits", "native/duplicates", "native/find", "native/impact", "native/knowledge", "native/knowledge-writes", "native/lookup-symbol", "native/project-map", "native/rest-knowledge", "native/scope", "native/speed", "native/text-audits", "native/text-lookups"];
const TYPESCRIPT_EXTRACTOR = ["typescript/functions", "typescript/calls", "typescript/callee", "typescript/fields", ...SAVED_TYPESCRIPT];
/** The tests whose saved answers hold EXTRACTOR_VERSION: a new version changes each. */
const SAVED_VERSION = ["native/build", "native/build-types", "native/cli-parity"];
/** The tests whose saved answers hold the list of tools: a tool or a text of one changed in tools.json changes them. */
const SAVED_TOOL_LIST = ["native/mcp-parity", "native/graph-session", "package-switch"];
/** The same cases on each runtime, a file for each, so that two shards share their time. */
const COMPILER_FAILURES = ["typescript/compiler-failures-bun", "typescript/compiler-failures-node"];
const RESOLVE = ["native/resolve", "native/name-based-reasons", "imports", "imported-names", "python-bindings", "python-possible-bindings", "reexports", "scoped-lookup", "folder-imports", "dynamic-imports", "bindings", "data-calls", "receiver-scope"];

/**
 * The bun tests of each part of the code whose tests do not import it: a path, or the start of a
 * file's name, to test files of tests/unit without `.test.ts`. The longest row a changed file falls
 * under is the one that counts, so a row names the few files that test that part's behaviour. Each
 * crate, each language folder of rust/extract/src and each folder of src/languages has a row
 * (`missingRows`, checked by tests/lint/test-changed.test.ts).
 */
export const COVERS: Readonly<Record<string, readonly string[]>> = {
  "rust/build": ["native/build", "native/graph-db", "cli/checkout-layers"],
  "rust/build/src/database": ["native/graph-db", "layer-note-kinds", "standard-terms-migration", "strategy-rename-migration", "miss-lookup-migration"],
  "rust/build/src/git_source": ["native/call-environment", "native/rest-tooling", "no-commit"],
  "rust/build/src/languages": ["native/file-choice", "stylesheet-selectors"],
  "rust/build/src/layer": ["native/build", "native/graph-db", "cli/checkout-layers", "sql-call-site", "type-uses", "type-only-imports", "value-references", "path-constants", "deep-files", "typescript/holder-defaults", "typescript/field-instantiation", "python-holder-defaults", "python-possible-bindings", "python-method-reads", "rust-macro-calls", "rust-value-reads", "rust-reads-across-files", "rust-calls-across-files", "rust-included-files", "java-value-reads", "java-cross-file-reads", "java-cross-file-calls", "dead-interfaces", "typescript/namespace-reexports", "typescript/missed-uses", "dead-languages", "rust-test-marks"],
  "rust/build/src/lib": ["native/file-choice", "minified", "not-read"],
  "rust/build/src/selector_links": ["selector-links"],
  "rust/build/src/tool_edges": ["resolution-strategies", "layer-note-kinds", "tool-error-notes", "deep-files", "python-holder-defaults", "python-method-reads", "rust-macro-calls", "rust-field-edges"],

  "rust/cli": ["cli/cli", "native/cli-parity"],
  "rust/cli/src/build": ["cli/cli", "native/cli-build-parity"],
  "rust/cli/src/concept_list": ["concept-queries", "native/cli-parity"],
  "rust/cli/src/declare": ["cli/declare"],
  "rust/cli/src/diff": ["cli/diff", "cli/diff-interrupt"],
  "rust/cli/src/knowledge": ["knowledge-transfer"],
  "rust/cli/src/main": ["cli/cli", "native/cli-parity", "cli/diff-interrupt"],
  "rust/cli/src/mcp": ["mcp/server", "native/mcp-parity", "cli/diff-interrupt"],
  "rust/cli/src/old_names": ["old-names"],
  "rust/cli/src/repo": ["cli/cli", "native/cli-parity", "cli/checkout-layers"],
  "rust/cli/src/version": ["native/packaging", "native/mcp-parity"],
  "rust/cli/src/tools.json": ["mcp/server", ...SAVED_TOOL_LIST],

  "rust/core": ["package-switch", "native/graph-session", "native/host-database", "native/layer-reads", "native/rest-tooling"],
  "rust/core/src/build": ["native/call-environment", "package-switch", "native/graph-session", "native/layer-reads", "native/rest-tooling"],
  "rust/core/src/handle": ["native/graph-database", "graph-read-only"],
  "rust/core/src/knowledge": ["native/knowledge-writes", "native/rest-knowledge", "knowledge-transfer"],

  "rust/extract": ["functions", "common-kinds", "link-position", "call-states", "doc-comments"],
  "rust/extract/src/bash": ["bash", "native/code-languages", ...SAVED_OWN_CODE],
  "rust/extract/src/c": ["constructors", "c", "c-type-uses", "c-family-fields", "c-family-field-edges", "native/c-cpp", ...SAVED_EVERY_LANGUAGE],
  "rust/extract/src/c/macro_functions": ["c-macro-functions", "native/c-cpp", ...SAVED_EVERY_LANGUAGE],
  "rust/extract/src/cpp": ["constructors", "cpp", "c-type-uses", "c-family-fields", "c-family-field-edges", "native/c-cpp", ...SAVED_EVERY_LANGUAGE],
  "rust/extract/src/css": ["stylesheets", "stylesheet-selectors"],
  "rust/extract/src/depth": ["deep-files"],
  "rust/extract/src/go": ["go-type-uses", "go", "go-fields", "go-field-edges", "go-value-reads", "go-package-reads", "native/go-java", "dead-languages", ...SAVED_OWN_CODE],
  "rust/extract/src/html": ["selector-links"],
  "rust/extract/src/java": ["java-type-uses", "local-class-scope", "java", "java-fields", "java-field-edges", "java-value-reads", "java-cross-file-reads", "java-cross-file-calls", "native/go-java", "dead-languages", ...SAVED_OWN_CODE],
  "rust/extract/src/perl": ["perl", "native/code-languages", ...SAVED_EVERY_LANGUAGE],
  "rust/extract/src/python": ["type-only-imports", "python-bindings", "python-possible-bindings", "python-fields", "python-field-edges", "python-method-reads", "python-holder-defaults", "python-nested", "python-overload", "python-spans", "python-type-uses", "native/python", "dead-languages", ...SAVED_OWN_CODE],
  "rust/extract/src/python/flow": ["python-bindings", "python-possible-bindings", "native/python", ...SAVED_OWN_CODE],
  "rust/extract/src/python/passed_sql": ["sql-call-site", "native/python", ...SAVED_OWN_CODE],
  "rust/extract/src/python/reads": ["value-references", "native/python", ...SAVED_OWN_CODE],
  "rust/extract/src/python/scopes": ["local-class-scope", "python-bindings", "python-possible-bindings", "python-annotations", "python-holder-defaults", "python-nested", "native/python", "dead-languages", ...SAVED_OWN_CODE],
  "rust/extract/src/rust": ["rust-type-uses", "rust-type-sources", "rust", "rust-fields", "rust-value-reads", "rust-reads-across-files", "rust-calls-across-files", "rust-included-files", "native/rust-language", "dead-languages", "rust-test-marks", "rust-field-edges", "rust-scopes", ...SAVED_OWN_CODE],
  "rust/extract/src/rust/macro_calls": ["rust-macro-calls", "rust-value-reads", "rust-tool", "native/rust-language", "rust-field-edges", ...SAVED_OWN_CODE],
  "rust/extract/src/rust/paths": ["rust-type-uses", "dead-languages", "rust-reads-across-files", "rust-calls-across-files", "rust-included-files", "rust-scopes", "rust", "native/rust-language", "rust-test-marks", ...SAVED_OWN_CODE],
  "rust/extract/src/rust/reads": ["rust-value-reads", "rust-reads-across-files", "rust-calls-across-files", "rust-included-files", "rust-scopes", "native/rust-language", ...SAVED_OWN_CODE],
  "rust/extract/src/rust/test_marks": ["rust-test-marks", "native/rust-language", ...SAVED_OWN_CODE],
  "rust/extract/src/settings": ["settings-keys", "settings-coverage", "settings-reads", "native/settings", ...SAVED_EVERY_LANGUAGE],
  "rust/extract/src/sql": ["sql", "sql-labels", "sql-shape", "sql-call-site", "native/sql", ...SAVED_EVERY_LANGUAGE],
  "rust/extract/src/sql/chain": ["deep-files", "sql", "native/sql", ...SAVED_EVERY_LANGUAGE],
  "rust/extract/src/typescript": TYPESCRIPT_EXTRACTOR,
  "rust/extract/src/typescript/field_uses": [...TYPESCRIPT_EXTRACTOR, "typescript/field-edges", "global-variable"],
  "rust/extract/src/typescript/files": [...TYPESCRIPT_EXTRACTOR, "run-scripts", "dynamic-imports", "path-constants"],
  "rust/extract/src/typescript/function_values": [...TYPESCRIPT_EXTRACTOR, "typescript/function-values"],
  "rust/extract/src/typescript/load": [...TYPESCRIPT_EXTRACTOR, "run-scripts", "dynamic-imports", "settings-reads", "path-constants", "typescript/missed-uses"],
  "rust/extract/src/typescript/module_reads": [...TYPESCRIPT_EXTRACTOR, "typescript/missed-uses"],
  "rust/extract/src/typescript/passed_sql": [...TYPESCRIPT_EXTRACTOR, "sql-call-site"],
  "rust/extract/src/typescript/paths": [...TYPESCRIPT_EXTRACTOR, "run-scripts", "dynamic-imports", "path-constants"],
  "rust/extract/src/typescript/repair": [...TYPESCRIPT_EXTRACTOR, "typescript/missed-uses"],
  "rust/extract/src/typescript/type_uses": [...TYPESCRIPT_EXTRACTOR, "type-uses", "dead-interfaces"],
  "rust/extract/src/typescript/mod": [...TYPESCRIPT_EXTRACTOR, "typescript/field-edges", "global-variable", "type-only-imports", "type-uses", "imported-names", "typescript/namespace-reexports", "value-references", "typescript/holder-defaults", "typescript/field-instantiation", "typescript/function-values", "dead-interfaces", "typescript/missed-uses"],
  "rust/extract/src/typescript/data_members": [...TYPESCRIPT_EXTRACTOR, "value-references"],
  "rust/extract/src/typescript/selectors": [...TYPESCRIPT_EXTRACTOR, "selector-links"],
  "rust/extract/src/typescript/settings_reads": [...TYPESCRIPT_EXTRACTOR, "settings-reads"],
  "rust/extract/src/typescript/scope": [...TYPESCRIPT_EXTRACTOR, "destructured", "global-variable", "value-references", "typescript/holder-defaults", "typescript/same-file-holders", "typescript/function-values"],

  "rust/knowledge": ["areas", "native/knowledge", "native/knowledge-recheck", "native/knowledge-writes"],
  "rust/knowledge/src/concepts": ["concept-design-page", "cli/declare", "native/knowledge", "native/knowledge-writes"],
  "rust/knowledge/src/databases": ["named-databases"],
  "rust/knowledge/src/diagrams": ["database-diagram", "diagram-mermaid"],
  "rust/knowledge/src/transfer": ["knowledge-transfer"],

  "rust/linguist": ["linguist/detect-index", "native/file-choice"],

  "rust/read": ["native/lookup-symbol", "native/find", "native/text-lookups"],
  "rust/read/src/answer_cap": ["native/answer-cap", "long-answers"],
  "rust/read/src/area_edges": ["area-edges", "native/area-edges", "type-only-imports"],
  "rust/read/src/area_list": ["native/knowledge"],
  "rust/read/src/areas": ["area-symbols", "native/rest-knowledge", "rust-test-marks", "test-code-from-areas"],
  "rust/read/src/card": ["card-rows", "native/lookup-symbol", "setting-order", "setting-readers", "table-readers", "type-uses"],
  "rust/read/src/concept_list": ["concept-queries"],
  "rust/read/src/concepts": ["concept-queries", "native/knowledge"],
  "rust/read/src/constructors": ["constructors", "impact", "card-rows", "dead-code", "cli/diff"],
  "rust/read/src/dead_code": ["dead-code", "constructors", "concept-queries", "typescript/namespace-reexports", "native/audits", "type-uses", "value-references", "typescript/field-instantiation", "typescript/function-values", "dead-interfaces", "typescript/missed-uses", "dead-languages"],
  "rust/read/src/diff": ["cli/diff", "type-uses"],
  "rust/read/src/duplicates": ["duplicates", "native/duplicates"],
  "rust/read/src/find": ["find-ranking", "native/find", "native/lookup-symbol", "native/impact", "native/scope", "scope-folder-anchor", "setting-order", "signature-search", "impact", "constructors", "stylesheets"],
  "rust/read/src/graph": ["graph-read-only", "native/layer-reads"],
  "rust/read/src/impact": ["impact", "native/impact", "long-answers", "type-uses", "python-possible-bindings"],
  "rust/read/src/language_counts": ["native/language-counts", "language-counts"],
  "rust/read/src/layer": ["native/layer-reads", "type-uses", ...SAVED_VERSION],
  "rust/read/src/map": ["native/project-map"],
  "rust/read/src/near": ["near-names"],
  "rust/read/src/not_read": ["not-read"],
  "rust/read/src/notes": ["layer-note-kinds"],
  "rust/read/src/scope": ["native/scope", "scope-table-definitions", "scope-folder-anchor"],
  "rust/read/src/stats": ["native/stats"],
  "rust/read/src/symbol_reads": ["native/layer-reads"],
  "rust/read/src/text": ["native/text-lookups", "native/text-audits", "selector-links"],
  "rust/read/src/unreachable": ["impact-unreachable", "impact", "python-possible-bindings"],
  "rust/read/src/unresolved": ["unresolved-list", "native/audits"],
  "rust/read/src/word_endings": ["native/find", "find-ranking"],

  "rust/resolve": RESOLVE,
  "rust/resolve/src/follow": [...RESOLVE, "type-uses", "path-constants"],
  "rust/resolve/src/go_packages": ["go-package-reads", "go-type-uses", "go-value-reads", "dead-languages"],
  "rust/resolve/src/import_config": [...RESOLVE, "typescript/missed-uses"],
  "rust/resolve/src/json": [...RESOLVE, "deep-files"],
  "rust/resolve/src/paths": ["path-constants", "run-scripts", "dynamic-imports"],
  "rust/resolve/src/resolver": [...RESOLVE, "python-method-reads", "go-value-reads", "typescript/field-edges", "typescript/namespace-reexports", "type-uses", "rust-type-uses", "rust-type-sources", "typescript/holder-defaults", "typescript/missed-uses", "dead-languages", "rust-field-edges"],
  "rust/resolve/src/resolver/c_fields": ["c-family-field-edges"],
  "rust/resolve/src/resolver/c_types": ["c-type-uses", "c-family-field-edges"],
  "rust/resolve/src/resolver/java": ["java-type-uses", "java-value-reads", "java-cross-file-reads", "java-cross-file-calls"],
  "rust/resolve/src/resolver/python_types": ["python-type-uses"],
  "rust/resolve/src/rust_modules": ["rust-type-uses", "rust-type-sources", "dead-languages", "rust-reads-across-files", "rust-calls-across-files", "rust-included-files", "rust-test-marks", "rust-scopes"],
  "rust/resolve/src/builtins": ["native/builtins-list", "native/name-based-reasons"],

  "rust/tools": ["native/build-installs", "native/state-folder-names", "tool-start-folder", "tool-cannot-run", "native/language-tools"],
  "rust/tools/src/clangd": ["c-tool", "native/c-cpp-tools", "cpp-may-edges", "c-family-field-edges"],
  "rust/tools/src/environment": ["native/call-environment", "native/build-installs", "tool-cannot-run"],
  "rust/tools/src/go": [...GO_TOOL, "native/go-tools", "helper-failures"],
  "rust/tools/src/java": [...JAVA_TOOL, "native/java-tools", "helper-failures"],
  "rust/tools/src/lsp": ["c-tool", "native/c-cpp-tools", "native/ty-tool", "native/language-tools"],
  "rust/tools/src/marked": ["helper-failures", ...COMPILER_FAILURES],
  "rust/tools/src/pyrefly": PYTHON_TOOL,
  "rust/tools/src/pytest_fixtures": ["native/python-fixtures"],
  "rust/tools/src/python": PYTHON_TOOL,
  "rust/tools/src/python_ignored": ["python-ignored-packages", "native/ty-tool"],
  "rust/tools/src/python_types": [...PYTHON_TOOL, "native/python-tool-choice"],
  "rust/tools/src/quoted": ["tool-error-notes"],
  "rust/tools/src/room": ["cli/diff"],
  "rust/tools/src/running": ["cli/diff-interrupt", "helper-failures", "native/typescript-tools", "native/go-tools", "native/java-tools", "native/rust-tools", "pyrefly-tool"],
  "rust/tools/src/rust": ["rust-tool-proofs", "native/rust-tools", "rust-tool", "rust-may-edges", "rust-unresolved-reasons", "rust-missing-crates", "rust-vendored-crates", "rust-field-edges"],
  "rust/tools/src/ty": ["native/ty-tool", "python-scripts", "python-constructions", "python-narrowing", "python-method-reads"],
  "rust/tools/src/typescript": ["native/typescript-tools", ...COMPILER_FAILURES],

  "src/index": ["package-root-exports", "package-switch", "tools-not-carried"],
  "src/languages/bash": ["bash"],
  "src/languages/c": ["c-tool"],
  "src/languages/cpp": ["cpp-may-edges"],
  "src/languages/go": [...GO_TOOL, "helper-failures"],
  "src/languages/java": [...JAVA_TOOL, "helper-failures"],
  "src/languages/perl": ["perl"],
  "src/languages/python": ["native/python"],
  "src/languages/rust": ["native/rust-language"],
  "src/languages/settings": ["settings-keys"],
  "src/languages/sql": ["sql", "sql-shape", "native/sql"],
  "src/languages/typescript": ["typescript/edges", "native/typescript-tools"],
  "src/languages/typescript/README.md": ["tool-cannot-run"],
  "src/languages/typescript/accesses": ["typescript/field-edges"],
  "src/languages/typescript/failures": COMPILER_FAILURES,
  "src/languages/typescript/missing": ["typescript/missing-dependencies"],
  "src/languages/typescript/own_name": ["typescript/missed-uses"],
  "src/languages/typescript/produced": ["typescript/outside-produced", "typescript/outside-results"],
  "src/languages/typescript/process": ["native/typescript-tools", ...COMPILER_FAILURES, "tool-cannot-run"],
  "src/languages/typescript/projects": ["typescript/edges", ...COMPILER_FAILURES, "project-configs", "typescript/missed-uses"],
  "src/languages/typescript/rules/local": ["typescript/edges", "typescript/local-may-edges"],
  "src/languages/typescript/rules/member": ["typescript/edges", "typescript/member-may-edges", "typescript/holder-defaults"],
  "src/languages/typescript/rules/parameter": ["typescript/edges", "typescript/parameter-may-edges", "typescript/holder-defaults"],
  "src/languages/typescript/rules/value": ["typescript/edges", "native/typescript-tools", "typescript/holder-defaults"],
  "src/languages/typescript/tool": ["typescript/edges", "typescript/field-edges", "native/typescript-tools", "several-declarations", "typescript/unresolved-reasons", ...COMPILER_FAILURES, "value-references"],
  "src/linguist": ["linguist/detect-data", "linguist/detect-index"],
  "src/mcp": ["mcp/server"],
  "src/native/constants": ["package-switch", ...SAVED_VERSION],
  "src/native": ["package-switch", "native/host-database", "native/addon-path", "native/graph-database"],
  "src/program": ["embedding-places"],

  ".github/ISSUE_TEMPLATE": ["release/labels"],
  ".github/actions": ["release/workflows"],
  ".github/labels.toml": ["release/labels"],
  ".github/workflows": ["release/workflows"],
  bin: ["release/package", "native/packaging", "cli/diff-interrupt"],
  "docs/USAGE.md": ["cli/diff", "tool-cannot-run"],
  install: ["release/install-sh"],
  npm: ["release/package", "release/set-version"],

  "tests/lib/frozen": ["native/frozen"],
  "tests/lib/pinned-needs": ["pinned-needs"],
  "tests/unit/native/frozen-commit": ["native/frozen-commit"],
};

/** The tests that no change but their own picks, each with why. They run in release.yml, started by hand before an rc tag. */
export const LEFT_OUT: Readonly<Record<string, string>> = {
  "native/one-sqlite-library": "it reads every file of src/ and tests/, so its row would be every change",
};

/** What runs for a change any test can depend on: one test of each way in (library, command, MCP server), the package's shape and its pins. */
export const FIXED_SET: readonly string[] = ["graph", "native/find", "cli/cli", "mcp/server", "package-switch", "pinned-packages", "release/package"];

/** What every test can depend on, and no import says so. */
const ANY_TEST = /^(package\.json|bun\.lock|bunfig\.toml|tsconfig[^/]*\.json|rust\/(Cargo\.toml|Cargo\.lock|rust-toolchain\.toml)|tests\/lib\/.*)$/;

/** More tests than this that import or name a file are too many to say which of them test it. */
const MANY = 15;

/** The tests of these folders need no addon, so they run under tests/lint/bunfig.toml, which builds none. */
const NO_ADDON = /^tests\/(lint|unit\/release)\//;
const NO_ADDON_CONFIG = "tests/lint/bunfig.toml";

/**
 * What a test can need that .github/workflows/ci.yml installs or fetches on demand, by what the test
 * or a helper it imports says. Reading one too many costs seconds; one too few skips tests unseen.
 */
const NEEDS = {
  java: /\/jdk\.ts"|"javac?"|\.java\b/,
  go: /"go"|\.go\b|\bgo\.mod\b/,
  python: /"python3?"|\.py\b|pyrefly/i,
  clangd: /clangd|\.(c|cc|cpp|h|hpp)"/,
  "rust-analyzer": /rust-analyzer|\.rs"|Cargo\.toml/,
  hono: /pinned-repo\.ts"/,
} as const;

/** The file of a test COVERS names. */
const unit = (name: string): string => `tests/unit/${name}.test.ts`;

/**
 * What the `cargo test` of a crate needs of NEEDS, by package name. Each other crate's tests start
 * no language tool, or a stand-in they write themselves.
 */
const CRATE_NEEDS: Readonly<Record<string, readonly (keyof typeof NEEDS)[]>> = {
  // tool_edges.rs reads which Python tool this machine has, and expects Pyrefly.
  "code-graph-build": ["python"],
};

/** The most shards a pull request's bun tests are split into, each a job of its own. */
export const MOST_SHARDS = 4;
/** A shard holds at least this many seconds of tests when they fill more than one, so a small pick takes few machines. */
const SHARD_SECONDS = 60;

/**
 * The seconds each slow test file took on GitHub's Linux runner in the first run of pull request 197,
 * below tests/ without `.test.ts`. A file that run did not pick keeps its time from runs 51970540948 and
 * 51932454792; unit/c-type-uses is without the five minutes it waited for a clangd answer the client
 * missed. Only the spread over the shards reads them, so a stale time makes a run slower, never wrong.
 * A file not named counts as OTHER_SECONDS.
 */
export const SECONDS: Readonly<Record<string, number>> = {
  "unit/typescript/compiler-failures-node": 322,
  "unit/typescript/compiler-failures-bun": 318,
  "unit/native/rust-tools": 61,
  "unit/helper-failures": 60,
  "unit/native/build": 58,
  "unit/pyrefly-tool": 53,
  "unit/rust-tool": 45,
  "unit/native/build-types": 36,
  "unit/native/typescript-tools": 32,
  "unit/type-based-stale": 29,
  "unit/rust-macro-calls": 27,
  "unit/dead-languages": 25,
  "unit/graph": 25,
  "unit/rust-test-marks": 21,
  "unit/tool-cannot-run": 21,
  "unit/rust-vendored-crates": 20,
  "unit/native/ty-tool": 16,
  "unit/cli/diff-interrupt": 14,
  "unit/resolution-strategies": 12,
  "unit/knowledge-transfer": 11,
  "unit/native/resolve": 11,
  "unit/value-references": 11,
  "unit/go-package-reads": 10,
  "unit/go-type-uses": 9,
  "unit/native/knowledge-recheck": 8,
  "unit/native/typescript": 8,
  "unit/cli/checkout-layers": 7,
  "unit/cli/cli": 7,
  "unit/go-fields": 7,
  "unit/rust-calls-across-files": 7,
  "unit/rust-unresolved-reasons": 7,
  "unit/native/java-tools": 6,
  "unit/native/python-tools": 6,
  "unit/native/scope": 6,
  "unit/rust-reads-across-files": 6,
  "unit/tool-start-folder": 6,
  "unit/typescript/functions": 6,
  "unit/c-type-uses": 5,
  "unit/dynamic-imports": 5,
  "unit/rust-may-edges": 5,
  "unit/rust-tool-proofs": 5,
  "unit/rust-type-sources": 5,
  "unit/rust-type-uses": 5,
  "lint/test-changed": 4,
  "unit/dead-interfaces": 4,
  "unit/deep-files": 4,
  "unit/mcp/server": 4,
  "unit/typescript/namespace-reexports": 4,
  "unit/imported-names": 3,
  "unit/typescript/field-edges": 3,
  "unit/type-only-imports": 3,
};
const OTHER_SECONDS = 1;

const TEST_FILE = /\.test\.ts$/;
const FROZEN = /^tests\/fixtures\/expected\/(.*)\.json$/;

export interface Selection {
  /** The changed crates of rust/, by package name. */
  crates: Set<string>;
  /** The test files, each with why. */
  tests: Map<string, Set<string>>;
  /** The changed files that pick nothing. */
  untested: string[];
}

function filesBelow(root: string, folder: string): string[] {
  const absolute = path.join(root, folder);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.includes(`${path.sep}node_modules`))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));
}

const foldersIn = (root: string, folder: string): string[] =>
  existsSync(path.join(root, folder))
    ? readdirSync(path.join(root, folder), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => `${folder}/${entry.name}`)
    : [];

/** The crates of rust/, as their folders. The one outside it, src/languages/sql/parser, has no test of its own: its row's bun tests cover it. */
const cratesOf = (root: string): string[] => foldersIn(root, "rust").filter((folder) => existsSync(path.join(root, folder, "Cargo.toml")));

/** The crates and language folders with no row of their own in `covers`: a change to one would run no bun test of it. */
export function missingRows(root: string, covers: Readonly<Record<string, readonly string[]>> = COVERS): string[] {
  return [...cratesOf(root), ...foldersIn(root, "rust/extract/src"), ...foldersIn(root, "src/languages")].filter((folder) => !covers[folder]?.length);
}

/**
 * The test files of tests/unit among `files`, all the files of the repo, that no row, import, fixture
 * or fixed set reaches and `leftOut` does not name. An import of a helper under tests/ does not
 * count: a change to the code a test tests would still not pick it.
 */
export function unreachedTests(files: readonly string[], root: string, leftOut: Readonly<Record<string, string>> = LEFT_OUT): string[] {
  const { tests } = select(files.filter((file) => !TEST_FILE.test(file) && (!file.startsWith("tests/") || file.startsWith("tests/fixtures/") || rowOf(file) !== undefined)), root);
  const named = new Set([...FIXED_SET, ...Object.keys(leftOut)].map(unit));
  return files.filter((file) => file.startsWith("tests/unit/") && TEST_FILE.test(file) && !tests.has(file) && !named.has(file)).sort();
}

/** The longest key of COVERS that `file` falls under: the file, a folder above it, or the start of its name up to `.` or `_`. */
function rowOf(file: string): string | undefined {
  return Object.keys(COVERS)
    .filter((key) => file === key || (file.startsWith(key) && /[/._]/.test(file[key.length]!)))
    .sort((a, b) => b.length - a.length)[0];
}

const transpiler = new Bun.Transpiler({ loader: "ts", trimUnusedImports: true });
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The code files of the repo, what each imports and what it says. */
class Imports {
  readonly text = new Map<string, string>();
  private readonly importers = new Map<string, Set<string>>();
  private readonly imported = new Map<string, Set<string>>();

  constructor(root: string) {
    for (const file of ["src", "scripts", "tests"].flatMap((folder) => filesBelow(root, folder)).filter((name) => name.endsWith(".ts") && !name.startsWith("tests/fixtures/"))) {
      const text = readFileSync(path.join(root, file), "utf8");
      this.text.set(file, text);
      let found: { path: string }[] = [];
      try {
        // Type-only and unused imports are dropped: typecheck covers them.
        found = transpiler.scanImports(text);
      } catch {
        // A file that does not parse fails typecheck, which says why.
      }
      for (const { path: name } of found) {
        if (!name.startsWith(".")) continue;
        const target = path.posix.join(path.posix.dirname(file), name);
        this.link(this.importers, target, file);
        this.link(this.imported, file, target);
      }
    }
  }

  private link(map: Map<string, Set<string>>, from: string, to: string): void {
    map.set(from, (map.get(from) ?? new Set()).add(to));
  }

  /** `files` and all that `next` leads to from them. */
  private reach(files: Iterable<string>, map: Map<string, Set<string>>): Set<string> {
    // A Set is walked in the order added, the files added on the way included.
    const reached = new Set(files);
    for (const file of reached) for (const next of map.get(file) ?? []) reached.add(next);
    return reached;
  }

  private static testsIn = (files: Iterable<string>): string[] => [...files].filter((file) => TEST_FILE.test(file)).sort();

  /** The tests among `files` or that import one of them: at any depth, or directly when that is more than MANY; undefined when even those are. */
  testsReaching(files: string[]): string[] | undefined {
    const all = Imports.testsIn(this.reach(files, this.importers));
    if (all.length <= MANY) return all;
    const direct = Imports.testsIn(new Set(files.flatMap((file) => [file, ...(this.importers.get(file) ?? [])])));
    return direct.length <= MANY ? direct : undefined;
  }

  /** Whether any file imports `file`. */
  has(file: string): boolean {
    return this.importers.has(file);
  }

  /** The files under tests/ that say `pattern`. */
  saying(pattern: RegExp): string[] {
    return [...this.text].filter(([file, text]) => file.startsWith("tests/") && pattern.test(text)).map(([file]) => file);
  }

  /** What `test` and the helpers it imports say, tests/lib left out: every test imports it, whatever it needs. */
  said(test: string): string {
    return [...this.reach([test], this.imported)]
      .filter((file) => file.startsWith("tests/") && !file.startsWith("tests/lib/"))
      .map((file) => this.text.get(file) ?? "")
      .join("\n");
  }
}

/** The files that read `file`, a file under tests/ that no file imports, by its path or its name; else those that read its folder. */
function readersOf(file: string, imports: Imports): string[] {
  // The walk up ends below tests/<kind>/, the folder of many.
  for (let at = file; at.split("/").length > 2; at = path.posix.dirname(at)) {
    // A path is written whole, or in the pieces of a path.join.
    const written = at.split("/").slice(1).map(escaped).join(`(?:/|", ")`);
    const readers = imports.saying(new RegExp(`${written}(?![\\w-])|["'\`]${escaped(path.posix.basename(at))}["'\`]`));
    if (readers.length > 0) return readers;
  }
  return [];
}

/** The tests the changed files reach, each with why. */
export function select(changed: readonly string[], root: string): Selection {
  const imports = new Imports(root);
  const selection: Selection = { crates: new Set(), tests: new Map(), untested: [] };
  const crates = cratesOf(root);
  const pick = (test: string, why: string): boolean => {
    if (!existsSync(path.join(root, test))) return false;
    selection.tests.set(test, (selection.tests.get(test) ?? new Set()).add(why));
    return true;
  };
  const pickAll = (tests: readonly string[], why: string): boolean => tests.map((test) => pick(test, why)).some(Boolean);

  for (const file of changed) {
    // The link check, a step of its own, checks prose. A page that tests read has a row of its own.
    if (file.endsWith(".md") && !file.startsWith("tests/fixtures/")) {
      if (!pickAll((COVERS[file] ?? []).map(unit), `covers ${file}`)) selection.untested.push(file);
      continue;
    }
    let picked = false;
    const crate = crates.find((folder) => file.startsWith(`${folder}/`));
    if (crate) {
      const name = /^name\s*=\s*"([^"]+)"/m.exec(readFileSync(path.join(root, crate, "Cargo.toml"), "utf8"))![1]!;
      selection.crates.add(name);
      picked = true;
    }

    const any = ANY_TEST.test(file);
    const frozen = FROZEN.exec(file)?.[1];
    if (TEST_FILE.test(file)) picked = pick(file, "changed") || picked;
    else if (frozen) picked = pick(`tests/${frozen}.test.ts`, `reads ${file}`) || picked;
    else {
      const inTests = file.startsWith("tests/");
      // A test starts some helpers as programs, by path, and imports none of them.
      const readers = inTests && !imports.has(file) ? readersOf(file, imports) : [];
      const reached = imports.testsReaching(readers.length > 0 ? readers : [file]);
      if (reached) picked = pickAll(reached, `${readers.length > 0 ? "reads" : "imports"} ${file}`) || picked;
      // A helper or fixture has no row, so one that too many tests read leaves the fixed set.
      if (any || (inTests && !reached)) picked = pickAll(FIXED_SET.map(unit), `fixed set: any test can depend on ${file}`) || picked;
    }
    const row = rowOf(file);
    if (row) picked = pickAll(COVERS[row]!.map(unit), `covers ${row}`) || picked;
    if (!picked) selection.untested.push(file);
  }
  return selection;
}

/** Which of NEEDS the picked tests have, the crates' own among them. */
export function needsOf(selection: Selection, root: string): Record<keyof typeof NEEDS, boolean> {
  const imports = new Imports(root);
  const crates = new Set<string>([...selection.crates].flatMap((crate) => CRATE_NEEDS[crate] ?? []));
  const said = [...selection.tests.keys()].filter((test) => !NO_ADDON.test(test)).map((test) => imports.said(test));
  return Object.fromEntries(Object.entries(NEEDS).map(([need, pattern]) => [need, crates.has(need) || said.some((text) => pattern.test(text))])) as Record<keyof typeof NEEDS, boolean>;
}

/**
 * The picked test files split into shards, each file in exactly one: the slowest first, each into the
 * shard with the least to do, so a slow file is alone while the others fill the rest. The same files
 * give the same shards in any order, so each job of a run finds its own.
 */
export function shardsOf(tests: Iterable<string>): string[][] {
  const files = [...new Set(tests)].map((file) => ({ file, seconds: SECONDS[file.slice("tests/".length).replace(TEST_FILE, "")] ?? OTHER_SECONDS }));
  files.sort((a, b) => b.seconds - a.seconds || (a.file < b.file ? -1 : 1));
  const total = files.reduce((sum, { seconds }) => sum + seconds, 0);
  const count = Math.min(MOST_SHARDS, files.length, Math.ceil(total / SHARD_SECONDS));
  const shards = Array.from({ length: count }, () => ({ files: [] as string[], seconds: 0 }));
  for (const { file, seconds } of files) {
    const least = shards.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    least.files.push(file);
    least.seconds += seconds;
  }
  return shards.map((shard) => shard.files.sort());
}

/** What the jobs of .github/workflows/ci.yml read: which of them have something to run, and the names of the shards. */
export function jobsFor({ crates, tests }: Selection): Record<"core" | "cargo" | "crates" | "tests" | "shards", string> {
  const shards = shardsOf(tests.keys());
  return {
    core: String([...tests.keys()].some((test) => !NO_ADDON.test(test))),
    cargo: String(crates.size > 0),
    crates: [...crates].sort().join(" "),
    tests: String(shards.length > 0),
    shards: JSON.stringify(shards.map((_, i) => `${i + 1}/${shards.length}`)),
  };
}

/** The part of the selection one job runs: the crates' `cargo test`s, or the bun tests of the shard named, such as `2/4`. */
function partOf(selection: Selection, part: { crates: true } | { shard: string }): Selection {
  if ("crates" in part) return { ...selection, tests: new Map() };
  const shards = shardsOf(selection.tests.keys());
  const index = shards.findIndex((_, i) => part.shard === `${i + 1}/${shards.length}`);
  if (index < 0) fail(`there is no shard '${part.shard}': the picked tests are split into ${shards.length}`);
  return { crates: new Set(), tests: new Map(shards[index]!.map((test) => [test, selection.tests.get(test)!])), untested: selection.untested };
}

function fail(message: string): never {
  console.error(`test:changed: ${message}`);
  process.exit(1);
}

function git(args: string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) fail(`git ${args.join(" ")} failed: ${result.stderr?.trim() || result.error?.message}`);
  return result.stdout;
}

/** The files that differ from `commit` in the working folder, untracked ones included; a rename is its old path and its new one. */
const changedSince = (commit: string, root: string): string[] =>
  [...new Set([...git(["diff", "--name-only", "--no-renames", "-z", commit], root).split("\0"), ...git(["ls-files", "--others", "--exclude-standard", "-z"], root).split("\0")])].filter(Boolean).sort();

/** The first two reasons, and how many more there are. */
function because(reasons: Set<string>): string {
  const [first, second, ...more] = reasons;
  return [first, second].filter(Boolean).join("; ") + (more.length > 0 ? `; and ${more.length} more` : "");
}

function print({ crates, tests, untested }: Selection, needs: Record<string, boolean>): void {
  for (const crate of crates) console.log(`  cargo test -p ${crate}  (the crate changed)`);
  for (const [test, why] of tests) console.log(`  ${test}  (${because(why)})`);
  if (untested.length > 0) console.log(`test:changed: no test picked for ${untested.join(", ")}`);
  const builds = [...tests.keys()].some((test) => !NO_ADDON.test(test)) ? ["the Rust addon"] : [];
  const needed = [...builds, ...Object.keys(needs).filter((need) => needs[need])];
  console.log(`test:changed: ${tests.size} test files and ${crates.size} crates; needs ${needed.join(", ") || "nothing built or installed"}.`);
}

function bunTest(args: string[], root: string): boolean {
  console.log(`$ bun test ${args.join(" ")}`);
  return spawnSync(process.execPath, ["test", ...args], { cwd: root, stdio: "inherit" }).status === 0;
}

/** Runs what is picked, cheapest first; a failure stops there. */
function run({ crates, tests }: Selection, root: string): boolean {
  const files = [...tests.keys()].sort();
  const light = files.filter((test) => NO_ADDON.test(test));
  const rest = files.filter((test) => !NO_ADDON.test(test));
  if (light.length > 0 && !bunTest([`--config=${NO_ADDON_CONFIG}`, ...light.map((test) => `./${test}`)], root)) return false;
  if (crates.size > 0) runCargo(cargoOrExit(), ["test", "--locked", ...[...crates].flatMap((crate) => ["-p", crate])]);
  return rest.length === 0 || bunTest(rest.map((test) => `./${test}`), root);
}

if (import.meta.main) {
  const usage = "name one base ref, such as: bun run test:changed origin/dev [--list | --crates | --shard 2/4]";
  let parsed;
  try {
    parsed = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: { list: { type: "boolean" }, crates: { type: "boolean" }, shard: { type: "string" } } });
  } catch (error) {
    fail(`${(error as Error).message}; ${usage}`);
  }
  const { list, crates, shard } = parsed.values;
  const [base, ...extra] = parsed.positionals;
  if (!base || extra.length > 0 || [list, crates, shard !== undefined].filter(Boolean).length > 1) fail(usage);
  const root = git(["rev-parse", "--show-toplevel"], process.cwd()).trim();
  const resolved = spawnSync("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`], { cwd: root });
  if (resolved.status !== 0) fail(`the base ref '${base}' does not resolve to a commit; fetch it, or name one that exists`);
  const mergeBase = git(["merge-base", base, "HEAD"], root).trim();
  const changed = changedSince(mergeBase, root);
  const all = select(changed, root);
  const selection = crates ? partOf(all, { crates }) : shard !== undefined ? partOf(all, { shard }) : all;
  const needs = needsOf(selection, root);
  console.log(`test:changed: ${changed.length} files changed since ${mergeBase.slice(0, 7)}, the merge base with ${base}`);
  print(selection, needs);
  if (list && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries({ ...needs, ...jobsFor(selection) }).map(([need, wanted]) => `${need}=${wanted}\n`).join(""));
  if (!list) process.exit(run(selection, root) ? 0 : 1);
}
