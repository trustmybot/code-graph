# Developing code-graph

The core is Rust, in `rust/`, with a TypeScript package around it in `src/` ([RUST_MIGRATION.md](RUST_MIGRATION.md)). What the graph holds and why is in [CODE_GRAPH.md](CODE_GRAPH.md); how a release is cut, in [RELEASE.md](RELEASE.md); the issue labels, in [LABELS.md](LABELS.md).

## Build and check

```sh
bun install
bun run typecheck
bun test
bun run lint:boundaries
```

`bun run test:changed origin/dev` runs only the tests your change reaches, as a pull request's check
does; [RELEASE.md](RELEASE.md#1a-what-runs-when) says what runs when.

The `code-graph` command from a checkout: `bun run build:cli` builds it, and `node bin/code-graph.js` runs it.

## Test data

`bun test` uses no network. Some tests read things `bun install` does not bring: the public repos
pinned in [tests/lib/pinned-repo.ts](../tests/lib/pinned-repo.ts), tmb at the commit the code graph
was copied from, the Python packages the benchmark's judges run (Jedi and sqlglot), and the
OpenTelemetry sources the list of store packages is generated from. Each such test skips and says
why until they are fetched, once, with:

```sh
bun run fetch            # all of them
bun run fetch hono flask # only the repos named, and every Python package and store source
```

The repos go to `~/.cache/code-graph/pinned` (or the folder each repo's variable names, such as
`CODE_GRAPH_PINNED_HONO`), the packages to `~/.cache/code-graph/downloads` (or
`CODE_GRAPH_TOOL_DOWNLOADS`), and the store sources to `~/.cache/code-graph/stores`. A test that
also needs a language's own tool, such as `go`, a JDK, `rust-analyzer` or `clangd`, skips and says
so when it is not installed.

A saved answer of a pinned repo is compared only where the repo and what its answer was saved with
are on the machine: the crates it uses (`cargo fetch --locked` in the repo), or its compile database
(`cmake -S <repo> -B <repo>/build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON`, for leveldb also with
`-DLEVELDB_BUILD_TESTS=OFF -DLEVELDB_BUILD_BENCHMARKS=OFF`). Without them the test skips and prints
the repo and what is missing ([tests/lib/pinned-needs.ts](../tests/lib/pinned-needs.ts)).

## Saved answers

The parity tests compare the Rust core's answers with those saved in `tests/fixtures/expected/`.
When a change moves an answer on purpose, `CODE_GRAPH_FREEZE=1 bun test tests/unit/native` saves
the new answers, and `git diff tests/fixtures/expected` names the cases that moved.
