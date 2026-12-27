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

- **First, prove the boundary:** a napi-rs addon that opens `graph.db` and answers one lookup, loaded by Bun from the package's own exports. It must build on macOS and Linux in CI: on Linux for every pull request, on macOS for an rc or stable tag ([RELEASE.md](RELEASE.md), section 3).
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

`rust/tools/src/pytest_fixtures.rs` rebuilds the deleted TypeScript fixture module on Pyrefly's answers. It parses the test files, `conftest.py` files and declared plugins with the tree-sitter Python grammar. For each parameter of a test function or a fixture, it finds the fixture in pytest's lookup order: the class, the module, the `conftest.py` files up the folders, then the plugins (`pytest_plugins` and `pytest11` entry points). It types the fixture by its return annotation, or else by the one class it returns or yields. It then answers the calls on that parameter that Pyrefly left unresolved. The first source is a second Pyrefly run on an overlay that annotates each typed parameter in place. Calls `p.m(...)` still unresolved after that go to the class's method `m` in the graph. A called fixture `p(...)` resolves to the def the fixture returns, or to the fixture function itself for a lambda, as the deleted module's called-fixture rule did. Every fixture edge is a must edge. A fixture is typed only when its body gives one class and every test that reaches the fixture gets that class. pytest looks up a fixture's own parameters from the requesting test. So an override nearer to some test, or a value a `parametrize` mark or a `pytest_generate_tests` hook gives there, leaves the fixture untyped when the class differs. Marks are read from the def, its classes, their base classes and the module. The class rests on what the code writes: a return annotation that is wrong, or a fixture a plugin outside the repo overrides, is not seen.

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

These gates were raised to 49.8% recall and 96.2% must precision, then again by the second part below.

Flask's must precision drops from 89.3% to 84.2%. The second part below checks this against the runtime key: the scorer was wrong, not the graph.

#### Second part: unannotated defs, and the second run's answers widened

Pyrefly skips the body of a def with no annotation, and most tests have none. Both Pyrefly runs, the main run and the fixture module's second run, now pass `--check-unannotated-defs=true` (`CHECK_SETTINGS` in `rust/tools/src/pyrefly.rs`). The setting is a line of Pyrefly's tool record, `check: --check-unannotated-defs=true`, so a change to it makes the layer stale.

The second run checks again each body where the overlay types a fixture parameter. It used to take answers only for calls on that parameter. It now also answers every other call the first run left unresolved in those bodies, such as `held = client` then `held.get("/")`. This raised recall by 1.7 points and must precision by 0.04 points, so it is kept.

**Flask's precision drop.** Of the 96 must edges the fixture module added to flask's contradicted ones, 92 are calls such as `app.register_blueprint(bp)` and `app.add_url_rule(...)`. Both are methods under `@setupmethod`, which returns its own nested `wrapper_func` through `functools.update_wrapper`. The runtime key records each such call as reaching `setupmethod.<locals>.wrapper_func`, and `wrapper_func` calling the method. The method does run, so the edge is right. The deleted TypeScript decorators module (`src/languages/python/decorators.ts` before fae2bcc) also kept the edge to the decorated def, and added a second edge to `setupmethod`. The scorer's "as judged" row had counted the edge to the method as contradicted, while its second row already credited it as "right through its decorator's wrapper". The fix is in the scorer (`mustEdgeVerdicts` in `tests/benchmark/python.ts`). The "as judged" row now also counts an edge right when the runtime followed a call from the same node and line through a decorator's wrapper to the edge's target. The other 4 new contradicted edges are calls on a fixture annotated `JSONProvider` that ran `DefaultJSONProvider`'s override; each has a may edge to the override.

Must precision below is by the new rule. By the old rule, pooled must precision is 96.3% for all three setups (35,681 of 37,039; 37,468 of 38,922; 37,978 of 39,451), and flask's is 89.3%, 84.2% and 84.2%.

Scored on 2026-12-13 on the 11 runtime keys, measured as in the first part:

- **Pooled runtime recall:** 70.5% with the flag, 74.9% with the fixture module, 76.6% with the second run widened (28,822, 30,620 and 31,329 of 40,877 runtime edges).
- **Pooled must precision:** 96.6%, 96.8% and 96.8% (35,798 of 37,039; 37,677 of 38,922; 38,206 of 39,451 judged edges right).
- **Index time:** 24.2 s, 33.5 s and 33.1 s, summed over the 11 repos.
- **Peak memory:** 379 MB, 487 MB and 509 MB, each on datasette.

| Repo | Recall, flag | Recall, + fixtures | Recall, + widened | Must precision, flag | Must precision, + fixtures | Must precision, + widened |
|---|---|---|---|---|---|---|
| flask | 38.1% | 41.7% | 45.7% | 98.2% | 98.1% | 98.3% |
| datasette | 58.3% | 68.8% | 68.8% | 92.8% | 93.8% | 93.8% |
| requests | 81.2% | 81.2% | 81.2% | 99.8% | 99.8% | 99.8% |
| rich | 93.0% | 93.2% | 93.2% | 96.7% | 96.7% | 96.7% |
| httpx | 91.0% | 91.7% | 91.7% | 99.2% | 99.2% | 99.2% |
| attrs | 84.4% | 84.4% | 84.4% | 99.8% | 99.8% | 99.8% |
| click | 74.9% | 83.4% | 83.4% | 99.4% | 99.5% | 99.5% |
| marshmallow | 84.5% | 84.5% | 84.5% | 99.5% | 99.5% | 99.5% |
| pluggy | 85.7% | 85.7% | 85.7% | 100.0% | 100.0% | 100.0% |
| sanic | 60.7% | 66.0% | 76.4% | 99.0% | 99.0% | 99.1% |
| starlette | 64.2% | 64.2% | 64.2% | 88.5% | 88.5% | 88.5% |

| Repo | Index time, flag | Index time, + fixtures | Index time, + widened | Peak memory, flag | Peak memory, + fixtures | Peak memory, + widened |
|---|---|---|---|---|---|---|
| flask | 1.4 s | 2.5 s | 2.6 s | 227 MB | 229 MB | 224 MB |
| datasette | 4.4 s | 5.9 s | 5.5 s | 379 MB | 487 MB | 509 MB |
| requests | 1.3 s | 1.4 s | 1.4 s | 186 MB | 192 MB | 194 MB |
| rich | 4.4 s | 5.5 s | 5.3 s | 315 MB | 317 MB | 306 MB |
| httpx | 1.4 s | 2.4 s | 2.4 s | 192 MB | 207 MB | 210 MB |
| attrs | 1.3 s | 2.4 s | 2.5 s | 194 MB | 213 MB | 209 MB |
| click | 1.7 s | 2.7 s | 2.7 s | 231 MB | 254 MB | 260 MB |
| marshmallow | 1.4 s | 2.4 s | 2.4 s | 210 MB | 226 MB | 222 MB |
| pluggy | 1.1 s | 1.1 s | 1.1 s | 160 MB | 168 MB | 163 MB |
| sanic | 4.2 s | 5.6 s | 5.5 s | 321 MB | 377 MB | 373 MB |
| starlette | 1.6 s | 1.6 s | 1.6 s | 211 MB | 236 MB | 237 MB |

These gates were raised to 76.6% recall and 96.8% must precision, then again by the third part below.

#### Third part: the misses by cause, and the largest ones built

Every runtime call still missed after the second part was classified in the four repos with the lowest recall or the most misses. A script read each call's line with Python's own parser: what is called, and where its receiver comes from. A cell gives the misses before this part and after it. A call with several possible causes counts once.

| Cause | flask | starlette | datasette | sanic | All four |
|---|---|---|---|---|---|
| A callable held in a parameter, a variable, an attribute or a dict: `await self.app(scope, receive, send)` | 520 → 520 | 848 → 848 | 668 → 655 | 451 → 400 | 2,487 → 2,423 |
| A decorator's wrapper, or another def a call returns: `@app.route("/")` | 757 → 21 | 1 → 1 | 1 → 1 | 576 → 142 | 1,335 → 165 |
| A method on a variable or a call's result whose type is unknown: `db = ds.add_memory_database("a")`, then `db.execute(...)` | 23 → 23 | 1 → 1 | 1,155 → 487 | 129 → 88 | 1,308 → 599 |
| A method on an untyped parameter of a test or a fixture | 8 → 7 | 3 → 3 | 344 → 308 | 131 → 82 | 486 → 400 |
| A method on any other untyped parameter: `request.args.get("all")` | 3 → 3 | 1 → 1 | 423 → 420 | 34 → 34 | 461 → 458 |
| A method on an attribute of `self`: `self.ds.setting(...)` | 0 → 0 | 2 → 2 | 321 → 296 | 19 → 15 | 342 → 313 |
| A construction, or the `__init__` it runs | 1 → 1 | 327 → 7 | 0 → 0 | 1 → 1 | 329 → 9 |
| An override in a subclass: the must edge goes to the base's method | 49 → 49 | 81 → 81 | 8 → 8 | 42 → 51 | 180 → 189 |
| A value `parametrize` gives | 0 → 0 | 4 → 4 | 10 → 10 | 1 → 1 | 15 → 15 |
| `getattr` with a computed name | 0 → 0 | 0 → 0 | 2 → 2 | 2 → 2 | 4 → 4 |
| A plain name | 0 → 0 | 0 → 0 | 0 → 0 | 1 → 1 | 1 → 1 |
| **All misses** | 1,361 → 624 | 1,268 → 948 | 2,932 → 2,187 | 1,387 → 817 | 6,948 → 4,576 |

No miss comes from `super()`. The largest cause, a held callable, is mostly not provable: the value comes from callers, such as an ASGI `app`, or from a dict of views. So the decorator's wrapper and the unknown types were built first, then construction. `parametrize` was not built: its 15 misses are 0.04 points of pooled recall.

What was built:

- **A decorator's wrapper and a returned def** (`rust/tools/src/python_values.rs`). It follows a called name to the one def it is proven to hold. It reads through decorators, returned defs, `functools.wraps`, `functools.update_wrapper`, `typing.cast`, names bound once and class attributes. The call keeps its edge to the decorated def and gains a must edge to the named symbol around the def that runs. Two returns that differ, a name bound twice, a generator or a value from outside the repo prove nothing.
- **Inferred return types.** With no settings file, Pyrefly infers no return type for an unannotated def. Both runs now also pass `--infer-return-types=checked`, beside `--check-unannotated-defs=true`.
- **A parameter its def gives back.** The second run's overlay types, by one type variable, the parameter and the return of a def that returns that parameter every time and annotates neither. In datasette, `add_database(db)` is one. So the second run now also runs with no fixture to type, and every call the first run left unresolved takes its answer.
- **Construction.** Where Pyrefly names only `object.__init__`, the call takes the first `__init__` written in the repo in the class's method resolution order. This is the case for an `__init__` that takes a `ParamSpec` or annotates its `self`. The fixes below say when a construction takes no `__init__`.
- **Fixture parameters in nested defs.** A fixture's parameter is now also typed in the defs, decorators and lambdas nested in the test, and by Pyrefly's own type of what the fixture yields.
- **A repo with no Pyrefly settings file.** The second run answered nothing there, because Pyrefly could not tell the overlay's module names from the root. The scratch copy now gets an empty `pyproject.toml` at its root, which marks the root. The repo itself is not written to.

Scored on 2026-12-17 on the 11 runtime keys, measured as in the first part. Each row adds to the row above it.

| Setup | Pooled recall | Pooled must precision | Index time | Peak memory |
|---|---|---|---|---|
| Second part, scored on 2026-12-13 | 76.6% (31,329 of 40,877) | 96.8% | 33.1 s | 509 MB |
| + inferred return types | 77.7% | 96.8% | 35.0 s | 486 MB |
| + construction, the root marker and nested fixture uses | 79.0% (32,290) | 96.9% | 38.6 s | 494 MB |
| + held defs and passed-through parameters | 82.9% (33,868) | 97.0% (41,033 of 42,292) | 40.1 s | 510 MB |

| Repo | Recall, before | Recall, after | Must precision, before | Must precision, after | Index time, after | Peak memory, after |
|---|---|---|---|---|---|---|
| flask | 45.7% | 75.1% | 98.3% | 98.8% | 3.1 s | 227 MB |
| datasette | 68.8% | 76.7% | 93.8% | 94.3% | 6.1 s | 510 MB |
| requests | 81.2% | 81.2% | 99.8% | 99.8% | 2.8 s | 192 MB |
| rich | 93.2% | 93.9% | 96.7% | 96.7% | 6.3 s | 371 MB |
| httpx | 91.7% | 91.7% | 99.2% | 99.2% | 2.8 s | 202 MB |
| attrs | 84.4% | 88.3% | 99.8% | 99.2% | 2.9 s | 202 MB |
| click | 83.4% | 84.2% | 99.5% | 99.5% | 3.4 s | 258 MB |
| marshmallow | 84.5% | 84.5% | 99.5% | 99.5% | 2.7 s | 220 MB |
| pluggy | 85.7% | 86.0% | 100.0% | 100.0% | 2.2 s | 164 MB |
| sanic | 76.4% | 86.1% | 99.1% | 99.2% | 5.9 s | 388 MB |
| starlette | 64.2% | 73.2% | 88.5% | 90.2% | 2.0 s | 235 MB |

These gates were raised to 82.8% recall and 97.0% must precision, then changed by the fixes below.

**Wrong edges removed.** A review of this part found must edges that the runtime contradicts or may contradict. These are fixed:

- **Fixtures.** A fixture's own parameters are looked up from the requesting test. Marks on a class, a base class or a module, and `pytest_generate_tests` hooks, count as values of their own. A name bound twice in any way, a call of a generator, or a name the fixture binds itself gives no class. A `setup.py` with multi-byte text no longer makes Pyrefly's answers fail, and `setup.cfg`'s entry points are read beside it.
- **Construction** (`rust/tools/src/python_init.rs`). A construction keeps its edge to the class alone when the class is decorated, has a metaclass or a `__new__`, or has its `__init__` bound again anywhere in the repo. These are edge cases 1, 2 and 5 of the construction rule in [CODE_GRAPH.md](CODE_GRAPH.md).
- **Time.** Following one call's value reads at most 2,000 expressions, where the most any call of the 11 repos needs is 52. A call that needs more stays as Pyrefly answered it.

Scored again on 2026-12-17. The old rule is the scorer's rule before the second part. It counts a call followed through a decorator's wrapper as contradicted.

| Setup | Pooled recall | Pooled must precision | Must precision, old rule | Index time | Peak memory |
|---|---|---|---|---|---|
| Before the fixes | 82.85% (33,868 of 40,877) | 97.02% (41,033 of 42,292) | 96.41% (40,774) | 37.8 s | 512 MB |
| + fixture and time fixes | 82.85% (33,868) | 97.02% (41,033 of 42,292) | 96.41% (40,774) | 38.1 s | 512 MB |
| + construction | 82.69% (33,801) | 98.05% (39,920 of 40,714) | 97.41% (39,661) | 37.0 s | 485 MB |

Construction removed 465 contradicted must edges, all in datasette, whose must precision rose from 94.3% to 99.9%. It cost 67 runtime edges: 66 in marshmallow, whose recall fell from 84.5% to 82.8%, and 1 in sanic. All 67 come from one clause of edge case 2, a class that names a metaclass other than `type`. With the clause limited to metaclasses that have a `__call__` of their own, recall is 82.85% and must precision 98.08%.

The gates in `tests/unit/native/python-tools.test.ts` and `tests/unit/native/build-types.test.ts` now require 82.6% recall and 98.0% must precision, the measured values rounded down. Recall is above the 82.5% this step ends at. The precision leaves out a must edge to a class the runtime cannot name: when a construction runs no `__init__` or `__new__` of the repo, the run records nothing that names the class, so it can neither confirm nor contradict the edge. It names the class no more when a class defined in a function inherits the `__init__` or `__new__` of a class of the repo. Both gates print how many must edges they leave out so, 686 on 2026-12-27, and fail above 700, so wrong edges cannot leave the precision unseen.

### Step 6: Python's modules on any type checker

- **Moves to Rust:** the questions Python's modules ask of a type checker, as one trait, and ty as a second Python tool beside Pyrefly.
- **Ends when:** ty + the modules and Pyrefly + the modules are scored on the 11 runtime keys, and one is chosen (issue "ty + our Python modules against Pyrefly + our Python modules").

#### First part: one trait, and ty on its own

**Python's modules on any type checker.** The modules ask every question through the trait `PythonTypes` (`rust/tools/src/python_types.rs`). These modules are the fixture module, the held-value module and construction. Pyrefly's report implements the trait. The questions are:

- the module of a file, and whether a module is the repo's own;
- the type of an expression's range;
- the class a type names, where it is written, and the class written at a line;
- a class's method resolution order and the classes below it;
- the library classes and a library module's source;
- the node of a class's method;
- a second run's answers for some calls (`RunAgain`), on a copy of the repo with an overlay of files.

A type is written as Pyrefly writes it: `module.Class[args]`, `type[...]`, `Module[name]`, and `Unknown` or `Any`. A tool that cannot answer a question answers None or an empty list, and the module then adds no edge. The refactor changes no answer. Pyrefly + the modules scores the same on each repo before and after it: 82.69% recall (33,801 of 40,877) and 98.05% must precision (39,920 of 40,714). The per-repo counts are identical.

**Python on ty** (`rust/tools/src/ty.rs`). Which of Pyrefly and ty runs on a repo is decided by the rule in [Where a language's tool comes from](CODE_GRAPH.md#where-a-languages-tool-comes-from).

- **Finding and installing ty.** ty is found by the find order. The user's own `ty` is used at 1.5.0 or later. Otherwise code-graph installs its pinned ty 1.5.0: the PyPI wheel for the machine, checked by its sha256, with the program from `ty-1.5.0.data/scripts/` written to `bin/`.
- **Running ty.** One `ty server` runs over LSP on a scratch copy of the repo's `.py` files and settings files. Its settings are `return-type-inference = "always"` and the environment chosen for the repo, as Pyrefly's. At most 64 requests wait for an answer at a time.
- **What ty is asked.** At each call, its definition and its type's definition. At each class's bases, the same, to rebuild the class's method resolution order by C3, which ty's LSP does not give. The hover, only where the type is a class of the repo that the definition is not, to tell a class object from an instance.
- **The modules were off on ty in this part.** The graph was ty's answers alone.

The adapter maps ty's answers to the graph by two rules. Each has a unit test held to what Python runs (`tests/unit/native/ty-tool.test.ts`, and the tests in `ty.rs`):

- **A bare decorator `@obj` leads to the class's `__call__`.** Python applies `type(obj).__call__`. The adapter takes the first `__call__` in the method resolution order of obj's class.
- **A decorated name keeps its own def.** When ty knows no type for the name, calling it runs the decorator's wrapper, which runs the def the name declares. ty answers with both the wrapper and the def. The adapter keeps the def whose name is the called name.

Scored on 2026-12-17 on the 11 runtime keys, measured as in Step 5. ty is 1.5.0. Requests is the number of requests sent to ty over the 11 repos, summed. Of them, 88,480 ask for a definition, as many ask for a type's definition, and the rest are hovers.

| Setup | Pooled recall | Pooled must precision | Index time, summed | Peak memory | Requests |
|---|---|---|---|---|---|
| Pyrefly + the modules, before the trait | 82.69% (33,801 of 40,877) | 98.05% (39,920 of 40,714) | 40.2 s | 486 MB | none, a batch export |
| Pyrefly + the modules, after the trait and ty | 82.69% (33,801) | 98.05% (39,920 of 40,714) | 52.9 s | 481 MB | none, a batch export |
| ty alone | 72.15% (29,494) | 96.74% (36,864 of 38,107) | 33.3 s | 442 MB | 178,316 |

The index times of the two Pyrefly rows differ only through load on the machine: their answers are identical.

| Repo | Recall, Pyrefly + modules | Recall, ty alone | Must precision, Pyrefly + modules | Must precision, ty alone | Index time, ty alone | Peak memory, ty alone |
|---|---|---|---|---|---|---|
| flask | 75.1% | 38.0% | 98.8% | 98.2% | 1.1 s | 197 MB |
| datasette | 76.7% | 61.0% | 99.9% | 93.1% | 8.2 s | 442 MB |
| requests | 81.2% | 79.6% | 99.8% | 99.8% | 1.1 s | 179 MB |
| rich | 93.9% | 93.4% | 96.4% | 96.6% | 6.4 s | 347 MB |
| httpx | 91.7% | 90.5% | 99.2% | 99.4% | 1.4 s | 203 MB |
| attrs | 88.3% | 87.3% | 99.2% | 99.3% | 1.7 s | 206 MB |
| click | 84.2% | 75.0% | 99.5% | 99.3% | 2.3 s | 242 MB |
| marshmallow | 82.8% | 84.8% | 99.4% | 99.6% | 1.5 s | 221 MB |
| pluggy | 86.0% | 85.6% | 100.0% | 100.0% | 0.7 s | 167 MB |
| sanic | 86.1% | 61.4% | 99.2% | 99.0% | 6.6 s | 339 MB |
| starlette | 73.2% | 72.8% | 90.2% | 90.1% | 2.2 s | 236 MB |

ty alone is 10.5 points of recall below Pyrefly + the modules. Most of the gap is in flask, sanic and datasette, where the modules resolve decorators' wrappers and fixtures. Its must precision is 1.3 points lower, mostly from datasette, where the construction module removes contradicted edges.

**What the trait needs from ty in the second part.** ty's LSP answers some of the trait's questions poorly or not at all:

- **The type of an expression's range.** ty answers a hover at one position, with a display name such as `Hook` or `def f() -> Unknown`. It gives neither a range's type nor Pyrefly's qualified `module.Class`.
- **A class's method resolution order and the classes below it.** ty gives neither. The order must be rebuilt from each base's definition by C3, as the adapter does, and the classes below from that.
- **Library classes and a library module's source.** ty gives no list of them. Its definitions point into typeshed and site-packages files, which the trait would have to read itself.
- **A second run on an overlay.** ty has no batch run. A second run needs a fresh `ty server` on the overlaid copy, or `didChange` notifications to the running one.

#### Second part: the modules on ty

**ty answers the trait** (`TyTypes` in `rust/tools/src/ty.rs`), over the one `ty server`. With `CODE_GRAPH_PYTHON_TOOL=ty`, the fixture module, the held-value module and construction run on ty's answers as on Pyrefly's. No module asks which tool answers. Each answer has a unit test in `ty.rs` and in `tests/unit/native/ty-tool.test.ts`:

- **A class is identified by where it is written,** never by its display name. A type at an expression is the class that ty's type definition leads to: a class of the repo by the place of its name, written `module.Class` for the modules. An instance's class object is written `type[module.Class]`.
- **The hover is read in one place only.** At a call whose definition is no class of the repo but whose type is, the hover tells a class object from an instance. ty's type definition answers the same place for both.
- **A def's return is read from its annotation,** a name or `type[name]`. With no annotation, it is read from ty's inlay hint after the parameters, when the hint names one class by its location. An async def, and a def under a decorator other than `staticmethod` or `classmethod`, returns nothing known.
- **A class's order** is the adapter's C3 over each base's definition. The classes below a class come from the repo's classes and those orders.
- **A base outside the repo** is followed by ty's definition into its typeshed or site-packages file. That file is read there, and its own bases are followed by the declaration at each, which stays in typeshed where the definition leads on to Python's own source. A class whose bases cannot be followed is unknown.
- **The second run** asks one more `ty server` on the same scratch copy, given the overlaid texts by `didOpen`. Giving them to the one server by `didChange`, and the commit's texts back after, was tried first. The answers were the same, but value following asks the commit and the overlay in turn. On flask that sent 90,735 `didChange` notifications and took 12.9 s, against 1.8 s with the second server.
- **A question ty does not answer** gives no type, so the module adds no edge. A class whose order holds a base ty does not answer proves no construction, so neither its `__init__` nor its `__new__` is added.

**The modules on Pyrefly are unchanged.** Pyrefly + the modules still scores 82.69% recall (33,801 of 40,877) and 98.05% must precision (39,920 of 40,714) on each run below.

Scored on 2026-12-17 on the 11 runtime keys, measured as in Step 5, with ty 1.5.0 and Pyrefly 1.5.3. There were two runs of each setup, alternating: Pyrefly, ty, Pyrefly, ty, from 16:14 to 16:17. The machine's load average (1 minute) was 4.4 to 9.0 over the runs: 5.7 to 4.4 and 5.4 to 9.0 for the Pyrefly runs, 4.7 to 5.7 and 9.0 to 6.6 for the ty runs. Both runs of a setup gave the same answers. ty needs a writable cache folder for its vendored typeshed; the runs set `XDG_CACHE_HOME`. Requests counts the requests sent to ty in one run: the same 324,602 in both, of which 190,091 ask for a type's definition, 111,744 for a definition, 22,748 for a hover and 19 for a file's inlay hints. 21 servers started: 11 for the commits and 10 for the second runs.

| Setup | Pooled recall | Pooled must precision | Index time, summed, run 1 / run 2 | Peak memory | Requests |
|---|---|---|---|---|---|
| Pyrefly + the modules | 82.69% (33,801 of 40,877) | 98.05% (39,920 of 40,714) | 38.1 s / 37.9 s | 490 MB | none, a batch export |
| ty + the modules | 82.48% (33,714 of 40,877) | 98.01% (39,770 of 40,576) | 36.0 s / 35.7 s | 877 MB | 324,602 |

| Repo | Recall, Pyrefly + modules | Recall, ty + modules | Must precision, Pyrefly + modules | Must precision, ty + modules | Index time, Pyrefly, run 1 / run 2 | Index time, ty, run 1 / run 2 | Peak memory, Pyrefly | Peak memory, ty |
|---|---|---|---|---|---|---|---|---|
| flask | 75.1% | 74.9% | 98.8% | 98.9% | 2.9 / 2.8 s | 1.8 / 1.8 s | 247 MB | 266 MB |
| datasette | 76.7% | 76.6% | 99.9% | 99.9% | 6.0 / 6.0 s | 9.7 / 9.7 s | 490 MB | 877 MB |
| requests | 81.2% | 79.5% | 99.8% | 99.8% | 2.4 / 2.5 s | 1.3 / 1.2 s | 195 MB | 228 MB |
| rich | 93.9% | 93.7% | 96.4% | 96.4% | 5.8 / 5.9 s | 5.6 / 5.5 s | 389 MB | 520 MB |
| httpx | 91.7% | 91.4% | 99.2% | 99.4% | 2.5 / 2.6 s | 1.6 / 1.7 s | 207 MB | 268 MB |
| attrs | 88.3% | 87.3% | 99.2% | 98.3% | 2.6 / 2.6 s | 2.0 / 2.0 s | 205 MB | 275 MB |
| click | 84.2% | 84.0% | 99.5% | 99.4% | 3.0 / 3.2 s | 2.7 / 2.8 s | 258 MB | 363 MB |
| marshmallow | 82.8% | 83.2% | 99.4% | 99.6% | 2.7 / 2.6 s | 2.2 / 2.0 s | 223 MB | 287 MB |
| pluggy | 86.0% | 85.9% | 100.0% | 100.0% | 2.2 / 2.0 s | 0.8 / 0.8 s | 167 MB | 189 MB |
| sanic | 86.1% | 86.0% | 99.2% | 99.2% | 5.9 / 5.8 s | 6.5 / 6.3 s | 392 MB | 581 MB |
| starlette | 73.2% | 72.8% | 90.2% | 90.1% | 2.1 / 1.9 s | 1.9 / 1.9 s | 240 MB | 332 MB |

ty's peak memory is higher on every repo, and 79% higher on datasette, because two `ty server`s run during the second run.

**Re-check after an edit.** code-graph has no path that keeps a tool running between two builds, so `tests/benchmark/recheck.ts` times the two tools as code-graph asks them. Pyrefly runs its batch export again on the whole repo. ty, one server kept running, gets the edit by `didChange` and is asked again at each call, for the definition and the type's definition. It is timed first for the edited file's calls, then for every call of the repo, since an edit can change answers in other files. The edit appends a def that calls the file's first def or class. No environment is chosen. Each cell gives run 1 / run 2; the load average was 4.7 and 4.8:

| Repo, edited file | Pyrefly, first check | Pyrefly, check again | ty, first answers | ty, the edited file again | ty, every call again |
|---|---|---|---|---|---|
| flask, `tests/test_basic.py` | 0.58 / 0.60 s | 0.91 / 1.01 s | 0.49 / 0.50 s | 58 / 58 ms (1,252 requests) | 0.39 / 0.39 s (9,620) | <!-- doc-review-ignore: missing_path -->
| flask, `src/flask/app.py` | 0.58 / 0.60 s | 0.89 / 0.95 s | 0.49 / 0.50 s | 31 / 30 ms (414) | 0.36 / 0.36 s (8,782) | <!-- doc-review-ignore: missing_path -->
| datasette, `tests/test_html.py` | 0.76 / 0.88 s | 1.07 / 1.13 s | 2.80 / 2.73 s | 47 / 45 ms (920) | 2.22 / 2.20 s (50,252) | <!-- doc-review-ignore: missing_path -->
| datasette, `datasette/app.py` | 0.76 / 0.88 s | 1.06 / 1.14 s | 2.80 / 2.73 s | 145 / 141 ms (2,060) | 2.50 / 2.30 s (51,392) |

ty gives the edited file's new answers 7 to 30 times sooner than Pyrefly's whole check. Re-asking every call takes ty less than half as long as Pyrefly's check on flask, and twice as long on datasette.

**What each tool alone finds.** Over the 11 repos, 225 runtime calls are found by Pyrefly + the modules alone, and 140 by ty + the modules alone. These are counted by a separate script, found.ts in the research folder, which counts calls with the same caller, line and callees once, so it finds up to 18 fewer calls per repo than the scored runs, on click. Step 7 counts them as runtime edge recall counts them: 227 and 140. In a random sample of 25 of each, the causes were read from the code and from ty's hover and definitions at the call:

| Found by | Cause | In the sample |
|---|---|---|
| Pyrefly alone | A method called on a fixture's value in datasette's tests, or on a value it returns. In the one traced, `ds_on_disk` yields from `with make_ds_on_disk() as ds`, a `@contextmanager` generator with no annotation, and ty types `ds` as `Unknown`. | 9 |
| Pyrefly alone | A validator called as `v(...)`. ty takes the type from the repo's `.pyi` stub, a callable, so no class's `__call__` follows (attrs). | 6 |
| Pyrefly alone | A class of a submodule reached as an attribute, `requests.cookies.RequestsCookieJar()` after `import requests`. ty does not resolve a submodule that the code never imports itself (requests). | 3 |
| Pyrefly alone | A method found through a base, on a class made by `@attr.s(slots=True)` (attrs). Cause not traced further. | 3 |
| Pyrefly alone | Other: an attribute annotated with a callable type, a nested def returned, a method of a builder (attrs, starlette). | 4 |
| ty alone | A construction of `Attribute`, `Factory` or `Converter`, each a name the module binds again, as `Attribute = _add_hash(...)`. ty's definition still names the class, so the class and its `__init__` are added (attrs). | 11 |
| ty alone | A call through an import alias: `from .markup import render as render_markup`, `from sanic.response import json as json_response` (requests, rich, sanic). | 6 |
| ty alone | Other: a database method on a value a call returns, a fixture's method, a nested def called by name, an attrs default decorator (datasette, marshmallow, click, attrs). | 8 |

Outside the sample, Pyrefly alone also finds calls after an `assert obj.flag`, where `flag` is a class attribute that defaults to `False`. ty narrows the attribute to `False`, marks the rest of the test unreachable and types every name there `Never`. Examples are starlette's `Session` and `UploadFile` tests. ty alone also finds a call of an instance whose `__call__` its definition names, as marshmallow's `validate.Range(...)` then `v(1)`.

**Recommendation at the time: keep Pyrefly + the modules as the default, and ty as a choice.** The rule now in force is in [Where a language's tool comes from](CODE_GRAPH.md#where-a-languages-tool-comes-from).

- **Pyrefly is ahead or even on every score of a build.** Its recall is 0.21 points higher (87 calls), and its must precision 0.04 points higher, most of that on attrs, 99.2% against 98.3%.
- **ty uses more memory and has a weaker interface.** Its index time is 5% lower, but its peak memory is 79% higher. Its answers rest on an LSP built for editors. That means 324,602 requests, a hover read for class objects, inlay hints read for returns, and library files read by the adapter. Pyrefly's batch export gives the same facts in one file.
- **ty's one clear lead is the re-check of an edited file:** 30 to 145 ms against about 1 s. That counts only if code-graph keeps a tool running between builds, which it does not yet. If an incremental update is planned, revisit ty then: its per-file re-check is the evidence for it.

### Step 7: each tool's gaps

- **Measures:** Pyrefly alone and ty alone, by the cause of each runtime call they miss, and each of Python's modules on each tool (issue "ty + our Python modules against Pyrefly + our Python modules", decision of 2026-12-17: every module must serve a gap of a specific tool).
- **Ends when:** the gaps that no module covers are ranked for each tool, and the modules for them are planned from that list.

**A switch for the modules.** `CODE_GRAPH_PYTHON_MODULES` takes a comma list of module names, or `none` (`PythonModules` in `rust/tools/src/python_types.rs`). Both tools take `fixtures`, `values` and `construction`; each tool also takes its own modules, named in Step 8, and refuses the other tool's. Left unset, every module of the chosen tool runs. A module that is off leaves the tool's answers as they are:

- `fixtures` off: no second run, so no fixture is typed and no unresolved call takes the second run's answer.
- `values` off: no called name is followed to the def it holds.
- `construction` off: every constructor the tool names runs (`Constructions::off` in `rust/tools/src/python_init.rs`). On Pyrefly, no `__init__` is added where Pyrefly names `object.__init__`.

With every module on, both tools score as in Step 6: Pyrefly + the modules 82.69% recall (33,801 of 40,877) and 98.05% must precision (39,920 of 40,714), ty + the modules 82.48% (33,714) and 98.01% (39,770 of 40,576).

**How it was measured.** `tests/benchmark/python_gaps.ts` scores one runtime key as Step 5 does and writes every missed call, counted as runtime edge recall counts it. Its classifier, kept in the same script as Python source, reads each missed call's line with Python's own parser and counts it once, under the first cause that holds, in this order: the five causes each tool alone showed in Step 6, then Step 5's causes in their order. The raw score files and misses are in the research folder's `cgbench/ty-modules/gaps/`, outside the repo, with the scripts that made them. <!-- doc-review-ignore: missing_path --> Scored on 2026-12-17 from 21:47 to 22:04, on Pyrefly 1.5.3 and ty 1.5.0, one setup after the other; where it was read, the load average (1 minute) was 4.0 to 7.8. ty ran with `XDG_CACHE_HOME` set to a writable folder.

**ty alone and the typeshed cache.** ty alone scores 72.13% recall (29,486) and 96.68% must precision with the cache folder writable, and 72.15% (29,493) and 96.68% without it. The cache changes 7 calls of 40,877.

**Pyrefly alone** scores 71.47% recall (29,216) and 96.65% must precision. It is 0.66 points below ty alone (270 calls). Starlette alone accounts for more than that, 305 calls, as Pyrefly names `object.__init__` for 320 of its constructions.

#### The misses by cause, each tool alone

Pyrefly alone, 11,661 misses: <!-- doc-review-ignore: count_mismatch -->

| Cause | flask | datasette | requests | rich | httpx | attrs | click | marshmallow | pluggy | sanic | starlette | All | Share |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| a callable held in a parameter, a variable, an attribute or a dict | 607 | 660 | 77 | 105 | 79 | 185 | 440 | 353 | 162 | 457 | 847 | 3,972 | 34.1% |
| a method on an untyped parameter of a test or a fixture | 93 | 1,315 | 1 | 7 | 20 | 0 | 382 | 18 | 0 | 804 | 3 | 2,643 | 22.7% |
| a decorator's wrapper, or another def a call returns | 762 | 1 | 110 | 0 | 0 | 12 | 77 | 13 | 6 | 799 | 1 | 1,781 | 15.3% |
| a method on a variable or a call's result whose type is unknown | 34 | 927 | 5 | 3 | 5 | 21 | 35 | 3 | 11 | 96 | 0 | 1,140 | 9.8% |
| an override in a subclass: the must edge goes to the base's method | 45 | 8 | 9 | 117 | 83 | 0 | 95 | 98 | 1 | 51 | 81 | 588 | 5.0% |
| a method on any other untyped parameter | 3 | 420 | 7 | 10 | 0 | 0 | 7 | 1 | 0 | 34 | 1 | 483 | 4.1% |
| a construction, or the `__init__` it runs | 1 | 0 | 1 | 0 | 7 | 0 | 7 | 3 | 0 | 1 | 326 | 346 | 3.0% |
| a method on an attribute of `self` | 0 | 296 | 0 | 11 | 4 | 1 | 5 | 1 | 4 | 16 | 2 | 340 | 2.9% |
| a value `parametrize` gives | 0 | 10 | 3 | 0 | 2 | 13 | 22 | 101 | 0 | 1 | 4 | 156 | 1.3% |
| code after `assert obj.flag`, which ty types `Never` when the flag defaults to `False` | 7 | 6 | 0 | 0 | 0 | 0 | 47 | 0 | 0 | 6 | 3 | 69 | 0.6% |
| a class whose name its module binds again: `Attribute = _add_hash(...)` | 0 | 0 | 0 | 0 | 0 | 60 | 0 | 0 | 0 | 0 | 0 | 60 | 0.5% |
| a plain name | 0 | 0 | 1 | 25 | 0 | 3 | 3 | 0 | 0 | 1 | 0 | 33 | 0.3% |
| a name imported under an alias: `from .markup import render as render_markup` | 0 | 5 | 13 | 2 | 0 | 2 | 0 | 2 | 0 | 8 | 0 | 32 | 0.3% |
| a value an unannotated `@contextmanager` yields, bound by `with` or given by a fixture | 0 | 10 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 10 | 0.1% |
| `getattr` with a computed name | 0 | 2 | 0 | 0 | 0 | 4 | 0 | 0 | 0 | 2 | 0 | 8 | 0.1% |
| **All** | 1,552 | 3,660 | 227 | 280 | 200 | 301 | 1,120 | 593 | 184 | 2,276 | 1,268 | 11,661 | 100% |

ty alone, 11,391 misses: <!-- doc-review-ignore: count_mismatch -->

| Cause | flask | datasette | requests | rich | httpx | attrs | click | marshmallow | pluggy | sanic | starlette | All | Share |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| a callable held in a parameter, a variable, an attribute or a dict | 607 | 656 | 77 | 100 | 79 | 244 | 440 | 354 | 163 | 455 | 866 | 4,041 | 35.5% |
| a method on an untyped parameter of a test or a fixture | 94 | 1,315 | 1 | 7 | 20 | 0 | 382 | 18 | 0 | 804 | 3 | 2,644 | 23.2% |
| a decorator's wrapper, or another def a call returns | 762 | 1 | 110 | 0 | 0 | 7 | 74 | 13 | 6 | 796 | 0 | 1,769 | 15.5% |
| a method on a variable or a call's result whose type is unknown | 33 | 938 | 33 | 13 | 21 | 49 | 41 | 3 | 11 | 99 | 9 | 1,250 | 11.0% |
| an override in a subclass: the must edge goes to the base's method | 44 | 8 | 9 | 118 | 67 | 0 | 95 | 85 | 1 | 50 | 70 | 547 | 4.8% |
| a method on any other untyped parameter | 3 | 420 | 8 | 10 | 0 | 0 | 7 | 1 | 0 | 35 | 1 | 485 | 4.3% |
| a method on an attribute of `self` | 3 | 294 | 0 | 12 | 10 | 1 | 5 | 2 | 4 | 18 | 4 | 353 | 3.1% |
| a value `parametrize` gives | 0 | 10 | 3 | 0 | 2 | 13 | 22 | 101 | 0 | 1 | 4 | 156 | 1.4% |
| code after `assert obj.flag`, which ty types `Never` when the flag defaults to `False` | 8 | 9 | 0 | 0 | 4 | 0 | 47 | 0 | 0 | 6 | 7 | 81 | 0.7% |
| a construction, or the `__init__` it runs | 0 | 0 | 2 | 0 | 7 | 1 | 12 | 3 | 0 | 4 | 0 | 29 | 0.3% |
| a value an unannotated `@contextmanager` yields, bound by `with` or given by a fixture | 0 | 10 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 10 | 0.1% |
| a plain name | 0 | 0 | 1 | 5 | 0 | 1 | 3 | 0 | 0 | 0 | 0 | 10 | 0.1% |
| `getattr` with a computed name | 0 | 2 | 0 | 0 | 0 | 4 | 0 | 0 | 0 | 2 | 0 | 8 | 0.1% |
| a submodule reached as an attribute, with no import of its own: `requests.cookies.RequestsCookieJar()` | 0 | 0 | 3 | 0 | 0 | 0 | 3 | 0 | 0 | 0 | 0 | 6 | 0.1% |
| a name imported under an alias: `from .markup import render as render_markup` | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 2 | 0 | 0 | 0 | 2 | 0.0% |
| **All** | 1,554 | 3,663 | 247 | 265 | 210 | 320 | 1,131 | 582 | 185 | 2,270 | 964 | 11,391 | 100% |

The five causes added for Step 6's findings are small. Three hold at least 0.2% of a tool's misses: code after `assert obj.flag` (0.6% and 0.7%), a class bound again (0.5% of Pyrefly's) and an import alias (0.3% of Pyrefly's). The value of an unannotated `@contextmanager` and a submodule reached as an attribute hold 0.1% each; they are kept because they are ty's own gaps below.

**What one tool alone misses that the other finds.**

Missed by Pyrefly alone, found by ty alone, 484 calls: <!-- doc-review-ignore: count_mismatch -->

| Cause | flask | datasette | requests | rich | attrs | click | marshmallow | sanic | starlette | All | Share |
|---|---|---|---|---|---|---|---|---|---|---|---|
| a construction, or the `__init__` it runs | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 320 | 321 | 66.3% |
| a class whose name its module binds again: `Attribute = _add_hash(...)` | 0 | 0 | 0 | 0 | 60 | 0 | 0 | 0 | 0 | 60 | 12.4% |
| a name imported under an alias: `from .markup import render as render_markup` | 0 | 5 | 13 | 2 | 2 | 0 | 0 | 8 | 0 | 30 | 6.2% |
| a plain name | 0 | 0 | 0 | 20 | 2 | 0 | 0 | 1 | 0 | 23 | 4.8% |
| a callable held in a parameter, a variable, an attribute or a dict | 0 | 4 | 0 | 6 | 1 | 0 | 0 | 3 | 3 | 17 | 3.5% |
| an override in a subclass: the must edge goes to the base's method | 0 | 0 | 0 | 0 | 0 | 0 | 12 | 0 | 0 | 12 | 2.5% |
| a decorator's wrapper, or another def a call returns | 0 | 0 | 0 | 0 | 5 | 3 | 0 | 3 | 0 | 11 | 2.3% |
| a method on a variable or a call's result whose type is unknown | 2 | 0 | 0 | 0 | 2 | 0 | 0 | 3 | 0 | 7 | 1.4% |
| a method on an attribute of `self` | 0 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 2 | 0.4% |
| code after `assert obj.flag`, which ty types `Never` when the flag defaults to `False` | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 1 | 0.2% |
| **All** | 3 | 11 | 13 | 28 | 72 | 3 | 12 | 18 | 324 | 484 | 100% |

Missed by ty alone, found by Pyrefly alone, 214 calls: <!-- doc-review-ignore: count_mismatch -->

| Cause | flask | datasette | requests | rich | httpx | attrs | click | marshmallow | pluggy | sanic | starlette | All | Share |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| a method on a variable or a call's result whose type is unknown | 1 | 11 | 28 | 10 | 0 | 30 | 6 | 0 | 0 | 6 | 9 | 101 | 47.2% |
| a callable held in a parameter, a variable, an attribute or a dict | 0 | 0 | 0 | 1 | 0 | 60 | 0 | 1 | 1 | 1 | 4 | 68 | 31.8% |
| code after `assert obj.flag`, which ty types `Never` when the flag defaults to `False` | 1 | 3 | 0 | 0 | 4 | 0 | 0 | 0 | 0 | 0 | 5 | 13 | 6.1% |
| a method on an attribute of `self` | 2 | 0 | 0 | 1 | 6 | 0 | 0 | 0 | 0 | 2 | 2 | 13 | 6.1% |
| a construction, or the `__init__` it runs | 0 | 0 | 1 | 0 | 0 | 1 | 5 | 0 | 0 | 3 | 0 | 10 | 4.7% |
| a submodule reached as an attribute, with no import of its own: `requests.cookies.RequestsCookieJar()` | 0 | 0 | 3 | 0 | 0 | 0 | 3 | 0 | 0 | 0 | 0 | 6 | 2.8% |
| an override in a subclass: the must edge goes to the base's method | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0.5% |
| a method on an untyped parameter of a test or a fixture | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0.5% |
| a method on any other untyped parameter | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0.5% |
| **All** | 5 | 14 | 33 | 13 | 10 | 91 | 14 | 1 | 1 | 12 | 20 | 214 | 100% |

With every module on, Pyrefly + the modules misses 140 calls that ty + the modules finds: 53 classes bound again, 30 aliases and 12 overrides of marshmallow's validators lead them. ty + the modules misses 227 that Pyrefly + the modules finds: 100 methods on a value of unknown type, 69 held callables (60 of them attrs validators, typed from attrs' `.pyi` stub), 13 after `assert obj.flag`, 10 `@contextmanager` values and 5 submodules.

**The three largest causes, read.** They are the same for both tools. Ten calls of each were sampled from each tool's misses (`python_gaps.ts classify ... sample`, seed 7) and read: <!-- doc-review-ignore: count_mismatch -->

| Cause | Pyrefly alone: provable of 10 | ty alone: provable of 10 | What the sample shows |
|---|---|---|---|
| A callable held in a parameter, a variable, an attribute or a dict | 1 | 2 | The value comes from callers: an ASGI `app`, click's callbacks, `ensure_sync(self.view_functions[...])`. The provable ones call an instance whose class is known at the call: `validate.ContainsNoneOf(...)(...)`, attrs' `v = deep_iterable(...)` then `v(...)`. |
| A method on an untyped parameter of a test or a fixture | 10 | 10 | Each parameter is a fixture's value: `ds`, `runner`, `app`. The fixture module proves them. |
| A decorator's wrapper, or another def a call returns | 9 | 9 | `@app.route(...)` and `@app.errorhandler(...)` on a fixture's app, and flask's `setupmethod` wrapper. The one not provable is sanic's `@func(...)`, with `func` looped over a list of methods. |

#### Each module on each tool

Each tool was scored with no module, each module alone, every module but one, and every module:

| Tool | Setup | Recall | Must precision | Index time | Peak memory |
|---|---|---|---|---|---|
| pyrefly | none | 71.47% (29,216) | 96.65% (36,200 of 37,455) | 22.7 s | 394 MB |
| pyrefly | fixtures | 79.31% (32,420) | 96.90% (39,320 of 40,579) | 35.0 s | 532 MB |
| pyrefly | values | 72.95% (29,819) | 96.70% (36,733 of 37,988) | 25.7 s | 509 MB |
| pyrefly | construction | 72.09% (29,469) | 97.84% (35,738 of 36,528) | 22.7 s | 460 MB |
| pyrefly | values+construction | 73.57% (30,072) | 97.87% (36,271 of 37,061) | 25.2 s | 492 MB |
| pyrefly | fixtures+construction | 79.93% (32,673) | 98.00% (38,851 of 39,645) | 35.3 s | 541 MB |
| pyrefly | fixtures+values | 82.07% (33,548) | 96.98% (40,389 of 41,648) | 36.3 s | 539 MB |
| pyrefly | all | 82.69% (33,801) | 98.05% (39,920 of 40,714) | 38.4 s | 522 MB |
| ty | none | 72.13% (29,486) | 96.68% (36,848 of 38,115) | 17.8 s | 638 MB |
| ty | fixtures | 79.96% (32,687) | 96.92% (39,959 of 41,230) | 23.4 s | 722 MB |
| ty | values | 73.53% (30,056) | 96.72% (37,352 of 38,619) | 25.0 s | 794 MB |
| ty | construction | 71.97% (29,418) | 97.80% (35,619 of 36,421) | 18.9 s | 681 MB |
| ty | values+construction | 73.36% (29,988) | 97.83% (36,123 of 36,925) | 26.0 s | 784 MB |
| ty | fixtures+construction | 79.80% (32,619) | 97.96% (38,730 of 39,536) | 23.9 s | 716 MB |
| ty | fixtures+values | 82.64% (33,782) | 96.99% (40,999 of 42,270) | 34.0 s | 877 MB |
| ty | all | 82.48% (33,714) | 98.01% (39,770 of 40,576) | 34.8 s | 877 MB |

A module's gain alone is against no module; its gain on top of the others is every module against every module but it. A module is flagged when either gain is under 0.1 points of recall, or either change of must precision is below zero. Index time is summed over the 11 repos; peak memory is the largest of any repo, and both moved with the machine's load. <!-- doc-review-ignore: count_mismatch -->

| Tool | Module | Recall gain alone | Must precision change alone | Recall gain on top of the others | Must precision change on top of the others | Index time, alone / on top | Peak memory, alone / on top | Misses it removes, by cause | Flag |
|---|---|---|---|---|---|---|---|---|---|
| Pyrefly | fixtures | +7.84 (+3,204) | +0.25 | +9.12 (+3,729) | +0.18 | +12.3 s / +13.2 s | +138 / +30 MB | untyped test or fixture parameter 2,174; decorator's wrapper 466 (909 on top); unknown type 461; after `assert obj.flag` 58; held callable 28; `@contextmanager` value 10; class bound again 7 | none |
| Pyrefly | values | +1.48 (+603) | +0.05 | +2.76 (+1,128) | +0.05 | +3.1 s / +3.1 s | +115 / -19 MB | decorator's wrapper 513 (1,036 on top); held callable 69; plain name 20 | none |
| Pyrefly | construction | +0.62 (+253) | +1.19 | +0.62 (+253) | +1.07 | +0.0 s / +2.1 s | +66 / -17 MB | construction 319, and 66 calls lost in marshmallow (Step 5) | none |
| ty | fixtures | +7.83 (+3,201) | +0.24 | +9.12 (+3,726) | +0.19 | +5.6 s / +8.7 s | +84 / +93 MB | untyped test or fixture parameter 2,186; decorator's wrapper 466 (909 on top); unknown type 462; after `assert obj.flag` 58; held callable 28 | none |
| ty | values | +1.39 (+570) | +0.04 | +2.68 (+1,095) | +0.05 | +7.2 s / +10.9 s | +156 / +161 MB | decorator's wrapper 505 (1,028 on top); held callable 59; method on `self`'s attribute 6 | none |
| ty | construction | -0.17 (-68) | +1.12 | -0.17 (-68) | +1.02 | +1.0 s / +0.8 s | +43 / +0 MB | none: ty names the `__init__` itself | **gain under 0.1** |

Flagged: **construction on ty.** It removes no miss, since ty already names the `__init__` a construction runs. It serves must precision only: alone it removes 465 contradicted must edges, as on Pyrefly, and it costs 68 runtime calls. On Pyrefly it serves both: Pyrefly names `object.__init__` for starlette's 319 constructions. Fixtures and values serve both tools nearly equally; neither is a gap of one tool.

#### The gaps no module covers

These are the misses with every module on, 7,076 for Pyrefly and 7,163 for ty, ranked by size. Provable means a must edge there can be proved from the repo's code and the tool's answers, as the sampled calls showed; partly means some of the cause's calls can be.

Pyrefly + the modules:

| Rank | Gap | Misses | Provable | Module idea |
|---|---|---|---|---|
| 1 | A callable held in a parameter, a variable, an attribute or a dict | 3,795 | Partly: about 1 in 10 | Call an instance whose class is known at the call, bound once from a construction or a def that returns one class: its class's `__call__`. |
| 2 | A method on a variable or a call's result whose type is unknown | 679 | Partly | The return class of an unannotated def, async ones included, when every return constructs one class of the repo or returns one typed name: `await db.execute(...)`. |
| 3 | An override in a subclass: the must edge goes to the base's method | 592 | No: the subclass is chosen at runtime | May edges to the overrides, a guess, not a must edge. |
| 4 | A method on any other untyped parameter | 483 | No: the value comes from callers | None from the call's own code; typing a parameter from every call site is a guess. |
| 5 | A method on an untyped parameter of a test or a fixture | 465 | Partly | Type a plugin hook's parameter from the hook's callers in the tests' plugins, and a `lambda` parameter given in a `parametrize` list. |
| 6 | A decorator's wrapper, or another def a call returns | 359 | Partly | Follow a decorator on a receiver the fixture module types; a decorator looped over a list proves nothing. |
| 7 | A method on an attribute of `self` | 339 | Partly | An attribute assigned once in `__init__` from a construction or a typed parameter. |
| 8 | A value `parametrize` gives | 156 | Yes, where every value is of one class | Type a `parametrize` argument by the one class all its values construct. |
| 9 | A construction, or the `__init__` it runs | 94 | Partly | Not read further. |
| 10 | A class whose name its module binds again: `Attribute = _add_hash(...)` | 53 | Yes | Follow a module-level rebinding of a class through a def that returns its parameter, as the fixture module's second run does for calls. Pyrefly's own gap. |
| 11 | A name imported under an alias | 32 | Yes | Follow `from m import a as b` and `import m as n` to the def they name. Pyrefly's own gap. |
| 12 | A plain name | 13 | Not read | None. |
| 13 | The smaller causes: code after `assert obj.flag` (8) and `getattr` with a computed name (8) | 16 | Not read | None. |

ty + the modules:

| Rank | Gap | Misses | Provable | Module idea |
|---|---|---|---|---|
| 1 | A callable held in a parameter, a variable, an attribute or a dict | 3,874 | Partly: about 2 in 10 | As for Pyrefly; and for ty, read the class of an instance from the `.py` file when ty's answer comes from a `.pyi` stub (attrs' validators, 60 calls). |
| 2 | A method on a variable or a call's result whose type is unknown | 788 | Partly | As for Pyrefly. ty infers fewer returns than Pyrefly: 100 more misses, 28 in requests, 30 in attrs. |
| 3 | An override in a subclass | 551 | No | May edges, a guess. |
| 4 | A method on any other untyped parameter | 485 | No | None. |
| 5 | A method on an untyped parameter of a test or a fixture | 454 | Partly | As for Pyrefly. |
| 6 | A decorator's wrapper, or another def a call returns | 355 | Partly | As for Pyrefly. |
| 7 | A method on an attribute of `self` | 347 | Partly | As for Pyrefly. |
| 8 | A value `parametrize` gives | 156 | Yes, where every value is of one class | As for Pyrefly. |
| 9 | A construction, or the `__init__` it runs | 96 | Partly | Not read further. |
| 10 | Code after `assert obj.flag`, which ty types `Never` | 21 | Yes | Where ty types a name `Never` after `assert obj.flag`, ask the type at the name's binding instead. ty's own gap; Pyrefly finds 13 of them. |
| 11 | A value an unannotated `@contextmanager` yields | 10 | Yes | Type `with f() as x` by the class of what the generator `f` yields. ty's own gap. |
| 12 | A plain name | 10 | Not read | None. |
| 13 | A submodule reached as an attribute, with no import of its own | 5 | Yes | Resolve `pkg.sub.X` by the repo's module path where ty answers nothing. ty's own gap. |
| 14 | The smaller causes: `getattr` with a computed name (8) and a name imported under an alias (3) | 11 | Not read | None. |

**What was not verified.** The causes come from the call's line alone, not from the tool's answers, so a call can count under a cause that is not why the tool missed it. Code after `assert obj.flag` counts every call after such an assert, also on Pyrefly, which never types `Never` there. Provability was read on 10 sampled calls of the three largest causes per tool; for the smaller gaps it is judged from Step 6's sample and the cause's own form.

### Step 8: each tool's own modules

- **Measures:** a module for each gap of Step 7 that only one tool shows, on only for that tool: Pyrefly's class bound again and import alias, ty's code after `assert obj.flag`, value of an unannotated `@contextmanager` and submodule reached as an attribute (issue "ty + our Python modules against Pyrefly + our Python modules", decision of 2026-12-17, step 3).
- **Ends when:** each module is scored alone on top of its tool's three modules, and a module that closes less than half its gap or lowers must precision is dropped and recorded here.

**The modules.** Each is named in `CODE_GRAPH_PYTHON_MODULES` and is on by default for its tool alone; `rust/tools/src/python_own.rs` holds the three that ask the tool again. Such a module writes an overlay of the repo's files that keeps every position the tool is asked at, and asks the tool again, on the overlay, calls still unresolved: `asserts` asks those after each assert it rewrites, to the end of its def, `submodules` those of each file it appends to, and `rebound` every one outside the text it replaced, in every file, since a class bound again is constructed anywhere. A call takes the second answer only when it resolves. A unit test of each module shows the Python behaviour it follows.

- `rebound`, Pyrefly's. `Attribute = _add_hash(_add_repr(Attribute))` at the top of attrs' `_make.py`, below `class Attribute`: each def called returns, on every path, the parameter it is given the class in, so Python binds the name to the class again. Pyrefly types the name by `_add_hash`'s return, `type`, as its parameter is annotated so, and leaves every construction of `Attribute` unresolved. The overlay writes `Attribute = Attribute` in place of the call, padded with spaces. It applies only where the class is written above, the name is bound by nothing else, and each def is undecorated, not async, not a generator, ends in the `return` and never binds its parameter again. Pyrefly runs a second time, on attrs alone among the 11 repos.
- `aliases`, Pyrefly's. Why Pyrefly leaves them unresolved: it does not. The graph's parser names a call of `from ._types import is_prepared as _is_prepared` by the imported name, `is_prepared`, and the code that places a call in Pyrefly's report measured the call's name by that length, so it ended inside `_is_prepared` and found no argument list there: no call site matched, and the call was left with no answer. ty is asked by the call's position, so it was never affected. With the module on, the name ends where its identifier ends in the file (`Text::name_end` in `rust/tools/src/pyrefly.rs`).
- `asserts`, ty's. ty narrows `obj.flag` by `assert obj.flag`; for starlette's `Session.modified: bool = False`, `assert not session.modified` narrows it to `Literal[False]`, so a later `assert session.modified` makes the rest of the test unreachable to ty, though Python runs it. The overlay writes such an assert, of an attribute or its negation, as the expression statement `0 or   session.modified`, which narrows nothing and binds nothing, so no other type changes; ty, a language server, answers the overlay without a second run. The calls after each such assert, to the end of its def, are asked again.
- `contextmanager`, ty's. `with make_ds_on_disk() as ds: yield ds` in datasette's fixtures: `make_ds_on_disk` is an unannotated `@contextlib.contextmanager` generator that yields `Datasette(...)`, and `contextmanager`'s `__enter__` returns what the generator yields. ty answers `Unknown` there. The fixture module types such a name by the one class the generator yields, as it types a fixture's own yield; an `async with`, an annotated generator, or two classes yielded give no type.
- `submodules`, ty's. `requests.cookies.RequestsCookieJar()` in a file that imports `requests` and never `requests.cookies`: Python finds the submodule as an attribute of the package once any module imported it, and the call ran, so it had. ty types the attribute only when the file imports the submodule itself. The overlay appends `import requests.cookies` at the end of the file, where no position moves, for a submodule that is a file of the repo and that its package's `__init__.py` binds by no other statement; the file's unresolved calls are asked again.

**Results.** Each module alone on top of its tool's three modules, against the three: Pyrefly 82.69% recall (33,801 of 40,877) and 98.05% must precision (39,920 of 40,714 right, 794 contradicted); ty 82.48% (33,714) and 98.01% (39,770 of 40,576, 806 contradicted). The gap is Step 7's count; the calls closed are the misses of that cause the module removes. Must precision changes are in percentage points, rounded to 0.0001.

| Module | Tool | Gap | Calls of the gap closed | Recall gained | Must precision change | Kept |
|---|---|---|---|---|---|---|
| rebound | Pyrefly | 53 | 53 (100%) | +0.14 (+57) | +0.0029 (794 contradicted, as before) | yes |
| aliases | Pyrefly | 32 | 30 (94%) | +0.08 (+33) | -0.0007 (795 contradicted, one more) | yes, see below |
| asserts | ty | 21 | 10 (48%); 10 of the 10 that ty types `Never` | +0.02 (+10) | +0.0005 (806, as before) | yes, see below |
| contextmanager | ty | 10 | 10 (100%) | +0.04 (+16) | +0.0008 (806, as before) | yes |
| submodules | ty | 5 | 5 (100%) | +0.08 (+34) | +0.0018 (806, as before) | yes |

With all its modules on, Pyrefly scores 82.91% recall (33,891) and 98.05% must precision (40,017 of 40,812), ty 82.62% (33,774) and 98.02% (39,833 of 40,639). With its own modules off, each tool scores as in Step 7, to the call: a module of one tool leaves the other's score where it was. Beyond its gap, `rebound` removes 4 more misses, `aliases` 3 through a decorator's wrapper, `contextmanager` 6 on untyped fixture parameters, and `submodules` 29, mostly methods on the values the submodule's classes construct.

**Two modules kept against the rule, for the planner to confirm.**

- `aliases` lowers must precision by 0.0007 points, from one edge: `load_cell_table(unicode_version)` in rich's `get_character_cell_size`, a call of `from rich._unicode_data import load as load_cell_table`. `load` is decorated `@functools.cache`; once the cache holds the version, the call returns from the cache's C wrapper and `load` never starts, so the runtime key holds no call to it on that line and the edge counts as contradicted. Python does call `load` there on a miss, and a call of `load` by its own name gets the same edge with the module off.
- `asserts` closes 10 of the 21 calls Step 7 counts. As Step 7 notes, its classifier counts every call after an assert of an attribute, not the calls ty types `Never`. The other 11 have other causes: datasette's `db` and `client` (5 calls) are `Unknown` to ty, as `reveal_type` shows, the value `ds_write.get_database("data")` returns (2) has no type ty infers, sanic's `app` and `request` (2) are untyped parameters, and starlette's two are a construction called at once and a stdlib file's method. Of the calls ty types `Never` after such an assert, the module closes all 10.

**What was not verified.** The `asserts` overlay was checked to change no other type on the unit test's code and the 10 calls it closes; a full comparison of ty's types with and without it was not run. The `contextmanager` module types only a name a fixture yields or a name bound by `with` inside a fixture; a `with f() as x` in a test or other code is left as the tool answers it.

**How it was measured.** As Step 7, with `CODE_GRAPH_PYTHON_MODULES` naming the three modules and one more; the misses each module removes come from `bun tests/benchmark/python_gaps.ts classify <repos> removed`. The raw score files and misses are in the research folder's `cgbench/ty-modules/own/`, outside the repo, with the script that made them. <!-- doc-review-ignore: missing_path --> Scored on 2026-12-17, on Pyrefly 1.5.3 and ty 1.5.0, one setup after the other.

### Step 9: shared gaps

- **Measures:** the three gaps of Step 7 that both tools show (test and fixture parameters, `parametrize` values, decorator wrappers), split into sub-forms, and each sub-form a module can prove closed in `pytest_fixtures.rs` or `python_values.rs` (issue "ty + our Python modules against Pyrefly + our Python modules", decision of 2026-12-17, steps 3 and 4).
- **Ends when:** every sub-form is counted and marked provable or not, each provable one a module can reach is closed with a unit test of the Python behaviour it follows, and each change is scored on both tools with every module on.

**The sub-forms.** Counts are calls missed with every module on, before the changes of this step: Pyrefly / ty. A count is the calls whose cause was read in the code, grouped by the classifier's `sample`; where a group was not read call by call, the row says so. "Provable" means Python's semantics give one callee or none, from the code alone.

Test and fixture parameters (465 / 448):

| Sub-form | Calls | Provable | Done |
|---|---|---|---|
| A namedtuple fixture whose field holds a nested def: sanic's `client.send` and `client.recv` in its `tests/test_http.py` | 36 / 36 | yes | closed, change 2 | <!-- doc-review-ignore: missing_path -->
| A method on an attribute or a call result of a typed fixture, as `ds_client.ds.unsign`, where `.ds` is an untyped `__init__` parameter | 183 / 183 | no: the attribute of self, out of scope | no code |
| datasette's `db = ds_on_disk.get_database("fixtures")`: `get_database` returns `self.databases[name]` | 63 / 56 | no: return-type inference, out of scope | no code |
| A parameter of a pluggy hook implementation (datasette's `datasette`, `request`) | 35 / 35 | no fixture: pluggy fills it | no code |
| A parameter a framework decorator fills: click's `ctx` under `@click.pass_context`, a sanic handler's `request` | 32 / 32 | no fixture | no code |
| A name a `parametrize` writes, as click's `obj` and `type` from a tuple of argnames | 17 / 17 | no: several classes | no code |
| datasette's `datasette` fixture in tests outside a hook | 13 / 13 | no: return-type inference | no code |
| marshmallow's `schema` and `string_schema` fixtures: `self.MySchema()`, or a class written in the fixture's body | 17 / 12 | one class, but the overlay annotates the test's parameter, where a class local to the fixture has no name | no code |
| A lambda's parameter | 9 / 9 | no: other untyped parameters, out of scope | no code |
| Other parameters of non-test defs and small fixtures (flask's `app`, datasette's client fixtures), not read call by call | 60 / 55 | not read | no code |

`parametrize` values (156 / 156):

| Sub-form | Calls | Provable | Done |
|---|---|---|---|
| A class object given among several: marshmallow's `FieldClass` over `ALL_FIELDS` (95: 5 lines, 19 classes), attrs' `cls` (4), datasette's `facet_class` (3) and `klass` (1), httpx's `client_class` (2), sanic's `exception` (1), click's `type` (1) | 107 / 107 | no: several answers | no code |
| A def or lambda given among several: click's `echo_via_pager` inputs (10), `make_param` (6), `page` (2), `duplicate` (2), `alter` (1), datasette's lambdas (6), attrs' `v` (9), starlette's `wrap` (3) and `lifecycle` (1) | 40 / 40 | no: several answers | no code |
| Every value a construction of one class: marshmallow's `field` = `fields.Integer(...)` three times, and the float and function forms | 6 / 6 | yes | not built: the fixture module skips a `parametrize` name and has no way to type one; left for the planner |
| requests' `httpbin(...)`, a called fixture | 3 / 3 | yes | closed, change 1 |

Neither of issue "the fixture module hangs on a mark list that keeps reassigning itself, and misses some parametrize forms"'s `parametrize` bugs is among these sub-forms.

Decorator wrappers (356 / 355):

| Sub-form | Calls | Provable | Done |
|---|---|---|---|
| requests' `httpbin(...)`: a called fixture returns `prepare_url`'s call, which returns the nested `inner` (the classifier counts 108 under decorator, 50 under held callable, 3 under `parametrize`) | 108 / 108 | yes | closed, change 1 |
| click's `@click.group()` and `@group()`: `group` returns `command(...)`, whose `decorator` the `@` applies; the return under `if callable(name):` is never taken when `name` is a literal | 45 / 45 | yes | closed, change 3 |
| sanic's route shorthands (`@app.websocket`, `@bp.get`, `bp.post` and the like): each returns `self.route(...)`, which `Blueprint` binds again to `lazy(BaseSanic.route)` | 124 / 124 | no: overrides, out of scope | no code |
| A parameter or local holds the wrapper (marshmallow's `validator`, sanic's `handler`, attrs' `decorator`) | 43 / 48 | no: held callables, out of scope | no code |
| A decorator on an untyped receiver (flask's `app.cli.command`, sanic's `app.signal`) | 26 / 24 | no: untyped parameters, out of scope | no code |
| Calls the classifier puts here that are no wrapper (a `return f(...)` of a def the graph already has, an external class), not read further | 10 / 6 | not read | no code |

**The changes.** Each has a unit test in its module.

- **Change 1, a called fixture that returns a call** (`pytest_fixtures.rs`, `def_returned` and `def_given`). requests' `httpbin` fixture returns `prepare_url`, a def returning the nested `inner`; a test's `httpbin("get")` runs `inner`. The module already followed a fixture that returns a nested def; it now also follows a fixture, or a def it calls, that returns `f(...)` where `f` is a def of the repo, if every such def gives the same answer. A def called this way gives no answer when it is async, decorated, a generator, or may run off its end, since Python then returns a coroutine, a wrapper's value, a generator or `None`. Tests: `a_called_fixture_that_returns_a_call_resolves_to_the_def_the_call_returns`, `a_called_def_that_may_give_no_def_proves_nothing`.
- **Change 2, a namedtuple fixture's field** (`pytest_fixtures.rs`, `field_def`). sanic's `client` fixture returns `Client(send, recv)`, where `Client = namedtuple("Client", ("send", "recv"))`; `client.send(...)` runs the nested `send`. Every value of the fixture must construct a name bound once to `collections.namedtuple(...)` with its fields written as literal strings, and the argument at the field's place, or given by keyword, must be a lambda or a nested undecorated def bound once; a splat gives nothing. Test: `a_field_of_a_namedtuple_fixture_resolves_to_the_def_given_at_its_place`.
- **Change 3, a return under `callable()` of a literal** (`python_values.rs`, `not_taken`). `callable(None)` and `callable("name")` are `False`, so a return inside `if callable(name):` is never reached when the call gives `name` a literal, by place, by name or by its literal default with no splat; and a local bound only to `None` outside such a branch keeps `if func is not None:` from being taken. The values module then reads only the returns Python can reach. A name given a def, a name that may hold anything, a splat, or a module that binds `callable` itself leaves every return read. Tests: `a_return_under_callable_of_a_literal_is_never_reached`, `a_return_under_callable_of_what_may_be_a_def_is_still_read`.

**Scores.** Must precision changes are in percentage points, rounded to 0.0001. Changes 1 and 2 were scored together; their calls are told apart by repo, since the first closes calls on requests alone and the second on sanic alone, and the contradicted count did not change, so neither adds an edge the runtime contradicts.

| Change | Tool | Calls closed | Recall gained | Must precision change |
|---|---|---|---|---|
| 1, called fixture returns a call | Pyrefly | 161 (requests) | +0.39 | with change 2: +0.0094 (795 contradicted, as before) |
| 2, namedtuple fixture field | Pyrefly | 36 (sanic) | +0.09 | with change 1, as above |
| 3, `callable()` of a literal | Pyrefly | 45 (click) | +0.11 | +0.0021 (795, as before) |
| 1, called fixture returns a call | ty | 161 (requests) | +0.39 | with change 2: +0.0096 (806 contradicted, as before) |
| 2, namedtuple fixture field | ty | 36 (sanic) | +0.09 | with change 1, as above |
| 3, `callable()` of a literal | ty | 45 (click) | +0.11 | +0.0022 (806, as before) |

No change was dropped: none adds a contradicted edge. Change 1 closes 161 calls, more than the 111 counted above under decorator and `parametrize`: the classifier puts the other 50 under held callables.

**Both tools with every module on.**

| Tool | Recall | Must precision | Index time | Peak memory |
|---|---|---|---|---|
| Pyrefly, before this step | 82.91% (33,891 of 40,877) | 98.05% (40,017 of 40,812) | 38.3 s | 518 MB |
| Pyrefly, after | 83.50% (34,133) | 98.06% (40,259 of 41,054) | 38.6 s | 511 MB |
| ty, before this step | 82.62% (33,774) | 98.02% (39,833 of 40,639) | 38.1 s | 897 MB |
| ty, after | 83.22% (34,016) | 98.03% (40,075 of 40,881) | 38.1 s | 875 MB |

**What was not verified.** The per-change split of must precision for changes 1 and 2 is by repo, not by a separate run of each. The rows marked "not read" were grouped by the classifier's sample, not read call by call. `parametrize`'s several-class and several-def rows were read for marshmallow, httpx, datasette, sanic and click; attrs' and starlette's were counted from the sample's text. Index time and peak memory are one run each, on a machine running other work.

**How it was measured.** As Step 8, with every module on; the misses each change removes come from `bun tests/benchmark/python_gaps.ts classify <repos> removed`. The raw score files and misses are in the research folder's `cgbench/ty-modules/shared/` (`*-all-base`, `*-all-calledfields`, `*-all-guards`), outside the repo, with the script that made them. <!-- doc-review-ignore: missing_path --> Scored on 2026-12-17, on Pyrefly 1.5.3 and ty 1.5.0, one setup after the other. After the review's fix that gives positional arguments only to the parameters before `*args`, a bare `*` or `**kwargs` (`positional_parameters` in `python_values.rs`), both tools were scored again with every module on, in `shared/fix-args/`, on 2026-12-18: every repo's counts are those of `*-all-guards`, so the table stands.

### Step 10: inferred return types and attributes

- **Measures:** the two gaps of Step 7 left to both tools, a method on a value of unknown type and a method on an attribute of `self`, split into sub-forms, and two modules for the provable ones, on both tools (issue "ty + our Python modules against Pyrefly + our Python modules", the Human, 2026-12-18: "Build both").
- **Ends when:** each sub-form is counted and marked provable or not, and each module is scored on both tools alone on top of every module of Step 9, and kept only if it adds no edge wrong in Python's semantics (decision of 2026-12-17).

**The sub-forms.** Calls missed with every module of Step 9 on: Pyrefly / ty. The receiver of each missed call was read with Python's own parser and sorted by how its name is bound, and a def it calls by what each `return` gives; the script is the research folder's `cgbench/ty-modules/infer/subforms/subforms.py`. <!-- doc-review-ignore: missing_path --> A def is found by its name alone, so a row is a reading of the code, not a proof. "Provable" means Python's semantics give one class from the code alone.

A method on a value of unknown type (677 / 760):

| Sub-form | Calls | Provable |
|---|---|---|
| A name bound by a loop, an unpacking or a `with` | 160 / 160 | no: an element or a context's value |
| A call of a def returning a subscript: datasette's `db = ds.get_database(...)` returns `self.databases[name]` | 149 / 149 | no: a dict's value |
| The value of an awaited async def | 124 / 130 | no: the spec refuses async defs |
| A name bound more than once | 65 / 74 | no |
| An attribute, a subscript, an alias, a `yield` or another value | 91 / 95 | no |
| A name bound once to a construction the tool leaves untyped | 8 / 47 | yes |
| A call of a def returning an attribute of `self`: datasette's `get_internal_database` returns `self._internal_database`, which each write binds to `Database(...)` | 21 / 39 | yes, when the attribute is |
| A call of a def returning another call or a local | 15 / 15 | when each path is; not read call by call |
| A name from an outer scope | 24 / 30 | no: a closure's free variable |
| A call of a def outside the repo | 20 / 21 | no |

A method on an attribute of `self` (339 / 347):

| Sub-form | Calls | Provable |
|---|---|---|
| `self.x` assigned in a base class from an untyped parameter: datasette's `BaseView.__init__(self, datasette)` writes `self.ds = datasette`, and `ds = None` is a class attribute | 146 / 148 | no: the parameter's value is not proven |
| `self.x` bound to an untyped `__init__` parameter | 85 / 85 | no: same |
| A chain through such an attribute, as `self.ds.urls.path(...)`, or another value | 61 / 64 | no |
| A method on an untyped parameter, a loop's or an unpacking's name, or a twice-bound name | 32 / 31 | no: other gaps |
| `self.x` bound to a parameter annotated with a protocol or a library type, as click's `_stream: t.IO` | 9 / 11 | no: no class of the repo |
| A parameter annotated with a library type, a def outside the repo, an async def | 6 / 6 | no |
| `self.x` bound to a construction | 0 / 2 | yes |

A parameter's "proven value" would need every construction of the class, `cls(...)` in a classmethod included (datasette builds its views by `cls(datasette)` in `as_view`); no module proves that, so the two large rows stay open.

**The modules.** Both are named in `CODE_GRAPH_PYTHON_MODULES`, `returns` and `attributes`, and are on by default for both tools. They live in `rust/tools/src/python_infer.rs`, which the values module asks where the tool gives the receiver of `x.m(...)` no type or `Unknown`: the module infers the class of `x`, and the values module follows `m` on it as it follows a method on a typed receiver. A class is proven or nothing is.

- **The core, shared.** `C(...)` is an instance of C itself when no class of C's order defines `__new__` or names a metaclass; a name a def binds once, by `name = value`, holds that value's class; `self` is its method's class or one below it. Where the tool gives a class's name no type, as Pyrefly's report gives most expressions none, the class is read from the code: a class written at the top of its module, or imported from one, and bound by no def around the name. A method is followed on a class that may be one below only when no class of the repo below binds the method again.
- `returns`. A call's value is an instance of C when every `return` of the def the values module proves it runs gives C: a construction, `self`, or another value the module proves, as a call of a def whose return is proven, followed to the values module's depth. A def that may fall off its end, a bare `return` or `return None`, a generator, an async def, and a def under a decorator the values module does not follow give no class. Tests: `a_call_is_typed_by_the_one_class_every_return_of_its_def_constructs`, `a_method_returning_self_gives_the_class_of_its_receiver`, `a_def_that_may_return_anything_else_gives_no_class`, `a_construction_whose_class_defines_new_or_a_metaclass_with_its_own_call_gives_no_class` (the metaclass rule as Step 12 narrowed it).
- `attributes`. `obj.x` is an instance of C when every write of `x` in the repo is `self.x = value` in a method of the class, of a class of its order, or of a class below it, and each value is a construction of C or a parameter annotated C. Any other write gives no class: an augmented or tuple target, a `for` target, a write to `other.x`, `setattr`, `X.__setattr__(obj, ...)` or `obj.__setattr__(...)` with the name as a string literal on any object, or with a computed name on the instance, `obj.__dict__["x"] = ...` or `vars(obj)["x"] = ...` on any object, any use of the instance's `__dict__` or `vars(self)` in the family's methods, and a class attribute, property, descriptor or method named `x`, a `__slots__`, `__setattr__`, `__getattr__` or `__getattribute__` in the family. A name annotated in the body of a class of the family, as `x: C` with or without a value, gives no class, since `@dataclass`, attrs or `NamedTuple` may write in an `__init__` whatever the caller passes. Some writes may bind any attribute of any object, so while the repo has one the module gives no attribute a class: a `setattr` or `__setattr__` call whose name is not a string literal on an object that is not a method's first parameter, as a helper `def apply(o, k, v): setattr(o, k, v)`, `obj.__dict__.update(...)`, `vars(obj).update(...)` or a computed key of either on such an object, and an assignment to any `obj.__class__`. A class's name read from the code gives no class when a `from m import *` at the top of its module comes after the statement that binds it. Tests: `an_attribute_every_write_binds_to_one_class_is_typed_by_it`, `any_other_write_of_the_attribute_gives_no_class`, `a_field_annotated_in_a_class_body_gives_no_class`, `setattr_dunder_and_dict_writes_of_the_name_give_no_class`, `a_write_that_may_bind_any_attribute_anywhere_gives_no_class`, `a_star_import_after_a_class_refuses_its_name`, `a_class_name_the_tool_does_not_type_is_read_from_the_code`.

**The `self` default.** Review 01MA4414XGSCBHSN9PBCRNFJA6 found that the values module counted the first parameter, which a call through an instance fills, as a keyword-only parameter left to its literal default, so `def pick(self=None)` made `callable(self)` read as `False`. Only a parameter `positional_parameters` does not list, before the first is dropped, now counts as keyword-only. Test: `the_first_parameter_a_lookup_fills_is_never_left_to_its_default`. Both tools score as in Step 9 with it, to the call.

**Results.** Each module alone on top of every module of Step 9, against those: Pyrefly 83.50% recall (34,133 of 40,877) and 98.06% must precision (40,259 of 41,054, 795 contradicted); ty 83.22% (34,016) and 98.03% (40,075 of 40,881, 806 contradicted). Must precision changes are in percentage points, rounded to 0.0001.

| Module | Tool | Calls closed | Recall gained | Must precision change | Kept |
|---|---|---|---|---|---|
| returns | Pyrefly | 0 | 0 | 0 (795 contradicted, as before) | yes |
| attributes | Pyrefly | 0 | 0 | 0 (795, as before) | yes |
| returns | ty | 31 | +0.08 (+31) | +0.0015 (806, as before) | yes |
| attributes | ty | 27 | +0.07 (+27) | +0.0013 (806, as before) | yes |

The calls closed, by sub-form, all on ty: 26 names bound once to a construction ty leaves `Unknown` (rich's `console.print` in `test_table.py`, starlette's `UploadFile` in `test_datastructures.py`, click's `with_resource`), 2 calls of `get_internal_database` returning `self._internal_database`, and 3 the sorting script puts under a twice-bound name or a def outside the repo. <!-- doc-review-ignore: missing_path --> The construction rows are closed by either module, since both run the shared core; `attributes` alone closes 27 of the 31, so together they close 31. No module adds a contradicted edge, so none is dropped.

Why Pyrefly gains nothing: Pyrefly infers the return types of unannotated defs, so of the 31 calls the modules close on ty, Pyrefly already finds 30; the one left is requests' `r.json()` in `test_response_json_when_content_is_None`, which was not read. <!-- doc-review-ignore: missing_path --> The calls Pyrefly still misses in these gaps are the rows marked "no".

**Both tools with every module on.**

| Tool | Recall | Must precision | Index time | Peak memory |
|---|---|---|---|---|
| Pyrefly, Step 9's modules | 83.50% (34,133 of 40,877) | 98.06% (40,259 of 41,054) | 49.2 s | 533 MB |
| Pyrefly, with `returns` and `attributes` | 83.50% (34,133) | 98.06% (40,259 of 41,054) | 72.7 s | 538 MB |
| ty, Step 9's modules | 83.22% (34,016) | 98.03% (40,075 of 40,881) | 55.0 s | 765 MB |
| ty, with `returns` and `attributes` | 83.29% (34,047) | 98.03% (40,106 of 40,912) | 63.5 s | 912 MB |

These two rows were scored again after review 01MA59NSAG1MB9A9D8SY50FHQ9 found that `attributes` gave a class to a field annotated in a dataclass's body and missed writes by `object.__setattr__`, `vars(obj)` and a `setattr` helper; the module now refuses each, as the `attributes` item above says. Recall, must precision and the contradicted edges (795 on Pyrefly, 806 on ty) are as before the fix, repo by repo, so ty keeps all 31 calls the modules close: none of the 11 repos has a write that refuses every attribute, and none of the 31 runs through a form the fix refuses. The first scoring took 53.2 s and 547 MB on Pyrefly and 56.2 s and 730 MB on ty.

**What was not verified.** The sub-forms find a def by its name, so a call of a name several defs share is counted under the forms of all of them; no row was read call by call. Why ty leaves 21 of the 47 constructions bound to a name `Unknown` that the modules do not close was not read. A write the module refuses only through a name or a call written in the code is missed when it goes through an alias, as `f = setattr` or `d = obj.__dict__` followed by `f(...)` or `d[k] = ...`. Index time and peak memory are one run each, on a machine running other work: a first ty run of `returns` did not end in 9 hours, with the load average at 125 when it was stopped; once the attribute writes were indexed once per run and the load fell, datasette scored in 32 s.

**How it was measured.** As Step 9, with `CODE_GRAPH_PYTHON_MODULES` naming Step 9's modules of each tool and one more; the misses each module removes come from `bun tests/benchmark/python_gaps.ts classify <repos> removed`. The raw score files and misses are in the research folder's `cgbench/ty-modules/infer/`, outside the repo, with the script that made them (`run.sh`) and the sub-forms (`subforms/`). <!-- doc-review-ignore: missing_path --> Scored on 2026-12-18 from 10:26 to 10:35, and again after the review's fix from 11:31 to 11:34 (raw files in `infer/fix/`, load average 5.6 to 6.9), on Pyrefly 1.5.3 and ty 1.5.0, one setup after the other; the load average (1 minute) was 5.4 to 10.6.

### Step 11: the fixture module's leftovers

- **Measures:** the four findings of issue "the fixture module hangs on a mark list that keeps reassigning itself, and misses some parametrize forms", and the one-class `parametrize` form, on both tools with every module on (the Human, 2026-12-18: "You handle all of them").
- **Ends when:** each finding has a unit test that failed before its fix, and both tools are scored with contradicted edges no higher than Step 10's.

**The fixes,** all in `rust/tools/src/pytest_fixtures.rs`:

- **Each mark name is followed once.** A test's marks follow the names they are read through with a set of the names already followed, and a module's own marks are read once per file. `pytestmark = []` and then 200 lines of `pytestmark = pytestmark + [pytest.mark.slow]` now read in well under a second; 16 lines did not end before. Test: `a_pytestmark_that_reassigns_itself_is_read_in_linear_time`.
- **A mark the module cannot read exactly gives any name.** A mark read through a name the repo binds, but not to a variable of marks, may give any name, so the fixture's value is unknown: a module's attribute (`@marks.with_app`), a def that may return a mark (`@with_app(Other())`), `parametrize` held under another name (`param = pytest.mark.parametrize`), a subscript, or a call or attribute of no dotted name. A list of marks also takes what `append`, `extend`, `insert`, `x[i] = ...` and `x += ...` give it anywhere in the file. A name of an installed module, `pytest`'s too, and a builtin such as `staticmethod` still give none. Test: `a_mark_the_module_cannot_read_exactly_leaves_the_parameter_untyped`.
- **`unittest.TestCase` classes are collected whatever their name,** as pytest collects them: a class of the test file whose order over the repo's classes has a base from an installed module named `...TestCase`. Test: `a_unittest_case_not_named_test_is_collected`.
- **A deep `+` no longer overflows.** The walk that overflowed was the one reading a mark's expression, called on the right side of every module-level assignment; it now uses a stack. Tests: `a_plus_expression_of_twenty_thousand_terms_does_not_overflow` here and in `python_values.rs`, which passed before the fix.
- **One class in a `parametrize` list.** With one name and a list or tuple whose every value is a construction written with the same callee, a class of the repo, the parameter's value is that class, exact, as a fixture returning `App()` is; a fixture over the parameter, `client(app)`, takes it too, since pytest gives it the same value. Values of two callees, any other value, a splat, an `ids=` callable, `indirect=`, several names, a `pytest_generate_tests` hook, or two marks of the name giving different classes keep the value unknown. Test: `a_parametrize_of_one_repo_class_gives_that_class`.

**Results.** Both tools with every module on, against Step 10's last rows:

| Tool | Recall | Must precision | Contradicted |
|---|---|---|---|
| Pyrefly, Step 10 | 83.50% (34,133 of 40,877) | 98.06% (40,259 of 41,054) | 795 |
| Pyrefly, Step 11 | 83.50% (34,134) | 98.06% (40,260 of 41,055) | 795 |
| ty, Step 10 | 83.29% (34,047) | 98.03% (40,106 of 40,912) | 806 |
| ty, Step 11 | 83.29% (34,048) | 98.03% (40,107 of 40,913) | 806 |

Each tool closes one call, the same one: click's `type.convert(...)` in `test_file_surrogates`, a parameter its `parametrize` fills with `click.File(...)` constructions. No other miss changes on either tool, and contradicted edges are as before, repo by repo.

**What was not verified.** These scores do not include Step 12's changes, made at the same time on another task, and the two together were not scored. The task counts about 6 calls in the benchmarks in the one-class form; why the other 5 stay missed was not read. Index time and peak memory were not compared: the load average was 18 to 50 during the runs.

**How it was measured.** As Step 10, with `infer/fix/run.sh` writing to the research folder's `cgbench/ty-modules/leftovers/` (its `run.sh` is that script with the output and worktree changed), on 2026-12-18 from 12:26 to 12:30, Pyrefly first and ty after it. <!-- doc-review-ignore: missing_path -->
### Step 12: the metaclass rule, the alias miss and the tool choice after an install

- **Measures:** three leftovers of the Python work, delegated by the Human on 2026-12-18 ("You handle all of them"): the metaclass rule (decision 01MA5CE0 on issue "ty + our Python modules against Pyrefly + our Python modules"), the import-alias miss the second review of the first pull request found in the Pyrefly adapter, and a stale tool choice after an install.
- **Ends when:** each has a unit test, and both tools, scored again with every module on, have no more contradicted edges than in Step 10.

**The metaclass rule.** A metaclass now blocks a construction's edge to its `__init__` (python_init.rs) and the exact class of the construction (python_infer.rs, `returns` and `attributes`) only when it may change what calling the class does: when it, or one of its bases in the repo, defines `__call__`, or when it is outside the repo and not known to leave the call to `type`. `type`, `abc.ABCMeta` and typing's metaclasses are known. Before, python_init dropped the edge for any metaclass named on a class up to the one whose `__init__` runs, and python_infer refused any class of the order that named one. Both now read one classification, `Constructions::metaclass_may_answer` in `rust/tools/src/python_init.rs`. The enum metaclass is not counted as known, although decision 01MA5CE0 lists it: its `__call__` looks a member up, so `Color(1)` runs no `__init__`. A library enum's subclasses keep dropping the edge, as the existing test of `Color` asserts. The third review's fixes below narrow this rule back: no metaclass of the repo is safe. Tests, as they stand after those fixes: `a_safe_metaclass_keeps_the_init`, `a_library_metaclass_off_the_safe_list_drops_the_init`, `a_construction_whose_metaclass_is_safe_gives_its_class`, `a_construction_whose_class_defines_new_or_a_metaclass_with_its_own_call_gives_no_class`.

**The alias miss.** The miss, `from x import json as json_response` then `json_response(...)`, is the one the `aliases` module of Step 8 closes, and that module is on by default for Pyrefly. The review measured it on Pyrefly with no modules. With every module on, the scored misses hold no such call on either tool. ty was never affected, since it is asked by the call's position (Step 8). Test: `a_call_through_an_import_alias_resolves_with_the_aliases_module`, in `rust/tools/src/pyrefly.rs`. It resolves the call with the module on and leaves it unresolved with the module off.

**The tool choice after an install.** The choice of Python's tool is cached per process (`python_tool_in` in `rust/tools/src/python_types.rs`). Its key now also holds the programs the choice reads, by path and modification time: the first `pyrefly`, `ty`, `uv` and `ruff` on PATH or where their installers put them, code-graph's own copies of Pyrefly and ty, and tools.json. A copy that code-graph installs in the same process (`tools install`, or `missingTools` and then a build), or that the user installs, replaces or removes later, changes the key, so the choice is made again. Building the key costs file checks and runs no version command. Tests: `a_copy_code_graph_installs_in_the_process_makes_the_choice_again`, `a_copy_the_user_installs_later_is_seen_by_the_next_choice`.

**Results.** Every module on, against Step 10's last scoring (`infer/fix/`):

| Tool | Recall | Must precision | Contradicted | Index time | Peak memory |
|---|---|---|---|---|---|
| Pyrefly, Step 10 | 83.50% (34,133 of 40,877) | 98.06% (40,259 of 41,054) | 795 | 72.7 s | 538 MB |
| Pyrefly, Step 12 | 83.67% (34,200) | 98.09% (40,925 of 41,720) | 795 | 87.7 s | 523 MB |
| ty, Step 10 | 83.29% (34,047) | 98.03% (40,106 of 40,912) | 806 | 63.5 s | 912 MB |
| ty, Step 12 | 83.45% (34,113) | 98.06% (40,771 of 41,577) | 806 | 81.7 s | 761 MB |

The metaclass rule accounts for all of the change, since the other two parts change no edge on these repos. Marshmallow gains 66 runtime calls and 497 right must edges on both tools. Sanic gains 168 right must edges on ty, and 169 right must edges and 1 runtime call on Pyrefly. No repo has a contradicted edge more or fewer.

**What was not verified.** These scores do not include Step 11's fixture changes, which were made at the same time on another task. Which of marshmallow's metaclasses gave the gain was not read call by call. Index time and peak memory are one run each, at a load average (1 minute) of 9.8 to 12.2 from other work.

**How it was measured.** As Step 10, with `CODE_GRAPH_PYTHON_MODULES` unset (every module of each tool), Pyrefly 1.5.3 and then ty 1.5.0, one tool after the other, on 2026-12-18 from 12:35 to 12:38. The raw score files and misses are in the research folder's `cgbench/ty-modules/leftovers2/`, outside the repo, with the script that made them (`run.sh`). <!-- doc-review-ignore: missing_path -->

**The review's fixes.** Review 01MA5GVFYH1W62R1RK629A5K91 of `feat/python-ty-modules` at 9bcf00a found that a metaclass with no `__call__` may still change what calling the class does, and raised four smaller wrong-edge notes. All five are fixed:

- **The metaclass rule.** This fix read a metaclass's `__new__` and `__init__` to tell which ones change the class they make. The third review found forms it missed, so that reading is removed; the rule as built is in "The third review's fixes" below.
- **A written `__class__`.** An assignment or `del` of any `obj.__class__`, or `setattr(obj, "__class__", ...)`, anywhere in the repo now makes every construction give no class (python_infer.rs, `constructed`). The attribute case already refused on the same write. Test: `a_local_whose_class_is_written_gives_no_class`.
- **Marks the fixture module cannot read** (`rust/tools/src/pytest_fixtures.rs`). A mark whose head name is bound by a star import of a repo module, a `for` or `with ... as` target, a walrus or a tuple target at the module's top, or by the class body that holds the decorated test, now leaves the parameter's value unknown. A one-class `parametrize` callee that the class body binds gives no class. `@patch(...)` and `@patch.object(...)` given no `new` fill the test's first positional parameters with mocks, after `self` on a method, so those parameters are unknown too (corrected by the third review's fixes below). Tests: `a_mark_the_module_cannot_read_exactly_leaves_the_parameter_untyped` and `a_parametrize_callee_a_class_body_binds_gives_no_class`.
- **The tool choice after a repo config changes.** The choice cache's key also holds the path and modification time of the repo top's `pyrefly.toml`, `ty.toml`, `uv.lock`, `ruff.toml`, `.ruff.toml` and `pyproject.toml`, so adding one makes the choice again in a long-running process. Test: `a_config_file_added_at_the_repo_top_makes_the_choice_again`. `a_copy_code_graph_installs_in_the_process_makes_the_choice_again` asserted that adding `uv.lock` kept the cached choice; it now asserts the choice is made again.

**Results after the fixes.** Every module on, with Step 11's fixture changes, against the combined scoring before them (`ty-modules/combined/`):

| Tool | Recall | Must precision | Contradicted |
|---|---|---|---|
| Pyrefly, combined before | 83.67% (34,201 of 40,877) | 98.09% (40,926 of 41,721) | 795 |
| Pyrefly, after the fixes | 83.50% (34,133) | 98.07% (40,340 of 41,135) | 795 |
| ty, combined before | 83.46% (34,114) | 98.06% (40,772 of 41,578) | 806 |
| ty, after the fixes | 83.29% (34,046) | 98.03% (40,186 of 40,992) | 806 |

No repo has a contradicted edge more or fewer. Both tools lose the same 68 runtime calls in two repos:

- **marshmallow, 66 calls** (413 right must edges on each tool). Its `SchemaMeta.__new__` passes the namespace to `_get_fields(attrs)` and sets `klass.opts` and `klass._declared_fields` on the class it made, and its `__init__` sets `cls._hooks`. Each is a form the rule refuses, so marshmallow's schemas give no `__init__` edge and no exact class. This is the gain of Step 12's first scoring, given back.
- **sanic, 2 calls** (173 right must edges on each tool). `TouchUpMeta.__new__` writes `attrs["__touched__"] = False`, a subscript store to the namespace, so `sanic_cls("Foo")` in sanic's naming tests loses its edge to `Sanic.__init__`. The other, `app.prepare()` in sanic's worker tests, loses a receiver typed by a construction of `Sanic`. Sanic also writes `context.__class__ = cls` in its TLS context module, which the `__class__` rule refuses on, so either rule may be the cause; it was not split.

**What was not verified.** The rule does not read `__prepare__`, which can fill the namespace before the body runs (sanic's `SanicMeta.__prepare__` sets `__slots__`), nor a `@patch` on a class, which fills a parameter of each test method. Neither is covered by a test. Recall lost to the fixture and tool-choice fixes was not split from the metaclass rule's, beyond the per-repo counts above. Index time and peak memory were not compared. The raw score files are in the research folder's `cgbench/ty-modules/review3/`, outside the repo, with the script that made them (`run.sh`). <!-- doc-review-ignore: missing_path -->

**The third review's fixes.** Review 01MA5JDF94BKHNDK3C2AEY0VAT of `feat/python-ty-modules` at 53c4fb9 found that reading a metaclass's body missed forms that change the class it makes, and that `@patch` fills the wrong parameters. Per the planner's decision on the issue, all are fixed:

- **The metaclass rule, as built.** A class whose order holds any metaclass other than a safe one gives a construction no edge to its `__init__` (python_init.rs) and no exact class (python_infer.rs). Safe means `type`, `abc.ABCMeta`, and typing's and typing_extensions' metaclasses, with every base of the metaclass safe too. A metaclass of the repo is never safe, whatever its body does, and neither is a library metaclass off that list, the enum metaclass among them. The code that read a metaclass's `__new__` and `__init__` (`changes_its_classes` and its helpers) is removed, and `Constructions::metaclass_may_answer` stays the one check python_infer reads. Tests: `any_metaclass_of_the_repo_drops_the_init` (python_init.rs) and `a_construction_whose_metaclass_is_of_the_repo_gives_no_class` (python_infer.rs) run 31 metaclass bodies, including one with only `pass`, the second review's probes, and this review's: a copy of the namespace (`new_attrs`), a literal dict, another dict, `bases = (Other,)`, the class through another local (`c = cls`) and `__prepare__`. `a_safe_metaclass_keeps_the_init` and `a_construction_whose_metaclass_is_safe_gives_its_class` keep the edge and the class for `abc.ABCMeta`, a bare `ABCMeta` and typing's and typing_extensions' `_ProtocolMeta`. `a_library_metaclass_off_the_safe_list_drops_the_init` covers a library metaclass, `enum.EnumMeta`, and a metaclass the tool gives no type. The test that kept the edge for a metaclass that only deletes keys of its namespace is deleted.
- **`@patch` fills the first parameters** (`patched` in `rust/tools/src/pytest_fixtures.rs`). pytest's `getfuncargnames` drops `arg_names[:num_mock_patch_args(function)]`, after `self` on a method, because mock passes its mocks positionally and pytest passes fixtures by name. So N `@patch(...)` or `@patch.object(...)` decorators given no `new` fill the first N positional parameters, and those are the ones left unknown. Test: `a_mark_the_module_cannot_read_exactly_leaves_the_parameter_untyped`, where `def test_x(app, getcwd)` under one `@mock.patch` leaves `app` unknown, and `def test_x(getcwd, app)` keeps the fixture's class, on a function, a method and under two patches.
- **A `setattr` whose name is no literal.** `setattr(x, k, v)`, or `__setattr__` with a name that is not a string literal, anywhere in the repo now counts as a possible write of `__class__` (`writes_class` in python_infer.rs), so every construction gives no exact class. Test: `a_setattr_whose_name_is_no_literal_anywhere_may_write_a_class`; `setattr_dunder_and_dict_writes_of_the_name_give_no_class` now asserts that `setattr(self, k, v)` in another class's method gives no class.

**Results after the third review's fixes.** Every module on, against the scoring after the second review's fixes (`ty-modules/review3/`):

| Tool | Recall | Must precision | Contradicted |
|---|---|---|---|
| Pyrefly, before | 83.50% (34,133 of 40,877) | 98.07% (40,340 of 41,135) | 795 |
| Pyrefly, after | 83.50% (34,133) | 98.06% (40,204 of 40,999) | 795 |
| ty, before | 83.29% (34,046) | 98.03% (40,186 of 40,992) | 806 |
| ty, after | 83.26% (34,035) | 98.03% (40,039 of 40,845) | 806 |

No repo has a contradicted edge more or fewer. Sanic loses 136 right must edges on each tool and no runtime call. Sanic's `Config` names `DescriptorMeta` and its app's mixins name `SanicMeta`, metaclasses of the repo that the old reading kept as plain, so the metaclass rule is the likely cause; sanic's tests also use `@patch`, and the two fixes were not split by a run. The `setattr` rule loses 11 runtime calls on ty and none on Pyrefly: 5 in datasette, 5 in click and 1 in attrs, each a class that only ty's `returns` and `attributes` modules gave. Scored on ty with that rule alone reverted, recall is 83.29% (34,046), as before, so the `setattr` rule accounts for all 11.

**What was not verified.** Which `setattr` call in each of the three repos refuses was not read, nor which of sanic's 136 must edges come from the metaclass rule and which from the `@patch` fix. A class-level `@patch`, an aliased patch decorator, a mark bound through `global`, and a `del` followed by a re-import are out of this fix's scope and not covered. Index time and peak memory were not compared. The raw score files are in the research folder's `cgbench/ty-modules/review4/`, outside the repo, with the script that made them (`run.sh`); the run with the `setattr` rule reverted is `ty-all-no-part4/`. <!-- doc-review-ignore: missing_path -->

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
- **The TypeScript compiler's process** (`src/languages/typescript/process.ts` and what it imports). The TypeScript compiler has no Rust equivalent, so the type-based TypeScript tool runs the real compiler in this process. It ships bundled as `typescript-process.js` beside the binary in each platform package. The Rust build runs it on Node when `node` is on `PATH`, and on Bun otherwise or when that Node is too old ([the TypeScript rules](../src/languages/typescript/README.md#the-runtime-the-compiler-runs-on)).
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

**Or the addon is a file in the host's install folder.** A host that installs code-graph apart from itself, and imports its `dist/index.js` from disk, cannot have the platform package resolved by name: a compiled binary resolves no bare package names for files on disk. Such a host sets `CODE_GRAPH_ADDON` to the absolute path of the addon in its install folder (`code-graph.<target>.node`) before it imports the package: evaluating `dist/index.js` loads the addon (`LANGUAGES` in src/native/package.ts asks it for the language modules), once per process. A failed import stays failed in that process, because the runtime keeps the failed module, so a host sets the variable first or starts a new process. The loader takes that file before the local build and the platform package. A file it names that is not there, or does not load, throws at once with the path and the reason, and never falls back to another addon. Every way of finding no addon (that file, an absent platform package, a platform with no build) throws `AddonMissingError`, exported from the package with `code` `"CODE_GRAPH_ADDON_MISSING"`, so a host tells it apart without reading the message. The variable's name is exported as `ADDON_ENV`.

**The TypeScript compiler's process is a file the host ships.** The process runs on Node or Bun as its own program, so it cannot run from inside the host's binary. The package looks for its script in the order the `code-graph` binary does (`src/native/typescript-process-path.ts`):

1. the file `CODE_GRAPH_TYPESCRIPT_SCRIPT` names;
2. `typescript-process.js` beside the addon `CODE_GRAPH_ADDON` names, where the platform tarball ships it with its `*.wasm` files;
3. `typescript-process.js` of this platform's package;
4. `typescript-process.js` beside the running executable, which is the host's binary once compiled;
5. `src/languages/typescript/process.ts` of a checkout.

What the host must do for a type-based TypeScript layer:

- ship `typescript-process.js` and the `*.wasm` files beside it, from the platform package (or from `bundleTypescriptProcess` in `scripts/build-package.ts`), in one folder;
- put that folder's script beside its binary, or set `CODE_GRAPH_TYPESCRIPT_SCRIPT` to its path before it builds;
- have `node` or `bun` on `PATH`, which runs the script, at [a version that can](../src/languages/typescript/README.md#the-runtime-the-compiler-runs-on).

A host that supplies no script still builds: TypeScript and JavaScript keep their name-based edges, and the layer's note says the process script is not set. `tests/unit/native/compiled-host.test.ts` compiles such a host and runs it from a folder with no `node_modules`.
