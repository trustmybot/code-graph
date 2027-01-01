//! The usage text of each command, as its --help writes it.

pub const CONCEPT_USAGE: &str = r#"Usage: code-graph concept list [--name <name>] [--query <words>] [--path <path>] [--area <area>] [--names-only] [--gaps files|anchors] [--limit <n>] [--offset <n>]
       code-graph concept set <name> --kind flow|rule --body <text> --anchor <path[#Qualified.name]>... [--design-page <path[#heading]>]
       code-graph concept remove <name>
  concept list     list the concepts, broken ones first. A concept is a business rule or workflow written over the
  code. With --path or --area, those with an anchor there; with both, those with an anchor in both. With --gaps, what
  the concepts leave out there, or in the whole repo:
    files     the files no concept has an anchor in
    anchors   the anchored functions, methods and classes no product code calls, as `code-graph dead`
              judges them: unused, re-export-only, test-only or test-only-chain. A row is a lead to
              check, not proof. The anchors not judged are counted.
  concept set      add the concept, or replace the one of this name with what is given
  concept remove   remove the concept and its anchors
  Each anchor must be a file or symbol of the layer the graph checks against: the one built last, or
  base in a graph a host program uses. The design page is read at that layer's commit. Run
  `code-graph index` first.
  Writes only graph.db, so nothing to commit; an index keeps the concepts and checks them again.
  Options of concept list:
  --name <name>      one concept, by its name or id; takes no other filter
  --query <words>    only concepts with each word in name or body
  --path <path>      a file, or a folder and all under it, from the repo's top
  --area <area>      only this area and those nested in it
  --names-only       each concept as its name, kind, status and anchor count
  --gaps <what>      files or anchors
  --limit <n>        rows per page, 1 to 200; default 200
  --offset <n>       rows to skip, to read the next page; default 0
  Options of concept set:
  --kind <kind>         flow, steps in order, or rule, what must always hold
  --body <text>         what the flow does or the rule says
  --anchor <code>       a file, or a symbol in it as path#Qualified.name; repeatable, a flow's in order
  --design-page <page>  the doc it carries out, a path in the repo with an optional #heading
  --ref <ref>    the commit to compare the graph to; default HEAD; concept list only
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const DEAD_USAGE: &str = r#"Usage: code-graph dead [--category <list>] [--kind <kind>] [--area <area>] [--skip-area <area>]... [--limit <n>] [--offset <n>]
  List dead code: production functions, methods and classes nothing references (unused), those only
  test code reaches, by a call or through production code only tests reach (test-only, the latter
  marked test-only chain), exported ones used only in their own file (file-local), and tables the repo
  creates and production code reads but never writes (unwritten-table). Types, interfaces and test code
  are never listed; entry points are. Each row has its lines of code (lineCount), who uses it (reachability:
  unused, re-export-only, test-only, test-only-chain or production; re-export only marks an unused one
  that a file re-exports), and counts the unresolved calls sharing its name: a likely false positive.
  "Lines of code" (totalLineCount) are those of every matching row, a line two rows share, as a nested
  function's, counted once.
  "Left out of test-only" (testOnlyLeftOut) counts the symbols test-only would list if
  unresolved same-name uses were ignored, and that no list has with them. "Left out of unused"
  (unusedLeftOut) counts the same for unused: methods that implement one of an interface or an
  abstract class. "Left out for a base outside the repo"
  (outsideBaseLeftOut) counts the methods a base class outside the repo may call (TypeScript, JavaScript).
  When production code writes a table whose name it makes at run time, the unwritten tables are counted
  (unwrittenTablesHeldBack), not listed.
  --category <list>  only this list: unused, test-only, file-local, unwritten-table
  --kind <kind>      only this kind: function, method, type, data_source
  --area <area>      only this area and those nested in it
  --skip-area <area> leave out this area; repeatable
  --limit <n>        rows per page, 1 to 200; default 50
  --offset <n>       rows to skip, to read the next page; default 0
  --ref <ref>    the commit to compare the graph to; default HEAD
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const DIFF_USAGE: &str = r#"Usage: code-graph diff [<commit> [<commit>] | <commit>..<commit> | <commit>...<commit> | --cached [<commit>]] [-- <path>...] [--strategy type-based|name-based]
  Compare the two sides git diff compares with the same arguments, symbol by symbol:
    diff <a> <b>, diff <a>..<b>   commit a against commit b
    diff <a>...<b>                the merge base of a and b against commit b
    diff <a>                      commit a against the working folder
    diff                          the index against the working folder
    diff --cached [<a>]           commit a, default HEAD, against the index (also --staged)
    ... -- <path>...              list only the symbols in these paths; callers and tests outside them still show
  List the symbols the candidate side added, removed and changed against the base side, each
  changed or removed one with, on the base, its callers in production code (possible, unproven
  ones apart, labelled), its test callers (every call, read or write from test code), its readers (field and
  settings reads) and writers (field writes) in production code, the unresolved references to its
  name, which may or may not mean it, and its tests; each changed one also with the references it
  gained and lost. A symbol counts as changed when the text of its lines or its signature changed,
  not when it only moved; a renamed one is removed and added.
  The working folder is its tracked files, as git diff reads them: untracked files are left out.
  The index and the working folder are each written as a commit object no ref names, as git stash
  create writes one, leaving the index, HEAD, refs and files as they were. Builds each side into a
  diff layer of the graph, or reads this checkout's layer or base at that commit. Of the diff layers,
  it keeps this run's, the 4 built most recently and any built within the last hour, and drops the
  rest. Lists that are cut give their full count.
  Writes: in <repo>/.code-graph/, or a linked worktree's main checkout's, diff layers in graph.db
  and the parse rows they add, which the cleanup does not drop, so graph.db grows with each new
  snapshot; the folder, graph.db and its WAL files when missing; .gitignore when missing. For an
  index or working-folder side, a temp copy of the index, removed after the run, and the blob, tree
  and commit objects in .git/objects that no ref names, which git gc prunes; with type-based
  resolution, language tools' scratch folders in code-graph's own state folder, removed after, and
  on a Go repo the Go helper, rebuilt in code-graph's tools folder when its key (Go version, source,
  build flags, machine type) changes, other builds removed, and go build's outputs in the user's
  GOCACHE. Never the index, branches, tags, HEAD, stash or working files.
  --strategy <name>  how calls are resolved: type-based (the default) or name-based
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const DUPLICATES_USAGE: &str = r#"Usage: code-graph duplicates [--by name|signature] [--kind <kind>] [--min <n>] [--area <area>] [--skip-area <area>]... [--limit <n>] [--offset <n>]
  List named symbols that look like copies: the same short name defined in two or more files,
  or the same signature once parameter names are set aside. Name groups come first. In each,
  groups whose members share an identical body of 3 lines or more across files lead, the most
  duplicated lines first; the rest follow by count. A group says how many members share a body
  (sameBody) and that body's lines (bodyLines).
  --by <way>         name or signature; both when left out
  --kind <kind>      only symbols of this kind: type, function, method, field, global_variable, data_source, setting, selector
  --min <n>          the smallest group to list (2 to 1000); default 2
  --area <area>      only members in this area and those nested in it
  --skip-area <area> leave out members in this area; repeatable
  --limit <n>        how many groups to print (1 to 100); default 20
  --offset <n>       how many groups to skip, to page through them
  --ref <ref>    the commit to compare the graph to; default HEAD
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const EDGES_USAGE: &str = r#"Usage: code-graph edges [--from <area>] [--to <area>] [--kind call|import] [--imports type-only|loading] [--from-code-type test|product] [--to-code-type test|product] [--limit <n>] [--offset <n>]
  List the calls and imports that cross from one area (a module, package or layer) into another,
  to check a module boundary or dependency rule. Only resolved edges count.
  With --from and --to, the file pairs between them with sample edges; with one of them, the
  counts to or from each other area; with neither, the counts between every pair of areas.
  It needs areas; with none declared, it says so.
  --from <area>   the area the edges leave
  --to <area>     the area the edges enter
  --kind <kind>   only calls (call) or only imports (import); both by default
  --imports <use> only imports, and of them those that take a type alone and load no code
                  (type-only: `import type`, or under `if TYPE_CHECKING:`) or the rest (loading).
                  A TypeScript import not marked `type` counts as loading, even if used only as a type
  --from-code-type <type> only edges whose source file is test code (test) or not (product)
  --to-code-type <type>   only edges whose target file is test code (test) or not (product)
  --limit <n>     how many pairs or rows to show (1 to 100); default 20
  --offset <n>    how many pairs or rows to skip; default 0
  --ref <ref>    the commit to compare the graph to; default HEAD
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const FIND_USAGE: &str = r#"Usage: code-graph find <query>
  Find where a symbol, file or topic lives in the code.
  Exact matches come first: a symbol, settings key or selector by name, code before the
  others, then a file or folder whose name or path end equals the query, case ignored
  (CODE_GRAPH.md matches docs/CODE_GRAPH.md), then a file by its name without extension.
  Word matches from symbols, files and folders follow, merged by rank. A word finds what
  starts with it and its other endings (closing, closed and close find each other).
  One word, whole or half-typed, in any script: the names that start with it, then the
  names that hold it, the shorter first, then docs, and last matches on the path alone.
  Several words: the matches of every word, then, when these are few, those of any word,
  those with a rare word first. When each hit matches just one of the words, and one that
  much of the repo holds, the answer says so: search again with a name or a rarer word.
  In each step product code comes before test code, and settings keys and selectors
  that only their words match come after both.
  --ref <ref>    the commit to compare the graph to; default HEAD
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const IMPACT_USAGE: &str = r#"Usage: code-graph impact <name or file> [--path <file>] [--depth <n>] [--include-possible] [--unreachable] [--limit <n>] [--offset <n>]
  List what a change to a symbol (or to each symbol of a file) may break: its callers at every depth
  over proven calls and constructions, each with its depth, then the tests that cover the symbol or
  any caller. Code that reads or writes a field, a settings key or a table is at depth 1 of it, and
  of the type, the section or the file that holds it, listed as reading or writing it.
  Code that runs a script in a process of its own is listed as running it, and is
  followed as a caller is. A cycle is walked once. With --include-possible, callers reached
  only through a possible (unproven) call are listed apart and labelled, never counted with the proven ones.
  With --unreachable, what nothing would use once the symbol is removed is listed too, followed to the
  end and through cycles, each with its lines and the removed symbol that used it last; then the tests
  that reach nothing else. It judges by the uses `code-graph dead` reads, and counts what only a
  possible use keeps off the list.
  A page cuts the tests too: testMore and possibleTestMore count those that follow it.
  --path <file>  the symbol's file, when several share the name (or write path#name)
  --depth <n>    the most calls away to walk, 1 or more; no limit by default
  --include-possible  follow possible (unproven) calls too, and list their callers and tests apart
  --unreachable  list the functions, methods and classes, and the tests, that removing it leaves without a use; --depth does not limit it
  --limit <n>    callers per page, and tests per page, 1 to 500; default 50
  --offset <n>   callers and tests to skip, to read the next page; default 0
  --ref <ref>    the commit to compare the graph to; default HEAD
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const KNOWLEDGE_USAGE: &str = r#"Usage: code-graph knowledge export [--out <file>]
       code-graph knowledge import <file>
  Keep what people and agents declared in the graph, which no build can make again: the areas with
  the symbols they hold by name, the concepts (business rules and workflows) with their anchors and design page, and the named databases.
  export         write them all as indented JSON, sorted by name, to --out or else to standard output;
                 the same content always gives the same text. It holds what was declared, the built-in
                 tests area included, and no id, author, time, status, commit or absolute path
  import         read such a file into the graph, making the graph when there is none. An entry
                 replaces the one of its name; those the file does not name stay. An entry naming code
                 or a design page that is gone is kept, marked broken and listed with the reason. A
                 file with anything wrong in it changes nothing. With no layer built yet, the next
                 index checks the entries
  --out <file>   the file export writes, replacing it when it is there; a graph with nothing declared
                 replaces no file
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const MAP_USAGE: &str = r#"Usage: code-graph map [<dir>] [--depth <n>]
  Show the repo's directories and files with their summaries.
  --depth <n>    directory levels to show, the start included (1 to 20)
  --ref <ref>    the commit to compare the graph to; default HEAD
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const MCP_USAGE: &str = r#"Usage: code-graph mcp [--repo <dir>]
  Serve the repo's code graph as MCP tools over stdio, for an agent host such as an MCP client.
  The tools read <repo>/.code-graph/, or a linked worktree's main checkout's, afresh on each call; they never build or write it: run `code-graph index` for that.
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const PATH_USAGE: &str = r#"Usage: code-graph path <from> <to> [--path <file>] [--max-depth <n>]
  List the call paths from one symbol to another over proven calls and constructions, shortest
  first, at most 10 paths, each as its symbols with the line of each call. With no path within
  the cap, says so.
  --path <file>    the file of both symbols, when several share a name (or write path#name for each)
  --max-depth <n>  the most calls a path may have, 1 to 20; default 8
  --ref <ref>    the commit to compare the graph to; default HEAD
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const SCOPE_USAGE: &str = r#"Usage: code-graph scope --objective <text> [--anchor <symbol, file or folder>]... [--path <file>]
  Draft a change's files and tests from the code graph; needs an objective or an anchor.
  --objective <text>  what the change should achieve
  --anchor <name>     a symbol (name, Class.method or path#name), a file, or a folder for every file
                      under it (end it in / when a symbol has its name), the change is about; repeatable
  --path <file>       the file of the symbols among the anchors, when several share a name (or write path#name)
  --ref <ref>    the commit to compare the graph to; default HEAD
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const STATS_USAGE: &str = r#"Usage: code-graph stats
  Show what the graph holds: the commit it was built from, its languages, its calls by state and its notes.
  --ref <ref>    the commit to compare the graph to; default HEAD
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const SYMBOL_USAGE: &str = r#"Usage: code-graph symbol <name or file> [--path <file>]
  Show a symbol's (or a file's) callers, importers, callees and tests. When it has no test, the test
  files that load a module or start a process by a path the graph could not follow are named.
  For a name the project calls but never defines, such as a library function, lists its callers.
  --path <file>  the symbol's file, when several share the name (or write path#name)
  --ref <ref>    the commit to compare the graph to; default HEAD
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const TESTS_FOR_USAGE: &str = r#"Usage: code-graph tests-for <name or file>... [--path <file>] [--limit <n>]
  List the tests to run for a change: those that cover each named symbol (or file) directly or
  through its callers at any depth, over proven calls, each once, with the symbol it reaches and
  how many calls away it is. A test that runs a script in a process of its own covers what the
  script loads and calls, and one that reads a file as text covers the file; the line says so. The tests that only a
  possible, unproven use leads to are listed apart, up to --limit, with the count of the rest. When a symbol has no test, the test files that load a module
  or start a process by a path the graph could not follow are named too.
  --path <file>  the file of every symbol named, when several share a name (or write path#name for each)
  --limit <n>    the most possible tests to list, 1 to 500; default 50; the proven ones are all listed
  --ref <ref>    the commit to compare the graph to; default HEAD
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const UNRESOLVED_USAGE: &str = r#"Usage: code-graph unresolved [--by reason|name] [--reason <reason>] [--name <name>] [--area <area>] [--skip-area <area>]... [--limit <n>] [--offset <n>] [--sites <n>]
  List the calls the graph could not resolve, grouped by reason or by called name, the most first,
  each with its first call sites.
  --by <how>         group by reason (default) or by name
  --reason <reason>  only the calls of this reason: indirect, untyped-receiver, no-declaration, tool-error, ambiguous, outside-type-only, outside-produced, not-stated
  --name <name>      only the calls and value reads of this name; obj.method for the member on that receiver,
                     a symbol's qualified name for every one of its short name
  --area <area>      only calls whose caller's file is in this area or one nested in it
  --skip-area <area> leave out calls whose caller's file is in this area; repeatable
  --limit <n>        groups per page, 1 to 100; default 20
  --offset <n>       groups to skip, to page; default 0
  --sites <n>        call sites each group lists, 1 to 100; default 5
  --ref <ref>    the commit to compare the graph to; default HEAD
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

pub const USAGE: &str = r#"Usage: code-graph <command> [options]
  Build a git repo's code graph and look things up in it. The graph lives in <repo>/.code-graph/;
  a linked git worktree uses its main checkout's.

Planning:
  map         show the repo's directories and files
  find        find where a symbol, file or topic lives
  scope       draft a change's files and tests
  stats       show what the graph holds
  impact      list a symbol's callers at every depth and the tests that cover them
  tests-for   list the tests to run for a change to the named symbols
  concept     list the concepts (business rules and workflows), by place too, and what no concept covers; add, replace or remove one

Coding:
  symbol      show a symbol's or a file's callers, callees and tests
  edges       list the calls and imports from one area into another
  duplicates  list symbols that look like copies, by name or signature

Debugging and review:
  path        list the call paths from one symbol to another, shortest first
  unresolved  list the calls the graph could not resolve, by reason or name
  dead        list unused, test-only and file-local code, and unwritten tables
  diff        list the symbols a change added, removed and changed (git diff's forms), with callers, readers and tests

Setup:
  index       build the repo's code graph from HEAD or --ref
  tools       list or install the language tools
  area        list, add, replace or remove an area, a named part of the project
  database    list, add, replace or remove a named SQL database
  knowledge   export the declared areas, concepts and databases to a file, or import them
  mcp         serve the graph as read-only MCP tools over stdio

Every command takes --repo <dir> and --help, and every one but mcp --json. Run `code-graph <command> --help` for its options.
`code-graph --version`, or -V, prints the installed version."#;

/// The usage of `code-graph index`.
pub const INDEX_USAGE: &str = r#"Usage: code-graph index [--ref <ref>] [--strategy type-based|name-based] [--force]
  Build the repo's code graph from a git commit: --ref when given, else HEAD; never the working tree.
  Writes the layer of this checkout: checkout:main for the main checkout, checkout:<name> for a linked
  worktree, in its main checkout's graph. Never writes base, the layer a host program builds. Builds
  nothing when this checkout's layer or base already holds that commit, unless --force. Drops the
  layers of worktrees git no longer lists.
  --ref <ref>        the commit to build from (a branch, tag or commit)
  --strategy <name>  how calls are resolved: type-based (the default) or name-based
  --force            build this checkout's layer again even when the graph is current
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

/// The usage of `code-graph tools`.
pub const TOOLS_USAGE: &str = r#"Usage: code-graph tools
       code-graph tools install [<language>...]
  tools            list each language tool and whose copy the code graph would use, or that it is missing;
                   installs nothing
  tools install    install the tools of the languages named, or each one the indexed code's languages
                   miss, into the code-graph state folder (CODE_GRAPH_STATE_DIR when set): the pinned
                   release, checked against the checksum code-graph carries. It installs a tool, never a
                   language
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

/// The usage of `code-graph area`.
pub const AREA_USAGE: &str = r#"Usage: code-graph area list
       code-graph area set <name> --purpose <text> --include <glob>... [--exclude <glob>]... [--parent <area>] [--place <path#Qualified.name>]...
       code-graph area remove <name>
  An area is a named part of the project, such as billing: find and symbol show it, --area options take it.
  area list     list each area with its patterns, symbols held by name, file count and status, then the files in no area
  area set      add the area, or replace the one of this name with what is given; without --place, a
                replaced area keeps the symbols it places by name
  area remove   remove the area and what it places; not the built-in tests, nor one with areas nested in it
  Each pattern to include must match a file, and each --place a symbol, of the layer the graph checks
  against: the one built last, or base in a graph a host program uses. Run `code-graph index` first.
  Writes only graph.db, so nothing to commit; an index keeps the areas and checks them again.
  --purpose <text>  what the area is for, in one line
  --include <glob>  the files it holds, such as 'src/billing/**'; repeatable; not needed with --place
  --exclude <glob>  files to leave out of those; repeatable
  --parent <area>   the area it is nested in, one level deep
  --place <symbol>  a function or class it holds by name, whatever its file, as path#Qualified.name; repeatable
  --ref <ref>    the commit to compare the graph to; default HEAD; area list only
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;

/// The usage of `code-graph database`.
pub const DATABASE_USAGE: &str = r#"Usage: code-graph database list
       code-graph database set <name> --purpose <text> --include <glob>... [--exclude <glob>]...
       code-graph database remove <name>
  A named database says which files create its tables, so a repo with several SQL databases gets one
  diagram for each.
  database list     list each named database with its purpose and patterns
  database set      add the database, or replace the one of this name with what is given
  database remove   remove the name; its tables go back to those in no named database
  No file may be in two databases, checked on the files of the layer built last, or of base in a graph
  a host program uses. Run `code-graph index` first.
  Writes only graph.db, so nothing to commit; an index keeps the databases.
  --purpose <text>  what the database is for, in one line
  --include <glob>  the files whose statements create its tables, such as 'db/shop/**'; repeatable
  --exclude <glob>  files to leave out of those; repeatable
  --ref <ref>    the commit to compare the graph to; default HEAD; database list only
  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help"#;
