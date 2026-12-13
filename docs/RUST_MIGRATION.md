# Moving code-graph to Rust

code-graph moves from TypeScript on Bun to Rust in steps. The rule for every step: the graph a step builds is checked against today's by the benchmark in `tests/benchmark`. A step ends only when that check passes. A user never sees a half-moved graph, because each step ships a build that answers like the one before it.

Decided by the Human on 2026-12-12, on the issue "✨ feat: switch code-graph to Rust".

## The boundary: graph.db

The SQLite schema in `src/database/db.ts` is the contract between the Rust and TypeScript halves while both exist. A graph built by either one can be read by the other. The benchmark scripts read `graph.db`, so they score both builds unchanged and stay in TypeScript.

## The boundary with tmb: a Node-API addon

tmb imports `@trustmybot/code-graph` as a library and calls it in its own process. Today that means about 40 functions from 21 of tmb's files, such as `buildLayer`, `openGraphDb`, `upsertArea`, `upsertConcept` and the MCP `GraphSession`.

The Rust core is built as a Node-API addon with napi-rs, which Bun loads. The npm package keeps its name and its exports, so tmb's imports do not change. Only the code behind each export moves to Rust, one export at a time.

The package ships one prebuilt binary per platform as optional dependencies, the way `@swc/core` does, so installing it needs no Rust toolchain. The same workspace also builds a standalone `code-graph` binary for users who do not use tmb.

Code that has not moved yet is called as a separate process that speaks JSON over stdin and stdout, never linked in. A language's tree-sitter grammars are the same versions as in `package.json`, so both halves parse the same trees.

## Steps

### Step 1: the read side

- **First, prove the boundary:** a napi-rs addon that opens `graph.db` and answers one lookup, loaded by Bun from the package's own exports. It must build on macOS and Linux in CI.
- **Moves to Rust:** a Cargo workspace in `rust/`, holding:
  - the store, which opens `graph.db` with the same schema;
  - the lookups behind the CLI's read commands and the MCP tools (`src/read`, `src/lookups.ts`, `src/impact.ts`, `src/mcp`, `src/cli`).
- **Still in TypeScript:** building the graph, all of it.
- **Ends when:** on graphs built by today's code for the 11 Python runtime keys and the six-repo key, every MCP tool and CLI read command gives the same answer from Rust as from TypeScript.

### Step 2: the build, by name

- **Moves to Rust:**
  - reading the commit from git;
  - linguist's file languages;
  - tree-sitter extraction with the native grammar crates;
  - name-based resolution;
  - writing the layer in one transaction.

  Languages move one at a time:
  1. the settings formats (JSON, YAML, TOML);
  2. bash, SQL and Perl;
  3. Go, Java, Rust, C and C++;
  4. Python;
  5. TypeScript and JavaScript.
- **Still in TypeScript:** each language not yet moved. Rust sends it a file's path and text and gets back its `Extraction` (`src/languages/contract.ts`), through `bun src/extract.ts` run as a process.
- **Ends when:** for each repo of the keys, the name-based layer from Rust has the same nodes and edges as TypeScript's. Any difference is listed and accepted on the issue. The name-based benchmark scores are unchanged.

### Step 3: the build, by type

- **Moves to Rust:** the adapters for javac, go/types, rust-analyzer's SCIP index and clangd. These tools already run as separate processes. The Go and Java helper programs are kept as they are.
- **TypeScript:** resolution stays in a JS process that runs the TypeScript compiler, because the compiler has no Rust equivalent. Today's `src/languages/typescript` code runs there and answers in JSON.
- **Python:** Pyrefly's batch export (`pyrefly check --report-pysa`) becomes Python's type-based source. pyright and our Python modules are retired at this step. The modules are rebuilt on Pyrefly later, in step 5.
- **Ends when:**
  - Java, Go, Rust, C, C++ and TypeScript give the same type-based scores as today.
  - Python reaches at least its Pyrefly baseline on the 11 runtime keys, as measured on 2026-12-12: 42.7% pooled runtime recall and 95.1% must precision. Today, with pyright and our modules, it is 82.5% and 94.2%, so Python is worse until step 5. The Human accepted that cost.

### Step 4: the rest, and the switch

- **Moves to Rust:**
  - areas and concepts (`src/knowledge`);
  - the audits;
  - finding and installing the language tools (`src/tooling`, `src/languages/tool-kit.ts`).
- **Still in TypeScript:** the TypeScript resolution process and the benchmark scripts.
- **Ends when:** the Rust build is the one users get, and the TypeScript code it replaced is deleted. The scores are those of step 3.

### Step 5: Python's modules on Pyrefly

- **Moves to Rust:** the patterns our Python modules resolve, rebuilt on Pyrefly's answers: pytest fixtures, decorators, parametrize and construction.
- **Ends when:** Python's pooled runtime recall is back to at least 82.5%, today's level with pyright.

## The workspace today

The Cargo workspace in `rust/` holds these crates. `bun run build:native` builds the addon and the binary, and `bun run test:rust` runs the crates' own tests.

- **`core`**: the Node-API addon that `src/native/index.ts` loads. It is a thin layer over the other crates and keeps each `graph.db` open across calls.
- **`read`**: the lookups that read `graph.db` and never write it, each answering as its TypeScript twin does. It has no Node-API, so the addon and the binary both use it.
- **`extract`**: a file's path and text in, its `Extraction` out, one module per language: the settings formats, bash, SQL, Perl, Go, Java, Rust, C, C++, Python and TypeScript. SQL's tables come from the `sql-tables` crate in `src/languages/sql/parser`.
- **`linguist`**: Linguist's languages and rules, read from the same data files in `src/linguist/data`, which are compiled into the crate.
- **`build`**: the build's choice of files, the part of `planCommit` in `src/build.ts` that decides which files of a commit are read and as what.
- **`resolve`**: name-based resolution, the twin of `src/resolve.ts` and `src/import-config.ts`.
- **`knowledge`**: the twin of `src/knowledge` that a build needs: the re-check of areas, placements and concepts after a base layer is written, the rule for which files are test files, the named databases, and the database diagrams of `src/diagrams.ts`.
- **`tools`**: the shared tool layer of type-based resolution, the twin of `src/tooling` and of the tool contract in `src/languages/contract.ts`: the find order, installs, the tools report, and each language's adapter. Python's adapter runs Pyrefly, where the TypeScript runs pyright.
- **`cli`**: the standalone `code-graph` binary, at `rust/target/release/code-graph`. It runs the read commands and the MCP server over stdio with no Node or Bun, and runs `index` and `tools` in Rust too. For a TypeScript project's type-based layer it starts the TypeScript compiler's process on Node or Bun, and finds that process's script in this order: the file `CODE_GRAPH_TYPESCRIPT_SCRIPT` names, then `typescript-process.js` beside the binary, then the package's `src/languages/typescript/process.ts`.

**Still in TypeScript today:** the TypeScript compiler's process (`src/languages/typescript/process.ts`, shipped bundled as `typescript-process.js` beside the binary in each platform package), which the Rust build runs on Node when `node` is on `PATH`, else on Bun, because the compiler has no Rust equivalent; and the benchmark and test scripts (`tests/`, `scripts/`). The package's exports (`src/index.ts`, `src/mcp/index.ts`) keep their names and types, and each function and class behind them is the Rust core's, through the addon (`src/native`); their constants are data both sides hold. The `code-graph` command is the Rust binary, run by a Node launcher (`bin/code-graph.js`). The rest of `src/` stays until it is deleted, held by the parity tests in `tests/unit/native`.
