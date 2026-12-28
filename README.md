# code-graph

A map of your code that you and your AI agents can ask: what calls this, what breaks if I change it,
which tests should I run? It reads a git repo, links
calls with the language's own compiler or type checker where it has one, and keeps the answers in one
local file.

```console
$ code-graph impact _split_blueprint_path     # in the Flask repo, shortened
Callers (14):
   1  Request.blueprints  src/flask/wrappers.py:195  calls _split_blueprint_path
   2  Flask.url_for  src/flask/app.py:1245  calls App.inject_url_defaults
   4  login  examples/tutorial/flaskr/auth.py:105  calls url_for
Tests (8):
  tests/test_basic.py  depth 2, reaches App.inject_url_defaults  src/flask/sansio/app.py
```

It works with TypeScript, JavaScript, Python, Go, Java, Rust, C, C++, Bash, SQL and Perl
([what each needs](docs/USAGE.md#languages)).

## Install

macOS and Linux:

```sh
curl -fsSL https://github.com/trustmybot/code-graph/releases/latest/download/install.sh | sh
```

Windows, in PowerShell:

```powershell
irm https://github.com/trustmybot/code-graph/releases/latest/download/install.ps1 | iex
```

Both install the newest stable release, and find nothing until `0.1.0` is out. Until then, take a
release candidate from the [releases page](https://github.com/trustmybot/code-graph/releases):

```sh
curl -fsSL https://github.com/trustmybot/code-graph/releases/download/v<version>/install.sh | sh -s -- --version <version>
```

```powershell
& ([scriptblock]::Create((irm https://github.com/trustmybot/code-graph/releases/download/v<version>/install.ps1))) -Version <version>
```

npm, manual installs and options are in [docs/USAGE.md](docs/USAGE.md#installing).

## Use

In your repo:

```sh
code-graph index                 # build the graph; run it again after new commits
code-graph find "session cookie" # where something lives
code-graph symbol <name>         # who calls it, what it calls, its tests
code-graph impact <name>         # what a change to it may break
code-graph tests-for <name>      # which tests to run
```

To give it to your agent, add it as an MCP server. In Claude Code:

```sh
claude mcp add code-graph -- code-graph mcp --repo "$PWD"
```

Other MCP clients run the same command: `code-graph mcp --repo /path/to/repo`.

## Best practice

Install [tmb](https://github.com/trustmybot/tmb#install), which has code-graph built in, and let **bro**,
its planner, write your areas and concepts. Areas name the parts of your project, such as billing. Concepts
say what the code does, such as "checkout totals the cart, then charges the card". Your agents can then
find code by what it means, not only by its name.

```text
@bro fill the code graph
```

## Questions?

Ask bro, or your own agent. Everything is in [docs](docs): [usage](docs/USAGE.md),
[embedding it in a program](docs/EMBEDDING.md), [how the graph works](docs/CODE_GRAPH.md) and
[development](docs/DEVELOPMENT.md). Found a bug? [Open an issue](https://github.com/trustmybot/code-graph/issues).

[FSL-1.1-ALv2](LICENSE.md): free for any purpose but a competing product, and Apache 2.0 after two years.
