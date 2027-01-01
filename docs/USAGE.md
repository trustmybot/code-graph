# Using code-graph

Every command, where the graph lives, and how to keep what you declare in it. To install it and get a first answer, start with the [README](../README.md); to use it from your own program, see [EMBEDDING.md](EMBEDDING.md).

## Installing

The [README](../README.md#install) has the commands. `releases/latest` is the newest stable release: it skips release candidates
and dev builds. Both check the archive against the release's `SHA256SUMS` and install nothing on a mismatch.

| | macOS and Linux | Windows |
|---|---|---|
| Installs into | `~/.local/lib/code-graph/<version>/` | `%LOCALAPPDATA%\code-graph\<version>\` |
| The command | `~/.local/bin/code-graph` | `%LOCALAPPDATA%\code-graph\bin\code-graph.cmd` |
| `PATH` | Prints the line to add; edits no shell profile | Adds the `bin` folder, unless `-NoModifyPath` |
| Another folder | `--prefix DIR` | `-InstallDir DIR` |
| The newest dev build | `--dev` | `-Dev` |

**By hand:** download `code-graph-<target>.tar.gz` (`.zip` on Windows) and `SHA256SUMS` from a release,
check it, and unpack it anywhere: its one folder holds the binary and the files it needs beside it. The targets are `darwin-arm64`, `darwin-x64`, `linux-x64-gnu`,
`linux-arm64-gnu`, `linux-x64-musl` and `win32-x64-msvc`.

```sh
sha256sum --ignore-missing -c SHA256SUMS   # shasum -a 256 --ignore-missing -c SHA256SUMS on macOS
tar -xzf code-graph-linux-x64-gnu.tar.gz
./code-graph-linux-x64-gnu/code-graph --help
```

**npm, pnpm, yarn or Bun:** install the release's main tarball by its URL.

```sh
npm install -g https://github.com/trustmybot/code-graph/releases/download/v<version>/trustmybot-code-graph-<version>.tgz
```

`install.sh --help` lists every option.
What each release holds, and how versions are named, is in [RELEASE.md](RELEASE.md).

## Commands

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

## Languages

| Language | Calls are resolved by | You need |
|---|---|---|
| TypeScript, JavaScript | The TypeScript compiler | Node 22.15 or later (on Node 23, 23.5 or later), or Bun, also used when Node is older |
| Python | Pyrefly or ty | The project's Python environment, with its packages installed, for calls into them |
| Go | Go's own type checker | Go |
| Java | javac | A JDK |
| Rust | rust-analyzer | The Rust toolchain |
| C, C++ | clangd | A compile database, `compile_commands.json`, where clangd looks for it |
| Bash, SQL, Perl | Names and scopes | Nothing more |

Settings files, stylesheets and HTML are read too, for their keys, selectors and the links between them.

`code-graph index` uses your own copy of a tool when it is recent enough, and otherwise installs a pinned
one, checked against its checksum. The TypeScript compiler is always the pinned one. It never installs a
language or your project's dependencies, so install those first for the best answers. When a tool cannot
run, that language is resolved by names and scopes instead, and the answer says so. `code-graph tools`
shows what is in use.

## How far to trust it

On 11 public Python projects, checked against the calls their own test suites made: 98% of the calls the
graph states as proven and the tests could judge were right, and it found 83.5% of the calls the tests
made. That is with Pyrefly; ty scores within 0.3 points ([the figures](RUST_MIGRATION.md#step-12-the-metaclass-rule-the-alias-miss-and-the-tool-choice-after-an-install),
[how they are measured](../tests/benchmark/README.md#runtime-edge-recall)). A call that may
go somewhere is listed apart, as possible. An empty answer is not proof
that nothing calls something: `symbol` says how many calls in the code it could not resolve, and
`unresolved` lists them.

## Where the graph lives

The graph is one SQLite file, `.code-graph/graph.db`, in the repo's top folder. The language tools code-graph installs are in its state folder: `$XDG_STATE_HOME/code-graph`, or `CODE_GRAPH_STATE_DIR`.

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

### Layers

One graph file can hold a layer for each checkout, and those of one host program beside them:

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

What a host program adds to the file, and why a file is for one host, is in [EMBEDDING.md](EMBEDDING.md#sharing-a-graph-file). [CODE_GRAPH.md](CODE_GRAPH.md#what-the-file-holds) has the full rules.

## Keeping what you declared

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

**When `graph.db` is damaged**, any command or MCP tool that stops on the damage gives an error that
names the file and prints these steps. Do them in this order, and keep the damaged file, as it may hold the only copy:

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

[CODE_GRAPH.md](CODE_GRAPH.md#exporting-and-importing-what-is-declared) has the format and the cases.

## MCP server

`code-graph mcp` serves one repo's graph to any MCP client over stdio, as tools in the
same groups as the commands, listed in this order, each tool's group in its `_meta["trustmybot/group"]`:

- `planning`: `code_graph_map`, `code_graph_find`, `code_graph_scope` (the lead), `code_graph_stats`,
  `code_graph_impact`, `code_graph_tests_for`, `code_graph_area_list` and `code_graph_concept_list`; the
  last two say so when no area or no concept is declared.
- `coding`: `code_graph_symbol` (the lead), `code_graph_duplicates`, and `code_graph_edges`, which
  compares areas and says so when none are declared.
- `debugging-review`: `code_graph_path` (the lead), `code_graph_unresolved`, `code_graph_dead` and
  `code_graph_diff`.

Every tool is read-only but `code_graph_diff`, which builds the two sides it compares in the graph file,
as `code-graph diff` does. Its `annotations.readOnlyHint` is `false`.

Each tool's description points to its group's lead. Each call reads `<repo>/.code-graph/`, or a
linked worktree's main checkout's, afresh, so an index run between calls is seen; the server never
builds the graph of HEAD and never uses the network, so run
`code-graph index` first and again after new commits (a tool says so when the graph is behind HEAD).

The [README](../README.md#use) has the command for Claude Code. Any other MCP client takes the same one in its JSON config:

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
