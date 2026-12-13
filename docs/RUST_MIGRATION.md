# Moving code-graph to Rust

code-graph moves from TypeScript on Bun to Rust in steps. The rule for every step: the graph a step builds is checked against today's by the benchmark in `tests/benchmark`. A step ends only when that check passes. A user never sees a half-moved graph, because each step ships a build that answers like the one before it.

Decided by the Human on 2026-12-12, on the issue "✨ feat: switch code-graph to Rust".

## The boundary: graph.db

The SQLite schema was the contract between the Rust and TypeScript halves while both existed: a graph built by either one could be read by the other. It now lives in `rust/build/src/database/schema.rs`. The benchmark scripts read `graph.db`, so they scored both builds unchanged and stay in TypeScript.

## The boundary with tmb: a Node-API addon

tmb imports `@trustmybot/code-graph` as a library and calls it in its own process. Today that means about 40 functions from 21 of tmb's files, such as `buildLayer`, `openGraphDb`, `upsertArea`, `upsertConcept` and the MCP `GraphSession`.

The Rust core is built as a Node-API addon with napi-rs, which Bun loads. The npm package keeps its name and its exports, so tmb's imports do not change. Only the code behind each export moves to Rust, one export at a time.

The package ships one prebuilt binary per platform as optional dependencies, the way `@swc/core` does, so installing it needs no Rust toolchain. The same workspace also builds a standalone `code-graph` binary for users who do not use tmb.

Code that has not moved yet is called as a separate process that speaks JSON over stdin and stdout, never linked in. A language's tree-sitter grammars are the same versions as in `package.json`, so both halves parse the same trees.

## One SQLite library per process

SQLite's locks on a file are POSIX advisory locks, and a process holds those for the file as a whole, not per connection. Closing any descriptor of the file drops every lock the process holds on it. SQLite's unix VFS handles this inside one library: it shares lock state per file (per inode), and when a connection closes while another connection of the same library still holds a lock, it keeps the descriptor open until that lock is released. Two SQLite libraries in one process do not know about each other. When one library closes its descriptor, the other library's locks are dropped too, so another process can then write under a transaction it thinks it holds, and a committed write can be lost.

So only one SQLite library ever touches graph.db in a process: the one the addon bundles (rusqlite, `bundled`).

- **The handle.** `openGraphDb`, `openGraphDbReadOnly` and `openGraphFileReadOnly` answer a `GraphDatabase` (`src/native/graph-database.ts`). It is bun:sqlite's `Database` API over a connection the addon owns, held by an opaque `GraphHandle` (`rust/core/src/handle.rs`) that `NativeGraphConnection` in `src/native/index.ts` wraps; the addon defines no napi class. It offers `exec`, `run`, `query` and `prepare` with `all`, `get`, `run`, `values` and `iterate`; `transaction(fn)` with `.immediate()`, `.deferred()` and `.exclusive()`; and `inTransaction`, `filename` and `close`. Binding follows bun's strict mode: a positional array or values, or one object keyed by the bare name or by `$name`, `:name` or `@name`. Values follow bun's types: numbers, bigints, strings, `Uint8Array`, `null`, and booleans as 1 and 0.
- **Every function that takes a db runs on the handle's own connection.** The addon's exports take the graph as a path or as the handle (`GraphRef`). Given the handle, a write such as `upsertArea` or `dropLayer` runs inside the caller's transaction: it uses a savepoint when the caller holds one and its own `BEGIN IMMEDIATE` otherwise. A read sees the caller's uncommitted rows. The earlier plan path, in which the addon planned the SQL and the caller's bun:sqlite connection ran it, is deleted.
- **Connections opened by path may close at any time.** Some exports, `GraphSession` among them, still open the file by path, read-only, for a lookup. They close that connection while a handle on the same file may hold locks. This is safe because both are in the same library: its unix VFS keeps the descriptor open while the handle's locks stand. The test "the locks of one SQLite library" in `tests/unit/native/graph-database.test.ts` proves it. A read by path, closed while the handle holds `BEGIN IMMEDIATE`, leaves another process's write refused. A write committed on the handle after `dropLayer` stays on disk beside another process's write. Sharing the handle's connection, or keeping one connection per file, would also be correct. Neither is needed, so the simpler rule is kept: one library.
- **graph.db keeps its `-wal` and `-shm` files.** Every connection the addon's library opens sets `SQLITE_FCNTL_PERSIST_WAL` and `journal_size_limit = 0` (an auto-extension registered when the addon loads, `rust/core/src/handle.rs`). The limit makes the last close truncate the kept `-wal` file to empty, so a graph set back to the DELETE journal mode stays in it. So the files stay when the last connection closes, as they did when macOS's own SQLite, which keeps them by default, made graph.db. Without them, another program cannot open the WAL file read-only at all.
- **Enforced by a test.** `tests/unit/native/one-sqlite-library.test.ts` fails when code in `src/` or a test loads `bun:sqlite` or `node:sqlite` at run time; a type-only import stays allowed. A test that needs another SQLite library, as another program on the machine would use, writes that code as text and runs it in another process. Test fixtures open graph files through `tests/lib/graph-file.ts` on the addon's library; `openSqlite` opens one as it lies, with no schema upgrade.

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
- **Done, 2026-12-13,** in two parts:
  1. **The switch** (commit `fcc6f0f`): the package's exports and the `code-graph` command run on the Rust core.
  2. **The delete:** the TypeScript the Rust core replaced is gone. That covers the build, extraction, resolution and language modules, `src/knowledge`, the audits, `src/tooling`, `src/read`, the lookups and `src/cli`.
     - Before the delete, each parity test's TypeScript answer was saved in `tests/fixtures/expected` (`tests/lib/frozen.ts`). The parity tests now compare Rust with those frozen answers.
     - The tree-sitter grammar packages left `package.json`, except `tree-sitter-rust`, which stays as a dev dependency because the benchmark's Rust judge parses with it.

### Step 5: Python's modules on Pyrefly

- **Moves to Rust:** the patterns our Python modules resolve, rebuilt on Pyrefly's answers: pytest fixtures, decorators, parametrize and construction.
- **Ends when:** Python's pooled runtime recall is back to at least 82.5%, today's level with pyright.

#### First part: the pytest fixture module

`rust/tools/src/pytest_fixtures.rs` rebuilds the deleted TypeScript fixture module on Pyrefly's answers. It parses the test files, `conftest.py` files and declared plugins with the tree-sitter Python grammar. For each parameter of a test function or a fixture, it finds the fixture in pytest's lookup order: the class, the module, the `conftest.py` files up the folders, then the plugins (`pytest_plugins` and `pytest11` entry points). It types the fixture by its return annotation, or else by the one class it returns or yields. It then answers the calls on that parameter that Pyrefly left unresolved. The first source is a second Pyrefly run on an overlay that annotates each typed parameter in place. Calls `p.m(...)` still unresolved after that go to the class's method `m` in the graph. A called fixture `p(...)` resolves to the def the fixture returns, or to the fixture function itself for a lambda, as the deleted module's called-fixture rule did. Every fixture edge is a must edge: values of two classes leave the fixture untyped, so a typed fixture's class is certain.

Scored on 2026-12-13 on the 11 runtime keys, each repo built on its own (`withGraph` in tests/benchmark/graph.ts, type-based), with Pyrefly 1.5.3. Index time is the build's wall time. Peak memory is the benchmark process's peak resident memory, which includes Pyrefly's runs.

- **Pooled runtime recall:** 46.1% with Pyrefly alone, 49.8% with the fixture module (18,861 and 20,370 of 40,877 runtime edges).
- **Pooled must precision:** 96.4% with Pyrefly alone, 96.3% with the fixture module (23,061 of 23,921 and 24,559 of 25,515 judged edges right).
- **Index time:** 22.4 s with Pyrefly alone, 31.1 s with the fixture module, summed over the 11 repos. The second Pyrefly run costs this time; it runs only when a test file has a typed fixture parameter with an unresolved call.
- **Peak memory:** 363 MB with Pyrefly alone, 454 MB with the fixture module, both on datasette.

| Repo | Recall, Pyrefly | Recall, + fixtures | Must precision, Pyrefly | Must precision, + fixtures | Index time, Pyrefly | Index time, + fixtures | Peak memory, Pyrefly | Peak memory, + fixtures |
|---|---|---|---|---|---|---|---|---|
| flask | 38.1% | 41.7% | 89.3% | 84.2% | 1.4 s | 2.5 s | 227 MB | 231 MB |
| datasette | 5.1% | 12.5% | 100.0% | 100.0% | 3.7 s | 5.0 s | 363 MB | 454 MB |
| requests | 81.2% | 81.2% | 99.8% | 99.8% | 1.2 s | 1.3 s | 184 MB | 186 MB |
| rich | 93.0% | 93.2% | 96.6% | 96.6% | 4.0 s | 5.2 s | 313 MB | 305 MB |
| httpx | 91.0% | 91.7% | 99.2% | 99.2% | 1.4 s | 2.3 s | 183 MB | 200 MB |
| attrs | 84.4% | 84.4% | 99.8% | 99.8% | 1.3 s | 2.3 s | 190 MB | 209 MB |
| click | 74.9% | 83.4% | 99.4% | 99.5% | 1.6 s | 2.7 s | 215 MB | 252 MB |
| marshmallow | 11.9% | 11.9% | 98.6% | 98.6% | 1.2 s | 2.2 s | 192 MB | 204 MB |
| pluggy | 85.7% | 85.7% | 100.0% | 100.0% | 1.0 s | 1.1 s | 159 MB | 165 MB |
| sanic | 23.4% | 28.7% | 97.9% | 98.3% | 3.9 s | 5.1 s | 300 MB | 353 MB |
| starlette | 64.2% | 64.2% | 88.5% | 88.5% | 1.5 s | 1.6 s | 205 MB | 230 MB |

The gates in `tests/unit/native/python-tools.test.ts` and `tests/unit/native/build-types.test.ts` now require 49.8% recall and 96.2% must precision.

Flask's must precision drops from 89.3% to 84.2%. Most of its new contradicted edges are calls such as `app.register_blueprint` and `app.add_url_rule`, on methods Flask decorates with `@setupmethod`. That decorator returns its own `wrapper_func`, so the runtime likely records the wrapper as the callee, not the method the edge names. This explanation is not checked against the runtime key.

## The workspace today

The Cargo workspace in `rust/` holds these crates. `bun run build:native` builds the addon and the binary, and `bun run test:rust` runs the crates' own tests.

- **`core`**: the Node-API addon that `src/native/index.ts` loads. It is a thin layer over the other crates and keeps each `graph.db` open across calls.
- **`read`**: the lookups that read `graph.db` and never write it, each answering as its deleted TypeScript twin did, as the frozen parity answers hold. It has no Node-API, so the addon and the binary both use it.
- **`extract`**: a file's path and text in, its `Extraction` out, one module per language: the settings formats, bash, SQL, Perl, Go, Java, Rust, C, C++, Python and TypeScript. SQL's tables come from the `sql-tables` crate in `src/languages/sql/parser`.
- **`linguist`**: Linguist's languages and rules, read from the same data files in `src/linguist/data`, which are compiled into the crate.
- **`build`**: the build's choice of files, the part of the build that decides which files of a commit are read and as what.
- **`resolve`**: name-based resolution, with the import settings (`tsconfig.json` paths and the like) it reads.
- **`knowledge`**: the areas and concepts that a build needs: the re-check of areas, placements and concepts after a base layer is written, the rule for which files are test files, the named databases, and the database diagrams.
- **`tools`**: the shared tool layer of type-based resolution, with the tool contract: the find order, installs, the tools report, and each language's adapter. Python's adapter runs Pyrefly, where the deleted TypeScript ran pyright.
- **`cli`**: the standalone `code-graph` binary, at `rust/target/release/code-graph`. It runs the read commands and the MCP server over stdio with no Node or Bun, and runs `index` and `tools` in Rust too. For a TypeScript project's type-based layer it starts the TypeScript compiler's process on Node or Bun, and finds that process's script in this order: the file `CODE_GRAPH_TYPESCRIPT_SCRIPT` names, then `typescript-process.js` beside the binary, then the package's `src/languages/typescript/process.ts`.

**Still in TypeScript today,** and why:

- **The entry points** (`src/index.ts`, `src/mcp/index.ts`). These are thin wrappers that keep the package's export names and types, so tmb's imports do not change. Each function and class behind them is the Rust core's.
- **`src/native`**:
  - it loads the addon;
  - it holds the package's constants, which are data the Rust core holds too;
  - it holds the MCP glue that serves a `GraphSession` through the MCP SDK.
- **`src/types.ts`**: the exported types the package's d.ts needs, in one place.
- **The TypeScript compiler's process** (`src/languages/typescript/process.ts` and what it imports). The TypeScript compiler has no Rust equivalent, so the type-based TypeScript tool runs the real compiler in this process. It ships bundled as `typescript-process.js` beside the binary in each platform package. The Rust build runs it on Node when `node` is on `PATH`, and on Bun otherwise.
- **The data files the Rust crates compile in**:
  - Linguist's data (`src/linguist/data`);
  - the lists of built-in names (`src/languages/{go,java,python}/builtins.ts`, `src/languages/rust/keywords.ts`, `src/languages/typescript/globals.ts`);
  - the Go and Java helper programs (`src/languages/go/gotypes.go`, `src/languages/java/javac_links.java`);
  - the SQL parser (`src/languages/sql/parser`).
- **The benchmark and test scripts** (`tests/`, `scripts/`).

The `code-graph` command is the Rust binary, run by a Node launcher (`bin/code-graph.js`).

## A host compiled into one binary

A host that ships as one binary made by `bun build --compile`, as tmb does, has no `node_modules` when it runs. Two things make the package work there.

**The addon is embedded.** `src/native/index.ts` requires each platform package by its name written out (`require("@trustmybot/code-graph-darwin-arm64")` and one for each of the other five targets), as napi-rs's generated loader does. The bundler follows the require for the machine it compiles on and embeds that package's `.node` file. A repo checkout still loads its local build, `src/native/code-graph.<platform>-<arch>.node`, first. What the host must do: install `@trustmybot/code-graph` with its optional dependencies before it compiles, and compile on each target's own machine.

**The TypeScript compiler's process is a file the host ships.** The process runs on Node or Bun as its own program, so it cannot run from inside the host's binary. The package looks for its script in the order the `code-graph` binary does (`src/native/typescript-process-path.ts`):

1. the file `CODE_GRAPH_TYPESCRIPT_SCRIPT` names;
2. `typescript-process.js` of this platform's package;
3. `typescript-process.js` beside the running executable, which is the host's binary once compiled;
4. `src/languages/typescript/process.ts` of a checkout.

What the host must do for a type-based TypeScript layer:

- ship `typescript-process.js` and the `*.wasm` files beside it, from the platform package (or from `bundleTypescriptProcess` in `scripts/build-package.ts`), in one folder;
- put that folder's script beside its binary, or set `CODE_GRAPH_TYPESCRIPT_SCRIPT` to its path before it builds;
- have `node` or `bun` on `PATH`, which runs the script.

A host that supplies no script still builds: TypeScript and JavaScript keep their name-based edges, and the layer's note says the process script is not set. `tests/unit/native/compiled-host.test.ts` compiles such a host and runs it from a folder with no `node_modules`.
