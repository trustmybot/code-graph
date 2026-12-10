# graph

`@trustmybot/code-graph` builds a code graph of a git repo's base branch: its files, symbols,
calls, imports and data access, kept in a SQLite file the package reads its answers from. It is a
TypeScript package for [Bun](https://bun.sh), with no dependency on any other program: a program
that embeds it passes its own data folder, state folder and name, and by default the graph files
live in `.code-graph/` in the repo's top folder and the language tools it installs in the
`code-graph` state folder (`$XDG_STATE_HOME/code-graph`, or `CODE_GRAPH_STATE_DIR`).

The design, what the graph holds and why, is [docs/CODE_GRAPH.md](docs/CODE_GRAPH.md).

```sh
bun install
bun run typecheck
bun test
bun run lint:boundaries
```

`bun test` uses no network. Some tests read things `bun install` does not bring: the public repos
pinned in [tests/lib/pinned-repo.ts](tests/lib/pinned-repo.ts), tmb at the commit the code graph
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

## Usage

The `code-graph` command builds a repo's graph and looks things up in it from the shell, with no
other program on the machine. Run it in a git repo (`bun link` in this folder puts it on `PATH`,
or run `bun src/cli/main.ts`):

```sh
code-graph index                       # build the graph from HEAD into .code-graph/; nothing when it is current
code-graph index --ref main --force    # build from another commit, even when the graph is current
code-graph find "resolve imports"      # where a symbol, file or topic lives
code-graph symbol buildLayer           # a symbol's or a file's callers, callees and tests
code-graph scope --objective "install a tool" --anchor installTool   # a change's likely files and tests
code-graph map src --depth 2           # directories and files with their summaries
code-graph stats                       # the commit it was built from, languages, calls by state, notes
code-graph tools                       # each language tool, and whose copy is used or that it is missing
code-graph tools install rust          # install a tool into the code-graph state folder
```

Every command takes `--repo <dir>` (default: the git repo holding the current folder), `--json`
for machine output and `--help`. It exits 0 on success, 1 on a failure it explains and 2 on a
usage error. A read never builds: with no graph it says to run `code-graph index`, and on a graph
built from another commit than HEAD (or `--ref`) it answers and says the graph is behind.

## License

[FSL-1.1-ALv2](LICENSE.md): the Functional Source License, version 1.1, with the Apache License
2.0 as its future license.
