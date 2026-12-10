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

A `code-graph` command, to build the graph and look things up in it from the shell, comes next.

## License

[FSL-1.1-ALv2](LICENSE.md): the Functional Source License, version 1.1, with the Apache License
2.0 as its future license.
