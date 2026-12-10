# graph

`@trustmybot/code-graph` builds a code graph of a git repo's base branch: its files, symbols,
calls, imports and data access, kept in a SQLite file the package reads its answers from. It is a
TypeScript package for [Bun](https://bun.sh), with no dependency on any other program: a program
that embeds it passes its own data folder, state folder and name, and by default the graph files
live in `.code-graph/` in the repo's top folder and the language tools it installs in the
`code-graph` state folder (`$XDG_STATE_HOME/code-graph`, or `CODE_GRAPH_STATE_DIR`).

```sh
bun install
bun run typecheck
bun test
```

A `code-graph` command, to build the graph and look things up in it from the shell, comes next.

## License

[FSL-1.1-ALv2](LICENSE.md): the Functional Source License, version 1.1, with the Apache License
2.0 as its future license.
