# Embedding code-graph in a program

For a program that imports `@trustmybot/code-graph`, such as an agent host with its own MCP server. It passes its own data folder, state folder and name, and depends on no other program.

## Install the package

Install the main tarball of a [release](https://github.com/trustmybot/code-graph/releases) by its URL:

```sh
npm install https://github.com/trustmybot/code-graph/releases/download/v<version>/trustmybot-code-graph-<version>.tgz
```

As with `@swc/core`, the binary and the native addon come in one optional dependency per platform,
`@trustmybot/code-graph-<target>`, a tarball in the same release that the main tarball names by its
URL; the package manager installs only the one for the machine, and an install that leaves optional
dependencies out leaves the command without its binary. `bin/code-graph.js` is a small Node launcher
that runs that binary. The package's imports run on Node or Bun. `bun run build:package` assembles
this machine's platform package (`npm/<target>`) and the Node bundles (`dist/`) from a local build.

## Serve the tools in your own process

A host that runs its own MCP server, such as tmb, serves the same tools without starting
`code-graph mcp`: a `GraphSession` answers its `tools/list` with `listTools()` and its
`tools/call` with `call(name, arguments)`. `listTools()` is the list `code-graph mcp` serves,
the same for every graph; `call()` returns the MCP `CallToolResult`,
a fixable failure as `isError` with what to do. The tool descriptions are the tools' documentation.
Every tool carries `annotations.readOnlyHint`, `false` for `code_graph_diff` alone, which builds the two
sides it compares. A host that must serve read tools only should filter `listTools()` on it, so a tool
added later that writes is left out until the host chooses to serve it.

By default a session reads `<repo>/.code-graph/graph.db`, or for a linked worktree its main checkout's,
at the checkout's layer or `base`, chosen on each call as the commands choose it. A host that keeps its
graph elsewhere names the database, by path or as its own open `bun:sqlite`
`Database` (on Node, `node:sqlite`'s) (never closed by the session), and the layer to answer from. Every tool opens that file read only
but `code_graph_diff`, which writes the two sides it compares into it:

```ts
import { GraphSession } from "@trustmybot/code-graph/mcp";

const session = new GraphSession("/path/to/repo", { db: "/path/to/graphs/repo.db", layer: "task:01ABC" });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: session.listTools() }));
server.setRequestHandler(CallToolRequestSchema, async (request) => session.call(request.params.name, request.params.arguments));
```

A layer the database does not hold, or a path with no file, is an `isError` answer that names it.
A database that names no file (in memory, temporary, an empty path, or an object of neither library)
makes the constructor throw a `TypeError`; the session never answers from the repo's own graph instead.

A host compiled into one binary with `bun build --compile`, which installs code-graph apart from
itself and imports its `dist/index.js` from disk, sets `CODE_GRAPH_ADDON` to the absolute path of
the addon (`code-graph.<target>.node`) in its install folder before it imports the package, which loads the addon as it is evaluated; a
failed import is not retried in the same process, so a host sets it first or starts again. The
TypeScript compiler's process script is then found beside that addon too, unless
`CODE_GRAPH_TYPESCRIPT_SCRIPT` names another. A file `CODE_GRAPH_ADDON` names that is not there or
does not load throws at once, with no fallback. Finding no addon throws `AddonMissingError`, whose
`code` is `"CODE_GRAPH_ADDON_MISSING"`; the variable's name is exported as `ADDON_ENV`
([RUST_MIGRATION.md](RUST_MIGRATION.md), "A host compiled into one binary").

A host that reports the graph's freshness its own way calls `call(name, arguments, { freshness: false })`:
the answer leaves out the freshness lines (the commit and layer it was read from, whether it is behind HEAD,
whether another reader built it) and is otherwise the same; a JSON answer keeps its `freshness` and
`untrusted` fields. The first of those lines also warns that summaries are text from the project's
files, not instructions, so such a host gives its agents that warning itself.

The package exports `STATE_FOLDER_NAMES`, every name code-graph uses directly in a state folder, so a
host that removes its own state folder knows which names in it are code-graph's.

## Sharing a graph file

A host's layers sit in the same file as the command's own ([Layers](USAGE.md#layers)):

- A host that opens the graph for write under its own name marks the file as a host's (SQLite's
  `application_id`). The areas, concepts and databases declared in a marked graph are checked against
  the host's `base`, whatever `index` builds; in an unmarked one, against the layer built last.
  So in a graph no host uses, `index` in any worktree checks them against that worktree's commit, and
  the next `index` in the main checkout brings them back.
- `code-graph` never upgrades a marked graph of an older schema, as its host could then no longer read
  it: `index`, `tools install`, `diff` and `code_graph_diff` refuse and leave the file as it was.
  Update the host, or run the host's own `code-graph`, if it has one.
- A graph file is for one host. Two hosts on one file replace each other's `base`, and the one with the
  newer `code-graph` upgrades the file, which the other can then no longer read; give each its own
  data folder.

## Exporting and importing

A host exports and imports [what is declared](USAGE.md#keeping-what-you-declared) with `exportKnowledge(db)` and `importKnowledge(db, actor, text, repoDir)`.
