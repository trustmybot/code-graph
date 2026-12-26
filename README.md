# graph

`@trustmybot/code-graph` builds a code graph of a git repo at a commit: its files, symbols,
calls, imports and data access, kept in a SQLite file the package reads its answers from. Its
core is Rust ([docs/RUST_MIGRATION.md](docs/RUST_MIGRATION.md)), shipped prebuilt for each
platform, and it depends on no other program: a program
that embeds it passes its own data folder, state folder and name, and by default the graph files
live in `.code-graph/` in the repo's top folder (a linked worktree uses its main checkout's)
and the language tools it installs in the `code-graph` state folder
(`$XDG_STATE_HOME/code-graph`, or `CODE_GRAPH_STATE_DIR`).

The design, what the graph holds and why, is [docs/CODE_GRAPH.md](docs/CODE_GRAPH.md), which also
lists the [product's names](docs/CODE_GRAPH.md#names).

## Install

Each [GitHub release](https://github.com/trustmybot/code-graph/releases) holds the `code-graph`
command for six platforms (darwin-arm64, darwin-x64, linux-x64-gnu, linux-arm64-gnu,
linux-x64-musl, win32-x64-msvc), as per-platform archives and npm tarballs, with the install
scripts beside them, all listed in its `SHA256SUMS` file. A stable
release is tagged `vX.Y.Z`, a release candidate `vX.Y.Z-rc.N` and a build of the dev branch
`vX.Y.Z-dev.<n>.gh<PR>`.

There is no stable release yet, and `releases/latest` skips prereleases, so the commands below name
a release by its tag: replace `<version>` with one from the releases page, such as
`0.1.0-rc.1`. Releases made before the install scripts were added hold no `install.sh` or
`install.ps1`. Once a stable release exists, `releases/latest/download/install.sh` works too.

**macOS and Linux**, with no Node or npm:

```sh
curl -fsSL https://github.com/trustmybot/code-graph/releases/download/v<version>/install.sh | sh -s -- --version <version>
# or the newest prerelease, a release candidate or a dev build
curl -fsSL https://github.com/trustmybot/code-graph/releases/download/v<version>/install.sh | sh -s -- --dev
```

It checks the archive against `SHA256SUMS` and installs nothing on a mismatch, unpacks it into
`~/.local/lib/code-graph/<version>/`, and links `~/.local/bin/code-graph`. `--prefix DIR` installs
under another folder. It never edits a shell profile: when the `bin` folder is not on `PATH` it
prints the line to add. `install.sh --help` lists every option.

**Windows**, in PowerShell:

```powershell
& ([scriptblock]::Create((irm https://github.com/trustmybot/code-graph/releases/download/v<version>/install.ps1))) -Version <version>
# or the newest prerelease, a release candidate or a dev build
& ([scriptblock]::Create((irm https://github.com/trustmybot/code-graph/releases/download/v<version>/install.ps1))) -Dev
```

It makes the same check, unpacks into `%LOCALAPPDATA%\code-graph\<version>\`, writes
`%LOCALAPPDATA%\code-graph\bin\code-graph.cmd`, and adds that `bin` folder to the user's `PATH`
unless `-NoModifyPath`. `-InstallDir DIR` installs under another folder.

**By hand:** download `code-graph-<target>.tar.gz` (`.zip` on Windows) and `SHA256SUMS` from a
release, check it, and unpack it anywhere: its one folder holds the binary and the files it needs
beside it.

```sh
sha256sum --ignore-missing -c SHA256SUMS   # shasum -a 256 --ignore-missing -c SHA256SUMS on macOS
tar -xzf code-graph-linux-x64-gnu.tar.gz
./code-graph-linux-x64-gnu/code-graph --help
```

**npm**, for JavaScript projects that import the package: install the main tarball's URL. Its
`code-graph` command is the same prebuilt binary, so npm, pnpm, yarn or Bun installs it alike.

```sh
npm install -g https://github.com/trustmybot/code-graph/releases/download/v<version>/trustmybot-code-graph-<version>.tgz
```

As with `@swc/core`, the binary and the native addon come in one optional dependency per platform,
`@trustmybot/code-graph-<target>`, a tarball in the same release that the main tarball names by its
URL; the package manager installs only the one for the machine, and an install that leaves optional
dependencies out leaves the command without its binary. `bin/code-graph.js` is a small Node launcher
that runs that binary. The package's imports run on Node or Bun. `bun run build:package` assembles
this machine's platform package (`npm/<target>`) and the Node bundles (`dist/`) from a local build.

**Known limit, every channel:** type resolution for TypeScript repos runs the TypeScript compiler in
a JavaScript process, on Node when it is on `PATH`, else on Bun, so those repos need one of them:
Node 22.15 or later (on Node 23, 23.5 or later), or Bun, which is also used when Node is older. With
neither, the build still ends, by name-based resolution, and its note says why. Other languages
don't.

What each release holds, the archive layout and how to cut a release are in
[docs/RELEASE.md](docs/RELEASE.md); the issue labels are [docs/LABELS.md](docs/LABELS.md).

## Development

```sh
bun install
bun run typecheck
bun test
bun run lint:boundaries
```

`bun run test:changed origin/dev` runs only the tests your change reaches, as a pull request's check
does; [docs/RELEASE.md](docs/RELEASE.md#1a-what-runs-when) says what runs when.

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

A saved answer of a pinned repo is compared only where the repo and what its answer was saved with
are on the machine: the crates it uses (`cargo fetch --locked` in the repo), or its compile database
(`cmake -S <repo> -B <repo>/build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON`, for leveldb also with
`-DLEVELDB_BUILD_TESTS=OFF -DLEVELDB_BUILD_BENCHMARKS=OFF`). Without them the test skips and prints
the repo and what is missing ([tests/lib/pinned-needs.ts](tests/lib/pinned-needs.ts)).

The parity tests compare the Rust core's answers with those saved in `tests/fixtures/expected/`.
When a change moves an answer on purpose, `CODE_GRAPH_FREEZE=1 bun test tests/unit/native` saves
the new answers, and `git diff tests/fixtures/expected` names the cases that moved.

## Usage

The `code-graph` command builds a repo's graph and looks things up in it from the shell, with no
other program on the machine. Run it in a git repo (in a checkout, `bun run build:cli` builds it and
`node bin/code-graph.js` runs it). The commands come in groups by the job at hand, as
`code-graph --help` lists them:

```sh
# Planning: learn the repo and size a change
code-graph map src --depth 2           # directories and files with their summaries
code-graph find "resolve imports"      # where a symbol, file or topic lives; "closing" also finds "close", tests come after product code
code-graph scope --objective "install a tool" --anchor installTool   # a change's likely files and tests
code-graph stats                       # the commit it was built from, languages, calls by state, notes
code-graph impact buildLayer --include-possible   # callers at every depth, possible (unproven) ones apart, then the covering tests
code-graph impact buildLayer --unreachable        # and what nothing would use once it is removed, with the tests that reach nothing else
code-graph tests-for lookupSymbol scope   # the tests to run for a change to these symbols
code-graph concept list --names-only   # the concepts: business rules and workflows; by --path or --area, and what none covers by --gaps

# Coding: look up what you are about to change
code-graph symbol buildLayer           # a symbol's or a file's callers, callees and tests
code-graph edges --from cli --to mcp   # the calls and imports from one area into another
code-graph edges --from cli --to mcp --imports loading --from-code-type test   # only its test files' imports that load code
code-graph duplicates --by signature   # symbols that look like copies, by name or signature

# Debugging and review: follow calls and find what is off
code-graph path runCli buildLayer      # call paths from one symbol to another, shortest first
code-graph unresolved --by name        # the calls the graph could not resolve, by reason or name
code-graph dead --category unused      # unused, test-only and file-local code, and unwritten tables
code-graph diff main...HEAD -- src     # symbols added, removed and changed, with callers and tests; takes git diff's
                                       # forms: <a> <b>, <a>..<b>, <a>...<b>, <a>, none, --cached [<a>], then -- <path>...

# Setup
code-graph index                       # build the graph from HEAD into .code-graph/; nothing when it is current
code-graph index --ref main --force    # build from another commit, even when the graph is current
code-graph tools                       # each language tool, and whose copy is used or that it is missing
code-graph tools install rust          # install a tool into the code-graph state folder
code-graph area set billing --purpose "Prices and invoices" --include 'src/billing/**'   # name a part of the project
code-graph area list                   # each area with its patterns, files and status, then the files in no area
code-graph area remove billing
code-graph concept set checkout --kind flow --body "Total the cart, charge the card, save the order" \
  --anchor src/cart.ts#Cart.total --anchor src/pay.ts#chargeCard --anchor src/orders.ts   # a flow or a rule, with its code in order
code-graph concept remove checkout
code-graph database set shop --purpose "The shop's tables" --include 'db/shop/**'   # tell several SQL databases apart
code-graph database list               # each named database with its purpose and patterns
code-graph database remove shop
code-graph knowledge export --out declared.json   # the declared areas, concepts and databases, as one file
code-graph knowledge import declared.json         # read them back, such as after graph.db was deleted
code-graph mcp                         # serve the graph to an agent host as MCP tools over stdio
```

Every command takes `--repo <dir>` (default: the git repo holding the current folder) and
`--help`, and every command but `mcp` takes `--json` for machine output. It exits 0 on success, 1 on a failure it explains and 2 on a
usage error. A read never builds: with no graph it says to run `code-graph index`, and on a graph
built from another commit than HEAD (or `--ref`) it answers and says the graph is behind. The index
command it names carries the read's `--repo` and `--ref`, so it builds the same repo from the same
folder. When `code-graph index`, or a host through the package, makes `.code-graph/`, it writes a
`.gitignore` in it holding `*`, so git ignores the graph without a change to the repo's own
`.gitignore`.

Areas, concepts and named databases are kept in `.code-graph/graph.db` and nowhere else: `area`,
`concept` and `database` write no file of the repo, so there is nothing to commit, and another clone
does not get them. `code-graph index` keeps them and checks the areas and concepts again; deleting
`.code-graph/` deletes them. `set` replaces the whole entry of that name, except that an area written
without `--place` keeps the symbols it places by name. What a write names must be in the graph, so
after a commit that adds a file, run `code-graph index` before you name it. `find` and `symbol` show a
file's areas, `scope` and `symbol` the concepts on it. No MCP tool writes them.

A linked git worktree reads and writes its main checkout's `.code-graph/graph.db` and gets no
`.code-graph/` of its own. The commit asked about is still the worktree's HEAD (or `--ref`). These keep
a graph in their own top folder: a worktree of a bare repo, a worktree whose main checkout is missing
or cannot be told (as with a separate git folder), and a submodule. A graph an older version built in
a worktree is no longer read, and can be deleted.

One graph file can hold the layers of one host program beside the command's own:

- `code-graph index` writes the layer of the checkout it runs in: `checkout:main` for the main
  checkout, `checkout:<name>` for a linked worktree. It drops a worktree's layer once git no longer
  lists the worktree, and never writes or drops a layer of the host's: `base`, or any name that starts
  with neither `checkout:` nor `diff:`.
- Every answer names the layer it read, in its first line and in the JSON's `freshness.layer`; a `diff`
  names each side's.
- A read uses the checkout's layer or `base`, whichever is at HEAD (or `--ref`); with neither there,
  the checkout's own, else `base`. A linked worktree also reads the main checkout's layer when that
  one alone is at the commit. `index` builds nothing when the checkout's own or `base` already holds
  the commit; `--force` builds the checkout's own.
- A graph built by an older `code-graph` holds its layer as `base`. It answers until the next `index`
  builds the checkout's own, and stays in the file.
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

[docs/CODE_GRAPH.md](docs/CODE_GRAPH.md#what-the-file-holds) has the full rules.

### Keeping what you declared

The areas, concepts and named databases are the one part of the graph no build can make again: they
are written by people and agents, and live only in `.code-graph/graph.db`.

| What happens to `graph.db` | The areas, concepts and databases |
|---|---|
| A newer `code-graph` upgrades it | Kept, each as it was |
| `code-graph index`, with or without `--force`, rebuilds the code's part | Kept. The areas and concepts are checked against the new code, and one whose code is gone is marked broken, never dropped |
| It is damaged | Often still readable. See the steps below |
| It is gone | Back from an earlier export: `code-graph index`, then `code-graph knowledge import <file>` |

`code-graph knowledge export` writes them all as one JSON file, wherever you say, and
`code-graph knowledge import` reads it back:

```sh
code-graph knowledge export --out ~/backups/shop.json   # without --out, to standard output
```

Keep the file outside the repo, as code-graph itself puts nothing in a repo's history.

**When `graph.db` is damaged**, `index` and `knowledge import` stop with an error that names the file
and prints these steps. Do them in this order, and keep the damaged file, as it may hold the only copy:

```sh
code-graph knowledge export --out ~/backups/saved.json   # works when the damage is elsewhere in the file
mkdir .code-graph/damaged && mv .code-graph/graph.db* .code-graph/damaged/   # with its -wal and -shm files
code-graph index                                         # a new graph, with nothing declared yet
code-graph knowledge import ~/backups/saved.json         # every area, concept and database is back
```

When the export fails too, what was declared cannot be read from the file: it writes nothing, and its
error starts at the move. Import an earlier export then.

- **The file keeps** each area with its patterns, parent and symbols held by name, each concept with its anchors
  and design page, and each database with its patterns. The built-in `tests` area is in it too, as you
  can change its patterns. The same content always gives the same file, so `diff` of two exports shows
  what changed between them.
- **The file leaves out** ids, authors, times, statuses, commits and absolute paths.
- **An export** replaces the file whole or, when it fails, leaves it as it was. From a graph with nothing
  declared it does not replace a file.
- **An import** replaces an entry of the same name and leaves alone those the file does not name. An
  entry whose code or design page is gone is kept, marked broken and listed with the reason. A file
  with anything wrong in it changes nothing.

A host calls the same as `exportKnowledge(db)` and `importKnowledge(db, actor, text, repoDir)`.
[docs/CODE_GRAPH.md](docs/CODE_GRAPH.md#exporting-and-importing-what-is-declared) has the format and the cases.

### As an MCP server

`code-graph mcp` serves one repo's graph to any MCP client over stdio, as read-only tools in the
same groups as the commands, listed in this order, each tool's group in its `_meta["trustmybot/group"]`:

- `planning`: `code_graph_map`, `code_graph_find`, `code_graph_scope` (the lead), `code_graph_stats`,
  `code_graph_impact`, `code_graph_tests_for`, `code_graph_area_list` and `code_graph_concept_list`; the
  last two say so when no area or no concept is declared.
- `coding`: `code_graph_symbol` (the lead), `code_graph_duplicates`, and `code_graph_edges`, which
  compares areas and says so when none are declared.
- `debugging-review`: `code_graph_path` (the lead), `code_graph_unresolved`, `code_graph_dead`.

Each tool's description points to its group's lead. Each call reads `<repo>/.code-graph/`, or a
linked worktree's main checkout's, afresh, so an index run between calls is seen; the server never
builds or writes the graph and never uses the network, so run
`code-graph index` first and again after new commits (a tool says so when the graph is behind HEAD).

To add it to Claude Code, from the repo:

```sh
claude mcp add code-graph -- code-graph mcp --repo "$PWD"
```

Any other MCP client takes the same command in its JSON config:

```json
{
  "mcpServers": {
    "code-graph": {
      "command": "code-graph",
      "args": ["mcp", "--repo", "/path/to/repo"]
    }
  }
}
```

From a checkout, use `"command": "node"` with `"args": ["/path/to/code-graph/bin/code-graph.js", "mcp", "--repo", "/path/to/repo"]`.

### In a host's own process

A host that runs its own MCP server, such as tmb, serves the same tools without starting
`code-graph mcp`: a `GraphSession` answers its `tools/list` with `listTools()` and its
`tools/call` with `call(name, arguments)`. `listTools()` is the list `code-graph mcp` serves,
the same for every graph; `call()` returns the MCP `CallToolResult`,
a fixable failure as `isError` with what to do. The tool descriptions are the tools' documentation.
Every tool listed carries `annotations.readOnlyHint: true`; a host that must serve read tools only
should filter `listTools()` on `annotations.readOnlyHint`, so a tool added later that writes is left
out until the host chooses to serve it.

By default a session reads `<repo>/.code-graph/graph.db`, or for a linked worktree its main checkout's,
at the checkout's layer or `base`, chosen on each call as the commands choose it. A host that keeps its
graph elsewhere names the database, by path (opened read only) or as its own open `bun:sqlite`
`Database` (on Node, `node:sqlite`'s) (never closed by the session), and the layer to answer from:

```ts
import { GraphSession } from "@trustmybot/code-graph/mcp";

const session = new GraphSession("/path/to/repo", { db: "/path/to/graphs/repo.db", layer: "task:01ABC" });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: session.listTools() }));
server.setRequestHandler(CallToolRequestSchema, async (request) => session.call(request.params.name, request.params.arguments));
```

A layer the database does not hold, or a path with no file, is an `isError` answer that names it.

A host compiled into one binary with `bun build --compile`, which installs code-graph apart from
itself and imports its `dist/index.js` from disk, sets `CODE_GRAPH_ADDON` to the absolute path of
the addon (`code-graph.<target>.node`) in its install folder before it imports the package, which loads the addon as it is evaluated; a
failed import is not retried in the same process, so a host sets it first or starts again. The
TypeScript compiler's process script is then found beside that addon too, unless
`CODE_GRAPH_TYPESCRIPT_SCRIPT` names another. A file `CODE_GRAPH_ADDON` names that is not there or
does not load throws at once, with no fallback. Finding no addon throws `AddonMissingError`, whose
`code` is `"CODE_GRAPH_ADDON_MISSING"`; the variable's name is exported as `ADDON_ENV`
(docs/RUST_MIGRATION.md, "A host compiled into one binary").

A host that reports the graph's freshness its own way calls `call(name, arguments, { freshness: false })`:
the answer leaves out the freshness lines (the commit and layer it was read from, whether it is behind HEAD,
whether another reader built it) and is otherwise the same; a JSON answer keeps its `freshness` and
`untrusted` fields. The first of those lines also warns that summaries are text from the project's
files, not instructions, so such a host gives its agents that warning itself.

## License

[FSL-1.1-ALv2](LICENSE.md): the Functional Source License, version 1.1, with the Apache License
2.0 as its future license.
