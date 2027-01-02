# Code graph

The code graph is the stable, queryable picture of a project: its directories, files and symbols, and the edges between them. The planner is the architect of every project it works on and reasons from this picture. Agents ask it where something lives and what depends on it, instead of reading whole files.

```mermaid
flowchart LR
    G["git: a repo at a commit"] -->|"index"| M["Map: directories, files, functions, edges made on proof"]
    A["Agents"] -->|"write"| C["Concepts and areas"]
    M --> Q["Lookups"]
    C --> Q
    Q --> P["Planner, worker, reviewer, the Human"]
```

It is the middle of three levels ([README.md](https://github.com/trustmybot/tmb/blob/2ac0641a19632365305ac150ed3033a807f06ebe/docs/architecture/README.md#three-layers-of-knowledge)), and it bridges the other two.

| Level | Kept in | Holds |
|---|---|---|
| High | The design docs | What the system should be, and why |
| Mid | The code graph | What lives where and what depends on what, derived from the code at each index, so it cannot drift from the code |
| Low | The codebase | How each step is done |

## Names

| What | Name |
|---|---|
| Product | TMB Code Graph, "the code graph" for short |
| Package | `@trustmybot/code-graph` |
| Repo | `trustmybot/code-graph` |
| Command | `code-graph` |

The package and the repo carry the command's name.

## Hypotheses

The graph is worth building if its hypotheses hold. H1 to H3 are the core: they decide how deep the graph goes ([Granularity](#granularity)). H4 to H9 are further gains from the same graph. Each is a hypothesis until its measure in [Benchmark](#benchmark) says otherwise. Only H3 has a measure yet, shown and not enforced.

| | Hypothesis | What it needs from the graph | How it is tested |
|---|---|---|---|
| H1 | **The planner plans from the design and the graph, and rarely reads code.** So planning costs far fewer tokens | Structure: named symbols and the edges between them ([Granularity](#granularity)). Meaning: [Concepts](#concepts) and [Areas](#areas), because structure alone does not say what code is for | On merged pull requests: the files the planner puts in scope against the files the pull request changed, and the tokens spent with and without the graph |
| H2 | **The graph shows where design and code no longer agree.** When one side moves, the bridge between them breaks, so both stay fresh | A concept tied to its design page, and a check of what the design states: a flow's order, a rule's guard, which area may depend on which | Drift is injected into a repo, and what the graph flags is counted |
| H3 | **Against a text search, the graph returns fewer irrelevant matches.** A name such as `app` is written in many places and means many symbols; the graph knows which symbol each one means | Names resolved on proof ([Edges on proof](#edges-on-proof)), and every call it could not resolve reported as unresolved | The same "what uses X" questions asked of two text searches, one for the name as a whole word and one for the name written as a call, and of the graph |

| | Hypothesis | Who gains | What it needs from the graph |
|---|---|---|---|
| H4 | **Blast radius.** The reviewer sees what a change may break without reading every caller, so fewer regressions pass review | Reviewer | The relations into each changed symbol, and the tests that cover it |
| H5 | **Test selection.** "Which tests cover X" lets a task run only the affected tests, and shows the code no test covers | Worker, checks | The edges from tests to what they cover |
| H6 | **Safer parallel work.** Two tasks collide when one changes what the other depends on, even in different files. The graph warns before both start | Planner | The relations between the symbols in each open task's files |
| H7 | **Reuse.** "Does something already do this?" is answered before a worker builds a duplicate | Planner | Search over names, summaries and concepts ([Substrate](#substrate)) |
| H8 | **Data impact.** "What reads or writes table X" scopes a schema change | Planner, reviewer | The read and write edges to [data sources](#data-sources) |
| H9 | **Memory across sessions.** Concepts and areas keep what one session learned, so the next does not relearn the project | Planner | [Concepts](#concepts) and [Areas](#areas), kept with the code they name |

- **H4 to H9 need nothing deeper than H1 to H3.** Each reads named symbols, files and areas, so none changes the graph's depth. Their tests are Planned and not designed yet ([Outcome measures](#outcome-measures)).
  - **H4, example.** A task changes `Cart.total`. The reviewer's brief lists the 3 named symbols that depend on it and the 2 tests that cover it.
  - **H6, example.** One open task changes `parseDate` in `dates.ts`; another edits `report.ts`, which calls it. They share no file, and the graph still names the collision.
  - **Edge case.** A dependency through an unresolved call is not seen, so a warning that is absent is not proof of safety.
- **Not a hypothesis: the worker still reads code.** The graph narrows what it reads; it does not replace reading.
  - **Example.** A worker is about to change `Cart.total`. A text search for "total" returns every use of the word. The graph returns the callers of that one method, and the worker reads only those.
- **H1, example.** The design says "an order is charged before it is saved". The planner asks for the concept "Checkout", gets `Cart.total`, `chargeCard`, `saveOrder` and `sendReceipt` in that order, and scopes the task to their files without opening one.
  - **Edge case.** The graph says `chargeCard` calls `retry`, not what `retry` is for. Where no concept or summary says it, the planner reads that one function.
- **H2 is about the design, not about names.** A function that is renamed still does what the design says. A flow whose steps now run in another order does not.
  - **Example.** The design says only an admin deletes a user. A new endpoint calls `deleteUser` without `requireAdmin`. That is drift, and the graph should flag it.
  - **State.** Planned (trustmybot/tmb#471). Today a concept is checked only for whether each anchor, and its design page when it names one, is still there ([Concepts](#concepts)).
- **H3 claims precision and the identity of a name, not more.**
  - **Example.** `import { total as sum }` then `sum(cart)`. A search for "total" misses the call; the graph resolves `sum` to `total`.
  - **Not claimed: higher recall for a name written as it is declared.** A text search already finds nearly every such use.
  - **Not claimed: search by meaning.** The graph searches by name and by the words in a name ([Substrate](#substrate)).
  - **Edge case.** `handlers[name](req)` names no function. The graph reports the call as unresolved, and the agent searches by text for it. A miss the graph does not report is the costly one: the agent does not know to look.

The high level comes first: what the graph holds, how its parts connect and why. The per-language cases, the edge cases and the schema's tables are under [Details](#details). How the graph is built, kept fresh and read through a task's overlay is flow 2.2, in [2_CODE_GRAPH.md](https://github.com/trustmybot/tmb/blob/2ac0641a19632365305ac150ed3033a807f06ebe/docs/flows/2_CODE_GRAPH.md).

## Terms

| Word | Meaning | Example |
|---|---|---|
| Node | One thing in the graph: a directory, a file, or a symbol | The file `cart.ts`; the function `total` in it |
| Node label | What kind of node it is. [Node labels](#node-labels) lists them | File, Type, Function |
| Symbol | Something the code declares. Each has a [node label](#node-labels) | `class Cart`, `function total()` |
| Callable | Code that can be called: a function or a method | `total()`, `Cart.total()` |
| Name | The word the code uses for a symbol at one place. A name is not the symbol: the same word can mean different symbols in different files, and one symbol can be reached under several names | `total` in `cart.ts` and `total` in `report.ts` are two symbols. `import { total as sum }` makes `sum` a second name for one symbol |
| Qualified name | A symbol's full name inside its file, which tells it apart from others of the same name | `Cart.total` |
| Edge | A relation between two nodes: a call, an import, a database read or write, or a test covering code. Each edge is a must edge or a may edge | `checkout()` calls `Cart.total` |
| Must edge | An edge the language's own rules prove: the name written there binds to that declaration. It says where the name points, not that every run ends there ([Edges on proof](#edges-on-proof)) | `cart.total()`, where `cart` is typed `Cart`: a must edge to `Cart.total` |
| May edge | An edge that is possible but not proven: some run might take it. Answers call it a possible call, and its ends possible callers and possible callees. It carries its label and how many candidates there are, so the agent knows to check it | `cart.total()` again, where `GiftCart` extends `Cart` and defines its own `total`: a may edge to `GiftCart.total`, labelled "possible, 1 of 1" |
| Edge type | What kind of relation an edge is | calls, imports, reads, writes |
| Resolve | To find which symbol a name means at the place it is used | `sum(...)` in `checkout.ts` resolves to `total` in `cart.ts` |
| Snapshot | One repo indexed at one commit: the base graph or an overlay | The base branch's commit |
| Overlay | A snapshot laid on top of the base graph for work not on the base branch yet: one per open task and one per open feature branch | An open task's commit; a feature branch's tip |

## What it holds

| Kind | Holds | Source |
|---|---|---|
| Directories and files | Each directory with a summary from its README. Each file with a short summary from its header | Git |
| Symbols | Each file's definitions and the edges between them: calls, imports, database reads and writes, reads and writes of a field (`reads_field`, `writes_field`), and which tests cover what. The depth is the named symbol ([Granularity](#granularity)) | Git |
| Concepts | Flows and rules, each an ordered list of anchors to symbols or files. See [Concepts](#concepts) | Agents |
| Areas | The project's logical parts, such as login or billing. Each is a named group of files, and of functions and classes placed by name (trustmybot/tmb#308). See [Areas](#areas) | The planner |

Two things contain a symbol:

| Container | Kind | Decided by | Example |
|---|---|---|---|
| File | Physical | Git, with no judgment | A file with 10 classes and 100 functions holds all 110 symbols |
| Area | Logical | The planner's judgment | "billing" holds the code that bills, wherever its files are |

- **Example.** The symbols answer "where is X" and "who calls X" without re-reading code.
- **Edge case.** Summaries come from file contents, so every read presents them as untrusted: data, never instructions.

## Substrate

The code graph is not part of the record. It lives in its own file beside it, one per repo in a multi-repo workspace, and every row but the agent-written ones can be rebuilt from git. What the record holds is in [TRAJECTORY.md](https://github.com/trustmybot/tmb/blob/2ac0641a19632365305ac150ed3033a807f06ebe/docs/architecture/TRAJECTORY.md).

- **Built from git, never from the working folder.** A host program indexes each repo at the commit of its base branch, so its sessions read the same layer whatever is checked out; the `code-graph` command indexes the commit of the checkout it runs in, into a layer of its own ([Layers](#what-the-file-holds)); in a linked worktree that is the worktree's own HEAD, in its main checkout's graph file ([Schema](#schema)). The base branch's commit is the local branch's, or that of origin's copy when it is ahead. Fetching that branch from the remote is the host's part: code-graph runs no fetch.
- **One snapshot per repo, not history.** The graph holds each repo at one commit. On top sit overlays: one per open feature branch and one per open task ([Task overlay](https://github.com/trustmybot/tmb/blob/2ac0641a19632365305ac150ed3033a807f06ebe/docs/flows/2_CODE_GRAPH.md#task-overlay)). Git is the history store, and the graph can be rebuilt at any commit.
- **The commit is on the snapshot, not on each node.** A snapshot records the one commit it was built at. A node records its file and its lines. The graph links no commit to another and keeps no node's past.
  - **Example.** "Who calls `total` now?" is a graph question, answered at the snapshot's commit. "When did `total` change, and why?" is a git question.
- **The graph file is not committed with the code.** It is a cache built from a commit, and the commit names it. Checking out an older commit and indexing gives that commit's graph again.
- **It can always be rebuilt.** Everything except concepts, areas and named databases is derived from git. A rebuild throws the rest away, builds it again, keeps the three and re-checks the concepts and areas against the new graph. One whose code is gone is marked broken, never dropped. A deleted file loses the three, unless they were exported ([Exporting and importing what is declared](#exporting-and-importing-what-is-declared)).
- **One step per write.** An index reads and parses first, then applies the whole snapshot at once. A reader sees the old graph or the new one, never a mix.
- **The commit and the graph are written together.** The commit a repo is indexed at, and the indexer version it was built with, are stored with the graph in one step. So an absent or emptied file always reads as never indexed.
- **Issues and decisions are not in the graph.** The record already ties a commit to its task and its issue. A concept may name the design page it carries out, by the doc's path ([Concepts](#concepts)).
- **A symbol's answer names the issues that changed its file (trustmybot/tmb#470).** The symbol lookup joins them from the record when it answers, and nothing is stored in the graph. A task's commit names the files it changed, and the task names its issue. The answer lists at most the 5 newest issues, by when the task closed, each once.
  - **Example.** The planner looks up `chargeCard` in `src/pay/charge.ts`. The answer adds "Retry a declined card" and "Charge in the buyer's currency", the two issues whose tasks changed that file.
  - **Only the symbol lookup names them.** Search and scope answers hold many files, and the issues of each would pass the answer's cap.
  - **Edge case 1.** Three tasks of one issue changed the file. The issue is listed once, at its newest task.
  - **Edge case 2.** Git no longer has a task's commit. That task names no file, and its issue is left out.
  - **Edge case 3.** A task changed another function in the same file. Its issue is still listed: the join is by file. A join by the symbol's own lines is a possible later refinement.
  - **Edge case 4.** A task is read at its closing commit, compared with that commit's first parent. A task with several commits names only the files of its last one.
  - **Edge case 5.** One lookup reads only the repo's 200 newest closed tasks that have a commit, so its cost stays bounded. An issue whose tasks on the file all closed before those 200 is left out. Example: a file last changed 300 closed tasks ago names no issue.
- **Indexing is not part of the record.** The record holds no entry for an index run. The graph file keeps, for each repo, the commit it was built at, when, and what it holds.
- **It works offline.** Indexing needs no network. Search is by name and by the words in a name; search by meaning is left out ([MEMORY.md](https://github.com/trustmybot/tmb/blob/2ac0641a19632365305ac150ed3033a807f06ebe/docs/architecture/MEMORY.md#search)).
- **Edge case.** A newer code-graph made the graph file. The graph is refused, and the refusal says to update code-graph.

## Every function

Today the graph stores code at function level, and no function is left out. The depth it aims for is the named symbol, and what is stored below it today is to be removed ([Granularity](#granularity)).

- **Every function is a node, unnamed ones included**, in every language that has the lookup ([Languages](#languages)). Each symbol has an edge to what contains it: a function, a class or the file.
  - **What an unnamed function is.** A function written as a value with no name: an arrow function or a function expression in TypeScript and JavaScript, a `lambda` in Python. A nested helper that has a name is a named function, not this.
  - **Example.** In `items.map(x => x.price)` the callback is an unnamed function. Its node is named by where it is used, here the callback of `map`, or else by its line.
  - **Why it is a node.** A call made inside a callback needs an owner, and the count of functions can then be checked one to one against the compiler's list.
- **Unnamed functions never show to a reader.** They stay out of search, and a lookup names the nearest named function instead.
  - **Example.** A test calls `total()` inside `it("adds", () => { ... })`. The answer to "who calls `total`" names the nearest named function around the callback, not the callback.
  - **Its edges can leave the file.** Nothing in another file can call a function with no name, but the calls it makes can reach any file, so they need this owner.
- **A recall test holds it at 100%** ([Benchmark](#benchmark)).
- **Nothing is skipped in silence.** A file that could not be parsed is in the graph as a file marked so, and indexing prints how many there are. "Not parsed" means only a file in a language code-graph reads that failed to parse.
- **What the graph does not read is named and counted.**
  - **Example.** A lookup finds nothing. Its answer names the unread languages, so "not there" is never mistaken for "not read". A lookup of a file in an unread language says the file is there and its language is not read.
- **A minified file is kept as a file and not parsed**, whatever its name. The test is the one used by [GitHub Linguist](https://github.com/github-linguist/linguist), the library GitHub uses to tell a repo's languages and to mark vendored and generated files: lines that average more than 110 characters. The test runs on CSS, SCSS and Less files and on JavaScript files only, on every ending code-graph reads as JavaScript (`.js`, `.mjs`, `.cjs`, `.jsx`), since bundles ship under each of them; Linguist too runs it only on the endings it names as commonly minified, `.js` and `.css`. TypeScript is written by people and compiled, never shipped minified, so a `.ts` or `.tsx` file with long lines, such as an index of long re-exports, is parsed like any other (trustmybot/tmb#717).
  - **Why.** One bundle of one line can add thousands of functions and answer a search first.
- **A file larger than 1,000,000 bytes is kept as a file and not parsed**, in every language. Like a minified file, it is skipped by design, as indexing again cannot parse it.
- **A file nested deeper than 1,000 levels is kept as a file and not parsed**, in every language ([depth.rs](../rust/extract/src/depth.rs)). The levels are those of its syntax tree below the root, counted once per tree before anything else reads it. The layer's note says how many such files there are and names one.
  - **Why.** The readers of a syntax tree call themselves once a level, so a file of thousands of levels would overflow the stack, which ends the whole build and not that file alone. A build runs on a thread with a stack of its own, large enough for every language at the limit.
  - **What passes the limit.** Made-up or generated input, such as a chain of 16,000 `&&` in a compiler's own test. Of 20,695 files of 32 public repos in 14 grammars, two did, both generated test input of a code formatter; the deepest other one had 543 levels.
  - **Readers without a syntax tree have the same limit.** Past it a `package.json` or `tsconfig.json` read for imports counts as one that is not valid JSON, and a SQL statement whose chain of operands (`a AND b AND ...`, `1 + 1 + ...`, `SELECT ... UNION SELECT ...`) is longer is one not read; the other statements of its file are read. The data after a `COPY ... FROM STDIN` is no statement, so it is not measured.
- **A file's language comes from Linguist's data**, and the repo's `.gitattributes` wins. What happens to each file, what is left out by rule, and how a shared file ending is settled, are in [What is not read, and a file's language](#what-is-not-read-and-a-files-language).
  - **Example.** `Makefile` is Makefile by its name. `run` has no ending and starts with `#!/usr/bin/env python3`, so it is Python.

### Granularity

**The graph's depth is the named symbol**: a type, a top-level function, a method, a field, a global variable. A plan and a design speak of these, never of a line or a callback. A deeper graph is not a better one: each level below costs indexing time, storage and, in a dynamic language, a parser of its own, and no hypothesis reads it.

| Part | The rule | Why |
|---|---|---|
| Nodes | Named symbols. A function nested in another, and an unnamed function, is not a node; its calls belong to the named symbol around it | What a lookup, a search and a concept's anchor name |
| Edges | One relation per pair of named symbols, however many call sites make it | The planner asks what depends on X, and one caller is one answer |
| Unresolved calls | Counted per named symbol ([Edges on proof](#edges-on-proof)) | H3: a miss the graph reports sends the agent to a text search; a silent one does not |
| Rolled up | Files and areas | The map, a task's scope, and which area depends on which |

- **Example.** `checkout` calls `Cart.total` at three lines, and a callback inside `checkout` calls it once more. The graph holds two nodes and one relation, `checkout` to `Cart.total`.
  - **Edge case 1.** A helper `retry` is defined inside `chargeCard` and called only there. It is not a node; what `retry` calls is a relation from `chargeCard`.
  - **Edge case 2.** A decorator returns a wrapper defined inside it. The wrapper is not a node, and no edge leads into it ([The three states of a call site](#the-three-states-of-a-call-site)).
- **A call proven to run a nested function is a use of the named symbol around it.** In Python's type-based resolution, when a rule proves that a call runs one def nested in a function, or one lambda, the call's must edge ends at the nearest def around it that is a named symbol: a top-level function, or a method held by classes alone. It is an ordinary must edge, made once. The rules are in [the Python module's README](../src/languages/python/README.md).
  - **Example.** `def make():` defines `def inner():` and returns `inner`. In `use`, `run = make()` then `run()`: `run()` reaches `make`, and no edge leads into `inner`.
  - **Edge case 1.** No self edge. The call is written inside the named symbol around the target, as when `make` itself calls `inner` through a variable: no edge is added, since caller and target are one symbol, and the call is resolved ([The three states of a call site](#the-three-states-of-a-call-site)).
  - **Edge case 2.** No named symbol around the target, such as a lambda written at module level: nothing changes.
  - **Edge case 3.** A value no reading proves gains nothing: a factory whose two returns give different defs, a parameter, a name bound twice, or a def decorated otherwise than by `functools.wraps`.
  - **A call of a decorated def.** `@g` above `def f` rebinds `f` to `g(f)`, and `@g(args)` to `g(args)(f)`. When that result is proven to be a def nested in `g`, a wrapper, every call of `f` runs the wrapper, whose text is part of `g`: the call keeps its must edge to `f` and gains a further must edge to `g` ([A decorator's calls](#type-based-resolution-per-language)).
- **State.** Today every function is a node, nested and unnamed ones included, and they are hidden from answers ([Every function](#every-function)). Planned ([Planned](#planned)): they stop being nodes. Until then nothing new is built on them, and the relation-level scores already leave them out.
- **The rule for going deeper.** A level below the named symbol, or a new [complementary module](#complementary-modules-for-dynamic-languages), is added only when it improves an [outcome measure](#outcome-measures) of a hypothesis. A higher score per call site is not a reason.
  - **Example.** A Python module that followed decorators into the wrappers they return was built and retired. On 11 public repos it raised runtime recall by 3.5 points per call site and by about 1 point per relation between named symbols; most of that gain started in test files.
  - **Edge case.** The fixture module raised recall per relation by 6.5 points on the same repos, since it resolves calls between named symbols. It stays.
- **File level alone is too coarse.** A graph of which file imports which cannot say which symbol in the file is meant.
  - **Example.** `models.py` holds `User`, `Order` and `Invoice`. At file level a change to `Invoice` reaches every file that imports `models.py`. At symbol level it reaches the code that uses `Invoice`.
  - **Edge case.** The design's rule is about one method, "only an admin calls `deleteUser`". No file-level graph can check it, so H2 needs the method.
- **A method's edges need the type of the thing it is called on.** `user.save()` and `order.save()` are told apart only by type, which is why the language's own tool makes the edges ([Name-based and type-based resolution](#name-based-and-type-based-resolution)).
- **Nothing lower is a node.** A local cannot be reached from another callable, so no question across the code needs it ([Node labels](#node-labels)).
- **The scores follow the same levels.** An edge is scored as a relation between two named symbols, and between two files ([Benchmark](#benchmark)): built for Python's runtime recall; Planned for the compiler's ground truth and the other languages, which are scored per call site.

### Node labels

The graph uses one set of node labels for every language. Each language module maps its own syntax to them. The stored labels are this set, each stored under its name here in lower case. The lowest node is a callable or a field. Inside a function, only a function or a type declared there is a node ([Every function](#every-function)); every other name in it is a local.

| Node label | Meaning, in any language | A node |
|---|---|---|
| File | One source file. The physical container | Yes |
| Type | A named shape that holds members: a class, an interface, a struct, a trait | Yes |
| Function | A callable declared outside any type | Yes |
| Method | A callable declared inside a type. It may need an object or only the type | Yes |
| Constructor | The method that runs when an object is made | Yes, as a method |
| Accessor | A method that is called like a field: a getter or a setter | Yes, as a method |
| Unnamed function | A callable written as a value with no name | Yes, hidden: a function or a method, marked unnamed |
| Field | Data stored on a type or on each of its objects | TypeScript, JavaScript, Python, Java, Go, C, C++ and Rust. Read and write edges to a field ([Edges on proof](#edges-on-proof)): built for Python, TypeScript, JavaScript, Java, Go, Rust, C and C++. Planned (trustmybot/tmb#312): the other languages |
| Global variable | A constant or variable declared outside any type or function, each name a destructuring binds included | Yes |
| Data source | A place the code reads or writes data: a table, a bucket, a collection, a queue ([Data sources](#data-sources)) | A table, a database and a queue. Planned (trustmybot/tmb#398): a bucket and a collection |
| Setting | A key of a settings file, named by its path in the file, with no value ([Settings keys](#settings-keys)) | `.env`, INI, JSON, JSON with Comments, YAML and TOML files |
| Selector | A class or an id a stylesheet's rule selects by, `.card` or `#main` ([Stylesheet selectors](#stylesheet-selectors)) | CSS, SCSS and Less files, and the `<style>` blocks of HTML, Vue and Svelte files |
| Local | A variable, a parameter or a statement inside a callable; a name bound by a block, a loop or a catch at file level, when the language's scope rule hides it from the rest of the file | No |

- **Everything is a node, and the graph judges nothing.** A member is in the graph whether or not anything uses it. Showing it costs almost nothing; deciding which members matter would cost a judgment on every one.
- **What uses a symbol is read from its edges.** A symbol with edges from outside its type or file has users there. One with none has none yet.
  - **Example.** `Cart.total` has callers in three files, so a change to it reaches them. `Cart.recount` is called only inside `Cart`, so a change to it stays there. Both are nodes; the edges tell them apart.
  - **Edge case.** A static method is no different: `Cart.round(x)` may be called from anywhere, and its edges show from where.
- **A member is always inside its type.** A method, a constructor, an accessor and a field are never standalone nodes: each is held by its type and named through it, as `Cart.total`.
- **Why it stops at callables and fields.** A local cannot be reached from another callable, so no question across the code needs it.

How TypeScript and Python write each node label, what a resolution rule means by a class, where a symbol's lines start, and which names the language's scope rule makes global variables are in [Node labels: cases](#node-labels-cases).

### Languages

Each language is a module of its own. Every module answers the same questions for the engine, and one list names the modules, so adding a language touches nothing else. A language's parser loads only when a file in that language is read.

| Module | Every function a node | Lookup the way the language does it |
|---|---|---|
| TypeScript, TSX and JavaScript, one module | Yes | Yes |
| Python | Yes | Yes |
| Go | Yes | Yes |
| Java | Yes | Yes |
| Rust | Yes | Yes |
| C, C++ | Yes; a function that only a macro's expansion defines only under type-based resolution, from clangd's document symbols, since name-based resolution expands no macro ([Type-based resolution per language](#type-based-resolution-per-language)) | Yes |
| bash | Yes, each named function as its name, held by its file wherever it is written, proven one to one against shfmt ([bash](../src/languages/bash/README.md)) | No |
| SQL | Yes, each `CREATE FUNCTION` and `CREATE PROCEDURE` as its name's last part, held by its file or by the function that holds its string; in an `.sql` file one the parser reads in no dialect is named from its head alone, with no table edge; proven one to one against sqlglot ([SQL](../src/languages/sql/README.md)) | No |
| Perl | Yes, each named sub as `Package::name`, proven one to one against PPI ([Perl](../src/languages/perl/README.md)) | No |

Some modules read names and no code: settings formats ([Settings keys](#settings-keys)); CSS, SCSS, Less and the `<style>` blocks of HTML, Vue and Svelte files ([Stylesheet selectors](#stylesheet-selectors)); and HTML, whose file is a node and whose `class` and `id` attributes link it to selectors ([Markup that names a selector](#markup-that-names-a-selector)).

**Planned: code-graph's build holds no language.** Today every module in this table is built into the compiled code-graph. The plan is that the code graph in code-graph's build is a launcher, and each module is downloaded for the languages a repo holds ([The launcher and language modules](#the-launcher-and-language-modules)).

## Edges on proof

An edge is made on proof, and what is not proven is said so. The two errors do not cost the same. A wrong edge is checked when the agent reads the code it points to. A missed edge is rarely checked again, because the agent does not know it is missing. So a call the graph cannot resolve is reported as unresolved, never dropped in silence. Finding every real edge is the aim, not a promise: no static analysis finds every call a dynamic language makes ([References](#references)). Static analysis names the two kinds must and may; code-navigation tools show the same split as precise and search-based results ([References](#references)).

- **Must edges are the default.** A must edge is proven by the language's own binding of the name: the rules of the language, applied to the code as written, say the name points at that declaration. A wrong must edge is a bug.
  - **Example.** `cart.total()`, where `cart` is typed `Cart`. The language looks `total` up on `Cart` and finds `Cart.total`: a must edge.
  - **Edge case.** A must edge does not say every run ends in that declaration. When `cart` holds a `GiftCart` that defines its own `total`, the run takes `GiftCart.total`. The must edge to `Cart.total` is still right: it is what the name binds to, and what the agent must read first. The override is a may edge, below.
- **May edges raise recall.** Where the code allows a target that no proof picks, the graph adds a may edge to each possible target. Each carries the label possible and its candidate count, the number of may edges that call site has, shown as "possible, 1 of N". The count is never capped: a call with 30 candidates says 30, so the agent knows how much there is to check.
- **A may edge is never counted or shown as a must edge.** A lookup, a count or a score that does not ask for may edges gets must edges only. An answer that shows may edges lists them apart from the must edges, each with its label.
  - **Example.** "What uses `GiftCart.total`" answers with its callers by must edge, then, apart, the call `cart.total()` in `checkout`, labelled "possible, 1 of 1".
  - **Edge case.** A caller count on a symbol's card stays the count of must edges. The may edges are a second count beside it, never added to it.
- **The first may edges are dispatch to an override.** A method call through a value has a must edge to the method the value's class gives. At run time the value may be of a subclass that overrides the method, so each override in the repo gets a may edge. This is Class Hierarchy Analysis ([References](#references)). Built for Python, Java, Go, Rust and C++ in type-based resolution; Planned ([Planned](#planned)) for name-based resolution and for TypeScript, TSX and JavaScript.
  - **The rule.** The call has a must edge to `B.m`, and the value it is called on is typed as a class `S` of the repo: `B` itself, or a subclass that inherits `m`. Each class of the repo below `S`, at any depth, that defines its own `m` is a candidate, and the call gets a may edge to that `m`. When the tool gives no class for the value, `S` is `B`.
  - **Example.** `Shape.area` is overridden by `Circle` and `Square`. `def paint(s: Shape): s.area()` gets a must edge to `Shape.area`, and may edges to `Circle.area` and `Square.area`, each labelled "possible, 1 of 2".
  - **Edge case 1.** `self.render()` inside a method of `View`. `self` is a value, so each override of `render` below `View` gets a may edge. This is the common case: a base class method that calls a step its subclasses fill in.
  - **Edge case 2.** `super().area()` names the next class in line by rule, and `Shape.area(s)` is written on the class. Neither is picked by the value's class, so neither gets a may edge.
  - **Edge case 3.** A name-mangled method, `self.__check()`. Python rewrites the name per class, so a subclass cannot override it: no may edge.
  - **Edge case 4.** `class Ring(make_base()):`, or a parent class outside the repo. A class counts as below `S` only through parent classes the tool answers with one class of the repo. A parent the tool cannot name that way breaks the chain there, and classes reached only through it are no candidates.
  - **Edge case 5.** A subclass that inherits `m` and does not define it is no candidate: the must edge already names the method it runs. A subclass of it that defines `m` is one.
  - **Edge case 6.** A call that is unresolved gets no may edge by this rule, nor does an external call, with one exception: a method a class outside the repo declares, called on a value whose class has repo subclasses below it. When the value is typed as a class `S` of the repo that inherits the outside method, each class of the repo below `S` that defines its own `m` is a candidate; when it is typed as the outside class itself, each class of the repo that subclasses it, at any depth, through parent classes written in the repo, and defines its own `m` is one. A `typing` protocol counts a class that names it as a parent; a class that only matches its methods is no candidate. Example: `class Worker(Thread): def run(self)`, then `def start(t: Thread): t.run()` gets a may edge to `Worker.run`, labelled "possible, 1 of 1"; `class Idle(Thread): pass` defines no `run` and is no candidate. Either way the call site's state ([the three states](#the-three-states-of-a-call-site)) does not change: the external call stays external, with no must edge, and its may edges are never counted as one.
  - **Edge case 7.** A may edge the rule did not license, such as one to a method of a class not below `S`, is a bug, as a wrong must edge is.
  - **Java, Go, Rust and C++ find the candidates through their own tool.** The call is through an interface, a trait or a virtual method, and the candidates are each repo method that overrides or implements it. The call stays external when its method is declared outside the repo, such as `InputStream.read` or `fmt.Stringer.String`, and gets may edges to the repo's overrides. Java uses javac's `Elements.overrides` ([Java README](../src/languages/java/README.md#type-based-resolution-javac)). Go uses `types.Implements` over the repo's named types ([Go README](../src/languages/go/README.md#may-edges-dispatch-through-an-interface)). Rust joins rust-analyzer's SCIP impl symbols to the trait's full symbol, read from the `impl Trait for X` header ([Rust README](../src/languages/rust/README.md#type-based-resolution-rust-analyzer)). C++ uses clangd's `textDocument/implementation`, asked again for each overrider because clangd returns only direct overriders, and the type hierarchy for the receiver's class ([C++ README](../src/languages/cpp/README.md#may-edges)).
  - **Java edge case.** An abstract method, with no body, is no candidate.
  - **Go edge case.** A call on a value of a type parameter, a method expression, and a struct that embeds an interface get no may edge.
  - **Rust edge case.** A call on a concrete type that runs the trait's default method gets the same may edges as a call through the trait.
  - **C++ edge case.** A call on its own object inside a constructor or destructor gets no may edge, and neither does a call qualified with a class.
- **The second may edges are a call of a parameter.** A def that calls its own parameter, `callback()`, calls whatever its callers pass for it. No must edge is provable there, so the call stays unresolved, and each function, method or class the repo's callers pass gets a may edge. Built for Python, and for TypeScript, TSX and JavaScript ([May edges](../src/languages/typescript/README.md#may-edges)), in type-based resolution, and in name-based resolution for the default of a holder (the default of a holder, below); Planned ([Planned](#planned)) for the other languages.
  - **The rule.** The callee is a bare name the tool declares as a parameter `p` of a def `F` of the repo, the def the call is in or one around it, and the call has no must edge. Every call with a must edge to `F`, or a may edge to it by dispatch to an override, binds an argument to `p` by Python's rule: by position after the receiver the call binds, or by keyword. The argument is a candidate when it is a name or an attribute the tool reads, as if it were called there, to a function, a method or a class of the repo; An argument that reads to no such node and that the tool types as an instance of a class of the repo is a candidate too: the `__call__` that class defines or inherits, since calling an instance runs its class's `__call__` (Python's Data model, [Emulating callable objects](https://docs.python.org/3/reference/datamodel.html#emulating-callable-objects)); a union gives each member's. `p`'s default counts the same way, and a bare decorator line `@F` passes the def below it. The call gets a may edge to each candidate, labelled with their number, and keeps its state, unresolved.
  - **Example.** `def run(callback): return callback()`, called as `run(alpha)` and `run(callback=beta)`. The call `callback()` stays unresolved and gets may edges to `alpha` and `beta`, each labelled "possible, 1 of 2".
  - **Edge case 1.** An argument that is a parameter of its own def, `def outer(cb): run(cb)`, is followed to that def's callers: four steps at most, and a parameter reached again in no more steps than before ends the walk there.
  - **Edge case 2.** `p` bound again only after the call keeps its candidates: `def f(value): value = value()`, since Python binds the target once the call has run. `p` bound before the call (`cb = wrap(cb); cb()`), in a loop that holds the call too (`while True: p(); p = other`), by `del p`, or by `nonlocal` in a def inside `F` gives none, as does a call in a lambda, a nested def or a generator expression that may run after a later binding. `*args`, `**kwargs` and a method's receiver `self` or `cls` give none.
  - **Edge case 3.** A call site with a `*` or `**` argument that could fill `p` gives nothing. An argument `a or b` or `a if c else b` gives what each branch gives. An argument that is a call's result, `functools.partial(...)`, a literal, a subscript, or a name that reads to no node of the repo gives nothing, unless the tool types it as an instance of a class of the repo with `__call__` (edge case 8).
  - **Edge case 4.** An argument that is a lambda, or the name of a def nested in a function, gives the named symbol around it ([Granularity](#granularity)): `apply(lambda: 2)` written in `outer` gives `outer`, and the def the call `p()` is written in counts too, since it may recurse. A lambda written in a def's decorator, parameter default or annotation, or in a class's decorator or base list, is evaluated in the scope around that def or class, not in its body, so it gives the named symbol around that def or class: `@register(lambda: 1)` over a def nested in `outer` gives `outer`, not the decorated def. A lambda at a module's top has no named symbol around it and gives nothing, nor does one in the decorator, default, annotation or base list of a def or class there.
  - **Edge case 5.** A method's receiver is bound when it is called through an instance, through `super()`, as a construction `C(x)` of its `__init__`, or as a `classmethod`; not when called through its class, `C.m(obj, x)`. Whether it is a `classmethod` or a `staticmethod` is read from its own decorators wherever the call is written, so `R.from_call(top)` in another module binds `top` as in `R`'s own. A call of an instance, `obj(x)` or `C()(x)`, whose must edge goes to `__call__`, binds `x` after the receiver; `obj(x)` with no must edge to `__call__` binds nothing. Where the receiver cannot be told, as for a method called by a bare name, only an argument by keyword binds.
  - **Edge case 6.** A call that runs `F` without calling it by name, such as a decorated def whose wrapper is in `F`, passes nothing to `F`'s parameters.
  - **Edge case 7.** One candidate is "possible, 1 of 1", never a must edge: a caller added later may pass another.
  - **Edge case 8.** An instance passed, `run(Fixed(1))` with `class Fixed:` defining `__call__`, gives `Fixed.__call__`; an instance of a subclass that inherits it gives the base's `__call__`; a call whose return type is a union of two such classes gives both. A name or an attribute typed as an instance reads the same, and a value that reads to a function or a class keeps that answer, a class giving itself, not its `__call__`. An instance of a class with no `__call__`, of a class outside the repo, or whose `__call__` comes from outside the repo, a `Protocol` or the language's own callable kinds, and a value of unknown type or `Any`, give nothing. The call that runs the instance binds its arguments after the instance, so `fn()` in `def __call__(self, fn)` gets what that call passes.
  - **Callers through may edges.** A call with a may edge to `F`, by this rule or by a framework's may edge rule such as pytest's `parametrize`, is a caller of `F` too, when it runs `F` itself with the arguments written at it. The value that named `F` decides the receiver, not the callee, which is only a parameter's name: a function binds from the first argument; a method read through an instance after the instance; a method read through its class from the first; a class runs its `__init__` after the new instance; an instance runs its `__call__` after itself. Where the value does not tell, only an argument by keyword binds. Callers found so can make further callers, so the rule runs in rounds until a round adds nothing, with a fixed cap: the result is the same whatever order the files are read in, and the cap only bounds the work.
    - **Example.** `def run(cb, fn): cb(fn)`, `def each(fn): fn()` and `run(each, save)`. `cb(fn)` has a may edge to `each`, so it is a caller of `each` and binds `fn` to `run`'s `fn`, which `run(each, save)` fills: `fn()` in `each` gets a may edge to `save`.
    - **Edge case.** A lambda or a nested def passed gives the named symbol around it as a candidate (edge case 4), but the call runs the lambda or the def, never that symbol, so it is no caller of it: `apply(lambda g: g(), save)` in `outer` passes nothing to `outer`'s parameters.
- **The third may edges are a call of a parametrized test parameter**, Python's pytest module: a call `p()` of a test's parameter that a `pytest.mark.parametrize` mark fills gets a may edge to each def or class of the repo the mark lists for `p`, and stays unresolved. Its rule, example and edge cases are in the Python README, [A parametrized parameter](../src/languages/python/README.md#a-parametrized-parameter).
- **The fourth may edges are a call of an attribute that holds a callable.** A class that stores a callable in an attribute, `self.handler = handler`, and calls it, `self.handler(x)`, calls whatever was stored. No must edge is provable there when the stores differ, so the call stays unresolved, and each function, method or class a store can hold gets a may edge. Built for Python, and for TypeScript, TSX and JavaScript ([A call of a member that holds a callable](../src/languages/typescript/README.md#a-call-of-a-member-that-holds-a-callable)), in type-based resolution, and in name-based resolution for the default of a holder (the default of a holder, below); Planned ([Planned](#planned)) for the other languages.
  - **The rule.** The callee is an attribute `r.x` that no proof resolves, with no may edge yet, and the class `K` of `r` is known: `r` is the receiver parameter of a method of `K` (`self`, or `cls` in a `classmethod`), or the tool types `r` as an instance of one class of the repo or that class itself. Every store to `x` in `K`'s class tree, `K`, its bases and its subclasses in the repo, is read: `x = V` in a class body and `self.x = V` in a method through its receiver parameter. Each `V` is read as the parameter rule reads an argument, and a parameter of the storing method is followed to that method's callers as the parameter rule follows one, its default and constructions for `__init__` included. The candidates are the union over the stores; each is the call's candidate with the value that named it, so the call is a caller of it (callers through may edges, above). The call keeps its state, unresolved.
  - **Why it is a may edge.** An attribute holds only what was assigned to it, so the union of the stores over the class tree is every value it can hold, unless code outside the tree writes it: `obj.x = f` elsewhere, `setattr`, a decorator. The rule does not see those.
  - **Example.** `class Client:` with `def __init__(self, handler=default_handler): self.handler = handler` and `def send(self, x): return self.handler(x)`, and `Client(handler=log_and_send)`. `self.handler(x)` stays unresolved and gets may edges to `default_handler` and `log_and_send`, each labelled "possible, 1 of 2".
  - **Edge case 1.** A store in a base is read from a subclass's call, and a store in a subclass from a base's call. Two classes not in one tree that store the same attribute name are not mixed.
  - **Edge case 2.** An attribute that is a declared method, or a class body `x = f` that a proof resolves, keeps its must edge and gets no may edge. A subclass's own `x = g` leaves the base's call unresolved, with `f` and `g` as candidates.
  - **Edge case 3.** A store of a literal gives nothing, and so does a receiver of no known type, `super()` or a union.
  - **Edge case 4.** A function stored on the class itself, in its body or through a `classmethod`'s `cls`, is bound to the instance it is read through, so the call passes it its arguments after the instance: it is a candidate, but the call is no caller of it for the parameter rule.
  - **Edge case 5.** A stored instance of a class of the repo with `__call__` gives that `__call__`, as the parameter rule's edge case 8 reads it: `def __init__(self, wait: Callable[[object], int] = Fixed(0)): self.wait = wait` with `Retrying(wait=Fixed(1))` gives `self.wait(state)` a may edge to `Fixed.__call__`, from the default and from the caller's argument alike.
- **The fifth may edges are a call of a value typed as an instance.** Calling an instance runs its class's `__call__` (Python's Data model, [Emulating callable objects](https://docs.python.org/3/reference/datamodel.html#emulating-callable-objects)). Where the tool's type names the class but no proof over every binding does, the call stays unresolved and gets a may edge to that `__call__`. Built for Python in type-based resolution; Planned ([Planned](#planned)) for the other languages and for name-based resolution.
  - **The rule.** The call has no must edge, and no may edge from the rules before it: dispatch to an override, a call of a parameter or a call of an attribute. Its callee, a bare name or an attribute `r.x`, is typed by the tool where the call is written as an instance of a class of the repo with `__call__`, each member of a union, a `Self` type taken as its class. Each such class gives the `__call__` Python's attribute lookup finds on it, its own or a base's. The call is a caller of that `__call__` for the parameter rule, binding its arguments after the instance, whatever `r` is.
  - **Why it is a may edge.** An instance of a subclass may run its own `__call__`, so the type names what may run, not what must.
  - **Example.** `class Step:` with `def __call__(self, fn): fn()`, and `def run(steps: list[Step | Hook]): for step in steps: step(save)`. `step(save)` stays unresolved and gets may edges to `Step.__call__` and `Hook.__call__`, each labelled "possible, 1 of 2", and `fn()` gets a may edge to `save` by the parameter rule. `self()` in a method, a local assigned from a call annotated with such a type, and an attribute a class declares by its annotation alone read the same way.
  - **Edge case.** A value of unknown type or `Any`, an instance of a class outside the repo or with no `__call__`, a `__call__` from outside the repo or from a `Protocol`, and a function or a bound method give nothing; so does each member of a union that is none of the repo's instances with `__call__`. A call another rule already named candidates for keeps them and gets none from this rule.
- **The sixth may edges are a call of a local bound once.** A local bound once, by a `const` with a value, or by a `let` or `var` declared with no value and assigned exactly once in the same function, holds only that value, so a call of it calls what the value gives. When no must edge is proven, the call stays unresolved and each function, method or class the value gives gets a may edge, read as the other rules read a value: through parentheses and type assertions, both sides of `??`, `||` and a conditional, a `const`'s value, and the `return` expressions of a function of the repo a must edge calls. Built for TypeScript, TSX and JavaScript in type-based resolution ([A call of a local bound once](../src/languages/typescript/README.md#a-call-of-a-local-bound-once)); Planned ([Planned](#planned)) for the other languages and for name-based resolution.
  - **Why it is a may edge.** A side of `a ?? b` that gives nothing, such as a value read from a parameter's property, takes nothing from the other side's candidates, so the value proves what may run, not what must.
  - **Edge case.** A parameter, a destructured name, a local bound twice or with a compound operator, and a value the reading does not prove give nothing; so does a call that already has a may edge from another rule.
- **The default of a holder is read in name-based resolution too.** A holder is a function's parameter, a class's field or a constructor's parameter property. One written with a default value that names a function, a method or a class of the repo holds that value until it is given another, so a call of the holder may run it. The call stays unresolved and gets a may edge to it, under the rule of the holder: a call of a parameter, or a call of an attribute that holds a callable. Type-based resolution reads the default beside what the callers pass and what is stored; name-based resolution reads the default alone, so its one candidate is "possible, 1 of 1" whatever else the repo passes. Built for TypeScript, TSX and JavaScript ([By name](../src/languages/typescript/README.md#by-name-the-default-of-a-holder)) and for Python; Planned ([Planned](#planned)) for the other languages in name-based resolution.
  - **Example.** `constructor(private readonly run: typeof load = load) {}` and `this.run()` in a method `send`: the card of `load` lists `send` among its possible callers, "possible, 1 of 1".
  - **Edge case.** `run: typeof load` with no default gives no edge: a name in a type says what may be called as `load` is, not that the holder holds it.
  - **In Python.** A holder is a parameter with a default, keyword-only or not, or an attribute `self.x` of the method's own class. The attribute's value is the one `__init__` stores in it, the default of a parameter `__init__` stores, else what the class's body gives it once: `x = fn`, `x = staticmethod(fn)` or a dataclass's `field(default=fn)`. In a `classmethod` only the class's body counts. The rule is `parameter` or `member`, as in TypeScript. For example, `def __init__(self, clock=now): self.clock = clock` and `self.clock()` in a method `run`: `run` is a possible caller of `now`.
  - **Edge case in Python.** None is given for a default that is `None`, a lambda, a call's result, data, or a name nothing proves to be a function, a method or a class; for a parameter its function binds again; for an attribute `__init__` stores twice, or stores from a parameter with no default; and for one inherited or read on another object.
- **A Python name with several bindings gives a may edge to each definition it can mean.** Where more than one thing a module binds a name to can hold at a use, no must edge is proven, and each function, class and variable of the repo the name can mean there gets a may edge, rule `several-bindings`. It holds for a call, a decorator, a base, a value read and an import, and for what a file does with a name it imports so, under another name too. The parser finds which bindings can hold, so an import's and a read's may edges are the same by name and by type; a call has them where no language's tool answers it. The rule is in the [Python README](../src/languages/python/README.md#what-it-reads).
  - **Example.** `compat.py` has `try: from fastlib import quick` and `except ImportError: def quick(x): …`, and `app.py` has `from compat import quick` and `run(quick)`. With `fastlib` outside the repo, the import and the read each have a may edge to the `def`, "possible, 1 of 1", so `dead` does not list `quick` as unused.
- **A module read as a whole gives a may edge to each of its exports, in TypeScript, TSX and JavaScript.** `ns[key]`, with `ns` a namespace import and a key the code computes, may read any export, so no must edge is proven and each function, class and variable the module exports gets a may edge of kind `references`, rule `whole-module`, from the symbol that owns the read. The exports are those the file gives, through `export * from` and `export { a as b } from`. The parser finds the read, so by-name and type-based resolution give the same edges.
  - **What reads a module as a whole.** A computed key, through parentheses and casts too, `(ns as any)[key]`; the namespace as a value of its own, `Object.values(ns)`, `f(ns)`, `[ns]`; a rest element or a computed key in a pattern given it, `const { a, ...rest } = ns`; and a copy, `{ ...ns }`. The same holds for a name that holds the module: `const m = ns`, `const m = await import(p)`, `const m = require(p)`, and, for a computed key alone, a namespace the file imports by name, as `export * as ns from "./m"` gives it.
  - **What names its exports instead** reads those alone, each by a `references` edge: `const { a, b: c } = ns`, `({ a } = ns)`, a parameter's default, `ns["a"]` and `(ns as any).a`. A `const api = { ...ns }` that its file does not export and reads only as `api.a` reads those members alone.
  - **Example.** `import * as tags from "./tags"` and `return tags[name]` in `render`: each export of `tags.ts` has `render` among its possible callers, "possible, 1 of 8", so `dead` lists none of them as unused. A function `tags.ts` does not export stays listed.
  - **Edge case.** `ns[key] = f`, `typeof ns`, a comparison and `export { ns }` read no export. A name that hides the import reads nothing of it. A load read where it is written, `(await import(p))[key]`, makes no such edge yet.
- **Other may edges are Planned** ([Planned](#planned)): a callable stored in an attribute of a receiver whose class is not known, or in a container, a parameter used as a receiver (`p.m()`), and a class that fits a protocol without naming it. A call the tool answers with several declarations it proves, such as a union, keeps a must edge to each today ([from the tool's answer to an edge](#type-based-resolution-from-the-tools-answer-to-an-edge)); labelling those "1 of N" is Planned too.
- **A read or a write of a field links to the field, on the proof a call needs.** A `reads_field` or `writes_field` edge goes from the symbol that owns the access, as it would own a call there ([Who owns a call](#who-owns-a-call)), to the field's node ([Node labels](#node-labels)). `self.x` or `cls.x` in a method links when the method's class, or a class it inherits `x` from, holds `x`; `C.x` on a class's own name links to `C`'s field. Any other `obj.x` links only when `obj`'s class is proven: in type-based resolution by the tool's answer for `x`, in name-based resolution by the rules that prove a receiver's class for a method call. A field is never linked by its name alone, and an unproven access makes no edge and is not counted as an unresolved call. A write is an assignment's target (`self.x = v`, `self.x: T = v`, each name of a tuple of targets), an augmented assignment's (`self.x += 1`) and what `del` deletes (`del self.x`); every other access is a read. Repeated accesses of one field on one line of one symbol are one edge. Built for Python, by name-based and type-based resolution ([the Python README](../src/languages/python/README.md#what-it-reads)), for TypeScript, TSX and JavaScript, whose forms and limits are in [the TypeScript README](../src/languages/typescript/README.md#which-field-an-access-reads-or-writes), and for Java, Go, Rust, C and C++ (the next rules); Planned (trustmybot/tmb#312) for the other languages.
  - **Java: a field of a class, an interface, an enum or a record.** A name or a member access that the assignment operators or `++` and `--` change writes the field; any other reads it. By name the edge is made for a simple name or `this.x` inside the class, in a class inside it and in one below it whose supertypes are all known, for `super.x`, and for `Type.x` of a static field. `value.x` is linked where javac proves the value's type. A field's own declaration with a value is no write. What is proven and what is left out are in [the Java README](../src/languages/java/README.md#what-it-reads).
    - **Example.** `void add(int v) { items.add(v); count += v; }` in `Cart` gives `Cart.add` a `reads_field` edge to `Cart.items` and a `writes_field` edge to `Cart.count`. In `Cart(int count) { this.count = count; }` the write is of the field and the name on the right is the parameter.
  - **Go: a field of a struct type at package level.** `v.x` links to the field of the struct that declares it, so a promoted field to the embedded struct's ("Selectors", "Struct types"). By name `v` is a method's own receiver; in type-based resolution it is any value go/types gives a type. The key of a composite literal, `T{x: v}`, writes the field, and a literal with no keys names none. `v.f()` on a field that holds a function is a call and no read. More is in [Go's README](../src/languages/go/README.md#what-it-reads).
    - **Example.** With `type Base struct{ total int }` and `type Cart struct{ Base; count int }`, `func (c *Cart) Add() { c.total = c.count }` gives `Cart.Add` a `writes_field` edge to `Base.total` and a `reads_field` edge to `Cart.count`.
  - **Java: a read of a constant is a `reads_field` edge.** A Java constant is a field, `static final`, an interface's or an enum's, so its read is a field read and no `references` edge. The language's rules prove it, by either strategy: a simple name inside a type that declares or inherits the constant, `Type.NAME`, and a name a static import gives, where the type, of the same file or of another, is found by its canonical name and declares or inherits the constant. A name a parameter, a local, a lambda's parameter or a pattern variable shadows makes no edge, and a symbol has one edge to a constant, however often it reads it. What is proven and what is left out are in [the Java README](../src/languages/java/README.md#what-it-reads). Left out by name, and proven by javac where it finds every type involved: a read inside a type with a supertype outside the repo, which may have a member of the name; `Type.NAME` in a file with an on-demand static import of a type outside the repo; and a `case` label. Left out by both: a type with two possible declarations.
    - **Example.** `static final int LIMIT = 10;` and `int room(int used) { return LIMIT - used; }` in `Cart` give `Cart.room` a `reads_field` edge to `Cart.LIMIT`; `Rates.TAX` read in `Cart.taxed`, with `Rates` in the same file, in the same package or imported, gives one to `Rates.TAX`, as `TAX` does under `import static shop.Rates.TAX`. In `int f(int LIMIT) { return LIMIT; }` the name is the parameter: no edge.
  - **Rust: a named field of a struct or a union.** Name-based resolution proves `self.x` in the type's own implementations, and the fields a struct expression or a struct pattern names. rust-analyzer proves any other `v.x`, through a reference or a `Box` too. A struct expression writes the fields it names, `T { x: v }` or `T { x }`, and `..base` names none; a pattern reads them. `&mut v.x`, a method called on the field and a write below it, `v.x.y = 1`, read `x`. What is not read is in [the Rust README](../src/languages/rust/README.md#what-it-reads).
    - **Example.** `fn add(&mut self, v: u32) { self.items.push(v); self.count += 1; }` in `impl Cart` gives `Cart.add` a `reads_field` edge to `Cart.items` and a `writes_field` edge to `Cart.count`, and `Cart { items, count: 0 }` in `make` gives `make` a `writes_field` edge to each.
  - **C and C++: the field is that of the type the object is declared with.** `p->x`, `v.x`, `this->x`, `C::x` and, in a C++ member function, `x` alone link to the field of the structure, union or class, or of a base of it in the repo. clangd's answer decides where it gives one. Where it gives none, and in name-based resolution, the type is that of a declaration the code names: a variable or a parameter, a member, or a cast. An initializer that names the field writes it: `.x = v` and a constructor's `x_(v)`. Left out: an access in a macro's definition, a variable of a namespace, and in C++ the name a call calls. The forms and the limits are in [the C README](../src/languages/c/README.md#reads-and-writes-of-a-field) and [the C++ README](../src/languages/cpp/README.md#reads-and-writes-of-a-field).
    - **Example.** `void add(struct jar *p) { p->count++; p->items[0] = 1; }` gives `add` a `writes_field` edge to `jar.count` and a `reads_field` edge to `jar.items`. With `void *p`, neither is made by name.
  - **Example.** `def add(self, v): self.items.append(v); self.count += 1` in `Cart` gives `Cart.add` a `reads_field` edge to `Cart.items` and a `writes_field` edge to `Cart.count`. The card of `Cart.items` lists `Cart.add` among its readers; the card of `Cart.add` lists the fields it reads and writes, apart from its callees.
- **A name read as a value, not called, is a `references` edge.** The rule is the same for every language: any use of a name as a value, such as an argument, an operand, an element, an assigned, default, returned or thrown value, a condition, a loop's iterable, a hole of a template or an f-string, or the object of a member read or an element access, makes a `references` edge from the symbol that owns it to the variable, the function or the class the name binds to, on the proof a call's name needs. A callee, a target of an assignment, a key's name and a name in a type or an annotation are no such use, and a name bound nearer hides the file's. A symbol has one edge to a target, however often it reads it. It is no call: it has no call state and is never counted as one, and an unproven one makes no edge and is not counted among the unresolved calls. A symbol's callers, its tests, its impact and dead code count it as they count a call. `impact` and `tests_for` go on from a variable that holds a function to the symbols that reference the variable, and label that hop. Built for TypeScript, TSX and JavaScript (trustmybot/code-graph#66, trustmybot/code-graph#76), for Python, for Rust and for Go; for Java, built for a method reference alone (below), since a Java constant is a field and its read a `reads_field` edge; the other languages do not have it yet. Type-based resolution takes these edges by name, and asks the language's tool about a member: the compiler in TypeScript, TSX and JavaScript, Pyrefly or ty about a method in Python, and javac about a method reference in Java.
  - **TypeScript, TSX and JavaScript.** A use is also a spread, an object's property value, a `case`, a hole of JSX, an arrow function's body, a computed key and the index of an element access.
  - **A function written or read as a value, in TypeScript, TSX and JavaScript, is used where it is written.** A named function gets a `references` edge from the symbol that owns the value position, by name and with type-based resolution alike ([function_values.rs](../rust/extract/src/typescript/function_values.rs)), when it is:
    - the value itself: an argument, a returned, thrown or default value, the right side of an assignment, a hole of JSX;
    - an element or a member of an array or object literal in such a position, at any depth, a method and an accessor included, or a side of `?:`, `||`, `&&` or `??` there;
    - declared inside a function or a block, as a local class may be, when its name is read as a value there;
    - an element, a member or a side, as above, of the initial value of such a local variable: the edge comes from each symbol that reads or calls the variable. One read uses every function the variable holds, as a read of a file's variable does.
    - **Example.** `function listen(port) { const onEnd = () => {}; port.once("end", onEnd); return { onEnd, close() {} }; }` gives `listen` one edge to `onEnd` and one to `close`.
    - **Edge case.** None of these is such a use: a function only called, which has its `calls` edge; one that only itself reads; a member of a literal whose local variable nothing reads; a function that a class's field or a file's variable holds, which is used where that holder is; and one a CommonJS file exports in place, `exports.f = () => 1`, which is an export.
    - **Limits.** A function with no name of its own gets no edge, since no listing shows it. A local name is looked up as a call's is, so a `var` read outside the block that declares it, and a name another `case` declares, are not followed. Name-based resolution makes no edge to a function expression called where it is written, `(function boot() {})()`, so dead code lists `boot`; type-based resolution links that call.
  - **A method read and not called, in Python.** `register(self.handler)` and `f = cls.finalize` each give the symbol that owns the read an edge to the method. The proof is the one a call written there, `self.handler()`, needs: name-based resolution follows `self`, `cls` and a class's own name, and the first class in the lookup order that has the name decides; type-based resolution also takes the tool's answer for any other receiver, `app.handler`. A name that a class body, an annotation or a method's assignment on `self` binds otherwise gives no edge to the method, even where a method of the class has it too. No edge either comes from a write, `self.handler = other` or `del self.handler`, or from the target of a loop, a comprehension or a `with`, `for app.handler in xs`, which binds the name: an access of a field there is still a read of the field.
    - **An unproven read.** `ticket.token` where nothing proves the class of `ticket` makes no edge. When a method or a property of the repo's Python code has that name, the read is kept as an unresolved reference, as an unproven read of a member is in TypeScript and Java: a card counts it with the others to its name, and the dead-code listing counts it beside the unresolved calls. It is no call, and no count of calls has it. A symbol has one such reference for a name, however often it reads it. A name that only a field, a function or a class of the repo has is not kept.
    - **What is settled, and not kept.** A read on a module or on a name imported from outside the repo, on a built-in or a literal of one (`str.title`), and on `self`, `cls` or a class's own name when the class and every class above it are of the repo and so are known to have the name or not; where the class inherits from one outside the repo and does not define the name, the read is kept. In type-based resolution Pyrefly or ty also settles a read it finds outside the repo, `path.name` with `path: Path`. It does not when the value may be of several types and one of them is not known or is of the repo. Neither tool's answer links a property, so a read of one on a value the tool types as its class, `ticket.token` with `ticket: Ticket`, is kept.
    - **A property read on `self` or `cls`** is a read of its getter, by the same proof: `self.token` gives one `references` edge to the getter of the first class in the lookup order that has the name, by name and with either tool. So does `Ticket.token`, on the class's own name. A property is a method under a decorator whose name ends in `property`, such as `@property` or `@cached_property`; its `.setter` and `.deleter` are not read. The class that defines it gives no edge when its body binds the name to anything else, or to two getters. An assignment on `self` in that class runs a `@property`'s setter and leaves the edge; it replaces the value of any other, such as a `cached_property`, which then has none.
      - **Overrides.** The value of `self` may be of a class below, so each class of the repo below the reader's, at any depth, that defines the name as a property or a method itself gets a may edge, rule `override`, as a call on `self` gives. So it is for a method read there with no call, `register(self.handler)`, by name and with either tool. A read on the class's own name gives none.
      - **A name kept to its class.** Python rewrites `self.__token` for the class it is written in, so only that class is looked in, for a property and for a method, and no override is possible.
      - **Limits.** `super().token` is an unproven read. So is a property read on any other value. A property below that overrides a field is no candidate of a read of the field. A setter or a deleter has no edge from a write; the dead-code listing takes a use of any part of a property for a use of each.
  - **A member read and not called, in TypeScript, TSX and JavaScript.** `el.on("open", this.onOpen)`, `this.onOpen.bind(this)` and `{ open: this.onOpen }` each give their function an edge to `onOpen`. Such a read is proven exactly when a call written there, `this.onOpen()`, is: name-based resolution follows `this`, a receiver whose class is written and a class's own name, and type-based resolution takes the compiler's answer, which also proves a namespace's member (`consts.SQL`) and a string key (`shop["onOpen"]`). A read of an accessor is an edge to it, and to its getter when it has a setter too: the two are two methods of one name, a call of which stays unproven. The callee of a call, `this.onOpen = f`, `delete this.onOpen` and `x.constructor` are no such read.
    - **Edge case.** `shop.onOpen` where nothing proves the class of `shop` makes no edge. When a function, a method or a class of the repo has that name, the read is kept as an unresolved reference: a card counts it with the others to its name, and the dead-code listing counts it beside the unresolved calls. In a list that is cut, calls come before such reads.
    - **A member known to hold no function is settled.** `a.status` with `a: Reply` and `interface Reply { status: number }` is no use of a method `status`, so its read is not kept. Type-based resolution settles a read when the compiler declares the member, in the repo or outside it, with a type no function has; `any`, `unknown`, `object`, `{}`, a type parameter with no bound, alone or in an intersection, a type that extends `Function` and a function type, `onOpen: () => void`, may hold one, so such a read is kept. Name-based resolution settles one when the receiver is typed as, or names, a class, an interface, an object type's alias or an enum of the repo that declares the member, itself or through what it extends, with a type its own file shows to be data; a type it imports, other than the receiver's, is not followed. A field that the class of `this` itself declares with no function as its value is never kept.
  - **Python.** What a use is, whose names hide the module's and when a binding is proven are in [Python's README](../src/languages/python/README.md#what-it-reads). A name reached through an imported module is read as an imported name is: after `import conf`, `conf.RATE` references `RATE` of `conf.py`. `conf.total()` is a call of `total` and no read, which name-based resolution links too. A class reached so, as the base in `class A(conf.Shop)` or in the call `conf.Shop.make()`, is linked as `Shop` is after `from conf import Shop`.
  - **Rust.** One name read as an expression references the `const`, the `static`, the function or the tuple struct that the file's scopes prove for it, by the lookup a bare call uses: the items of each block around it, then those of its module, the file's or an inline `mod`'s own. A parameter, a `let`, a pattern's binding (a match arm, `if let`, `for`, a closure's parameter) or a generic parameter of the name anywhere in the function around it hides the items; a match arm's guard binds nothing. `static HOOKS: &[fn()] = &[hook_a, hook_b]` gives `HOOKS` an edge to each function, and `for hook in HOOKS` gives its function one to `HOOKS`. A name in a macro's input is a read by its shape alone, as a call there is: it makes a may edge of kind `references`, rule `macro-input`, to the function, the `const` or the `static` the scopes give, and no must edge. A name another file declares is read across files, by either strategy: through a `use`, `use rates::RATE;` then `RATE`, and through a module's path, `rates::RATE`, `crate::…`, `self::…` or `super::…`, each `mod` and each `use` that gives the name again followed to the one declaration. A name a glob import gives from another file, one with two declarations, a module placed by `#[path]`, a file whose `mod` line a macro may write and another crate, of the same workspace too, make no edge. A call of a function another file declares, `helper(1)` or `rates::helper(1)`, is resolved by that same lookup in name-based resolution, and unresolved where it proves nothing. A macro written as a statement hides a name only where it may declare an item, and a glob of a module of the same file, `use super::*;` in a test module, gives what that module has where nothing else may. An item under `cfg` hides no other of its name, for a read as for a call, unless the `cfg`s around the use prove the item's. What is a use and what is left out are in [Rust's README](../src/languages/rust/README.md#what-it-reads).
  - **Go.** A read links to the package-level `var`, `const` or function of that name the same file declares, else to the one another file of the package declares; `pkg.Name` links to that of an imported package of the same module. What a use is and which names hide it are in [Go's README](../src/languages/go/README.md#what-it-reads), and so is [how another file's name is proven](../src/languages/go/README.md#a-name-another-file-declares). For example, `var HOOKS = map[string]func(){"a": hookA}` and `func Fire(name string) { HOOKS[name]() }` give `HOOKS` an edge to `hookA` and `Fire` one to `HOOKS`. With `const Rate = 3` in one file, `return Rate` in another file of its package and `return pkg.Rate` in a package that imports it each give an edge. A name more than one file of the package may declare, as under build constraints, and an exported name in a file with a dot import give none by name. Type-based resolution links them, and a method value (`t.M`, `T.M`), to [the declaration the type checker names](../src/languages/go/README.md#type-based-resolution-gos-type-checker), which for a name declared once per build is the default build's. Not built: a read of a name of another module, one of the same repo included (`replace` and `go.work` are not read).
    - **An unproven read.** By name, `mux.Handle("/", s.serve)` makes no edge, since a method value and a read of a field look the same. When a method of the repo's Go code has that name, the read is kept as an unresolved reference, as Python's is: it is no call, no count of calls has it, and a symbol has one for a name. So are a method expression, `T.serve`, and a read of a field that shares a method's name. A name that only a field, a function or a type has is not kept, nor is `pkg.Name` of an imported package or a field that the type of the method's own receiver declares, which are settled.
    - **Limit.** Where Go's type checker ran, no such read is kept. It links each method value it proves, and does not say of the others which are fields. So a method read only in a file the default build leaves out, or in a package that could not be loaded whole, is listed as unused with no unresolved use.
  - **Java.** A method reference passes a method as a value (JLS 15.13): `Cart::helper`, where `Cart` is a type of the same file, or of another found as for a constant, and `this::run` make a `references` edge to the method, on the proof a call of it by that name needs ([the Java README](../src/languages/java/README.md#what-it-reads)). Every other reference to a method, such as one on a value, `other::get`, and one to an overloaded or an inherited method, makes the edge in type-based resolution, where javac says which method it names; by name it is kept as an unresolved reference when the repo has a method of the name. One to a constructor, `Cart::new`, goes to the class and to the constructor javac names; by name it makes none.
  - **Example.** `export const MACHINE_CHECKS = [{ run: oldBuildChecks }]` and `function runChecks() { return runEach(MACHINE_CHECKS); }` give `MACHINE_CHECKS` a `references` edge to `oldBuildChecks` and `runChecks` one to `MACHINE_CHECKS`. A test that calls `runChecks` is a test of `oldBuildChecks`, its hop "held in MACHINE_CHECKS, referenced by runChecks". A function written in an object's value, `const HOOKS = { start: () => 1 }`, is used when `HOOKS` is referenced or, for a field, read.
  - **A variable is read in its own file as in another.** `const RUN_SQL = "SELECT id FROM runs"` and `` function live() { return `${RUN_SQL} WHERE live`; } `` give `live` an edge to `RUN_SQL`. A local variable or a parameter named `RUN_SQL` hides it. A property key, the target of an assignment, a name in a type, as in `typeof RUN_SQL`, and the export of a variable by its own file read nothing.
  - **Edge case 1.** `self.items.append(v)` and `self.d[k] = v` change the object the field holds, not the field: each is a read of the field. In callee position only the field is read: `self.items.append(v)` reads `Cart.items`, and `self.save()` is a call of the method `save`, no field access.
  - **Edge case 2.** A property, a method or a nested class is never a field target; a proven read of a method or a property in Python, not called, is a `references` edge to it ("A method read and not called, in Python", above). In type-based resolution, where the tool names a property, `cart.total` is a call of its accessor method, `Cart.total`; name-based resolution cannot tell a property from a field by name, so it makes no such call edge there.
  - **Edge case 3.** `def checkout(other): other.items` with no type for `other`, and `Shelf.items` beside `Cart.items`: no edge, since nothing proves `other`'s class, and a field of the same name on another class is never a candidate.
- **A use of a type is a `uses_type` edge, in TypeScript, TSX, Python, C, C++, Go, Rust and Java.** It goes from the symbol that writes the type to the interface, type alias, enum or class the name binds to (trustmybot/code-graph#76), and it runs nothing. In TypeScript, a use is a type name in the annotation of a parameter, a return, a variable, a field or a property; a type argument (`Map<string, Row>`, `f<Row>()`); `as`, `satisfies` and a type guard; the body of a type alias or an interface; `implements I` and an interface's `extends`; `ns.Row` through a namespace import; and `typeof X` in a type, whose target is the value `X`. An enum's member, `Color.Red`, is a use of the enum. A class's own `extends` is no such use: it has its `instantiates` edge.
  - **In Go, Rust and Java** a use is a type name in a parameter, a return type, a field, a variable, a type argument, a bound, a cast or a type test, and in the body of a type alias. The edge starts at the innermost symbol around it: for a field, the type that declares it, not the field's own node.
    - It goes to the type each language's own lookup of a name proves, the one that finds a value or a call another file declares: Go's package and imports, Rust's scopes, `use` items, globs that one source alone answers, paths and the workspace's crates, Java's canonical name and inherited member types, and javac's answer where only it can prove the type. Each language's uses, and what makes none, are in its README ([Go](../src/languages/go/README.md#what-it-reads), [Rust](../src/languages/rust/README.md#what-it-reads), [Java](../src/languages/java/README.md#what-it-reads)).
    - A use that is an edge of another kind has no second one: `new Row()` in Java, a conversion `Row(x)` in Go and a tuple struct's `Row(1)` in Rust are calls. A literal that is no call, `Row{}` in Go or `Row { id }` in Rust, and an array or a class literal in Java, `new Row[3]` and `Row.class`, are uses.
    - In Java a type named before a dot is one too, beside the edge of the member: `Row.help()` is a call of `help` and a use of `Row`, also where the call is not resolved. TypeScript and Python, where a class is a value, have a `references` edge to it there.
    - A Go method's receiver and the type a Rust `impl` is for say where the method lives, and are none.
    - For example, `func Price(r pkg.Row) int` gives `Price` an edge to `Row`, and so does `fn price(r: &rows::Row)` in Rust. `func Same[Row any](r Row) Row` gives none.
  - **Python.** A use is a class named in the annotation of a parameter, a return, a variable or a field, in a type argument there, in the body of a `type` statement, in a type parameter's bound, or in a string where a type stands: `r: "list[Row]"`, `cast("Row", x)`, `class A(Repo["Row"])`. The edge goes from the function, class or variable that writes it to the class its scopes or its imports prove. `Outer.Inner` is a use of the nested class, and `Color.RED` in a `Literal` one of `Color`. A name a type parameter or a nearer binding hides, a `TypeVar`, a class that each branch of an `if` declares, and a string in a `Literal` or in the metadata of an `Annotated` make none. What is no annotation keeps its own edge: `isinstance(x, Row)`, `ROWS = list[Row]` and `cast(Row, x)` read `Row` as a value, a `references` edge. Not built: an edge to an alias, `Rows = list[Row]` and then `r: Rows`, which names a variable. More is in [Python's README](../src/languages/python/README.md#what-it-reads).
  - **C and C++.** A use is a structure, union, class, enumeration or typedef named in a parameter, a return, a field, a variable, a template argument, a cast, a `sizeof`, a compound literal, the body of a typedef or a `using`, or a C++ base clause. The proof is a declaration in the file itself or in a header of the repo it includes, found by the scopes of the language. A typedef or a `using` that is another name of one type, `typedef struct crop crop_t;`, is followed to that type; one of a type made from it, `struct crop *`, makes no edge. A name two headers may give, one a macro has, and one declared or included under a condition (`#if`) the use is not under make none. A construction, `new T`, `T(x)` or `T x;`, is a call and gets no second edge. The lookup is in [C's README](../src/languages/c/README.md#uses-of-a-type) and [C++'s](../src/languages/cpp/README.md#uses-of-a-type).
  - **A heritage clause marks its edge.** The edge of a type a class `implements` or an interface `extends` has the hint `<heritage>` in place of a module, so `kind = 'uses_type' AND hint = '<heritage>'` selects the types above a type. `class Disk implements Store<Row>` marks its edge to `Store` and not the one to `Row`. A type a symbol names both ways has one edge, and it is marked. A Java type's `extends` and `implements` give such an edge to each type of the repo they name, found by its canonical name ([Java's README](../src/languages/java/README.md)), and a Rust `impl Trait for Type` gives `Type` one to `Trait` ([Rust's README](../src/languages/rust/README.md)). A C++ class's base clause gives such an edge to each base it names that is proven. A Python class's bases are `instantiates` edges.
  - **A C++ construction that may be a copy marks its edge.** A construction with one argument that may be an object of the class has the hint `<may-copy>`, by which a read tells the class's copy constructor may run.
  - **Proof.** The name is followed as an import of it is: in its own file by scope, and through imports, renames, default exports and re-exporting files, so name-based and type-based resolution give the same edges, but in Java, where javac proves more, and in Go, whose type checker [proves more](../src/languages/go/README.md#type-based-resolution-gos-type-checker). A type parameter (`<T>`, `infer U`, a mapped type's key) and a nearer type of the same name hide it. A name with no proof, such as `Promise` or a package's type, makes no edge and is counted nowhere. A symbol has one edge to a target.
  - **A method or an associated type written in a Rust `impl Trait for Type`** has an `implements` edge to `Trait`, found as the heritage clause's is. Where nothing proves the trait, the edge is stored with no end, so that such a method is told apart from an inherent one, which has none. For example, in `impl Iterator for Rows { type Item = Row; fn next(…) … }` both `Item` and `next` have one. It uses nothing and is no unresolved reference; the dead-code listing ([Answers and the Code page](#answers-and-the-code-page)) reads a method's, and `diff` reads both.
  - **Who reads it.** A type's card lists `typeUsers`, `impact` and `diff` name the use as one of a type, and the dead-code listing takes a class used so for used ([Answers and the Code page](#answers-and-the-code-page)). `tests-for`, a card's tests, `path` and the edges between areas leave it out.
  - **A type declared in a function is a symbol of its own, in TypeScript, TSX and Go, as a nested function is.** Two of one name in two functions, or in two blocks of one function, are two symbols, each held by its function, and `diff` names each by it, `load › Row`. A use links to the one declared nearest around it. The declarations of one name in one scope that TypeScript merges, two `interface Row`, are one symbol. For example, with `type Row` in both `load` and `save`, a parameter `r: Row` of a function inside `save` links to the `Row` of `save`.
    - **Outside every function** the same holds: a type of the file, one of a `namespace` and one of a block are symbols of their own when they share a name. The blocks of one `namespace` share the types they export, as TypeScript merges them, and so do those of `declare global`.
    - **A class and an interface of one name in one scope are one symbol**, the class, with the bases and the data members of both: a use of either links to it. Of what else TypeScript merges, a second interface or enum of a name is one symbol with the first, and a `namespace` merged with a class, a function or another type is that symbol, which holds its variables as fields.
  - **Example.** `function open(r: Row) {}` gives `open` a `uses_type` edge to `interface Row`, and `type Size = keyof typeof CONFIG` gives `Size` one to `CONFIG`.
  - **Edge case.** Not followed yet: `import("./rows").Row`, a member of a `namespace` block (`Shapes.Row`), a namespace import that its file exports again by `export { ns }`, a type read through `import X = require("./x")`, whose import links to the file alone, and a global declared by a file with no import. The use in a `declare function` or an overload's signature belongs to the file.
- **An `imports` edge says whether it is type-only**, in the column `type_only`: 1 when the statement says that it takes a type alone and loads no code, by either strategy, as the mark is read from the syntax. A `re_exports` edge has the mark too.
  - **TypeScript.** `import type { Row } from`, `import type Shelf from`, `import type * as ns from` and `export type … from` mark every name. `import { type Row, load } from` marks `Row` alone, as each name has an edge of its own. `import type X = require("./m")` is marked too. `import "./m"`, a dynamic `import()` and a call of `require` are never type-only. `import("./m").Row` in a type makes no `imports` edge.
  - **Python.** An import under `if TYPE_CHECKING:`, `if typing.TYPE_CHECKING:`, `if t.TYPE_CHECKING:` after `import typing as t`, or `if TC:` after `from typing import TYPE_CHECKING as TC`, with or without parentheses around the condition, at any depth below it. One in the `else` branch, or under any other condition, such as `not TYPE_CHECKING`, is not.
  - **Through a re-export**, both edges of an import, to the file and to the definition, have the mark of the importing statement, whatever the re-exporting file writes. `import type { a } from "./m"; export { a }` marks the re-export as well.
  - **Limit.** An import not marked, `import { Row } from "./m"`, counts as loading code, even when its names are used only as types and the compiler drops it.
  - **Who reads it.** The edges between areas ([Areas](#areas)), and a card's importers: `typeOnly` is true on one whose every import of the symbol is type-only. `impact` and `tests-for` list no import edge, so they do not show it.
- **A re-export is a `re_exports` edge, in TypeScript, TSX, JavaScript, Python and Rust, by either strategy.** It goes from the file that writes the export to what it gives from another module, and it uses nothing. `export { a as b } from "./m"`, and `export { a }` of a name the file imports, end at the symbol `a` leads to, re-exports followed; `dst_name` is the name the module gives it under. `export * from "./m"` and `export * as ns from "./m"` end at the file `./m`, with `dst_name` `*`. `hint` is the module as written.
  - **Python.** What a package's `__init__.py` imports from a module at its top level is given to whoever imports the package, so `from .core import load` and `from .core import *` there make the edge, beside the `imports` edge. A name that the file's own code reads is used there and makes none, and neither does an import in any other file.
  - **Rust.** A `use` with a visibility, `pub use` or `pub(crate) use`, makes one edge for each name it gives, `*` for a glob, and `hint` is the module's path from the file's own module or the crate's root, `self::core`. `pub(self) use` gives nothing.
  - **Proof.** The edge is made only when the name or the module leads to one symbol or file of the repo; any other re-export makes none and is counted nowhere: one of a package, `export { default as ar } from "./ar"` of a default with no name (`export default () => …`), and `export { type } from "./m"`, a name that is itself `type`, which the grammar reads as an error, as it does the `as` of `import { type as }`.
  - **Who reads it.** The dead-code listing, to tell an unused symbol that some file re-exports, `re-export-only`, from any other ([Answers and the Code page](#answers-and-the-code-page)). `impact`, `tests-for`, `path`, the references that `index` and `stats` count, a symbol's or a file's card and the edges between areas leave it out, so a symbol that `export … from` alone gives has no caller and no importer. An import that its file exports again, `import { a } from "./m"; export { a }`, has its `imports` edge too, and that `export` is no `references` edge.
  - **The files that re-export a symbol by name** are the sources of the `re_exports` edges into it; those that star-export its file are the sources of the ones into the file's node. A star of a star is one more step, from the file node the first star starts from:

    ```sql
    -- by name
    SELECT DISTINCT f.path FROM edges e JOIN symbols f ON f.id = e.src_id
     WHERE e.kind = 're_exports' AND e.dst_id = :symbol;
    -- by star, through any chain of stars
    WITH RECURSIVE given(id) AS (
      SELECT m.id FROM symbols s JOIN symbols m ON m.layer = s.layer AND m.path = s.path AND m.kind = 'file' WHERE s.id = :symbol
      UNION SELECT e.src_id FROM edges e JOIN given g ON e.dst_id = g.id WHERE e.kind = 're_exports')
    SELECT DISTINCT f.path FROM edges e JOIN given g ON g.id = e.dst_id JOIN symbols f ON f.id = e.src_id
     WHERE e.kind = 're_exports';
    ```

  - **Edge case 1.** A star gives only what the file exports, and never its default export: a reader of the second query checks the symbol's `exported` and `default_export` first.
  - **Edge case 2.** Not stored: a CommonJS module's `module.exports = require("./m")`, an `export =` of a name the file imports, and a namespace import exported again by `export { ns }`.
- **Precision has a floor.** Edges are added for recall only while precision of all edges stays at or above its floor ([Benchmark](#benchmark)).
- **What is still not resolved is reported as unresolved**, and the agent searches by text for it.

**How a name is resolved.** Not by searching for the word. code-graph parses each file into its syntax tree with a parser (tree-sitter), so it knows which words are calls and imports and which are variables, strings or comments. It then resolves each called or imported name by the language's own scope rules, the way the compiler would. This is name-based resolution. It runs no compiler; the TypeScript compiler is the independent check that every edge it makes is right ([Benchmark](#benchmark)). Asking the compiler itself is type-based resolution ([Name-based and type-based resolution](#name-based-and-type-based-resolution)).

```mermaid
flowchart TD
    A[A call or an import uses a name] --> B["Look it up as the language does: the function, the functions around it, the file, then its imports"]
    B --> C{First place that has the name}
    C -- "a function in the repo" --> L[Edge]
    C -- "an import" --> D{Resolves to a file of the repo?}
    C -- "something else, or nowhere" --> U["No edge; reported as unresolved"]
    D -- "no: an external package" --> O["No edge, and not a miss"]
    D -- "no: the repo's own code" --> M["No edge; counted as a miss"]
    D -- yes --> E{Is the name re-exported there?}
    E -- no --> L
    E -- yes --> F["Follow the chain step by step"]
    F -- "each step proven" --> L
    F -- "a name of a file seen twice, or a step not proven" --> U
```

- **Example 1.** Two files each declare `total`. A call in `checkout.ts` resolves to the one `checkout.ts` imports, never to the other.
- **Example 2.** A function calls a name imported from an external package: no edge, and not a miss. External means a package the project installs, such as one from a public registry. A package that lives in the same repo is the repo's own code and is resolved.
- **Edge case.** `import pkg` followed by `pkg.f()`. Proving the call needs the type of the thing it is called on, so there is no edge.
- **Misses are counted.** Each build counts the imports that name the repo's own code and name no file of the commit, and indexing prints the count. An import of a file that is there but has no node, because it is minified, too large or nested too deeply, failed to parse, in a language no module reads (such as CSS) or left out by rule, is not a miss; it still has no edge.
  - **A load whose path cannot be known is a miss too** (`import(name)` with `name` a parameter): its file has an `imports` edge to no file, its `hint` `<unknown path>` and its name the text of the path. `tests-for` names the test files that hold one (below, with the reads). So is a process whose argument list is not proven, as a `runs` edge to no file ([Edges on proof](#edges-on-proof)).

Which written type proves a method call, the lookup order, imports through an alias or a package name, re-exports and an import that names a folder are in [How a name is looked up](#how-a-name-is-looked-up).

### The three states of a call site

Every call site is in exactly one state, and a function's answer gives the count of each.

| State | Meaning | Example |
|---|---|---|
| Resolved | Proven to reach a symbol in the repo | `total()` declared in the same file |
| External | Proven to reach code outside the repo: an installed package or the language's built-ins | `import pkg` then `pkg.f()`; `JSON.parse()` |
| Unresolved | Neither is proven. The agent searches by text for these | `c.total()` where the type of `c` is not written |

- **What a call site is.** A place where the code runs a callable: a call, a construction with `new` or by a class's name, in C++ also one a declaration or a constructor's initializer writes ([C++'s README](../src/languages/cpp/README.md#what-it-reads)), a tagged template, a dynamic import, a call to the parent's constructor, a decorator written as a call, `@cache()`, and in Python a decorator written as a name or a dotted name, `@cache` or `@app.before_request`.
  - **Not a call.** Naming a parent class, a JSX element, and in TypeScript and JavaScript a decorator written as a bare name, `@cache`. They are uses, and belong with what depends on a symbol beyond calls (trustmybot/tmb#148).
  - **An object a class's body makes outside a method records a state.** In TypeScript, TSX and JavaScript, a JSX element in a class's field initializer or static block starts from the class, as the class's `extends` clause does, and so does the base of a class expression written there, which has no symbol of its own. Such an edge is no base of the class: it records a state, resolved, external or unresolved, as a `new` in a field initializer does, and no tool is asked about it. So the one `instantiates` edge with no state from a class to a class is its own `extends` clause, which is how the unused list knows a base class ([dead_code.rs](../rust/read/src/dead_code.rs)). Example: in `class Q { el = <Widget />; render() {} }`, `Widget` is no base of `Q`, so a call of `Widget.render` is no caller of `Q.render`. A JSX element in a function has no state.
  - **A bare decorator, example.** `@cache` above `def total()` makes Python run `cache(total)` once, when the file loads, on the decorator's line (CPython 3.11 and later attribute that call to it). So it is a call of `cache` on that line, recorded as a written call `cache(total)` there would be: owned by the code around `total`, the file here, never by `total`, and resolved, external or unresolved the same way. `@functools.cache` and `@property` are external calls; `@app.before_request` on an untyped `app` is unresolved. Each decorator of a stack is its own call on its own line, and a class decorator is a call as well. `@cache()` is a written call to `cache` and resolves like any call. A decorator of any other shape, such as `@handlers[0]`, records no call.
- **A function's answer lists each call with its state.** A resolved call names the file of its definition. Any other call says external or unresolved, as its count does. An external call is never counted as unresolved.
  - **Example.** `return items.reduce(add, 0)` with type-based resolution: the answer lists `reduce  external`, and the count says 1 external.
  - **Two columns say "unresolved".** Every edge's resolution says how its target was found, and "unresolved" there means it has no target node. A call's state says why: an external call also has no target node, but its state is external, not unresolved. A call of its own symbol's code has no target node either; its state is resolved and its resolution `exact` (the next rule).
- **An unresolved call says why.** A language tool may give an unresolved call one reason, from a closed set ([contract.ts](../src/languages/contract.ts), `UNRESOLVED_REASONS`), read from the tool's own facts at the call, never from the call's text. The reason is stored on the call's row (the `reason` column of [`edges`](#edges)), only when its state is unresolved; it names no target, and no reader takes it for one. A call with no reason, null, has none stated: its language states none, or no fact gives one without a guess. The build's counts give the unresolved calls per reason, null counted as `not-stated`; `code-graph index` prints that split beside the unresolved count, and a symbol's answer gives a callee's reason. Built for TypeScript, TSX, JavaScript and Python in type-based resolution, each language's facts in its README ([TypeScript](../src/languages/typescript/README.md#why-a-call-is-unresolved), [Python](../src/languages/python/README.md#why-a-call-is-unresolved)); Planned for the other languages, whose unresolved calls state none until then.
  - **Name-based resolution states two of them, in every language.** It has no tool's facts, only the names the repo binds ([resolver.rs](../rust/resolve/src/resolver.rs), `unresolved_reason`): `outside-produced` when the call's receiver, as written or typed, starts with a name the file binds by an import of a package, `db.query()` after `import { Database } from "bun:sqlite"`; `no-declaration` when no symbol of the repo has the called name. Any other unresolved call states none.
  - **`indirect`.** A value is called, and no static fact says which function it holds: `cb()` where `cb` is a parameter, `handlers[k]()`, `make()(x)`.
  - **`untyped-receiver`.** A member of a value the tool has no type for: `x.save()` where `x` is `any` in TypeScript, or an unannotated parameter in Python.
  - **`no-declaration`.** The tool gives the called name no declaration that holds code: a name never declared, one imported from a module it cannot find, or in TypeScript a name the repo declares only by a signature with no body, `declare function ambient(): void`.
  - **`tool-error`.** The tool fails or reports an error at the call, so it gives no answer for it: the TypeScript compiler, Go's helper or javac failing while it answers the call or its file, clangd ending before it answers it, or the TypeScript compiler finding no call at the place the graph has one.
  - **`ambiguous`.** The name has several definitions in the repo, and no fact picks one: `var twice = () => 1; var twice = () => 2; twice()`.
  - **`outside-type-only`.** The call's signature is declared outside the repo by a type alone, which says nothing of whose code runs: `hub.handlers()[0]()` where an installed package declares `handlers` to return `(() => void)[]`.
  - **`outside-produced`.** The called value is *outside-produced*: code outside the repo produced it, and no declaration of the repo says which function it is. It is the result of a call or a `new` of code declared outside the repo, called in place or through a name bound once to it, destructuring included, or a parameter of a function the repo wrote in place as an argument of such a call or `new`; every signature of the value is declared outside the repo. Example: `const [count, setCount] = counter(0); setCount(1)`, or `resolve` in `new Promise((resolve) => resolve(1))`.
  - **A value outside code produced is not external on its types alone.** The function outside code returns, or passes to a function the repo wrote in place as its argument, can be one the repo handed it, at this call or at another: `bus.on("x", alpha); const [first] = bus.listeners("x"); first()` runs `alpha`, though no function is handed to `listeners`. Such a call stays unresolved, with the reason `outside-produced` when it is one of its shapes and the reason it had otherwise ([TypeScript](../src/languages/typescript/README.md#where-a-call-goes)).
- **A call proven to run code of its own named symbol is resolved, with no edge.** A function with no node of its own, such as a local closure, a nested function or a function literal held by a local, is part of the named symbol around it ([Granularity](#granularity)). When the language's rule proves a call runs one such function, and the call is written in that same named symbol, the target is proven and it is the caller: the state is resolved, no edge is drawn, and the agent has nothing to search for. The tool answers such a call `{ call: 'own' }` ([contract.ts](../src/languages/contract.ts)), and the build stores it with state resolved, resolution `exact` and no target node; the symbol's answer names the symbol itself, and its file, as the call's definition. Each language's proof is its own and is stated in its module's README: built for Rust in type-based resolution ([the Rust README](../src/languages/rust/README.md#type-based-resolution-rust-analyzer)) and for Go in type-based resolution, a local variable bound once to a function literal of the same function declaration ([the Go README](../src/languages/go/README.md#type-based-resolution-gos-type-checker)), and for TypeScript, TSX and JavaScript in type-based resolution, an immediately invoked function expression written in a named symbol ([Where a call goes](../src/languages/typescript/README.md#where-a-call-goes)); Planned for the other languages, where such a call is unresolved until then.
  - **Example.** In `fn total(items)`, `let at = |i| items[i].price;` then `at(0)`. The local `at` is bound once, to a closure written in `total`. The call is resolved, and `total` gets no edge to itself.
  - **Edge case 1.** A local bound more than once, or bound to anything but a function written there, proves nothing: `let f = if fast { a } else { b }; f()` stays unresolved.
  - **Edge case 2.** A function value received from outside the symbol, such as a parameter or a field, is not this rule's: `fn run(f: impl Fn()) { f() }` is a call of a parameter ([Edges on proof](#edges-on-proof)).
  - **Edge case 3.** A recursive call names a node, the symbol itself, and keeps its ordinary edge.
- **The nearest callable around a call owns it.** A call in an unnamed function is answered under the nearest named one. A field's value, a decorator and a parameter's default each have their own owner ([Who owns a call](#who-owns-a-call)).
- **A built-in is external only when nothing nearer declares the name.** The scope and the repo are looked up first, so a repo function named `parse` is never taken for the built-in.
  - **A built-in type's method is external on a receiver of that type.** In TypeScript, TSX and JavaScript under name-based resolution, a member call is external when its method is one a built-in type's values have, such as `Map.get` or `String.startsWith`, and its receiver is typed as that type, which the repo declares no top-level name of, or is a literal of it: `seen.get(k)` for a parameter `seen: Map<string, number>`, or `"a,b".split(",")`, is external as `JSON.parse` is. A receiver of no known type proves nothing, whatever the method's name, since a class of the repo may hold a function of that name in a field, which no symbol names; nor does a receiver bound by an import of a package. The types and their methods are [builtins.txt](../rust/resolve/src/builtins.txt), generated from the TypeScript compiler's default library by a test that fails when it is stale.
- **The lists of built-ins are generated, never written by hand.** Each language module's list comes from the language's own tool, and a test fails when it is stale.
- **Edge case.** A language with no lookup of its own (bash, Perl, SQL): its calls get no state and are counted apart, so 100% holds for the languages that have one.

## Name-based and type-based resolution

code-graph builds two ways to resolve names, side by side, and the benchmark compares them.

| | Name-based resolution | Type-based resolution: the language's own tool |
|---|---|---|
| Makes edges with | The syntax tree and code-graph's lookup rules ([Edges on proof](#edges-on-proof)) | The language's compiler or indexer, which knows types |
| Needs | Nothing installed | The tool, and the project set up for it |
| Strong at | Any repo, any commit, offline | A method call on an object, an inherited method, a worked-out type |
| Weak at | Calls that need a type | A repo that is not set up, a language with no tool, a commit the tool did not index |

- **The rule is the same for both.** A must edge is made only on proof. In type-based resolution the proof is the compiler's own answer for that name. May edges ([Edges on proof](#edges-on-proof)) are made in type-based resolution, and in name-based resolution only in these cases: the default of a holder in TypeScript, TSX, JavaScript and Python, a use of a Python name with several bindings (rule `several-bindings`), a module read as a whole in TypeScript, TSX and JavaScript (rule `whole-module`), a call or a value read in a Rust macro's input (rule `macro-input`, [Type-based resolution per language](#type-based-resolution-per-language)), a class or an id in markup that a few stylesheets define (rule `selector-name`, [Markup that names a selector](#markup-that-names-a-selector)), and a class written as the key of an object passed to a call (rule `selector-key`, same section).
- **The nodes are the same for both.** The built-in parser decides which symbols exist. Each adds edges and never adds or removes a node, so the two are compared edge by edge.
- **The language's tool is the default.** Where a language has a tool, type-based resolution makes its edges. Name-based resolution serves a language with no tool and is the fallback. code-graph does not try to beat a language's own compiler, and a user trusts the compiler's answer more than code-graph's.
- **Which tool: the official compiler first, then a reputable open source tool.** The choice is made by an A/B test on the benchmark, not by the word "official".
  - **Example 1.** TypeScript and JavaScript have an official compiler that knows types. It is the first candidate, and it is tested against the open source tools.
  - **Example 2.** Python's own compiler knows no types. Its candidates are the reputable type checkers, tested against each other.
  - **Edge case.** The official tool scores worse than an open source one. The open source one is used.
- **A setting picks the resolution**, per repo ([CONFIG.md](https://github.com/trustmybot/tmb/blob/2ac0641a19632365305ac150ed3033a807f06ebe/docs/architecture/CONFIG.md)). Every edge records the resolution that made it.
- **When the tool cannot run, name-based resolution builds the graph.** A carried tool cannot run when it fails to load or stops with an error; the TypeScript compiler failing at one place, file or project costs only that one, until it has failed too often to answer the other files ([When the compiler fails](../src/languages/typescript/README.md#when-the-compiler-fails)); a tool code-graph does not carry cannot run when the repo is not set up for it. Every edge records name-based resolution. The repo's graph records that the language's tool was asked for and why it did not run, and the answer's freshness says so.
  - **An error in Go's helper or javac's adapter costs a place or a file, not the language** ([When the helper fails](../src/languages/go/README.md#when-the-helper-fails), [When javac fails](../src/languages/java/README.md#when-javac-fails)). Both write each file's answers on a line of its own, marked with a text made for that run ([marked.rs](../rust/tools/src/marked.rs)), as the TypeScript compiler's process does, so any other line on standard output is skipped. An error at one call costs that call, one at a file the file's calls, and a process that ends midway the files it had not answered; clangd or ty ending midway costs the calls it had not answered. Each such call is stored unresolved, `tool-error`, the rest keep their answers, and the layer's note says how many calls were lost and why. A run that answers nothing leaves the language to name-based resolution, and so does a Java file javac cannot read even without its bodies, or whose text without them has a syntax error of its own, which the note names when javac tells which file it is.
- **`stats` and a read's `freshness.resolution.strategy` say how the calls were resolved, not only what was asked** ([stats.rs](../rust/read/src/stats.rs), `resolved_strategy`). A layer asked to be type-based says `name-based` when no call was resolved by a type tool, `mixed` when some were and a language with a tool fell back (the note's parts say which), and `type-based` otherwise. A language with no tool at all, such as bash, has none to reach and leaves it `type-based`. The layers' column `strategy` keeps the strategy asked, which decides whether the layer is stale.
  - **Example.** A TypeScript and Python repo where Pyrefly ran and the TypeScript compiler is missing says `mixed`; with neither tool it says `name-based`.
- **The tool's answer stands, and type-based resolution runs no code of the repo.** A dynamic language is the one exception: a complementary module may tell the tool a type it cannot infer, on a documented rule of the language or of a framework ([Complementary modules for dynamic languages](#complementary-modules-for-dynamic-languages)). How the answer becomes an edge, when a type-based graph is stale, and what each language's tool reads are in [Type-based resolution: from the tool's answer to an edge](#type-based-resolution-from-the-tools-answer-to-an-edge) and [Type-based resolution per language](#type-based-resolution-per-language).
- **code-graph uses only its pinned TypeScript compiler and its pinned pyright.** It never uses the repo's own copy or one on the machine's PATH, so one code-graph gives one answer. Each comes with its standard library files, which it needs to know the language's built-ins. A tool is loaded only when type-based resolution builds a graph, so no other command starts slower for it.
- **code-graph installs no project's dependencies.** The one thing a build installs is a missing language tool, before it resolves, never during a read ([where a language's tool comes from](#where-a-languages-tool-comes-from)); an index is used only for the commit it was made at.
  - **Example.** `const c = makeCart(); c.total()`. Name-based resolution has no written type for `c`, so no edge. Type-based resolution asks the compiler, which knows `makeCart` returns a `Cart`, and resolves the call to `Cart.total`.
- **Name-based resolution links a name where the language's own scoping leaves one declaration, with no type inferred.** This holds with or without a tool for the language: on a machine without the tool, or in a build where it fails, the graph has only these edges. An edge that needs the type of a value, the choice of an overload or inheritance is the tool's to make. What name-based resolution reads of a written type or a class's parents is in [How a name is looked up](#how-a-name-is-looked-up), and does not grow.
- **No rule is written for one repo.** A rule in either resolution is the language's rule. Neither names a benchmark repo, a file or a symbol of one, and a failing benchmark case is fixed by the rule or left unresolved.

### Where a language's tool comes from

The code-graph program carries no language tool. The TypeScript compiler and pyright are installed like the others, so a developer who writes neither language carries neither tool.

The same is planned for the rest of a language, its grammar and its rules: [The launcher and language modules](#the-launcher-and-language-modules).

**A tool is found or installed once per machine, and only for a language a repo uses.** code-graph is installed once per machine, and so is each tool. Installing code-graph installs no tool.

```mermaid
flowchart LR
    N["A repo uses a language"] --> U{"The user's own copy?"}
    U -->|"yes, at a version code-graph supports"| R["Use it"]
    U -->|"no"| T{"A copy in code-graph's tools folder?"}
    T -->|"yes"| R
    T -->|"no"| I{"A build, with installs on?"}
    I -->|"yes"| D["Install the pinned version"] -->|"installed"| R
    D -->|"failed"| A
    I -->|"no: a read, or installs off"| A["Name-based resolution, and the note names the missing tool and `code-graph tools install`"]
```

- **The user's copy comes first.** A copy on the machine at or above the lowest version code-graph supports is used as it is. code-graph installs no second one.
  - **Example.** A machine has no clangd. code-graph installs its pinned clangd into its tools folder, once, for every project on the machine.
- **Only what a repo needs.** A tool is looked for when a repo in its language is indexed.
- **code-graph installs a tool, never a language.** The `go` command, a JDK, the Rust toolchain and a Python environment are the user's. A repo cannot be built on a machine without them, and they are too large to add unasked.
- **A build installs the tools its languages miss; a read never does.** Before a type-based build resolves, code-graph installs the pinned tool of each language of the commit that the find order finds no copy of, checked as `code-graph tools install` checks it, and asks nothing (trustmybot/code-graph#74). The builds that install are `code-graph index` and a host's build that asks for it with `installTools`, as tmb's init does. A copy the find order finds, the user's own first, is kept, and a language is never installed. `code-graph tools install` installs the same tools by hand, or one language's. A read of the graph, a lookup that rebuilds a stale layer among them, downloads nothing: it uses name-based resolution and names the command. When the setting turns installs off, or an install fails (offline, a bad checksum), the build still succeeds by name-based resolution, and the layer's note says why and names `code-graph tools install`.
- **Missing installed packages are named in the layer's note, as a missing tool is.** The TypeScript compiler reads the repo's files from the commit but its installed packages from `node_modules` on disk, and without them a call into a package is stored unresolved. The note names, once per project (its tsconfig's folder), the type definitions its tsconfig's `types` asks for and the imported packages the compiler's own module resolution found no file for, the first few by name, and says that calls into them stay unresolved until the project's dependencies are installed. It names no folder to install in: in a workspace whose packages are hoisted, a nested project's packages are installed in the top folder. A package installed without types, a path alias and a package of the repo itself are not missing; a built-in module such as `node:fs` that no installed type package declares is. A repo with nothing missing gets no note, and once the packages are installed the next read rebuilds the layer without it ([the TypeScript rules](../src/languages/typescript/README.md#installed-packages-the-compiler-could-not-find)).
  - **Example.** tmb's own repo, whose tsconfig sets `types: ["bun"]`, read with no `node_modules`: 51,699 calls were stored unresolved (no-declaration 25,377, untyped-receiver 23,784) against 2,658 after `bun install`, and nothing said so. The note now names `bun` and the packages the repo imports.
- **Rust crates that are not downloaded are named in the layer's note too.** Cargo runs offline for code-graph, and when one crate this platform needs is not on disk, rust-analyzer goes on with no dependency at all, those on disk included. The note says how many of the registry crates and git packages a workspace's `Cargo.lock` names are not on disk, names up to three, says that calls into the workspace's dependencies stay unresolved, and gives the step: `cargo fetch` in that folder, or `cargo vendor` when the project vendors its crates, then index again. code-graph never downloads them itself. A crate vendored in the project is on disk and is read there, and one that only another platform needs gives no note. When Cargo fails for another reason, the note gives Cargo's error and no such step ([the Rust rules](../src/languages/rust/README.md#type-based-resolution-rust-analyzer)).
- **Each part of the layer's note has a kind, set where the part is written**, never read from its text or from a language's name (`NoteKind` in [tool_edges.rs](../rust/build/src/tool_edges.rs)). The layers' column `strategy_note` keeps every part, so `code-graph graph`, a read's freshness and `code-graph index`'s `Note:` line show them all. The column `actionable_note` holds the actionable parts alone, so a host program can warn of those only.
  - **Actionable**: a cause on this machine or in this repo that the user can change. A language tool that is missing, cannot run or failed; a user's copy that was passed over; anything a tool reports through its `note`, such as the TypeScript compiler's packages that could not be found or a Go package that could not be checked.
  - **Informational**: a fact no user can change, such as a language code-graph has no language tool for (`bash: no language tool, so name-based resolution`) or files nested too deeply to parse (`1 file is nested deeper than 1000 levels; not parsed: src/deep.ts`). A layer whose note holds only such parts has no `actionable_note`.
- **The snapshot records whose copy built it**, with its version, so an answer can say which tool it rests on and a changed copy rebuilds the snapshot.
- **`code-graph tools` lists them.** For each language in the repo: the tool, whose copy, its version, or that it is missing.
- **A tool starts in its own folder, not the caller's** ([spawn.rs](../rust/tools/src/spawn.rs)). Programs read settings from the folder they start in, so a tool started in the folder `code-graph` was run from would answer by that folder's settings.
- **A program written a moment ago is waited for.** Linux refuses to start a file that any process still holds open for writing, as one can for a moment after an install. Such a start is tried again for at most one second; then the failure names that cause (`ETXTBSY: text file is busy`). A program that is there and cannot start is never reported as not found.
  - **Which folder.** The folder that holds the program: for a version check and `go env`. For the TypeScript compiler, the folder of the script its JS runtime runs. A tool that reads a scratch copy of the repo starts in that copy or beside it. `rustc` is asked for its version in the state folder, above the scratch copies, so rustup answers with the toolchain rust-analyzer's run uses.
  - **Scratch folders** ([scratch.rs](../rust/tools/src/scratch.rs)). Each is in `scratch/` in code-graph's own state folder (a host program's own, for a host), open to its user alone, and removed when its tool is done, also after a failure. One that a killed run left is removed when the next is made; one in use, by any process, is not.
  - **A state folder no tool works in.** One that cannot be made or written, one inside the repo being indexed, and one that another user can write to, itself or any folder above it. The tools that read a scratch copy (javac, Go's type checker, rust-analyzer, Pyrefly and ty) then cannot run: the layer's note names the folder and says why, their languages get name-based resolution, and the layer is stale once the folder is right. With the state folder inside the repo, nothing more of the toolchain is started once the tool's copy is found: not `rustc` for its version, `go env`, nor Pyrefly or ty for what their answers rest on. So with a state folder below a folder other users can write to, such as `/tmp`, those languages use name-based resolution: scratch folders are private to the user. On Windows, who else can write to it is not checked.
  - **A failed tool's own words** ([quoted.rs](../rust/tools/src/quoted.rs)). The layer's note quotes the start of the error of a tool that failed, for every language alike. A file of the scratch copy is named by its path in the repo, and no other path in the scratch folder is shown whole. A long path counts as a short one where the error is cut, so the reason after it stays. Example: with a state folder of 300 characters, the note says "`src/app.py`: No such file", not the folder's first 200 characters.
  - **Relative paths.** A relative PATH entry, tool path or repo path is read against the folder `code-graph` was run from, before the tool starts.
  - **Exceptions.** `git` starts in the repo, and so does clangd: a compile database may name its folders relative to it.
- **Edge case.** A copy of the TypeScript compiler or pyright in the repo's `node_modules` or on the PATH is never used. Their answers change from version to version, and each is a small library code-graph loads, so code-graph installs its pinned one and one code-graph gives one answer.

- **Python has two candidate tools, Pyrefly and ty; every other language has one.** The same find order then runs on the tool chosen, by this rule ([python_types.rs](../rust/tools/src/python_types.rs), `choose_python_tool`):
  1. **A setting names it.** `CODE_GRAPH_PYTHON_TOOL` (`ty`, else Pyrefly), else the one of `pyrefly` and `ty` whose path tools.json names.
  2. **Exactly one of the user's own `pyrefly` and `ty` is found**, on PATH or where their installers put them (`~/.local/bin` for uv tool and pipx, `~/.cargo/bin`), at or above the lowest version code-graph supports. It is used and nothing is installed. A copy below the lowest version counts as not found. One that is there and does not run is not used either, and the reason names it and its error instead of "not found".
  3. **Both are found.** The one the repo's top configures is used: `pyrefly.toml`, `.pyrefly.toml` or `[tool.pyrefly]` in `pyproject.toml` means Pyrefly; `ty.toml` or `[tool.ty]` means ty. A repo that configures neither or both gets rule 4's choice.
  4. **Neither is found.** code-graph's pinned ty when the user works in uv's or ruff's toolchain, else its pinned Pyrefly. That toolchain shows as `uv` or `ruff` on PATH or where its installer puts it (`~/.local/bin`, `~/.cargo/bin`), or as the repo's `uv.lock`, `ruff.toml` or `.ruff.toml`, or `[tool.uv]` or `[tool.ruff]` in its `pyproject.toml`.
  - **Every path reads the same repo.** The build, `code-graph tools`, `code-graph tools install`, the missing tools' offers and `languageTool` choose for the repo the build reads; with none given, as in a bare `code-graph tools` run, for the repo found from the working folder. Its top is the nearest folder at or above holding `.git`, else the nearest holding `pyproject.toml`, `pyrefly.toml`, `.pyrefly.toml` or `ty.toml`, so a run from a subfolder reads the top's config files. An install installs the tool its offer names.
  - **One choice per process.** The choice is made once for each repo and set of places, so the version commands and the uv and ruff search run once, however often Python's tool is asked for.
  - **The layer's note says what happened, in the form of every language's note: `<language>: <what happened>, so <strategy>`.** Once the tool has answered, an informational part names whose copy ran, its version, its path and why it was chosen, such as `python: the user's own ty 0.0.8 at /home/a/.local/bin/ty (Pyrefly found too; the repo configures ty (ty.toml)), so type-based resolution`. When it cannot run or fails, the name-based part carries the reason it was chosen: `python: ty (Pyrefly not found) cannot run (...), so name-based resolution`.
  - **Example 1, a setting.** `CODE_GRAPH_PYTHON_TOOL=ty`: ty, whatever is installed (`CODE_GRAPH_PYTHON_TOOL=ty names it`).
  - **Example 2, only one.** A machine has Homebrew's `pyrefly` and no `ty`: `python: the user's own Pyrefly 1.5.3 at /opt/homebrew/bin/pyrefly (ty not found), so type-based resolution`. Even with `uv` on PATH, nothing is installed.
  - **Example 3, both.** A machine has both and the repo has `ty.toml`: `Pyrefly found too; the repo configures ty (ty.toml)`. With no settings file of either, and `uv` on PATH: `both found; the repo configures neither, and uv is found at /home/a/.local/bin/uv`.
  - **Example 4, neither.** A repo with `uv.lock` on a machine with neither: `no Pyrefly or ty found; the repo uses uv (uv.lock)`, and the note names code-graph's copy. With no sign of uv or ruff: `no Pyrefly, ty, uv or ruff found`, and `code-graph tools install` installs Pyrefly 1.5.3.

Each language's tool and what code-graph installs for it, the lowest version of each tool, the path setting, how an install is checked and how Go's helper is built are in [Finding and installing a tool: cases](#finding-and-installing-a-tool-cases).

## Data sources

The graph is a code graph, not a data graph. A data source is a leaf at its edge: the graph says which code reads or writes it and never what is inside it.

| Level | Example | In the graph |
|---|---|---|
| Kind and name | `saveOrder` writes the table `orders` | Yes |
| Kind only | `exportReport` writes to object storage | Yes, when the code does not state the name |
| Inside the store | Columns, keys, lineage between tables | No. Planned: an SQL database's columns and keys are in its own diagram, apart from the code graph |

- **A data source is one node: its kind and its name.** It has no members and no edges to another data source. The edges are reads and writes, from the code that touches it.
  - **Example.** A task changes the table `orders`. The graph answers which functions read or write `orders`, so the worker reads those and not the whole repo.
- **Planned: what is inside an SQL database is drawn in the database's own entity-relationship diagram.** The code graph says which code touches a table. The diagram says how the tables relate. A table's node is the one thing both hold ([A database's entity-relationship diagram](#a-databases-entity-relationship-diagram)).
- **A `CREATE` is a write that defines the table.** `CREATE TABLE`, `CREATE VIEW`, `CREATE MATERIALIZED VIEW` and `CREATE VIRTUAL TABLE` make a write edge marked as the table's creating write ([SQL](../src/languages/sql/README.md)). A data source's edges are still only reads and writes: the mark changes no lookup of writes, and only a task's scope uses it ([Consumers](#consumers)).
- **A writer's card lists the table's readers.** The card of a symbol that writes a table lists, as `tableReaders`, each other symbol that reads that table, with the table's name and the lines of its reading statements (trustmybot/tmb#148). The list is apart from the callers and changes no count; a write to the store alone, with no table's name, gives no readers.
- **Whatever a statement names as a table is a table node.** The graph does not judge which tables matter.
- **A table's name is its last part.** `main.orders` and `orders` are one node. The graph does not know which database a statement runs on, so two databases that each hold an `orders` share one node.
- **A name the code does not state gives the kind alone.** This holds for a table as for a bucket.
- **A data source belongs to no file.** It is one node for the repo, wherever its name is written. A trigger, a function and a procedure are code, so each lives where it is written: in its file, or in the function that holds its string.
- **The names come from a tool.** A table name in an SQL statement, in a file or in a string in code, comes from an SQL parser chosen as every tool is ([Name-based and type-based resolution](#name-based-and-type-based-resolution)). A call that reaches a store is known from the call's own answer: it is external, to a package.
- **SQL in a string is found by parsing it.** Any string that starts like a statement is given to the parser, in any letter case. An interpolated value becomes a placeholder. A table counts only when the statement parses cleanly.
  - **Example 1.** `"select * from orders where id = " + id` parses, so it is a read of `orders`.
  - **Example 2.** The label `"Insert row"` starts like a statement and does not parse, so it gives nothing.
- **A pipeline's own graph is not rebuilt.** A tool that runs steps as a graph draws it itself. The functions its steps run are ordinary code nodes.
- **The list of store packages is generated, never written by hand.** It joins two sources from the OpenTelemetry project at pinned commits: its list of store systems, and its instrumentations, which say which package reaches which system. Planned (trustmybot/tmb#378): the list is generated, and no call gets an edge to a store through it yet.

The examples of each rule, triggers, indexes, the SQL parser and its dialects are in [Data sources: cases](#data-sources-cases).

Four kinds of call give no edge, listed at the end of the same section.

## Settings keys

A settings file, such as `.env` or `config.ini`, is read for its keys (trustmybot/tmb#155). Each key is a node labelled `setting`, so the graph can say which keys a project has and where each one is.

- **A key is named by its path in the file.** The parts are joined by a dot: `port` in the section `[server]` is `server.port`, and `{"server": {"port": 1}}` gives `server` and `server.port`. A part that itself holds a dot or a quote is written in double quotes, so two different paths never share a name: the key `level` in the section `[log.http]` is `"log.http".level`. A quoted key is named without its quotes, its escapes read.
- **Its parent is the key above it.** A section or a mapping (a JSON object, a YAML mapping, a TOML table or inline table) holds its keys; a key with nothing above it is held by its file. A key written twice in a file is one node, at its first line, where the key is written.
- **A list is one key.** A JSON array, a YAML sequence, a TOML array or array of tables (`[[x]]`) is the key that holds it, and nothing inside it is a key, not even a mapping in it. A TOML table `[x.y]` that extends the last element of `[[x]]` is inside the list too.
- **A file whose top is not a mapping gives no keys.** Where the grammar reports a syntax error, the keys of the parts that parse are kept.
- **No value is ever stored.** The graph keeps the key's name and line only. A setting has no signature and no doc, and its file has no summary, because a file's leading comment may hold a value too.
- **Which files.** A file is read by its language in GitHub Linguist's list, as code is, and the files the graph leaves out stay out ([What is not read, and a file's language](#what-is-not-read-and-a-files-language)). Read so far:
  - `.env` (Linguist's Dotenv): each name assigned at the file's top, as `KEY=value` or `export KEY=value`, read with the bash grammar. A line bash does not read as an assignment, such as `KEY = value`, is no key.
  - INI: each section, each key in a section, and each key before any section, read as pytest reads its `pytest.ini`.
  - JSON and JSON with Comments: each key of an object. A comment is no key.
  - YAML: each key of a mapping, in each document of the file. Keys count where they are written: a merge key (`<<`) is no key and an alias is not expanded. A scalar key is named by its text as written, so `1.0` stays `1.0`; a key that is itself a mapping, a sequence or an alias is skipped.
  - TOML: each key of a table or an inline table. A dotted key `a.b = 1` and a table head `[a.b]` each give `a` and `a.b`.
- **Code that reads a key links to it.** A `reads_config` edge goes from the symbol a read is written in (the file, at its top) to the key's node, made only on proof, by name-based and type-based resolution alike. A language states a read as the file it names, written as an import of that file is, and the key's path; the build resolves the file as it resolves an import, then takes the path's own key, else the deepest key above it that is a node. Built so far for TypeScript and JavaScript, where the language itself proves which file's object is read ([settings_reads.rs](../rust/extract/src/typescript/settings_reads.rs)).
  - **What holds the file's object.** The name a default or namespace import of a JSON file binds (`import pkg from "./package.json"`, with or without `with { type: "json" }`, or `import * as pkg from …`); `require("./package.json")` with a literal relative path, `import pkg = require(…)` too, where `require` is the module system's, or [one `createRequire` makes for the file](#name-based-and-type-based-resolution); the `default` of `await import("./package.json")` with a literal path; and a variable declared with one of these, or with another name of it, that nothing in the file writes again. The path is written with its ending, `.json`.
  - **What reads a key.** A static access, as `pkg.a.b` or `pkg["a"]`, read through parentheses and type assertions; it ends at the first access that is no property name or string literal, and before a member that is called. Destructuring in a declaration or an assignment: `const { version: v, server: { port = 1 } } = pkg` reads `version` and `server.port`, each at the line that names it, and `const { port } = pkg.server` reads `server`, as that access alone does, and `server.port`. A use of the name a named import binds: after `import { server } from "./app.json"`, `server.port` reads `server.port`, and `f(server)` reads `server`.
  - **Example.** `export function version() { return pkg.version.split("."); }` gets one edge from `version` to the key `version` of `package.json`; `pkg.server.host.length` reaches `server.host`. `const { version } = require("../package.json")` at a file's top is a read of the file.
  - **No edge, and no unresolved reference.** A parameter or a local of the same name hides the import, the variable or `require`; a variable that may hold something else, because the file writes its name again, holds no file; a computed key (`pkg[k]`, `{ [k]: v }`) or an index into a list ends the path, so `pkg[k]` reads nothing, and neither does a rest element; an `import()` without `await`, and a key read on its module beside `default`, read nothing; a bare use of the object's name (`return pkg`), a use in a type (`typeof pkg.version`) and a named import exported again (`export { version }`) read no key; a chain that an assignment, a pattern, an update or a delete writes (`pkg.version = x`, `[pkg.version] = list`, `pkg.count++`, `delete pkg.a`) is a write, not a read; a file the graph does not read as settings, such as one left out by rule or one whose top is a list, and a path no leading part of which is a key, give none.
  - **Not read yet.** A key read through a file that re-exports the object or the key; a name that holds a part of the object (`const s = pkg.server; s.port` reads `server` alone); the parameter of `import(…).then(…)` and the results of `Promise.all`; a path written without `.json`, or made at run time, as by `path.join`; and a file read as text and parsed.
- **The card shows the links both ways.** The card of a symbol or a file lists, as `settingsRead`, the keys it reads, each with its file and line and the line where each symbol first reads it; a named symbol's list holds the reads made in the unnamed functions inside it, and a file's every read made in it. The card of a setting lists, as `settingReaders`, the symbols that read it, and the readers of each key below it with the key they read, because a change to a key changes the keys it holds; the card of a settings file lists the readers of every key in it, each with the key it reads. A read of a key is no call: it is in no card's callers, callees, may edges or call counts, and both lists are cut at the card's limit with the rest counted.
  - **Example.** The card of `server` in `config/app.json` lists `port` in `src/server.ts` with the key `server.port`.
  - **Edge case.** A setting's card has no callers, importers, callees or unresolved references, which cannot apply to a key; with no reader, `code-graph graph symbol` says no read is proven, since a read the graph cannot prove may still exist.
- **A name code has means the code.** A lookup by name, such as a symbol card lookup or a scope's anchor, answers for a key only when no code symbol has the name, or when a key below another is written with its path and no code symbol has exactly that name; the key's file with the name always reaches it ([Answers and the Code page](#answers-and-the-code-page)). `find` lists every symbol of that name that is not a setting first, and the settings of that name after them, each group in its usual order.
  - **Example.** A method `Person.name` and twelve JSON files with a key `name`: the lookup of `name` shows the method's card alone, and `find` lists the method first.
- **The close names the readers of a changed key.** The close's report of files outside the commit that call a symbol it changed or removed names, for a changed or removed key, the files that read it through a `reads_config` edge. The callers of one changed file's symbols are read in one query, so a settings file of thousands of keys costs no query per key.
- **Edge case.** A key is never the target of a call, so a key named `type` does not hide the builtin `type`.

## Stylesheet selectors

A CSS, SCSS or Less file, and each `<style>` block of an HTML, Vue or Svelte file, is read for the classes and ids its rules select by. Each is a node labelled `selector`, so a lookup of a class name gives the stylesheet and the line that style it.

- **One node per name per file, at its first rule.** A class is named with its dot and an id with its `#`, as in `.card` and `#main`; its short name, which a lookup takes too, is `card`. A class and an id of one name are two nodes. The node's first line is where the name is written, its last the end of that rule, and it is held by its file.
- **Every place a rule names one counts**: each selector of a list (`.a, .b`), each part of a compound or combined one (`.a.b:hover > #c`), the argument of `:is()`, `:where()`, `:has()` and any other pseudo-class but `:not()`, and rules nested in `@media`, another at-rule or a rule.
  - **Example.** `.toolbar .badge:hover, #main { … }` at line 3 gives `.toolbar`, `.badge` and `#main`, each at line 3. A second rule for `.badge` at line 9 adds nothing.
  - **Edge case 1.** An escape is read as CSS reads it: `.sm\:w-1\.5` is the class `sm:w-1.5`.
  - **Edge case 2.** Not a definition: a name inside `:not()`, an attribute selector (`[class="card"]`), a property's value, and an at-rule's own condition, `@scope (.card)` or `@supports selector(.card)`.
- **Code before selectors, and selectors before settings.** A lookup by name answers for a selector only when no code symbol has the name, or when the selector is written with its mark and no code symbol has exactly that name; the selector's file with the name always reaches it ([Answers and the Code page](#answers-and-the-code-page)). `find` lists all three when the query names them, and a selector only its words match after the code of its step ([the order of a search](#answers-and-the-code-page)).
- **Only markup leads to a selector.** A call or a read of the same name is never taken for one. The one edge into a selector comes from markup that names it ([Markup that names a selector](#markup-that-names-a-selector)); the card of a selector with no such edge says that the graph links nothing to it. A stylesheet's file is linked as any other is: by an import that binds a name (`import site from "./site.css"`) and by a read of its text.
- **SCSS and Less: a part written on its parent's name is read in full.** `&-part` under a rule whose selector is one class or one id and nothing else, written out, is that name with the part: the class `.card-title` for `.card { &-title { … } }`, at the line of `&-title`. A part below a part is read the same way, and an at-rule or an `@include` with a block between the two changes nothing. `&.open` names the class `.open`, as in CSS.
  - **Example.** `.menu { &__item { &--on { … } } }` gives `.menu`, `.menu__item` and `.menu__item--on`. `#main { &-part { … } }` gives the id `#main-part`.
  - **Edge case 1.** Any other parent gives no node for the part: a list (`.a, .b { &-x { … } }`), a compound or combined selector (`.a.b`, `.a .b`, `.a:hover`), a tag, a placeholder, a mixin's block, whose `&` is the rule that includes it, and the top of the file.
  - **Edge case 2.** A name built when the stylesheet is compiled gives no node, and neither does a part written on it: `.icon-#{$name}` and `#{$sel}-x` in SCSS, `.@{name}` in Less.
  - **Edge case 3.** Not a selector: a variable (`$gap`, `@gap`), a function, a placeholder (`%quiet`), a mixin's name where it is defined (`@mixin edge`, `.edge() { … }`) and where it is used (`@include edge`, `.edge();`, `.plain;`), and the argument of `@extend` or `:extend()`. A rule with a literal class inside a mixin's block or a placeholder's is read as any rule is.
- **`<style>` blocks.** A file Linguist names HTML, Vue or Svelte is read for its `<style>` blocks, wherever they are in the file; an HTML file is read for its tags too ([Markup that names a selector](#markup-that-names-a-selector)), a Vue or Svelte file for nothing else. A block is read as CSS, or as SCSS or Less when its `lang` attribute names one (`<style lang="scss">`); a block in another language, such as Stylus or indented Sass, gives no node. A node's lines are lines of the file. One name is one node per file, whatever number of blocks name it.
  - **Edge case 1.** A `<style>` written inside a script's string or a comment is no block.
  - **Edge case 2.** A Vue or Svelte file's script is not read: the file still counts under the languages not read ([What is not read, and a file's language](#what-is-not-read-and-a-files-language)).
  - **Edge case 3.** When the blocks of an HTML file cannot be read, as when they are nested too deeply, none of them gives a node; the classes and ids its tags name are still read.
- **Left out.** Indented Sass (`.sass` files and `lang="sass"` blocks), which the SCSS grammar does not read. So are styles written in code, the `@import` or `@use` of one stylesheet by another, and a minified CSS, SCSS or Less file ([Every function](#every-function)); a markup file is not tested for being minified.
  - **Edge case.** The grammars are [tree-sitter-css](https://github.com/tree-sitter/tree-sitter-css), [tree-sitter-scss](https://github.com/tree-sitter-grammars/tree-sitter-scss) and [tree-sitter-less](https://github.com/jimliang/tree-sitter-less), and [tree-sitter-html](https://github.com/tree-sitter/tree-sitter-html) finds the blocks of all three kinds of markup file. They read a name of ASCII and Latin-1 characters and escapes; a class with other characters written as they are, such as `.按钮`, and an id with an escape, give no node. The SCSS grammar is built from its C sources, [vendored](../rust/extract/vendor/tree-sitter-scss/README.md) at version 1.0.0.

## Markup that names a selector

A class or an id written as text in markup links the symbol that holds the markup to the selector of exactly that name, by a `references` edge. `symbol .card` then lists who uses the selector, and `impact` and `tests-for` walk from a selector to the components and pages that name it. The code is [selectors.rs](../rust/extract/src/typescript/selectors.rs) for JSX, [html](../rust/extract/src/html/mod.rs) for HTML and [selector_links.rs](../rust/build/src/selector_links.rs) for the rule.

- **What is read.** In TSX and JSX, the attributes `className` and `class` on any element, and `id` on an element of the page (a lowercase tag: a component's `id` prop is its own). In HTML, the attributes `class` and `id` of every tag. A class value is split on whitespace and each word is a name; an id is one word.
- **The owner.** In JSX the function, method or class around the markup, else the file. In HTML the file, which is a node as any file is; an HTML file holds no other symbol but the selectors of its `<style>` blocks.
- **Names written as text only.** Read: a string, a template with no `${}`, each branch of `a ? "x" : "y"`, the right side of `cond && "x"`, both sides of `||` and `??`, each argument of a call inside the attribute, whatever the called helper is named, and, in a class attribute, each item of an array, in a call or not, nested arrays included. A name the code computes (a variable, a template with `${}`, a concatenation) makes no edge.
  - **Edge case 1.** An HTML value a template writes at run time, one holding `{{`, `{%`, `{#`, `<%`, `<?` or `${`, names nothing, its plain words included.
  - **Edge case 2.** HTML comments and the text of `<script>` and `<style>` hold no markup.
- **A key of an object passed to a call is a may edge.** `clsx("card", { active: on })` names the class `active`, and `button({ active: on })`, of the same shape, sets an option of `button`. No helper's name decides, so a key never proves a use: it gives a may edge, rule `selector-key`, to the stylesheets that the same name written as text would link to, and no edge when more than three define it. A name that the same symbol also writes as text keeps the edge of the text alone.
  - **Which keys.** A plain name, a string, split at white space, and a shorthand, `{ active }`. The object is an argument of a call in the class attribute, or an item of an array there.
  - **Edge case 1.** No edge when the value is no condition: a string, a template, a number, a ternary of those, an object, an array, a function or a class. `button({ size: "lg" })` gives nothing.
  - **Edge case 2.** No edge for an object passed to a call that is itself in a call's argument, `cn(buttonVariants({ variant }))`, for a computed key, `{ [name]: on }`, and for an object that is the attribute's own value or in another attribute, `style={{ width }}`.
  - **Edge case 3.** A computed key that reads a class of an imported stylesheet, `{ [styles.card]: on }`, links as `styles.card` does, by a must edge.
  - **Measured.** On eleven repos with TSX or JSX and stylesheets, keys gave 811 may edges on eight. The source was read for 210 of them, some on each of the eight: the key was a class of the element in 207. The three others are all in one repo, whose helper joins each key to a block's name, `b({ "hide-veil": on })` for `.g-drawer_hide-veil`, and where a story's stylesheet defines `.hide-veil`. The class may still be styled by another of the stylesheets that define the name: of the 45 edges read on excalidraw, chosen for their short, common names, 12 led to a stylesheet whose rule is for another element.
  - **Why no key of a call in a call.** In the same repos 250 such keys were written, nearly all options of a variant helper, and none matched a selector. No key with an object as its value was found.
- **A `<style>` block counts only for its own file.** A name that a page's own block defines gets one must edge, to that selector, and none to any other definer. A block never defines a name for another file, whether HTML, Vue (`scoped` or not) or Svelte, and even when that file imports the component.
  - **Example.** `a.html` holds `<style>.hero {} .card {}</style>`, and `site.css` defines `.card`. In `a.html`, `class="card hero"` links to its own two selectors. In `b.html`, `class="card hero"` links to the `.card` of `site.css` and to no `.hero`.
  - **Limit.** The `<style>` of a Vue component without `scoped`, and a `:global()` rule in Svelte, style the whole page at run time. The graph cannot tell which pages mount the component, so no other file is linked to them. The same holds for a template that includes another whose `<style>` block defines the name (`{% include "_styles.html" %}`): the include is not read, so the name does not link to that block, and it links to a stylesheet when one defines it.
- **Must or may.** For a name its own file's block does not define, only stylesheet files (CSS, SCSS and Less) count. The edge is a must edge when the file imports a stylesheet that defines the name (`import "./site.css"` or one that binds a name), or when exactly one stylesheet of the repo defines it. When two or three stylesheets define it and the file imports none of them, each gets a may edge with the rule `selector-name` ("possible, 1 of 3"). When more than three do, no edge is made.
  - **Why three.** Measured on seven repos with stylesheets (about 1,750 selector names), no name had more than two defining stylesheets; three is that maximum plus one. No repo measured held a component app with many stylesheets, so the number rests on thin evidence.
  - **Measured precision.** Of 30 must-edge candidates of HTML pages read against their source on four repos, 27 were right. The three wrong ones were a generated page with its own `<style>` block whose classes another folder's stylesheet also defines by coincidence. A name its own block defines now links to that block (15 of the page's 16 must edges). One must edge is still wrong: `.number`, which the page names but its block does not define, and which one unrelated stylesheet does.
- **Scoped stylesheets.** A stylesheet whose file name holds `.module.` scopes its classes to its importers. A name written as text never links to it. `styles.card` and `styles["card-wide"]`, where `styles` is the name a default import binds to a stylesheet, link to that stylesheet's selector by a must edge, and to nothing when it defines none.
- **Linked by kind and name.** The target is any node labelled `selector` of that exact name with its mark, `.card` or `#main`, whatever the stylesheet language of the file that defines it.
- **Left out.** `classList.add` and `querySelector`, the names a utility-class framework generates, Vue and Svelte templates, a namespace import (`import * as styles`), and the stylesheets an HTML page loads by `<link>`: a page's names follow the one-definer rule alone.

## Concepts

A concept is a business rule or workflow, written by an agent and stored as the kind rule or flow. It is the bridge from a design page to the code that carries it out: a name, a one-line meaning, and an ordered list of anchors, each a symbol or a file.

| Concept | Kind | Anchors, in order |
|---|---|---|
| "Checkout" | Flow | `Cart.total`, then `chargeCard`, then `saveOrder`, then `sendReceipt` |
| "Only an admin deletes a user" | Rule | `requireAdmin`, then `deleteUser` |
| "Sign-up" | Flow across areas | `validateEmail` in login, `createAccount` in accounts, `sendWelcome` in mail |

- **Example 1.** The design says "an order is charged before it is saved". The planner asks for the concept "Checkout" and gets the four functions in that order, without searching.
- **Example 2.** A worker changes `chargeCard`. The concept shows it is step two of "Checkout", so the reviewer knows which flow to probe.
- **Area or concept.** An area answers "which part of the project is this code in". A concept answers "which code carries out this flow or rule, and in what order". One concept may cross several areas.
- **In a host's workflow only the planner writes a concept**, through one tool; from the command line anyone can ([Writing them from the command line](#writing-them-from-the-command-line)). A concept is written with at least one anchor. Every anchor must be in the base branch's graph. Writing a name that exists replaces that concept. Every role can read them.
  - **Example.** A worker finds that `refundOrder` must run after `cancelShipment`. It says so in its report, and the planner writes the concept.
- **A repo's concepts can be surveyed** ([concept_list.rs](../rust/read/src/concept_list.rs)): `code_graph_concept_list`, `code-graph concept list` and `conceptPage` answer alike. The tool is listed for every graph, as `code_graph_edges` is ([Areas](#areas)). With no concept declared, the answer is no error: it adds a `note` that none is declared and that `code-graph concept set` declares one.
  - **By name alone** (`names_only`): each concept's name, kind, status and anchor count. Example: `code-graph concept list --names-only` lists 100 concepts in one answer, where their bodies take many.
  - **In pages** (`limit`, 200 by default and at most, and `offset`): each answer says how many rows there are (`total`), how many follow (`more`) and where the next page starts (`nextOffset`, left out on the last). Example: with 100 concepts, `--limit 40` says 60 more and `--offset 40`. An answer the tool cuts to fit its size gives the offset it stopped at.
  - **By place** (`path`, `area`): the concepts with an anchor in a file, in a folder and all under it, or in an area and those nested in it. A symbol is in the areas it is placed in and its file's, as in a search. With both, one anchor must be in both. Example: `--path src/checkout` lists "Checkout" when `src/checkout/pay.ts` holds `chargeCard`. An anchor whose file is gone is still found by its path and by the area whose patterns hold it.
  - **Files with no concept** (`gaps` `files`): the files of the place, or of the repo, no concept has an anchor in. An anchor on a function covers its file. Example: `--gaps files --area billing` lists `src/billing/tax.ts` when no concept names it or anything in it.
  - **Anchors with no product caller** (`gaps` `anchors`): the anchored functions, methods and classes that the dead-code listing has as `unused` or `test-only`, each with its row there, `reachability` included, and the concepts it is in. Example: "Checkout" still names `oldCharge`, which nothing calls now: it is listed as `unused`. A row is a lead to check, not proof, for the reasons that listing's false positives have. `notJudged` counts the other anchors that cannot be told: on a file, gone, in test code or of another kind such as an interface, and those an unproven use may reach, which the dead-code listing counts and does not list. An anchor in neither is in use by product code, `file-local` code included. One anchor can name several symbols of its file, such as a function and the function of the same name that it returns: it is a row when the listing has any of them as `unused` or `test-only`, then not judged when an unproven use may reach any.
- **A concept may name its design page** (trustmybot/tmb#471). The page is a doc in the repo: its path from the repo's top, with an optional `#heading`, such as `docs/design/checkout.md#order-of-steps`. The heading is matched as GitHub links to a Markdown heading.
  - **Example.** "Checkout" names `docs/design/checkout.md#order-of-steps`. The planner reads the concept and opens the design it carries out.
  - **Read from git.** The page and its headings are read at the base branch's commit, as the code is, never from the working folder. Writing a concept whose page or heading is not there is refused, and the refusal names which.
  - **Edge case 1.** The page is renamed or its heading is reworded. The next index of the base branch no longer finds it, so the concept is marked broken for review, as with a lost anchor, and its status names the design page as what broke.
  - **Edge case 2.** A concept names no page. Nothing is checked for it.
  - **Not accepted yet:** a design document kept in the record (trustmybot/tmb#302).
- **Every index of the base branch re-checks them.** In a graph a host uses, which its [mark](#what-the-file-holds) says, they are checked against `base` alone, and a checkout's build changes none of them; while such a graph holds no `base` yet, they are checked against the checkout's layer built last. In a graph with no mark, each build of a checkout's layer or of `base` re-checks them against the layer just built, and a write is checked against whichever of those was built last. So `index` in any linked worktree checks them against that worktree's commit, and the next `index` in the main checkout brings them back, even one that finds its layer current: it re-checks them against that layer and sets the layer's build time to now. The same holds for [areas](#areas) and [named databases](#a-databases-entity-relationship-diagram). A rebuild keeps and re-checks them too ([Substrate](#substrate)).
- **Anchors are stable keys.** An anchor stores the path and the qualified name, not a row id.
  - **Example.** A file is parsed again. No anchor is orphaned.
  - **Edge case.** A function an anchor names is renamed. The anchor no longer finds it, so the concept is marked broken for review. Under H2 that is a false alarm: a rename is not drift ([Hypotheses](#hypotheses)).
- **The re-check proves two things today: each anchor is still there, and so is the design page and its heading when the concept names one.** It does not prove that a flow's steps still run in their order, or that a rule's guard is still on the way to what it guards.
  - **Example.** A refactor makes `saveOrder` run before `chargeCard`. All four anchors of "Checkout" are present, so the concept stays verified, and the drift is not seen.
- **Planned: the checks H2 needs.** Each reads the edges the graph already has.

| Check | What it reads | Breaks when |
|---|---|---|
| A flow's order | The call edges between its anchors | A step is no longer reached after the one before it |
| A rule's guard | The callers of the guarded symbol | A caller reaches `deleteUser` and not `requireAdmin` |
| An area's dependencies | The edges that cross from one area to another | Code in an area depends on an area the design says it must not |
| A rename | The symbol's body and its edges, unchanged under a new name | Never: the anchor follows the symbol, and the answer says it was renamed |

## Areas

An area is a logical part of the project, such as login or billing, with a one-line purpose. With areas the planner can say which part a piece of code belongs to, and tests are one area.

**An area holds functions, not only files** (trustmybot/tmb#308). Folders match the design only in a well-kept codebase, so an area is a group of nodes at function level. A path pattern stays as the shortcut for whole files, and one file may hold functions of several areas.

- **Example.** `utils.ts` holds `formatInvoice` and `hashPassword`. The first is in billing and the second in login.
- **The planner judges, code-graph stores.** Which functions belong to an area is the planner's call, as naming the areas is. code-graph decides no placement by rule: it stores what the planner places, checks it at each index and lists what is not placed yet.
- **A function or a class is placed by name.** The planner names it as a concept's anchor is named: its path and its qualified name. There is no pattern on names: a pattern is for whole files.
  - **Example.** Billing places `src/utils.ts` `formatInvoice`. Nothing else in `utils.ts` moves.
- **A placement stores the path and the qualified name, not a row id**, so it holds across a rebuild, as an anchor does. The placements are kept beside the area's patterns, and an area may have placements and no pattern.
- **A member follows the symbol around it.** A method with no placement of its own takes its class's, and so on outward to the nearest symbol that is placed.
- **A placement comes before the file's areas.** A symbol's areas are the areas it is placed in, then its file's. Its main area is the first: a placement, else its file's main area.
  - **Example.** `utils.ts` is in the area shared by a path pattern. `formatInvoice` is in billing and shared, with billing its main area. `slugify`, which nobody placed, is in shared.
- **A file is in every area that holds one of its functions.** Its areas by pattern come first and keep their order, so a placement never changes a file's main area when a pattern names the file.

How a write is checked, what the re-check does and what counts as not placed yet are in [Areas: cases](#areas-cases).

The rest holds for patterns and placements alike.

- **Defined by path patterns**, to include and to leave out, **and by placements**. A path rule cannot tell login from billing, so the planner names the areas and code-graph stores and checks them. A function with no placement, its own or one around it, takes its file's areas.
- **In a host's workflow only the planner writes or removes an area**; from the command line anyone can ([Writing them from the command line](#writing-them-from-the-command-line)). The planner names them itself and asks nothing ([When the areas change](#when-the-areas-change)). Every role can list them, and so can the Human from the command line.
- **"tests" is there from the start**, and holds every file the built-in test rule matches. The planner changes that rule on the area itself, with patterns to add and to leave out. It cannot be removed. It decides which files the graph calls test code; in a production file, a symbol's placement by name and its language's own mark can make that one symbol test code ([Test code and production code](#test-code-and-production-code)).
- **One level of nesting.** An area may have a parent.
- **A file can be in several areas, and has one main area**: its nested area, else the area with the most exact pattern, else the name that sorts first, and tests always comes last ([Areas: cases](#areas-cases)).
  - **Example.** A test file inside billing has billing as its main area and is also in tests.

What happens when a pattern matches no file, a file is in no area or an area breaks, and where an area shows in answers, search and the dashboard, are in [Areas: cases](#areas-cases).

**The edges between areas check the layering**: a module boundary or a dependency rule. The tool `code_graph_edges` and the command `code-graph edges` list the resolved calls and imports whose source symbol's file is in one area and whose target symbol's file is in another ([area_edges.rs](../rust/read/src/area_edges.rs)), so the planner can hold the project's layers against its design without running the project's linter. An import counts by the file its statement names: its second edge, to the definition behind a re-export ([How a name is looked up](#how-a-name-is-looked-up)), is left out.

- **With `from` and `to`**, the file pairs between the two areas, most edges first, each with its count and up to five sample edges (caller, callee, kind, line, and `typeOnly` on an import) and a more count.
- **With only `from` or only `to`**, the edge counts to or from each other area, the files in no area counted as no area. **With neither**, the counts between every pair of areas that has edges.
- **A file in several areas counts for each**, and an edge inside one area is left out of the counts. An edge counts from area A to area B unless both its files are in both A and B: such an edge lies inside the part the two areas share, so it counts in neither direction. The pairs, the summaries and the matrix all follow this rule. Example: with engine = `src/engine/**` and graph = `src/engine/graph/**`, an edge between two files under `src/engine/graph` counts for neither pair, `src/engine/run.ts` → `src/engine/graph/walk.ts` counts engine→graph, and `src/engine/graph/x.ts` → `src/engine/run.ts` counts graph→engine. Areas that do not overlap are not affected. `kind` keeps calls or imports; `limit` (20, at most 100) and `offset` page the pairs or rows, and the answer gives the totals. An area the graph does not have is refused, naming `code_graph_area_list`.
- **Filters narrow the edges before anything is counted**, so they hold in every view, for the counts as for the samples. The answer repeats each filter asked.
  - **`imports`** lists only imports: `type-only` for those that load no code, `loading` for the rest ([Edges on proof](#edges-on-proof)). It does not go with `kind` `call`.
  - **`from_code_type` and `to_code_type`** keep the edges whose source, or target, file is test code (`test`) or not (`product`), by the file's stored `lane`. A symbol that is test code inside a production file, such as a Rust `#[test]`, has its file's code type here. The command writes them `--from-code-type` and `--to-code-type`, the package `fromCodeType` and `toCodeType`.
  - **Example.** `code-graph edges --from cli --to engine --imports loading --from-code-type test` lists the test files of `cli` that load code of `engine`.
- **With no area declared, it answers and says so.** The tool is listed for every graph, as many MCP clients read the tool list once, at their start, and a host may serve one list for several repos. With no area, or only the built-in tests area, the answer is no error, whatever area it names: it adds a `note` that areas are what it compares, that none are declared, and that `code-graph area set` declares one, as a program hosting the graph also can.

### When the areas change

**Built (trustmybot/tmb#465). The code graph gives the signal and the planner judges. The Human is not asked.** Each index re-checks the areas, and the session start names, in one line, the files in no area, each area marked broken and each area marked for review. The same line names each concept marked broken for review (trustmybot/tmb#310), so the planner rewrites its anchors.

| Scenario | The signal, from the code graph | The planner |
|---|---|---|
| Cold start | The first index ends and only tests exists | Names the areas from the map and writes them |
| New code | An index leaves files in no area | Places them, or names a new area |
| A restructure | An area is marked broken, or its size moved by more than a quarter | Redefines it |
| A design change | None | Redefines the areas when a task's scope shows they no longer fit the design |

- **Example.** A refactor moves billing into two folders. The next index marks the area broken, the session start names it in one line, and the planner redefines it.
- **Edge case.** A project is too small to split. The planner leaves it with tests alone.

### Writing them from the command line

**Areas, concepts and named databases can be written by hand, with or without a host program.** The commands run the same Rust functions as the package's `upsertArea`, `upsertConcept`, `upsertDatabase` and their removals ([declare.rs](../rust/cli/src/declare.rs)), so both refuse the same things.

| Command | Example |
|---|---|
| `area set` | `code-graph area set billing --purpose "Prices and invoices" --include 'src/billing/**' --place src/utils.ts#formatInvoice` |
| `area list` | `code-graph area list` |
| `area remove` | `code-graph area remove billing` |
| `concept set` | `code-graph concept set checkout --kind flow --body "Charge, then save" --anchor src/pay.ts#chargeCard --anchor src/orders.ts#saveOrder --design-page docs/checkout.md#steps` |
| `concept remove` | `code-graph concept remove checkout` |
| `database set` | `code-graph database set shop --purpose "The shop's tables" --include 'db/shop/**' --exclude 'db/shop/old/**'` |
| `database list` | `code-graph database list` |
| `database remove` | `code-graph database remove shop` |

- **Where they are kept.** In `graph.db` alone ([What the file holds](#what-the-file-holds)), never in a file of the repo, so nothing is committed and another clone does not get them. An index keeps them; deleting `.code-graph/` deletes them, unless they were exported ([Exporting and importing what is declared](#exporting-and-importing-what-is-declared)).
- **`list` reads them back**, opening the graph read-only as every read does. `area list` answers as the tool `code_graph_area_list`: each area with its purpose, parent, patterns, the symbols it holds by name (`symbols`), file count and status with its reason, then the files in no area. The tool is listed for every graph; with no area but the built-in ones, a `note` says that none is declared and that `area set` declares one. `database list` answers each named database with its purpose and patterns. With none declared, each names its `set` command. The concepts' list is `concept list` ([Concepts](#concepts)).
- **`set` adds the entry or replaces the whole of it.** An option left out is empty in the new entry. The one exception: an area written without `--place` keeps the symbols it places by name. To drop them all, remove the area and write it again. The package's `upsertArea` has no such exception: a call without `symbols` deletes them.
- **A new name must not start or end with white space**, which no reader sees. `set` and `remove` leave it out of the name given, and the package's `upsertArea` and `upsertConcept` refuse such a name, as they do a blank one. An entry an older version stored under such a name is still replaced and removed by that name, spaces included, and an import still brings it back.
- **What a write is checked against** is what an index re-checks against: a host's `base` in a graph a host marked, else the layer built last. The answer names the layer and its commit. A file added since that commit is not found until `code-graph index` runs again.
- **Exit codes.** A refused write exits 1, says why and changes nothing. A wrong or missing option exits 2. Removing a name the graph does not hold exits 1 and lists the names it does. With no graph built, each command says to run `code-graph index` first.
- **A host's graph.** The commands write in it too, and the host sees the entries. One with an older schema is refused and left as it is, as `index` refuses it.
- **No MCP tool writes them**: `code-graph mcp` stays read-only.

## Exporting and importing what is declared

Areas, concepts and named databases are written by people and agents, so no build can make them again. `graph.db` holds the only copy until someone exports it.

| What happens to `graph.db` | Areas, concepts and named databases |
|---|---|
| An upgrade to a newer schema | Each is kept unchanged, from schema 1 on; placements exist since schema 20 and named databases since schema 22 |
| A rebuild, `code-graph index --force` included | Each is kept. Areas and concepts are re-checked: their status may change, what was declared does not |
| The file is damaged | They can often still be read from it, by the steps below. Else an earlier export brings them back |
| The file is gone | An earlier export brings them back: run `code-graph index`, then `code-graph knowledge import <file>` |

**To recover from a damaged graph**, in this order:

1. Run `code-graph knowledge export --out <a new file>`. It works when the damage is elsewhere in the file, since it reads only the tables of what was declared. It reads a graph of any older schema too, as it is: `index` could not upgrade a damaged one first.
2. Move `.code-graph/graph.db` aside, with `graph.db-wal` and `graph.db-shm` when they are there, and keep them.
3. Run `code-graph index`, which builds a new graph.
4. Run `code-graph knowledge import <file>` with the file of step 1, or an earlier export when step 1 failed.

When a command or an MCP tool stops on the damage, its error names the file and prints these steps. For a graph file that a host named to the tools, the steps leave the building to the host. When `knowledge export` itself does, the declared entries cannot be read from the file: it writes nothing, never a part of them, and its steps start at the move. The file is judged damaged by SQLite's result code (`SQLITE_CORRUPT`, `SQLITE_NOTADB`), by a table its schema version says it has and it lacks, or by a stored text that is no UTF-8 or a stored parse that is not readable, never by the words of an error. No command moves or removes the file, as it may hold the only copy of what was declared.

**Overwritten bytes that still look valid are not detected.** The file has no checksums, so a letter changed inside a purpose, a concept's body or a path is read, and exported, as if someone had written it. Compare an export of a graph you suspect with an earlier one.

**`code-graph knowledge export [--out <file>]`** writes them as one JSON text to the file, or to standard output, and then writes no file ([transfer.rs](../rust/knowledge/src/transfer.rs)). It only reads the graph. code-graph puts nothing in a repo's history, so keep the file outside the repo.

- **`--out` replaces a file whole or not at all.** The text goes to a new file beside it, which then takes its name, so a full disk leaves the old export as it was. A symlink is followed to its target. The new file is never readable by more people than the one it replaces.
- **A file that can be written only in place is refused**, and the error says why: its folder takes no new file, or the file is mounted by itself, as a container's bind mount is. Writing in place could leave half an export. Name a file in another folder, or leave out `--out` and send the output to the file.
- **A pipe, a device or an open file (`/dev/stdout`, `/dev/fd/3`) is written directly**, after what it holds. `--out /dev/stdout` gives the text alone, as with no `--out`.
- **`--out` never replaces the graph.** The export is refused, with nothing written, when the file is `graph.db` or one SQLite keeps beside it (`-wal`, `-shm`, `-journal`), also through a relative path, a symlink, a hard link or another letter case where the file system ignores case. Edge case: on Windows a hard link to the graph is not refused; only that name gets the new file, and the graph stays.
- **A graph with nothing declared replaces no file.** The export is refused, since after a lost graph it would put an empty file in the place of a good one. The built-in "tests" area counts only once someone changed it. A file that is not there yet is written.

```json
{
  "formatVersion": 1,
  "areas": [
    {
      "name": "billing",
      "purpose": "Invoices and payments.",
      "include": ["src/billing/**"],
      "exclude": [],
      "placements": [{ "path": "src/utils.ts", "qualifiedName": "formatInvoice" }]
    }
  ],
  "concepts": [
    {
      "name": "Checkout",
      "kind": "flow",
      "body": "An order is charged before it is saved.",
      "designPage": "docs/design/checkout.md#order-of-steps",
      "anchors": [
        { "path": "src/pay/charge.ts", "qualifiedName": "chargeCard" },
        { "path": "src/orders.ts" }
      ]
    }
  ],
  "databases": [
    { "name": "shop", "purpose": "Orders.", "include": ["db/shop/**"], "exclude": [] }
  ]
}
```

- **It keeps** every field a person declares. A nested area also has its `parent`, by name. An anchor with no `qualifiedName` is a whole file.
- **It leaves out** what the graph works out or records: ids, authors, times, statuses, commits. No absolute path is in it.
- **The built-in "tests" area is in it**, as the planner may change its patterns ([Areas](#areas)).
- **The same content gives the same bytes.** Each group is sorted by name, and each list stays in its stored order, since the order of a concept's anchors has a meaning. So `diff` of two exports shows what changed between them.

**`code-graph knowledge import <file>`** checks the whole file, then writes it in one transaction.

| Case | What happens |
|---|---|
| The graph has an entry of the same name | The file's replaces it, whole |
| The graph has an entry the file does not name | It stays |
| An area comes before its parent in the file | They are linked all the same |
| An anchor, a placement, a design page or every file of an area is gone | The entry is kept, marked broken as a rebuild marks it, and listed with the reason. Writing one by hand is refused instead |
| A database matches no file, or two databases hold one file | It is kept and listed. A database has no status to mark |
| The file is not JSON, has another `formatVersion`, or holds an invalid entry or an unknown field | Nothing changes, and the error names the entry and the field. With no graph yet, none is made |
| An object in the file gives a key twice, such as two `areas` | Nothing changes, and the error names the key and its line |
| No layer is built yet | The entries are stored, and the next index checks them |

- **What it is checked against** is the layer a write by hand is checked against ([Concepts](#concepts)).
- **Example.** `graph.db` was deleted. `code-graph index` builds the code's part again, `code-graph knowledge import declared.json` brings the rest back, and an export then gives the same file.
- **Edge case.** `formatInvoice` was renamed since the export. The import keeps billing with its placement, marks it broken and says `places symbols gone: src/utils.ts#formatInvoice`.
- **In a host's process**, `exportKnowledge(db)` answers the text, and `importKnowledge(db, actor, text, repoDir)` answers what it wrote, or the reason it wrote nothing.

## Consumers

| Question | Asked by |
|---|---|
| What does this project look like? | The planner at the start of a session |
| Where does X live? | Every role |
| What calls or imports X, and which tests cover it? | The planner when it scopes a task; the worker before it changes X; the reviewer when it judges what a change may break |

```mermaid
flowchart LR
    G[(Code graph)] --> P["Planner: the map at session start, then lookups and a draft of a task's files"]
    G --> W["Worker: what calls X, before it changes X"]
    G --> V["Reviewer: what a change may break"]
    G --> H["The Human: the command line and the dashboard's Code page"]
    G --> D["Health check: behind, older indexer, files not parsed"]
```

- **Agents read it through code-graph's tools**, as calls that return an answer. The Human reads it on the dashboard's Code page and from the command line, which reads the same graph ([the reference](https://github.com/trustmybot/tmb/blob/2ac0641a19632365305ac150ed3033a807f06ebe/docs/reference/README.md#the-record-from-the-command-line)).
- **The planner** reads the map at cold start and asks "where does X live" directly. A scope gives it a draft of a task's files: the hits for the task's objective, plus the callers, importers and tests of the symbols, files and folders it names, and the files that define the tables those symbols write, or read when the objective names the table.
  - **A scope follows table edges to the defining file, for a change to the data.** Each symbol a scope widens (a named anchor, an anchored file's code, the first search hits) that writes a table, with any hint, brings in the files holding that table's creating write ([Data sources](#data-sources)), with the reason `defines:<table>` (trustmybot/tmb#309). A table the seeds only read brings in nothing, unless the objective names it: the table's last name part, whatever characters it holds, stands in the objective as a whole word (no letter, digit or `_` on either side), case ignored, with no stemming (trustmybot/code-graph#57). A file that only reads or changes the table is not brought in, and an edge to the store alone brings in nothing. A test file's creating write, such as a fixture's `CREATE`, counts only for a table no product file creates. One table brings in at most `TABLE_DEFINERS_MAX` files, five, the first by path, and all tables together at most `DEFINERS_TOTAL_MAX` files, eight ([scope.rs](../rust/read/src/scope.rs)), so a table created in many migration files, or a seed writing many tables, does not flood the draft; a file brought in only by tables ranks after the anchors and search hits, however many tables it defines. The area filter holds for them as for callers, and a defining file's own tables are not followed.
  - **A folder is an anchor for every file under it.** An anchor is read in this order: a file's path, a symbol whose full or stored short name it is in exactly its letters, a folder's path, and last a symbol whose full name ends in it or whose name differs from it by case ([scope.rs](../rust/read/src/scope.rs)). As a folder, each file of the layer below it, at any depth, is in scope with the reason `anchor`, whatever the area filter. The folder's path is matched exactly, case included, with a leading `./` and trailing slashes dropped. A trailing slash names the folder alone: `ledger/` is the folder where `ledger` is a function. `port` is the folder `port` and not the namespace `leveldb.port`, which its full name reaches, and `table` is the folder `table` and not the class `Table`. `.` and an empty path name the whole repo, so they stay unresolved. <!-- doc-review-ignore: missing_path -->
    - **A bound on widening.** The folder's files widen to callers, importers and tests as an anchored file does, up to `FOLDER_FILES_WIDENED_MAX` files, 30, over all the folders of one scope, folder by folder in the order asked, each by path ([scope.rs](../rust/read/src/scope.rs)). A file with nothing to widen, such as one of a language code-graph does not read, and a file that is an anchor itself do not count. The rest are still listed, and `folderFilesNotWidened` says how many there are; it is left out when there are none. The text answer says the same in a line that starts `Not widened:`.
    - **Why 30.** One call with a folder alone as its anchor, the median of 5, all bounds measured in one run on a loaded Apple silicon Mac on 2026-12-22, against name-based graphs of two pinned repos: sanic (682 files) with its folder `sanic`, 136 files, and hono (578 files) with `src`, 316 files. At 30, the folder `sanic` already brings in 134 of the 156 files it brings in with no bound. On the same machine less loaded, the calls at 30 took 45 ms and 48 ms.

      | Bound | sanic `sanic` | hono `src` | sanic's answer as JSON |
      |---|---|---|---|
      | 0 | 7 ms | 18 ms | 17 KB |
      | 10 | 35 ms | 55 ms | 44 KB |
      | 30 | 67 ms | 54 ms | 66 KB |
      | 50 | 113 ms | 73 ms | 107 KB |
      | 100 | 158 ms | 115 ms | 182 KB |
      | none | 180 ms | 277 ms | 196 KB |
  - **An anchor a scope cannot find gets suggestions.** It stays in `unresolvedAnchors`, and `anchorSuggestions` lists, for each such anchor with any, the nearest files or symbols, shaped as find's `nearest` (trustmybot/code-graph#56). A file path (one holding a `/` or ending in an extension the layer holds) first gets the files of its name, case ignored, those under its own folder or the nearest parent of it first, as a file that moved deeper keeps its name: `src/dashboard/queries.ts` suggests `src/dashboard/record/queries.ts`. A path whose file name no file has, such as a misspelled one, gets no suggestion. Any other anchor gets the nearest names, as find gives for a miss. The scope takes no suggestion in: the planner retries with one. The field is left out when no anchor has a suggestion. <!-- doc-review-ignore: missing_path -->
- **The reviewer starts from git's diff.** The diff says what changed, and no graph tool repeats it. The reviewer asks the graph only what the diff cannot say: what calls a changed function, and which tests cover it.
  - **`code-graph diff` splits who depends on a changed or removed symbol.** On the base side's layer, `callers` and `possibleCallers` are production code only; `testCallers` holds every must call, read or write from test code, by the test-code rule `tests` uses; `readers` are the production symbols with a `reads_field` edge (a field, a Python class constant, a Rust module or impl constant) or a `reads_config` edge (a settings key) to it, and `writers` those with a `writes_field` edge. Code that names it in a type is in `callers` or `testCallers` after the calls, its edge `uses_type`. A may edge from test code is left out, and the test stays in `tests`. The text output heads each list apart: callers, possible callers, test callers, readers, writers, unresolved references and tests.
  - **`unresolved` tells "no callers" from "not known"** (trustmybot/code-graph#89). Each changed or removed symbol has `unresolved`, a list cut as the others are (`total`, `items`), of the unresolved references on the base side's layer to its short name, from production and test code alike: the count and sample its card gives on that layer. A call whose target is known is not among them, on the card or here: an external call, such as `seen.get("a")` on a `Map` for a changed `Registry.get`, or one resolved to code with no node ([The three states of a call site](#the-three-states-of-a-call-site)). Each may mean this symbol or another of its name, so none is a caller. **Example.** A removed `Mirror.release`, called as `mirror.release()` through a parameter with no type, has no `callers` and one `unresolved` reference. The text output prints them under `unresolved references to its name, which may or may not mean it`, and prints nothing when there are none.
  - **A class's `tests` are those `tests-for` gives for it**: the tests of everything it contains included, a changed class's on both layers.
  - **Edge case.** A plain module-level variable has no read edge yet: `RATE = 2` at a Python module's top, read as `RATE` in the same module or after `from conf import RATE`, gives `RATE` no readers, so a change to it lists none.
  - **A diff describes the two commits it names, whatever another program writes meanwhile.** The check that each side's layer holds its commit, built by this extractor with the strategy asked for, and every graph read of the answer run in one read transaction, which holds back no writer and is not open while a layer is built. When the check fails, the sides are built and read again, a side that was in the checkout's own layer or `base` now in its diff layer; after five reads the diff fails, naming the layers.
    - **Example.** `diff main HEAD` reads `main` from `checkout:main`, and another program indexes that checkout at a new commit before the read: the diff builds `diff:<commit>` for `main`'s old commit and answers from it.
  - **What a first diff costs: two whole layers.** A diff whose layers are built takes about a tenth of a second on hono; a side whose commit no layer holds is built whole, however little changed. The files are cheap, as each unchanged one reuses its stored parse. A type-based build takes most of its time in the language tools, 67 to 89% on the TypeScript repos measured with a small change between the sides, as a compiler reads and checks the whole repo each time.
    - **When both sides need a type-based build, their language tools run at the same time** ([layer.rs](../rust/build/src/layer.rs), `build_two_layers`). Both commits are read and parsed first, in turn, so a parse new to both is made once. Then each side asks its tools, and then the layers are written in turn, the base first. No write waits on a tool, so another program can write the graph meanwhile. The rows, their ids and the answer are those of two builds in turn.

      Each figure is the median of five first type-based diffs, the two ways taken in turn on a busy machine (10 cores, 24 GB, load 14 to 18), with a small change between the sides. Memory is the peak of code-graph and all it started.

      | Repo | In turn | At once | Memory in turn | Memory at once |
      |---|---|---|---|---|
      | hono (TypeScript) | 28.4 s | 21.5 s | 2.0 GiB | 3.6 GiB |
      | zod (TypeScript) | 24.5 s | 16.7 s | 1.5 GiB | 2.9 GiB |
      | flask (Python) | 19.2 s | 12.0 s | 296 MiB | 513 MiB |
      | gin (Go) | 3.1 s | 2.2 s | 229 MiB | 405 MiB |
    - **By name, or with one side to build, nothing runs at once.** A name-based build is mostly its write, and a graph file takes one writer at a time.
    - **The memory rule.** The tools of both sides run at once only when the memory available holds both and the machine has 4 cores or more; else the sides take turns, as they also do when the system does not say how much memory is available ([room.rs](../rust/tools/src/room.rs)). A side is taken to need 256 MiB, and 640 bytes for each byte of code the tool with the most to read reads.
      - **Why these numbers.** Two compilers at once take nearly twice the memory of one. The rule must know that before they start, and the size of the code is what it knows. Of nine repos in five languages, hono took the most for its size: its compiler peaked at 1.8 GiB for 3.0 MB of TypeScript, about 650 bytes for each byte of code, or 560 beside the 256 MiB. The others took 60 to 480. So the rule asks for more than most repos use, and on a large repo it may choose turns where there was room. A compiler and its runtime keep more than one core busy, so on fewer than 4 cores two would mostly wait for each other.
      - **What counts as available.** On macOS the free and the inactive pages; on Linux the kernel's `MemAvailable`, or what is left of the control group's limit, as in a container, when that is less; on Windows the available physical memory.
      - **When the rule is wrong, the side is built again.** A side whose tool ran out of time, could not start for want of memory or was ended by a signal while the other side's ran is built again by itself. A tool that ends with an error of its own would fail alike by itself, so its side gets the note of a failed tool. That is also all code-graph can tell of a tool Windows ended, which has no signals, or of one that ends itself with an error when memory runs out.
    - **A failure or an interrupt leaves no process and no half-written layer.** When one side fails, as when git cannot read a file, the other side's tools are stopped, with the programs they started, and the diff reports that failure. SIGINT, SIGTERM, SIGHUP or SIGQUIT to the `code-graph` binary first stops every program its build runs, the language tools, the questions put to an interpreter or a toolchain and git ([running.rs](../rust/tools/src/running.rs)), and then ends it by that signal. The npm package's `code-graph` command is a launcher ([code-graph.js](../bin/code-graph.js)) that runs the binary as a process of its own: it passes SIGINT, SIGTERM and SIGHUP on, waits for the binary, and ends with its exit code or by its signal. A layer is one transaction, so it is there whole or not at all. A host that runs code-graph in its own process handles its own signals.
      - **The MCP server stops its diff when its client is gone.** That is when the server's standard input ends, as it does when the client closes it or ends. The diff that runs is stopped with its language tools and answered with an error that says so, and one that waits is not started. The lookups that wait are answered first, as they are short and a client may close its input and still read; then the server ends.
      - **What an ended program left running is stopped too.** Its parent is gone, so it is found by its process group: the binary starts each program in a group of its own, and what is left in the group ends when the program is seen to have ended, is stopped or is no longer needed.
      - **Edge case.** Three things are out of a stop's reach. A program that moved to another process group or session, as a daemon does, is found only while the programs that lead to it still run. SIGKILL cannot be heard: sent to the launcher, it leaves the binary running, and sent to the binary, or to its process group, it leaves the tools running until they end by themselves. And in a host that runs code-graph in its own process, the tools stay in the host's group, as the host may not stop them on a signal, so what an ended program left running there is not found.
      - **Edge case.** On Windows a stop ends the tool alone, not the programs it started or left running, and Ctrl+C reaches every program of the console by itself. The launcher passes nothing on there.
    - **Why a layer does not take over the rows of unchanged files from a nearby one.** A file's rows depend on other files too. Resolution by name checks a name against every callable of the repo, so renaming one method in hono changed 130 name-based and 102 type-based edges in files that did not change. Nor can the compiler be asked about the changed files alone: that lost a may edge, since the rule for a call of a parameter reads the callers in other files ([Edges on proof](#edges-on-proof)).
  - **What `code-graph diff` writes, and nothing else.** The command and the tool `code_graph_diff` write the same things:
    - **Always, all inside the folder of the repo's graph file.** That is `<repo>/.code-graph/`, or for a linked worktree its main checkout's ([Schema](#schema)); nothing is written in the worktree. Diff layers in `graph.db`: a side whose commit the checkout's own layer or `base` holds reads that one; any other side's diff layer is reused, its build time refreshed, or built, and the cleanup rule drops the old ones, keeping this run's, the 4 built most recently and any built within the hour. The parse rows a build adds to graph.db's `parsed` table, one per file version (blob) and kept by blob, not by layer: dropping a layer leaves them, so graph.db grows with each new commit, index or working-folder snapshot. The folder and `graph.db` when missing, in WAL mode with its `graph.db-wal` and `graph.db-shm` files; an older graph's schema upgraded in place, unless a host [marked](#what-the-file-holds) it, which refuses the diff. And `.gitignore` (`*`) when it is missing.
    - **When a side is the index or the working folder** (no argument, `--cached` or `--staged`, `diff <commit>`). A private temp folder holding a copy of the index, deleted when the run ends; and the blob, tree and commit objects git writes for that snapshot into the repo's object store, `.git/objects`, which no ref names and `git gc` prunes.
    - **With type-based resolution.** The language tools' scratch folders, in `scratch/` in code-graph's own state folder, each removed when its tool is done; and on a Go repo, the Go helper built into code-graph's tools folder whenever its key changes (the Go version, the helper's source and go.mod, its build flags, the machine type): built in a temporary `.build-*` folder there, moved into place, and each helper built under another key removed; `go build` also writes its compile outputs to the user's Go build cache, `GOCACHE`.
    - **Never.** The user's index, branches, tags, HEAD, stash or working files; no repo hook runs.
- **The tool `code_graph_diff` answers as `code-graph diff --json`** ([diff.rs](../rust/cli/src/diff.rs)), so the reviewer gets the symbols a change added, removed and changed, with their callers and tests, without a shell. It takes git diff's forms as `base`, `candidate`, `cached` and `paths`, with `strategy`, and runs in the server's own repo; a ref that names no commit or a form git diff does not take is an isError answer naming the value and the forms. It is the one tool that writes, as `code-graph diff` does ([What `code-graph diff` writes](#consumers)), so it is not read-only (`readOnlyHint` false, `idempotentHint` true, as tools.json's `annotations` give it; every other tool keeps the read-only set), a host that offers only read-only tools leaves it out, and its first call on a commit can take minutes on a big repo.
- **A renamed input still takes its old name.** A tool call, a command or a package option with the old name answers as with the new one, and giving both is refused. The usage texts, schemas and descriptions name the new one alone; [old_names.rs](../rust/cli/src/old_names.rs) holds the one list.
- **A renamed answer field is still read by its old name.** The objects the package's functions answer also carry it under the old name, with the same value, so a program written before the rename reads it. No printed or serialized answer shows it. It is non-enumerable, except an area's `placements`, which outlives a copy by spread, as tmb makes one. [old-answer-fields.ts](../src/native/old-answer-fields.ts) holds the one list.
- **The dashboard has a Code page** for the Human ([Answers and the Code page](#answers-and-the-code-page)).
- **Answers stay shallow.** Search by name first, callers before callees, one step by default.
- **Each caller and each callee is listed once, with its lines.** The caps on rows and lines are in [Answers and the Code page](#answers-and-the-code-page).
- **Honest limits.** Agents do not always use a graph when one is offered, and a symbol lookup can cost more than a plain text search for a simple question. So the graph is used where it earns its cost: scoping a task, and finding what a change may break. Plain search stays available for everything else. An agent records every miss or wrong answer of the graph, and whether the graph earns its cost is what the outcome measures test ([Benchmark](#benchmark)).

## Benchmark

There are two kinds of measure, and both are kept: a graph can be right about every edge and still not help the planner.

| Kind | Question | State |
|---|---|---|
| Outcome measures | Does the graph do what each [hypothesis](#hypotheses) says? | Built for H3, calls only, two text searches against the graph, shown and not enforced: TypeScript and JavaScript against the compiler, and Python against the calls seen at runtime. Planned: H3's uses that are no calls, H1 and H2 |
| The graph's own scores | Is what the graph says right, against each language's own tool? | Built, per call site, and for Python's runtime recall per relation between named symbols and per file pair. Planned: per relation for the compiler's ground truth and the other languages |

### Outcome measures

One per hypothesis, on the benchmark's repos at fixed commits. H1 and H2 are Planned; H3 is Built for calls.

| | Method | Measures |
|---|---|---|
| H1 | Merged pull requests of a repo are replayed. The planner gets the pull request's title and description and the graph at its parent commit, and scopes the task. A second run gets a text search and file reads, and no graph | Of the files the pull request changed, the share in the planner's scope. The share of the scope the pull request did not change. Tokens spent, with and without the graph |
| H2 | Concepts and areas are written for a repo. One change at a time is then made to its code: a step removed, two steps of a flow swapped, a guard bypassed, a dependency added that an area rule forbids | Of the injected drifts, the share flagged. Of the controls, a rename or a moved file, the share flagged in error |
| H3 | "What uses X" is asked for a sample of named symbols, of three arms: a whole-word text search for X's simple name, the naive baseline; a call-shaped text search, the name followed by `(` on the same line, as an agent looking for callers writes it; and the graph. The call-shaped search misses a call with type arguments (`f<T>(x)`), an optional call (`f?.(x)`), a tagged template, a JSX element, a call through an alias and a call whose `(` is on the next line. It wrongly counts declarations of and calls to other symbols of the same name, and matches in comments and strings. The sample includes names many symbols share. The answer key is the language's own tool and the calls seen at runtime | Precision and recall of each arm, at named-symbol and at file level. Of the uses the graph misses, the share it reported as unresolved. Built, shown and not enforced ([the benchmark's README](../tests/benchmark/README.md#what-uses-x-h3)): TypeScript and JavaScript against the compiler's calls, at named-symbol level, split by how many symbols share X's name; Python against the calls seen at runtime, at named-symbol and file level, with the graph by each resolution and the share of its misses reported as unresolved. Planned: uses that are no calls, and file level and the share reported as unresolved for TypeScript and JavaScript |

- **H1, example.** A pull request changes 4 files. The planner scopes 6 files, 3 of them among the 4. Recall of the scope is 3 of 4; half the scope was not needed.
  - **Edge case.** A file the pull request adds did not exist at the parent commit. It is not counted: there was nothing to scope.
- **H2, example.** `requireAdmin` is removed from one caller of `deleteUser`. The rule "only an admin deletes a user" must be marked broken, and the answer must name that caller.
  - **Edge case.** `deleteUser` is renamed `removeUser` and nothing else changes. That is a control: a flag here counts against the graph.
- **H3, example.** "What uses `Flask.route`" in a repo where `route` is also a method of two other classes. A text search for `route` returns the uses of all three. The graph must return the uses of the one.
  - **Edge case.** A use the graph neither has nor reports as unresolved is the worst outcome, and it is counted on its own.
  - **Known weakness of the TypeScript arm.** For TypeScript, type-based resolution asks the same compiler the answer key comes from, so the graph's score is partly agreement with its own source. Python against the calls seen at runtime is the independent test.
- **H3 for Python judges precision too against the calls seen at runtime, only on call lines the tests ran.** Built, shown and not enforced ([the benchmark's README](../tests/benchmark/README.md#python)). Pyright's answers would again be agreement with the graph's own source, so the key for every arm is the runtime calls. A use an arm returns is judged when the tests ran a call on its line: right when one of those calls reached X, wrong when none did. Recall is against the same calls.
  - **Example.** The graph answers that `tests/test_orders.py:41` uses `Shop.refund`. The tests ran that line and recorded a call from it into `Shop.refund`: right. A text search also returns `till.refund(order)` at line 60, where the tests recorded a call to `Till.refund` and none to `Shop.refund`: wrong.
  - **Edge case 1.** A use on a line no test ran is neither right nor wrong. It is left out of precision and counted on its own, since tests do not run every path.
  - **Edge case 2.** A line with several calls, `retry(3)(send)`. The use is right when any call the tests ran on that line reached X.
  - **Edge case 3.** A call Python makes with no call written on the line, such as a property's getter. It counts as a call on that line, so a use it confirms is right. A bare decorator, `@audited`, is a call of `audited` on its own line ([What a call site is](#the-three-states-of-a-call-site)), so a use of `audited` there, judged as any call is. `@audited()` is a written call of `audited` and stays a use of it; applying what that call returns is a use of nothing.
  - **Edge case 4.** A call to a decorated symbol. `@audited` above `def refund` makes `refund` the wrapper `audited` returns, so the tests see `refund(order)` start the wrapper, which then calls the real `refund`. The use on that line is of `refund`, not of `audited`: when the wrapper is nested in the decorator `refund` is written under, the runtime records the wrapper calling `refund`, and `refund` is written as called on the line, the line reached `refund`, in the answer key and in the verdict alike. The wrapper's call then counts for `refund` alone, and never for `audited`. The runtime keeps no call stack, so this is an approximation; when the wrapper forwarded to two symbols of that name, the line is judged for neither, and still counts for no `audited`.
  - **Edge case 5.** A construction of a subclass that inherits `__init__`. `Savings(owner)`, where `Savings` extends `Account` and defines no `__init__`, runs `Account.__init__`. It is one relation, to `Savings`, the class constructed, as the graph's call resolves it; not to `Account`. In Python the graph adds `Account.__init__` beside `Savings` as a further target ([A construction resolves to the class](#type-based-resolution-per-language)), which this arm does not read as a use.
- **H4 to H9 have no measure designed yet.** Planned ([Planned](#planned)). Each will be an outcome too: regressions that passed review, tests run per task, collisions between tasks, duplicates built, schema changes scoped, and what a new session rereads.
- **The worker's reading is not measured on its own.** H1's scope measure covers it: the scope is what the worker reads.
- **What agents record in use is shown beside these.** Every miss or wrong answer an agent reports is kept ([Schema](#schema)). It is a count from real work, not a score.

### The graph's own scores

The graph is measured against each language's own tool, on tmb's own repo and on public repos at fixed commits. The measures are precision and recall, each reported on its own; there is no combined score such as F1 or F2. This is how call-graph research reports its tools ([References](#references)). The scores are kept in a file in the repo. Planned ([Planned](#planned)): a runner fails when a score falls; today precision runs on every pull request, and the other scores only when the benchmark is run by hand.

| Measure | Target | How it is held |
|---|---|---|
| Precision and recall of nodes | 100% of each node label: files, types and functions | A test per node label: the language's ground truth lists every file, type and function, and the graph must match each list one to one. What counts as a file and a type is [Node labels](#node-labels) and its cases. A node of another language found inside a string, such as SQL in a TypeScript string, is not counted: the ground truth does not read it. Planned: files and types; functions are scored today |
| Recall of edges | No fixed target: the score may not fall | Scored per edge type, per resolution and per language when the benchmark is run, against the compiler's ground truth and, for Python, the calls seen when the repo's tests run (shown, not yet enforced). Planned ([Planned](#planned)): a runner that fails a fall; today it is checked by hand |
| Precision of edges | Must edges: 100%, and never below the floor of 95%. May edges: no target yet | Scored per edge type. Must edges and may edges are scored apart ([Benchmark detail](#benchmark-detail)). A test on every pull request, in the same file or across files. TypeScript and JavaScript are checked on tmb's own repo and a pinned public repo; Python on a small repo kept in the tests. The test holds must edges at 100% |
| Resolved, external and unresolved call sites | The three counts add up to every call site | A test: in every function, the three counts add up to the call sites the compiler finds, and no call site counted as external is one the compiler declares in the repo |

- **Recall of edges has no 100% target.** No static analysis reaches it on a dynamic language: PyCG, a published Python call-graph tool, reports about 70% ([References](#references)). The hypotheses need the relations between named symbols and an honest count of what is unresolved, not every call site.
- **An edge is scored as a relation, not as a call site.** Built for Python's runtime recall ([the benchmark README](../tests/benchmark/README.md#runtime-edge-recall)); Planned ([Planned](#planned)) for the compiler's ground truth and the other languages. The planner asks what depends on X, and one caller is one answer however often it calls. Each score is rolled up twice from the call sites, with no new run:
  - **Named-symbol level.** One relation per pair of caller and callee. A call inside an unnamed function, or inside a function nested in another, counts for the named symbol that holds it; a call to a nested function counts for the symbol that holds that function.
  - **File-pair level.** One relation per pair of files.
  - **Example.** `checkout` calls `Cart.total` at three lines, and a callback inside `checkout` calls it once more. That is four call sites, one relation between named symbols, and one file pair, `checkout.ts` to `cart.ts`.
  - **Edge case 1.** The graph has one of the four call sites. The relation is found: the planner learns that `checkout` depends on `Cart.total`.
  - **Edge case 2.** The per-call-site scores stay, as the detail that says why a relation was missed.
  - **Edge case 3.** A construction is one relation. `Cart()` runs the class and its `__init__`; both count as the relation to `Cart`, as a construction resolves to the class.
  - **Why.** Per call site, a test file that calls one helper 200 times weighs 200 times as much as a relation between two parts of the design.
- **Only calls are scored today.** A use that is no call, such as a parent class or a function passed as a value, is part of "what uses X" and joins the scores with those edges (trustmybot/tmb#148).
- **Recall comes before precision, above the floor.** A change that raises recall passes while the precision of must edges stays at or above its floor and every edge it adds without proof is a may edge.
  - **Example.** A change adds 100 may edges, and the tests take 50 of them. Recall rises, the precision of must edges does not move, and the share of may edges confirmed is printed as 50%. It passes.
  - **Edge case 1.** A change adds one false positive that is a must edge. It fails, whatever it does to recall: a must edge is proven, so a wrong one is a bug.
  - **Edge case 2.** A fix removes edges that were right by luck and not by proof. Recall falls, and the fall is accepted: the new score is recorded with the issue that removed them.
- **Each edge type is scored.** Calls and imports each get their own precision and recall, so a miss in one cannot hide behind the other. Planned ([Planned](#planned)): imports; calls are scored today.
- **Files, types and functions are each scored.** They are the skeleton every edge hangs on: a type the graph misses hides all its methods' edges, and one score for all three would let a miss in one node label hide behind the others.
  - **Example.** TypeScript on tmb: the ground truth lists 5,484 functions and the graph has all 5,484, so recall of functions is 5,484 of 5,484. Files and types get the same one-to-one test (Planned).
- **Example.** A file has 10 call sites: 6 resolved, 3 to an external package, 1 unresolved. Recall is 6 of 7: 6 true positives, 1 false negative. The three counts, 6, 3 and 1, add up to all 10.

The repos and each language's ground truth, how the scores are kept and when an edge is a true positive are in [Benchmark detail](#benchmark-detail).

## Details

Everything above is the high level: the rules of the graph. From here down is the detail: the per-language cases, the edge cases, the benchmark detail, the schema tables and what is Planned. Each section names the rule it belongs to.

### What is not read, and a file's language

The cases of [Every function](#every-function). What happens to each file at the indexed commit:

```mermaid
flowchart TD
    A[A file at the indexed commit] --> B{Left out by rule?}
    B -- yes --> L["Not in the graph; counted by rule"]
    B -- no --> C{Language code-graph has a module for?}
    C -- no --> U["Not read; counted by language"]
    C -- yes --> D{Minified JavaScript or CSS, too large or nested too deeply?}
    D -- yes --> M["Kept as a file, not parsed"]
    D -- no --> E{Parses?}
    E -- no --> N["Kept as a file marked not parsed; counted"]
    E -- yes --> F["Every function a node, unnamed ones included"]
```

| What is not read | Rule |
|---|---|
| Left out by rule | Folders named `dist`, `node_modules` or `vendor`, as on Linguist's list of vendored paths; source maps (`.map`); files named as minified (`x.min.js`, `x-min.js`, `x.min.css`, `x-min.css`); lockfiles (`.lock`, `.lockb`, `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `apm.lock.yaml`, `.terraform.lock.hcl`) |
| Read all the same | A folder named `build`: the graph is built from git, so build output that git ignores is never in it |
| Unread languages | Named from a copy of Linguist's programming languages, plus Vue and Svelte. Where languages share a file ending and Linguist's rules settle nothing, the file is named as one of them |
| Not counted | Prose, data, settings and images; code in a file ending code-graph does not know |

**A file's language comes from Linguist's data**. code-graph carries a copy of Linguist's language list and its rules for shared file endings, taken from a Linguist release. It asks in Linguist's own order: the file's name, its first line naming an interpreter, its ending, then the rules for a shared ending.

- **Example 1.** `Makefile` is Makefile by its name. `api.proto` is Protocol Buffer by its ending.
- **Example 2.** `run` has no ending and starts with `#!/usr/bin/env python3`. It is Python.
- **Example 3.** `legacy.pl` could be Perl or Prolog. It holds `use strict;`, which Linguist's rule reads as Perl.
- **Edge case 1.** The rules settle nothing and the file's ending is one a language module names as its own. That module reads it: `mod.rs` is Rust. Each module names its endings, and an ending belongs to one module, so a file the graph reads is never dropped for want of an answer. A `.h` file belongs to C, the language Linguist's own rule ends on: Linguist names a header with `class` or `namespace` C++, and one it leaves undecided is read as C.
- **Edge case 2.** The rules settle nothing and no module names the ending as its own. The file's language is named as "one of" the candidates. It is never guessed: an `.inc` file could be C++, PHP or Pascal, and is not parsed as C++ because C++ is on the list.
- **Edge case 3.** An empty file has no first line and nothing for a rule to match. Its name and ending decide: an empty `__init__.py` is Python.
- **Edge case 4.** A rule names another language for a file code-graph would read: a `.rs` file that holds `#include`, and starts no line with a Rust item such as `use` or `fn`, is RenderScript to Linguist. Linguist's answer stands, as it does on GitHub, with the one exception below.
- **The one difference from Linguist in naming a language: a source file is XML only when it starts with `<`.** Linguist takes a `.ts` file for a Qt translation file when `<TS` stands anywhere in its first 50 KiB, so TypeScript that holds `Map<TS.Node, string>` is XML to it; its rules for `.tsx` and `.rs` match an XML declaration at the start of any line. Where Linguist's rules answer XML, a language module names the file's ending as its own, and the file's first character after a byte order mark and white space is not `<`, the file is in that module's language. A file that does start with `<` keeps Linguist's answer, so a Qt translation file stays XML and has no symbols.
- **The repo's `.gitattributes` wins.** A `linguist-language` line there sets the language, the same line that fixes it on GitHub. It is the way out of edge case 4.
- **Each file also stores its language's type**, as Linguist names it: programming, data, markup or prose (trustmybot/tmb#389). A file with no language has no type. The file's row keeps Linguist's name for its language in `language` and the type in `language_type`; `lang` names the module that reads it.
- **An index shows the files per language** (trustmybot/tmb#389). Every file the graph keeps is counted, read or not, most files first, ties by name. Files with no language are counted together, last, as "no language". The dashboard's Code page shows the same counts at its top folder, one bar per language for its share of the files; they are the whole repo's, so a folder below the top does not show them.
  - **Example.** `code-graph index` prints "TypeScript 412, Markdown 96, JSON 31, YAML 12, no language 4".
  - **Edge case 1.** A `.vue` file is counted as Vue, and also under the languages not read, since its script is not read though its `<style>` blocks are ([Stylesheet selectors](#stylesheet-selectors)): the two counts answer different questions.
  - **Edge case 2.** A file Linguist's rules leave as one of several languages, such as an `.inc` file, has no language and no type, and is counted under no language.
- **A dialect keeps its module.** Linguist names a `.sql` file SQL, PLpgSQL, TSQL, PLSQL or SQLPL. The SQL module reads it under any of the five names.
- **Where the rules differ from Linguist, on purpose.** The `.lock` and `.map` rules are wider than Linguist's: Linguist does not call `yarn.lock` or `Gemfile.lock` generated and names `yarn.lock` as YAML, so a settings module would read it, and it gives a `.map` file no language. Linguist's other vendored paths, such as test fixtures, `.d.ts` files and `.github/`, and its detection of generated files by their content are not applied: a graph for navigation needs the code that real code calls or tests use. A repo leaves a path out with `linguist-vendored` or `linguist-generated` in its `.gitattributes`.
- **Checked against Linguist's own samples.** code-graph's copy of the rules, before the one difference above, must name no sample a language other than Linguist's. Where a rule cannot run in code-graph, it gives no answer, never a different one.

### Node labels: cases

The cases of [Node labels](#node-labels). How two languages write each node label:

| Node label | TypeScript | Python |
|---|---|---|
| Type | `class Cart {}`, `interface Item {}` | `class Cart:` |
| Function | `function total() {}` | `def total():` at the top of a file |
| Method | `total() {}` in a class; `static round() {}` | `def total(self):`; `@staticmethod`, `@classmethod` |
| Constructor | `constructor(owner) {}` | `def __init__(self, owner):` |
| Accessor | `get items() {}`, `set items(v) {}` | `@property`, `@items.setter` |
| Unnamed function | `x => x.price` | `lambda x: x.price` |
| Field | `items = []` in a class | `tax_rate = 0.08` in a class; `self.owner = owner` in a method |
| Global variable | `const MAX = 10` | `MAX = 10` |

- **A class is a type that objects are made from.** Where a resolution rule speaks of a class, it means such a type, as the language's own definition has it: a class in TypeScript and Python; a class, an enum or a record in Java; a class, a struct or a union in C++. It is not a node label of its own.
- **A symbol's lines start at its first decorator** and end at its last line, in every language, so a decorated symbol is one node and matches the ground truth's.
  - **A symbol's lines are its whole declaration.** A function written as the value of a field or of a global variable is one callable node, and it starts where that declaration starts: its first decorator, else its first modifier or its name.
  - **Example.** `@bind() onChange = () => {}` starts at `@bind()`. A field whose type is written over three lines before the `=` starts at the field's name, not at the arrow.
  - **Example 2.** Go's file-level `var f = func() {}`, one name bound to one function, is the function `f`. So is a C++ file-level `auto f = [] {}`.
  - **Edge case 1.** The ground truth lists the function alone, starting at its arrow. The benchmark pairs the two when the ground truth's function is the declaration's value. It does not move the node's start.
- **The language's scope rule decides what is a global variable.** A name the whole file can see is a node, wherever it is written.
  - **Example 1.** TypeScript: `for (const x of xs)` at file level hides `x` from the rest of the file, so `x` is a local.
  - **Example 2.** TypeScript: `var x` inside a file-level block is seen by the whole file, so `x` is a node. Python: a file-level `for x in xs` binds a module name, so `x` is a node.
  - **Edge case 2.** A TypeScript `namespace` holds members, so it is a type, and a variable in it that holds no function is a field, exported or not (trustmybot/tmb#312): `namespace Shade { let tint = 1; }` gives `Shade` and `Shade.tint`. A Rust `mod` written inside a file is the same: a type node that holds its functions, and its constants and statics as fields.
- **A member is always inside its type.**
  - **Example 1.** A class `Cart` with a method `total` gives two nodes in either language: the type `Cart` and the method `Cart.total`.
  - **Example 2.** Python's `@property def items(self)` is read as `cart.items`, with no call marks. It is an accessor, so it is a method node. The data behind it, `self._items`, is the field.
  - **Example 3.** `Cart.items` is a field node, so "who reads or writes `Cart.items`" has an answer: its card lists the symbols with a `reads_field` edge to it apart from those with a `writes_field` edge ([Edges on proof](#edges-on-proof)). Built for Python, TypeScript, JavaScript, Java, Go, Rust, C and C++; Planned (trustmybot/tmb#312) for the other languages.
  - **Edge case 1.** A field whose value is a function, `onChange = () => {}`. It is called like a method, so it is a callable node.
  - **Edge case 2.** A Python field has no declaration: `self.owner = owner` in any method creates it. The field's node is that name on the class, and each assignment, augmented assignment or `del` of it is a `writes_field` edge from the method; any other access, `self.owner.name` included, is a `reads_field` edge.
  - **Edge case 2a.** A Python class-body name bound to a lambda, `handler = lambda self: None`, is a method-like value: it is a callable node and no field. A method's write of the same name, `self.handler = 1`, makes no field node either.
  - **Edge case 2b.** A Python static method is a `def` decorated `@staticmethod` or `@builtins.staticmethod`, and its first parameter is no receiver: in `@builtins.staticmethod def build(x): x.made = 1`, `made` is no field and the write is no `writes_field` edge on the class. A name rebound to `staticmethod` (`sm = staticmethod`) or imported under another name is not followed.
  - **A Go field is a name in a named struct type's field declaration.** It is held by the type and named through it.
    - **Example.** `type Cart struct { Items []Item; a, b int }` gives `Cart.Items`, `Cart.a` and `Cart.b`. `a` and `b` share the lines of their declaration.
    - **Edge case 1.** An embedded field is named by its type's name without the package or the `*`: `io.Reader` in `Cart` is `Cart.Reader`, and `*Owner` is `Cart.Owner`.
    - **Edge case 2.** `_` declares nothing, so `_ int` is no node.
    - **Edge case 3.** A struct type with no name, as in `Pos struct{ X, Y int }` inside `Cart`. `Cart.Pos` is a field; `X` and `Y` are no nodes, since no type node can hold them.
    - **Edge case 4.** A field of function type, `OnChange func()`. A struct type gives a field no value, so it stays a field and is no callable node.
    - **Edge case 5.** An interface has no fields. Its methods are method nodes, and an interface it embeds is no member.
  - **A C or C++ field is a name a data member declaration declares** in a class, a struct or a union. It is held by the type and named through it. A member function is a method, never a field.
    - **Example.** `struct Cart { int count, limit; };` gives `Cart.count` and `Cart.limit`.
    - **Edge case 1.** A static data member, `static int total;`, is a field. Its definition outside the class, `int Cart::total = 0;`, is no second node.
    - **Edge case 2.** A bit-field, `unsigned paid : 1;`, is a field. One with no name, `int : 4;`, is no node.
    - **Edge case 3.** A member that is a struct or a union with no name and no declarator, `union { int id; float key; };` in `Cart`. Its members are members of the type around it, as C and C++ define them, so `Cart.id` and `Cart.key` are fields. With a declarator, `struct { int x; } pos;`, `Cart.pos` is the field and `x` is no node, since no type node can hold it.
    - **Edge case 4.** A member of function-pointer or callable type, `void (*on_change)();` or `std::function<void()> on_change;`. It stays a field and is no callable node, with or without an initial value. A lambda in its initial value is an unnamed function.
    - **Edge case 5.** A variable of a named C++ namespace, `namespace shop { int open; }`. A namespace is a type node, so `shop.open` is a field. An `extern` declaration with no initial value is no node. A variable at file level, or in an unnamed namespace at file level, stays a global variable. A lambda in a namespace variable's initial value is an unnamed function, as for a member.
    - **Edge case 6.** No field: an enumerator, a type or an alias declared in the class (`typedef`, `using`), a friend and a using-declaration.
    - **Edge case 7.** A type declared inside a function, `int f() { struct node { int v; } n; }`, is a node, but it has no field nodes: inside a function every name but a function's or a type's is a local.
  - **A Rust field is a named field of a struct or a union, or a constant or a static of a module, an implementation or a trait.** A struct's or a union's field, declared at file level or in a `mod` body, is held by its type and named through it. A constant or a static is held and named as its container's functions are ([Rust](../src/languages/rust/README.md)).
    - **Example.** `pub struct Cart { pub items: Vec<Item>, count: usize }` gives `Cart.items` and `Cart.count`. `impl Cart { const CAP: usize = 8; }` gives `Cart.CAP`, `mod store { pub const OPEN: bool = true; }` gives `store.OPEN`, and `trait Priced { const CURRENCY: &'static str; }` gives `Priced.CURRENCY`, with or without a value.
    - **Edge case 1.** A tuple struct's positional fields, `struct Item(u8, String);`, are no nodes. Nor is an enum variant, or a variant's named fields, as `side` in `Square { side: u8 }`.
    - **Edge case 2.** An associated constant of an implementation for a type the scope does not declare, `impl other::Remote { const KIND: u8 = 1; }`, is held by the file and named by the type's last path segment, `Remote.KIND`, as that implementation's methods are. In an implementation of a trait for a type, it is the type's.
    - **Edge case 3.** A file-level `const` or `static` stays a global variable. One in a block is a local, and a type, a module or an implementation inside a function has no field nodes.
    - **Edge case 4.** A field of function type, `on_change: fn(u8) -> bool`, stays a field and is no callable node.
    - **Edge case 5.** A field only a macro writes is no node, and two declarations of one name under `cfg` are two nodes of one name, as two methods are.
  - **Edge case 3.** A method written outside its type's body, as Go's `func (c Cart) Total()` or a C++ `Cart::total` in another file. It is still named through its type, `Cart.Total`. It is held by the type when the same file declares the type, else by its file.
  - **Edge case 4.** A method listed in a type that has no name, as Go's `func f(x interface{ M() })`. No type node can hold it, so it is no node.
- **A C or C++ conditional is read as the compiler reads it: one group.** Name-based resolution runs no preprocessor and does not know which group is live. Where an `#if` cuts a construct in two, it reads its first group and skips the others, so the function around it is still a node.
  - **Example.** A function's signature is written twice, under `#ifdef _WIN32` and `#else`, with one body after. The first signature and the body make one node.
  - **Edge case 1.** A function defined inside a group gets edges only from calls in the same group.
  - **Edge case 2.** A `#define` in a skipped group still blocks an edge to that name: the name may be a macro there.

### How a name is looked up

The cases of [Edges on proof](#edges-on-proof).

- **The type of the thing a method is called on is read from that thing's own declaration.** Name-based resolution finds the declaration by looking the name up in its own scope. Only a class name written as its type, with or without type arguments, or a `new` of that class, is proof.
  - **Example 1.** `const cart: Cart = load()` then `cart.total()`: edge to `Cart.total`. `ctx: Context<Env>` then `ctx.text()`: edge to `Context.text`.
  - **Example 2.** `(c) => c.text()`, where the type of `c` comes from the call the function is passed to. No type is written, so there is no edge. Type-based resolution resolves it.
  - **Edge case.** Another function in the file declares `c: Context`. That proves nothing about this `c`.
- **A name is looked up the way the language looks it up**, in TypeScript, JavaScript and Python. The first place that has the name decides. If what is found there is a function or a global variable of the repo, the call resolves to it, whatever the name holds. If it is anything else, there is no edge, and the lookup does not go on to another function of the same name. A call on the object itself looks only in its class and the class's parents.
  - A name imported inside a Python function holds only in that function. A name imported under a new name is looked up in the file that import names.
  - Left unresolved by name-based resolution, and resolved by type-based resolution: a call on the parent, the object itself inside a class written as an expression, and a Python class with several parents unless exactly one of them has the method.
- **Java: a call of a static method of another file resolves by name.** `Tools.help(1)`, with `Tools` imported, in the same package or written with its package, and `help(1)` through a single static import, link to the method when the lookup that proves a constant of another file ([Edges on proof](#edges-on-proof)) proves the type, and the type declares one method of the name and names no supertype. `new Tools()` links to a class found the same way. Left unresolved by name-based resolution, and resolved by type-based resolution: an overloaded or an inherited method, a call through a value, and a type or a method that something nearer may hide, such as a member of a supertype outside the repo. The rules and their gaps are in [the Java README](../src/languages/java/README.md#what-it-reads).
- **Imports through a path alias or a package name resolve to their files**. A TypeScript or JavaScript import that is not a relative path is resolved the way the TypeScript compiler does it: through the nearest project settings file above the importing file, read at the indexed commit. An import of a package that lives in the same repo resolves to that package's entry file. Two packages of the same name are not resolved.
  - **Example.** `import { total } from "@app/cart"` and `import { total } from "../cart"` reach the same file, so both resolve to the one `total` symbol. An alias adds a name, never a second symbol.
- **A TypeScript or JavaScript import that names a folder resolves to the folder's index file.** A slash at the end of the path, or a last part of `.` or `..`, names a folder and never a file. The same holds for a re-export, and a slash at the end of a path alias. A folder with no index file, and a path that leaves the repo, give no file, and the import counts as unresolved.
  - **Example.** With both `shop.ts` and `shop/index.ts`, `"./shop"` is `shop.ts` and `"./shop/"` is `shop/index.ts`. In `src/a.ts`, `"../"` and `".."` are the `index.ts` at the repo's top.
- **In TypeScript and JavaScript, `import(p)` and `require(p)` link as a static import does when the path is known** (trustmybot/code-graph#84): the file itself gives it, or a constant of another file does. The file that holds the load imports the module and each name the code takes from it, and a use of such a name, a call, a `new`, a JSX element or a value read, links to its definition, re-exports followed.
  - **The path** is a string, a template or a `+` of known parts, a `const` of the file with such a value, or a path from the file's own place: `import.meta.url`, `import.meta.dir`, `import.meta.dirname`, `import.meta.filename`, `__dirname` or `__filename`, with `join`, `resolve` and `dirname` of `path`, `fileURLToPath` of `url` and `new URL(p, base)`. A known path that leads to no file of the repo makes no edge.
  - **A `require` made by Node's `createRequire`** for the file itself is the module system's, under any name: after `import { createRequire } from "node:module"`, both `const req = createRequire(import.meta.url)` then `req("./cart.cjs")`, and `createRequire(import.meta.url)("./cart.cjs")`, load `cart.cjs`. `createRequire` is proven by an import or a `require` of `module` or `node:module`, renamed or as a member; its argument is `import.meta.url`, `import.meta.filename` or `__filename`; and nothing in the file writes the variable again.
    - **No edge, and no unresolved reference**, for a `createRequire` from elsewhere, any other argument, a name something nearer hides, or `req.resolve(p)`, which loads nothing.
  - **A constant of another file** counts as one of the file does, so `join(ROOT, "src/cli.ts")` is known when `ROOT` is imported from `./paths`. The name is followed as any import is, renamed, through re-exporting files, as a member of a namespace import, or taken by a `require` of a known path, to a `const` at the top of the file that declares it. Its value is read by the rules above, in that file: its `import.meta.dir` is that file's folder. When one constant's value needs a constant of a further file, that one is followed too, up to the eighth and no further; re-exports on the way to each are not counted.
    - **When it is put together.** A parse is stored by the file's own text, so it keeps only what the path is made of: the names of the imports and the calls around them, and for each file the constants it exports. Each build puts the paths together from all the files of its commit, before the language tools run. A commit that changes only `paths.ts` so moves the links of every file that uses it, with no other file parsed again.
    - **When it stays unknown**, all the code around the load is read as for a path the file itself shows unknown: with `const plugin: Plugin = require(PLUGIN)`, and `PLUGIN` read from the environment, `plugin.start()` still links to `Plugin.start` by the type the code writes. The parse keeps both readings, and the build takes one.
    - **Edge case.** Not known: a `let` or a `var`, `process.env.ROOT ?? …`, a function's result or argument, a property of an exported object (`PATHS.cli`), `export default join(…)`, a constant of a package, and constants that lead to each other in a cycle. A text of more than 1,024 characters or of several lines is not kept as a constant.
  - **The names** are those of `const { X, Y: y } = await import(p)`, `(await import(p)).X`, `const m = await import(p)` then `m.X`, `.then(({ X }) => …)` and `.then((m) => m.X)`, and the same for `require` without the `await`. `const [{ X }, m] = await Promise.all([import(p), import(q)])` takes each load's names by its place in the list, up to a spread. A name bound nearer hides one, and a variable the file assigns again holds nothing. A name with a default is imported, and its uses have no edge.
  - **Example.** `const { total } = await import(path.join(import.meta.dir, "../src/cart.ts"))` in `cart.test.ts`, then `total(2)`: the test is a caller, an importer and a test of `total`.
  - **By type too.** The compiler answers for a call it can type. Where it finds nothing, or stops at the file's own variable or at a type the file gives the module (`(await import(p)) as { total(n: number): number }`), the load decides.
  - **Edge case.** A path from a parameter, a loop's variable, a `let` or `process.cwd()` is not known. Neither are the names of an assignment, `({ total } = await import(p))`: only the module is imported there.
- **In TypeScript and JavaScript, code links to a script it runs in a process of its own, and to a file it reads as text**, when the path is known, by the rule for `import(p)` above. The edge goes from the function that holds the call, or the file, to the other file's node. It is made only on proof, and it is never an import or a call.
  - **A `runs` edge** is made by `spawn`, `spawnSync`, `execFile`, `execFileSync` and `fork` of `node:child_process`, by `Bun.spawn` and `Bun.spawnSync`, and by `new Worker(p)`, when the program or an element of the argument list is a path to a file of the repo in a programming language, as Linguist has it. A shell script's run of another script is the same kind of edge, by the script's name.
  - **An argument list held by a constant is read as if it were written in the call**, whole, `spawn("node", args)`, or spread, `Bun.spawn(["bun", ...args])`, and so is a constant spread in that one, up to 32 constants for one call. The constant is a `const` of the file, given an array literal, that no other file can have and that every use of its name only reads: a spread, an element, its `length`, a method that returns a copy or a value such as `join` or `slice`, a `for … of` over it, and the start of a process. Any other use may change it: `args.push(x)`, `args[0] = x`, `log(args)`, `const same = args`, an `export`.
    - **Example.** `const args = [RENDER, JSON.stringify(data)]; Bun.spawn(["bun", ...args])` has a `runs` edge to the file `RENDER` names. The second element cannot be read, and that hides nothing of the first.
    - **A list whose content is not proven** gives no link: a constant something may change, a `let`, a parameter, a call's result, an imported array. When the call names no file beside it, the file keeps a `runs` edge to no file, its `hint` `<unknown path>` and its name the text of the list, once for each text. `tests-for` and the card name a test file that has one as `notFollowed`, and it is no unresolved reference.
  - **A `reads_file` edge** is made by `readFile` and `readFileSync` of `node:fs` and `node:fs/promises`, and by `Bun.file`, for any file of the repo with a node. A file with no node, such as a Markdown page, has no such edge.
  - **The function** is reached through the import, the `require` or the global that names it; a function of the same name from elsewhere makes no edge.
  - **Example.** `spawnSync("bun", [path.join(import.meta.dir, "../scripts/seed.ts"), "--dry"])` in `seed.test.ts`: a `runs` edge from `seed.test.ts` to `scripts/seed.ts`. So does `path.join(ROOT, "scripts/seed.ts")` with `ROOT` from `./lib/paths`.
  - **Edge case.** The path is the file's own, with its ending: `seed.js` does not name `seed.ts`. A shell string (`exec("node seed.ts")`), an options object held by a variable (`Bun.spawn(options)`), a function wrapped by another, such as `promisify(execFile)`, and a relative path, which starts at the working folder, make no edge. A source file given to a program that only checks or formats it is an argument like any other, and has a `runs` edge.
- **In TypeScript and JavaScript, a name taken from a file is what the file exports under it**, whether an import, an `import()` or a `require()` takes it. A symbol of the file that only has the same name gets no edge.
  - **An ES module** exports its `export` declarations, the names of `export { a, b as c }`, its default export and its re-exports. A `.d.ts` file with no export list exports every declaration.
    - **`export = N`** gives the types and the functions that the file's namespaces named `N` export; in a `declare namespace` with no export list that is every declaration. `export import parse = N.parse` gives that member of such a namespace, at the file's top or in another namespace. An import of the name links to the declaration in the namespace. Example: with `declare namespace shapes { interface Row {} }` and `export = shapes`, `import type { Row } from "./shapes"` links to `Row`. A variable of the namespace, a namespace nested in it (`N.M`) and one the file imports are not followed.
    - **A type of the file and one of its namespaces may share a name**: an export of the name is the file's own.
  - **A CommonJS module** exports what the file shows: `exports.name = f`, `module.exports.name = f`, `module.exports = { name, other: f }`, and a name set on what it exports, `api.name = f` with `module.exports = api` before or after it.
    - **`f`** is a name of the file, or a function written in place: `function () {}`, `() => …`, an async function, a generator, or a method of the object. The function's own symbol gets the edge, never another symbol of that name. When `f` is a variable that holds a whole module, `const parse = require("./parse")`, the name leads to what that module exports as a whole (`module.exports = parse` there), else to the variable.
    - **`api`** is a function, a class or a variable of the file that is bound once, or the name in `const api = module.exports = { … }` and `const api = (module.exports = f)`. `api.default = api` sets one more name.
    - **The object** may be inside `Object.freeze`, or held by a variable of the file, `const api = { … }; module.exports = api`, that is bound once. `const name = exports.name = f` exports `f` too; when `f` is a function written there, the variable and the export are one symbol.
    - **No edge** for any other value: a call, a getter, a class written in place, which has no symbol, or another module, `module.exports = require("./a")`. Nor for a name given two values, or set inside a function, one called at once included.
    - **No name is known** when the exports object is replaced twice, changed by `Object.assign`, `delete` or a key that is not known, or given another name, `const other = api`, by which the code may write to it; nor when `api.name = f` replaces a name `api`'s own object had. Any other call the object is handed to, `register(api)`, can only add names: a name the file sets stays known, and one it never sets has no edge.
  - **What a function declares inside itself is never exported.** With `interface Row` in a function and `export interface Row` below it, an import of `Row` links to the second; the two are two symbols. A key of an object, a class's member, a parameter and a nested function are no export either: an import of such a name links to the file alone.
  - **Example.** `store.ts` declares `put` and `safePut` and has `export { safePut as put }`. After `const { put } = await import("./store")`, `put()` resolves to `safePut`.
- **In Python, a name imported from a module is what the module binds at its top level**, under an `if` included. `from m import x` links to that function, class or variable, else to the submodule `x`, else to the module's file alone. A method, an attribute, a parameter or a function's own name `x` in the module is never it. An import of a module links to its file, never to a function the module declares under the module's own name.
  - **A name the module binds to more than one thing** is the one function or class the module ends with, when the code proves one; else the import's must edge is to the module's file, a call of the name is unresolved, and each has a may edge to every definition the name can mean. With `try: from fast import run` and `except ImportError: def run(): …`, both `run` are possible and neither is certain. The rule, which a call in the module itself follows too, is in the [Python README](../src/languages/python/README.md#what-it-reads).
  - **Example.** `pkg/__init__.py` has a class with a method `part`, and `pkg/part.py` exists: `from pkg import part` links to `pkg/part.py`.
- **A name that reaches a file through a re-export resolves to where it is declared**. A re-export is proof. The import's edge to the re-exporting file stays.
  - **A TypeScript or JavaScript import has a second edge, to the definition** (trustmybot/code-graph#76), whatever the definition is: a function, a class, a variable, an interface, a type alias or an enum. So the symbol's card lists the importer and its tests, and the re-exporting file's card keeps its own. The second edge's `hint` is `<re-exported>`. A name that leads to no one declaration has only the edge to the file.
  - **Example.** `ui/index.ts` has `export { COLUMNS } from "./columns.ts"` and `a.ts` has `import { COLUMNS } from "./ui/index.ts"`. `a.ts` is an importer of both `ui/index.ts` and `COLUMNS`.
  - **An import that reaches a default export links to the symbol the default export names**, in the same two edges, directly or through any chain of re-exporting files and new names. The default export names a declaration (`export default function total() {}`), or a name the file declares or imports (`export default total`, `export { total as default }`), read through parentheses and a cast. Any other value has no symbol of its own, so the import has only the edge to the file, and a use of the name has none: an object, a call such as `memo(Button)`, a function or a class with no name.
  - **Example.** `ui/Button.tsx` ends with `export default Button`, `ui/index.ts` has `export { default as Action } from "./Button"` and `Page.tsx` has `import { Action } from "./ui"`. `Page.tsx` is an importer of `Button`, and `<Action />` there resolves to it.
  - **A chain may have any length, and files may re-export from one another.** A question opens each file and name once and keeps its answer, so files that each `export *` from all the others take time in the number of their exports, not of the paths between them ([follow.rs](../rust/resolve/src/follow.rs)). A chain that comes back to a file under the same name gives nothing there. The same holds for a member looked up through parent classes: each class is looked in once.
    - **Edge case.** In files that re-export from one another and lead to two declarations of the name, each file's answer can depend on every path from it. That search stops after a million steps for one such group and name, shared evenly among its files; a file that needs more leaves the name unresolved. What is not known is never read as "no file gives it": a question that reaches such a file is unresolved too, and takes no other star, submodule, parent class or variable in its place, unless two declarations already settle it.
- **A member of a namespace import resolves to the module's export of that name**, when the module is a file of the repo. After `import * as api from "./api"`, a call `api.total()`, a `new api.Cart()` and a read `api.RATE` go where an import of the name does, through `export * from` and `export { a as b } from`. The import has an `imports` edge to the module's file, with the name `*`. A parameter, a variable, a function or a class of the import's name hides it, and a name two stars bring from different declarations stays unresolved.
  - **A pattern takes the exports it names.** `const { total, RATE: rate } = api` uses `total` and `RATE`, in a function or at the file's top, and a call `total()` after it resolves as a call of an imported name does. A name with a default may hold the default, so only its use in the pattern is linked.
  - **Edge case.** Not resolved by name: a member of a member, `api.cart.total()`, a JSX element `<api.Card />`, and a base class `extends api.Base`.
- **An import by the name of a package of the repo resolves to that package's sources, in TypeScript and JavaScript**, a package's import of itself included. The `exports` of its package.json gives the file, by the exact subpath, else by the pattern with the longest text before its `*`; for the package itself `source`, `types`, `module` and `main` count too. An entry may name several files, by condition or in a list: the first that is a file of the commit is taken, the conditions a TypeScript build reads before any other. A subpath no entry names, or whose pattern leads to no file, is looked up as a path in the package's folder; one closed with `null` is not.
  - **A file a build writes leads to its source.** When none is in the commit, `./dist/cart.js` or `./dist/cart.d.ts` is the file at the same place under `rootDir`, for a tsconfig in the package's folder or below it that sets both `rootDir` and an `outDir` or `declarationDir` of `./dist`, as TypeScript finds it for a package that imports itself. With no such setting the import stays unresolved.
  - **Two packages of one name.** Inside one of them, the name is that package; from anywhere else it names neither.
  - **By type.** The compiler resolves the import first, by the project's own settings. For a package's import of itself that it finds no file for, the rules above give it the source.
  - **Example.** `"exports": { ".": { "workshop": "./src/index.ts", "types": "./dist/index.d.ts" } }` in the package `kit`: `import { open } from "kit"` in its own tests is an import of `src/index.ts`.
- **A JSX element resolves to its component, a `const` included**. `<Card />` resolves to `const Card = memo(...)` as it does to `function Card()`.
- **A TypeScript or JavaScript class resolves to the parent it extends, a `const` included**. `class A extends Base` resolves to `const Base = mixin(X)` as it does to `class Base`.

| Re-exports | Followed | Not followed |
|---|---|---|
| TypeScript and JavaScript | By name, with or without a new name; an import followed by an export; a default export that names a symbol; a star, which never gives the default export; a star under a name; the CommonJS forms above | Another module as the CommonJS exports; a default export with no symbol of its own |
| Python | A top-level `from .a import f`, with or without a new name; `from .a import *`, which follows `__all__` when it is a plain list of names and otherwise the public top-level names | An import under `if` or `try`; an `__all__` built by code; `import pkg` followed by `pkg.f()`, which is not a re-export |
| Ties | A name the file declares or exports by name wins over a star | A name two stars bring from different declarations stays unresolved |

- **An import of a package that is a whole folder of files makes no import edge.** Import edges run from file to file. The calls into that folder's files carry the dependency.
  - **Example.** Go's `import "shop/cart"` names a package, which is every file in the folder `cart`. `cart.Total()` resolves to the function; the import line resolves to nothing.
- **Go: name-based resolution finds a function another file declares** by Go's own scoping, the lookup that finds a value read there: `helper()` in another file of the package, and `cart.Total()` through an import of a package of the same module, a renamed import included. A name more than one file of the package may declare, as under build constraints, an exported name in a file with a dot import, a name bound around the call, a conversion to a type of another file and a call through a value stay unresolved, and so does a call into another module, one of the same repo or a vendored one included ([Go's README](../src/languages/go/README.md#a-name-another-file-declares)).

### Who owns a call

The cases of [The three states of a call site](#the-three-states-of-a-call-site).

- **Who owns a call.** The nearest callable around it. A call in a field's initial value belongs to the type. A call in a global variable's value, `const x = make()`, belongs to that variable; when one value binds several names, `const { a, b } = make()`, it belongs to the file. A decorator's call belongs to what encloses the decorated thing, since it runs when that thing is defined and not when it is called: the type for anything inside a type (a method, an accessor, a field, or a parameter of one), the file for a top-level function or type. A call in a parameter's default value follows when the language runs it: with the definition in Python, `def build(self, x=make())`, so it belongs to what encloses the function, as a decorator's call does; on each call in TypeScript and JavaScript, so it belongs to the function. A call in an unnamed function is answered under the nearest named one.

### Type-based resolution: from the tool's answer to an edge

The cases of [Name-based and type-based resolution](#name-based-and-type-based-resolution).

```mermaid
flowchart LR
    C["A repo at a commit"] --> N["Nodes: the built-in parser, the same for both resolutions"]
    N --> A["Name-based resolution"]
    N --> B["Type-based resolution: the language's own tool"]
    A --> G["One graph, one schema, the same lookups"]
    B --> G
    G --> S["Benchmark: one report, a score per resolution"]
```

- **Type-based resolution also gives the call states.** A call is resolved only when the tool's declaration is a node of the graph, external when the declaration is outside the repo, and unresolved otherwise.
- **Type-based resolution makes the call edges.** Another use of a name, such as a value passed on or a parent class, keeps its name-based edge and records name-based resolution. Type-based resolution's answer for those comes with what depends on a symbol beyond calls (trustmybot/tmb#148).
- **The tool's declaration is matched to a node by place.** Same file, same name, overlapping lines. When two nodes fit, the one that starts on the same line wins. A declaration that fits no node leaves the call unresolved.
  - **Known limit.** Two functions of one name that start on one line, as in `const a = { run() {} }, b = { run() {} }`, cannot be told apart, so a call of either stays unresolved in type-based resolution.
  - **Example.** The compiler says `c.total()` is declared at lines 40 to 52 of `cart.ts`. The node `Cart.total` covers those lines, so the call resolves to it.
- **A call that can go to more than one declaration gets an edge to each one that is a node.** It is resolved when at least one is. This holds only where the language's rule proves each one, such as a union, an intersection, an overload or a merged declaration; several declarations that merely share the name stay unresolved.
  - **Example.** `element?.toString()`, where `element` is either a class of the repo or a built-in. The call resolves to the repo's `toString`.
  - **Example 2.** A call to a merged declaration gets an edge to the declaration that runs. When none runs, it gets an edge to each declaration. An interface `Store` declared twice in one file, each declaration listing `get` with no body, is one interface: `s.get("a")` gets edges to both `Store.get` nodes. Name-based resolution takes the two declarations for two types of one name and leaves the call unresolved.
- **A call is identified by its position in the file**, so two calls of one name on one line each get their own answer. The position is where the name it calls is written, else where the call starts.
  - **Example.** In `await get<string>(key)` and `a && b!.f()` the position is where `get` and `f` are written, which every parser agrees on.
- **A use that is no call has a position too.** The position is where the used name is written, in every language. Type-based resolution asks the language tool by it, and the benchmark matches the compiler's answer to it.
  - **Example 1.** In `items.map(format)` the edge to `format` is at the word `format`.
  - **Example 2.** In `class B extends A` the edge to `A` is at `A`; in `<Card />` it is at `Card`.
  - **Edge case 1.** In a shell script, `deploy --dry-run` has an edge to the function `deploy` at the word `deploy`.
  - **Edge case 2.** These edges have a line and no position, as nothing asks a tool about them: `uses_type` in every language but Java, where javac is asked about one whose type the file does not declare, `implements`, `re_exports`, an import statement's `imports`, SQL's `reads_data`, `writes_data` and `triggers_on`, and a shell script's `sources` and `runs`.
- **Type-based resolution reads the working tree and the installed packages.** The packages installed on disk, in the working tree or in the environment type-based resolution found ([Type-based resolution per language](#type-based-resolution-per-language)), are how it knows a call is external. Without them a package call is unresolved. It is never guessed to be external.
  - **An import of a module that is not installed is unresolved.** Nothing static proves whose code it is, since the repo may build the module itself, as a compiled extension, a generated module or a workspace member whose own name the repo lists among its dependencies.
- **Type-based resolution follows the project's own configs.** A file is resolved under the config that owns it.
  - **Example.** A repo has a root config and one in `benchmarks/`. A file in `benchmarks/` is resolved by that folder's config, with whatever it extends.
  - **Edge case 2.** A file under no config gets the compiler's own defaults. code-graph picks none of its own.
  - **The benchmark's ground truth reads the same configs**, so the ground truth is the compiler as the project sets it up.
- **A type-based graph is stale when the tool or the installed packages change.** The snapshot records the tool's version, as the tool reports it, and the installed packages it read. A read that finds either changed rebuilds the layer, and the answer's freshness says so. A layer built by name-based resolution rests on neither.
  - **Example.** `npm install` moves a package to a new version. The next read rebuilds the snapshot's TypeScript part.
  - **Edge case 3.** The tool could not run when the snapshot was built. That is recorded too, with why, so the snapshot is rebuilt once the tool can run, and not before: while it still cannot, a read answers from the snapshot (trustmybot/code-graph#90).
    - **Example.** The TypeScript compiler was there and no JS runtime was on the search path. Each check tries to open the compiler again; once `node` is installed, the next read rebuilds the snapshot.
    - **A runtime that is too old.** The TypeScript compiler learns that Node is too old only as its process answers ([the TypeScript rules](../src/languages/typescript/README.md#the-runtime-the-compiler-runs-on)). A check starts no process: the snapshot is rebuilt once the `node` or `bun` file on the search path, or the compiler's copy, is another than the record's.
    - **Go.** Opening Go's type checker compiles its helper, so a check does not. It looks for the helper another build made, and for a change in what the compile needs: the `go`, go/types' source, and a build cache and tools folder it can write.
    - **Edge case.** Go's compile failed for a cause outside those conditions, such as a full disk. It is not retried until one of them changes or the helper is built.
    - **Edge case.** A tool that opened and failed while answering is not tried again until something else it was built with changes, so a read never rebuilds in a loop.
    - **Edge case.** A record written before this rule does not say whether each tool was opened. Its snapshot is rebuilt once.
  - **What else it records.** Go: the `go env` settings that select which files and packages are loaded, such as GOFLAGS, GOOS and GOARCH, and the packages a project vendors. Rust: each git dependency in Cargo.lock, held or not in Cargo's git checkouts, and the crates a project vendors, and the toolchain rust-analyzer sees, its version, its sysroot and whether the standard library's sources are there (trustmybot/tmb#385).
  - **Edge case 4.** A Go setting that holds a temporary path, such as GOGCCFLAGS, is left out, so two reads with nothing changed agree. A Rust git dependency is found by its commit's short id. With no `rustc`, the record says so in one line.
- **code-graph installs no project's dependencies.** The one thing a build installs is a missing language tool, before it resolves, never during a read ([where a language's tool comes from](#where-a-languages-tool-comes-from)); an index is used only for the commit it was made at.
  - **Example 1.** `const c = makeCart(); c.total()`. Name-based resolution has no written type for `c`, so no edge. Type-based resolution asks the compiler, which knows `makeCart` returns a `Cart`, and resolves the call to `Cart.total`.
  - **Example 2.** A Python repo with no virtual environment, on a machine with `python` on the PATH. Type-based resolution resolves the calls inside the repo. A call into a package that Python does not have installed is unresolved.
  - **Edge case 5.** A call decided only at run time, such as a method picked by a string. Neither resolution resolves it. It is counted as unresolved.

### Type-based resolution per language

The per-language cases of [Name-based and type-based resolution](#name-based-and-type-based-resolution).

- **Type-based resolution per language.** Each tool was chosen by its own A/B test.

| Language | Tool | Whose copy | Needs from the user |
|---|---|---|---|
| TypeScript, JavaScript | The TypeScript compiler | code-graph's pinned copy, installed by the first build that misses it | Nothing |
| Python | pyright | code-graph's pinned copy, installed by the first build that misses it | A Python environment |
| Go | go/types, Go's own type checker | code-graph carries a small helper | The `go` command |
| Java | javac | The user's JDK, with a small adapter code-graph carries | A JDK |
| Rust | rust-analyzer | The user's | rust-analyzer and the Rust toolchain |
| C, C++ | clangd | The user's | clangd and the project's compile database |

- **A tool code-graph cannot carry is the user's own copy.** A tool that is a large program per platform, or needs a runtime, is used from the user's machine. Without it, name-based resolution builds the graph and the answer says so, until a build installs code-graph's pinned copy of a tool code-graph installs ([where a language's tool comes from](#where-a-languages-tool-comes-from)).
  - **Example.** A Rust repo on a machine with no rust-analyzer. The graph is built by name-based resolution, and the freshness line names the missing tool.
  - **Edge case 1.** C and C++ without the project's compile database. The tool guesses and gives wrong edges, so type-based resolution does not run. The database is found where clangd looks for it. A database that cannot be read, or that names a file not on disk, counts as none.
  - **Edge case 2.** The database names some files and not others, such as the files for another platform. The tool answers for the files it names and for the headers they include. A call in any other file is unresolved.
- **C and C++: a function that only a macro's expansion defines is a node of type-based resolution** (trustmybot/tmb#431). The parser expands no macro, so clangd's document symbols supply these. clangd lists a macro call as a symbol named after the macro, holding what the expansion declares. The rule reads only kinds, tags, nesting and ranges, and names no macro.
  - **Rule 1.** A function, method or constructor directly under a macro call, which clangd tags a definition, is a node. It takes clangd's name, qualified as clangd gives it with `.` between the parts, and clangd's lines.
    - **Example.** A generator macro over three lines defines nine functions, such as `uv__signal_tree_s_RB_INSERT`. Each is a node over those three lines.
  - **Rule 2.** A member of a class under the macro call is no node. The class is no node of the parser either, and its members are the expansion's boilerplate.
    - **Example.** `TEST_F(DBTest, Empty) { … }` defines a class `DBTest_Empty_Test` on its head line, with constructors, operators and a declared `TestBody`. None is a node. Beside the class, `DBTest_Empty_Test::TestBody` is defined over the call and its body: it is the node `DBTest_Empty_Test.TestBody`.
  - **Rule 3.** A symbol clangd tags only a declaration is no node: a macro of prototypes defines nothing.
  - **Rule 4.** A parser node of the same name that starts on the function's first line is the function already. Nothing is added: the macro only wraps a written function.
  - **Rule 5.** A parser node over exactly the function's lines under another name is the macro call read as a function named after the macro. It takes clangd's name, and no second node is made.
    - **Example.** The parser reads `TEST_F(DBTest, Empty) { … }` as a function `TEST_F`. Under type-based resolution that node is `DBTest_Empty_Test.TestBody`, on the same lines.
  - **Rule 6.** A clangd that tags no symbol adds no node: a declaration cannot be told from a definition. The layer's note says so. Apple's clangd 17 sends no tags; the pinned clangd does.
  - **Edge case.** Name-based resolution is unchanged, and so is a file clangd does not open. A call to a macro-made function is not linked yet.
  - **Known cost.** The constructors and operators a test macro defines are not nodes.
- **Type-based resolution runs no code of the repo and downloads nothing.** It runs the language's tool and nothing the repo ships: no build script, macro program, annotation processor or build tool. What the tool cannot know without them is unresolved.
  - **Example.** A Go repo whose modules are not on disk. The calls inside the repo are resolved; a call into a missing module is unresolved.
- **An answer given on an error is no answer.** When the tool reports an error at a call, such as an argument whose type is missing, the call is unresolved, even if the tool names a target.
  - **Exception: a path to a free function, in Rust.** Rust resolves a path to an item by the scopes alone, never by the arguments' types or a trait bound (The Rust Reference, "Paths"), so an error inside `bake(1, 2)` or `shelf::stack(true)` cannot change the function the path names: rust-analyzer's answer stands. A method call, an associated path such as `T::f`, `<T as Tr>::f` or `Self::f`, and a call in a macro's input keep the rule ([the Rust README](../src/languages/rust/README.md#type-based-resolution-rust-analyzer)).
- **The tool's answer stands.** code-graph neither adds to it nor corrects it. An edge the tool proves is made, whatever the proof rests on, and a call the tool does not answer is unresolved. A dynamic language is the one exception, through its complementary modules ([Complementary modules for dynamic languages](#complementary-modules-for-dynamic-languages)).
  - **Rust: two proofs read beside the tool's symbol.** Each rests on rust-analyzer's own index and the Rust Reference, and is stated with its edge cases in [the Rust README](../src/languages/rust/README.md#type-based-resolution-rust-analyzer). A call of a local bound once, by a `let` with no `mut`, to a closure written in the same function, is the function's own code ([The three states of a call site](#the-three-states-of-a-call-site)). A method a built-in derive writes, such as `Tables::default()` under `#[derive(Default)]`, has a symbol with no definition; when the type is one node of the repo and its `derive` attribute names the standard library's derive macro, the call resolves to the type, as a variant does to its enum. A proc macro's derive is not expanded and stays unresolved.
  - **Example 1.** `cli: Group` is later given a subclass of `Group`. The tool answers with the declared type, so `cli.add()` resolves to `Group.add`. A call through a base class resolves to the base's method the same way.
  - **Example 2.** A call under `if TYPE_CHECKING:` is a call like any other. A call in code the tool finds unreachable gets no answer from it, so it is unresolved.
  - **Edge case 1.** The tool answers for a different call than the one asked, such as the enclosing call when the called thing is a subscript or another call's result. That is no answer for this call, so it is unresolved.
- **A construction resolves to the class.** `Cart()` and `new Cart()` resolve to `Cart`, not to its `__init__`, `__new__` or constructor. The class is reached whoever writes the initializer that runs: `Cart` when it has none of its own, and when it is a dataclass or sits below a class outside the repo. An enum variant or a conversion written like a call, such as Go's `Celsius(x)`, resolves to its type the same way. So does a C++ placement `new (mem) Node(key)`, which resolves to `Node`, a C++ definition `Cart c(3);` or `Cart c;` and a constructor's initializer `cart_(3)`, and a Java anonymous class `new Cart() { … }`: each of these resolves to `Cart`.
  - **Python is the exception.** In Python's type-based resolution, a construction keeps the class as its target and gains, as a further target and a must edge, the `__init__` that runs: the class's own, else that of the first class in its method resolution order whose body binds `__init__`, added only when Python's lookup proves it. In Java's type-based resolution too, the constructor javac names is a further target, when a file writes it ("Java names the constructor", below). In the other languages, and in Java by name, the class is the one target, and a read goes on from it to the constructor ("A constructor's callers", below). The rule is in [the Python module's README](../src/languages/python/README.md). The `__init__` is a named symbol, a method, so this rule never meets the one for a nested function: a call proven to run a def nested in a function, or a lambda, ends at the named symbol around it ([Granularity](#granularity)), while an `__init__` nested in a function adds nothing.
  - **Example.** `class Account:` defines `def __init__(self, owner):` and `class Savings(Account): pass`. `Savings(owner)` reaches `Savings` and `Account.__init__`; `Account(owner)` reaches `Account` and `Account.__init__`.
  - **Edge case 1.** A dataclass or any other decorated class, anywhere in the order up to the class whose `__init__` runs: the class alone, since the decorator may give it an `__init__` the source does not show.
  - **Edge case 2.** A class in the order that defines `__new__`, or names a metaclass other than `type`: the class alone, since the construction may not run `__init__` on a fresh instance.
  - **Edge case 3.** A library class reached in the order before any `__init__` of the repo, as in `class Failure(Exception)`, or a base the tool cannot resolve: the class alone, since `object.__init__` or the library's runs.
  - **Edge case 4.** `__init__` bound other than by one plain `def` written in the class body, such as by assignment or under `if`: the class alone.
  - **Edge case 5.** `__init__` rebound after the class body, anywhere in the repo, tests and plugins included: an assignment, `setattr` or `monkeypatch.setattr` with the name written as a literal, or `del`. The class alone when the rebound class is the class whose `__init__` runs or one before it in the order, and for every construction when the receiver is no one class. `Account.__init__ = traced` in `tests/conftest.py` leaves `Savings(owner)` reaching `Savings` alone; the same on an unrelated class changes nothing. A receiver a library's import brings in changes nothing either, whether the library is installed or not: a name, or an attribute chain rooted at one, whose one binding is an absolute `import` or `from … import` (an `as` alias included) of a module that pyright's import resolution leaves unresolved or finds outside the repo. `from somelib import Thing` then `monkeypatch.setattr(Thing, "__init__", fake)` keeps every construction's `__init__`, the library absent as much as installed. A relative import, an import of a file of the repo, or a name bound another way as well (assigned, a parameter, rebound under `except ImportError`) proves nothing: the class alone for every construction, as before.
  - **Edge case 6.** A class reached through an instance's or a class's attribute, a parameter, a local variable, `cls` or `type(self)`: no `__init__`, since a subclass or a caller may bind another class there; the call keeps the target it has. `provider_class: type[Base] = Base` then `self.provider_class()` reaches `Base` alone. The class's own name, imported or through a module's attribute (`models.Base()`), and a module-level variable bound once to it (`K = Base; K()`) still gain it, a name only when all its bindings in the scope Python looks it up in, a class body skipped from a method, lead to the same class: one class statement, import or variable, or several class statements and imports that pyright's definition leads to the one same class (`from .console import Console` under `if TYPE_CHECKING:` and again under `if __name__ == "__main__":` gains `Console.__init__`). `cls = self.runner_class` beside `from .testing import Runner as cls` in one def, or `try: from a import C` with `except ImportError: from b import C` naming two classes, leaves the call there unresolved, with no `__init__`.
  - **Edge case 7.** An exception class gets `__new__` from `BaseException`, which returns an instance of the class, so its `__init__` runs: `class AppError(Exception):` with its own `def __init__` gives `AppError(1)` the class and `AppError.__init__`. No other builtin `__new__` counts: a class deriving from `tuple`, `str` or `dict` stays alone, as does `class Failure(Exception): pass`.
- **Java names the constructor.** In type-based resolution `new Cart(3)`, `this(…)` and `super(…)` resolve to the class and have a second edge, with no call state, to the constructor javac chooses (JLS 15.12.2), when a file of the repo writes it: one call with two ends, so a count of the class's constructions stays what it was. A creation of an anonymous class, `new Cart(3) { … }`, has the edge to the constructor its arguments go to.
  - **Edge case 1.** A class that writes no constructor keeps the edge to the class alone, and so does a record's construction that runs the canonical constructor its header declares.
  - **Edge case 2.** A constructor that runs with no call written has a `references` edge, with the hint `<implicit>` and no call state: from an enum to the constructor each of its constants runs, `RED` and `BLUE(1)`, and, for a `super()` left out, from the constructor that leaves it out or from the class that writes none (JLS 8.8.7, 8.8.9) to the superclass's. These are no constructions of the class and count as none. A construction of a class with no constructor of its own runs, of the superclass's constructors, the one that edge names. By name there is no such edge.
  - **Edge case 3.** Where a type javac cannot find may choose another constructor, as an argument's, a `new` keeps the class alone or is unresolved, and `this(…)` and `super(…)` are unresolved.
  - **Example.** With `Cart()`, `Cart(int n)` and `Cart(String s)`, and `new Cart(3)` in `make`: `make` calls `Cart` and `Cart.Cart` at `Cart(int n)`, and is a caller of no other.
- **A constructor's callers are its class's constructions.** What runs a class's constructor is what constructs the class, so in TypeScript, TSX, JavaScript, Java and C++ each read of callers or callees goes on from a constructor to the constructions of its class, and from a construction into the class's constructor ([constructors.rs](../rust/read/src/constructors.rs)): the card, `impact`, `path`, `tests-for`, `scope` and `diff`. The graph stores no edge for it. Python's reads take the graph's own edges to `__init__` alone, and a construction that has an edge to its constructor, as Java's has where javac names it, runs that one and no other of the class.
  - **A caller is proven only where every constructor of the class is known.** In C++ that is never so: the graph holds no constructor that is only declared, and one defined under `using namespace` has another name there. So every construction of a C++ class is a possible call of its constructor, "possible, 1 of N" by the rule of edge case 3, with N at least 2, also when the graph holds one constructor of the class.
  - **Example.** In TypeScript `makeOwn` returns `new Own()`, and the constructor of `Own` calls `helper`. `impact helper` lists `Own.constructor` at depth 1 and `makeOwn` at depth 2, and `path makeOwn helper` goes through `Own.constructor`. The callees of `makeOwn` are `Own` and, after it, `Own.constructor`: one call with two ends.
  - **Edge case 1.** A subclass with no constructor of its own runs its base's, so `new Kid()` calls `Own.constructor` when `Kid extends Own` writes none, at any depth. The walk ends at a class outside the repo. A TypeScript class that `implements` a class runs none of its constructors.
  - **Edge case 2.** A use of the class as a type, a read of it as a value and an `extends` clause construct nothing. A `super(…)` or a Java `this(…)` runs a constructor, and its caller is the constructor that writes it.
  - **Edge case 3.** A construction with no edge to a constructor may run any of several. Each is then a possible call, "possible, 1 of N" with N the constructors of the class, by the rule `several-constructors`: `impact` lists such a caller with `include_possible`, and `path` never goes through it. A constructor C++ deletes counts for none, and a Java record that writes only other constructors has its canonical one besides (JLS 8.10.4).
  - **Edge case 4.** In C++ a class that declares no copy or move constructor has a copy constructor nobody writes ([class.copy.ctor]). `new Own(x)` or `Own own(x);`, with one argument that may be an `Own`, may run that one, so N counts it too. An argument that is a literal, `this`, an address `&x`, a `new` expression, a `sizeof` or a lambda is no such object.
  - **Edge case 5.** A C++ constructor defined apart from its class, as in a source file beside the header, is tied to the one class its qualified name gives. When several classes of the repo have that name, it is tied to none and shows no constructions. The same holds for one defined under `using namespace n;`, `Wid::Wid() {}` for a class `n::Wid`, whose stored name lacks the namespace.
- **A function with a declaration and a definition is one node: the definition.** A call resolves to the definition, the code that runs. A method that has only a declaration, such as an interface's, a trait's or a pure virtual one, is a node, and a call through the interface resolves to it.
  - **Example.** TypeScript: `interface Store { get(key: string): string }` gives the node `Store.get`, and `store.get(k)` on a `Store` resolves to it.
  - **Edge case 1.** A named type that lists its methods holds them, whatever keyword declares it: `type Store = { get(): string }` gives `Store.get` too.
  - **Edge case 2.** A class and an interface of one name both list `get`. The class's `get` is the definition, so it is the one node.
  - **Edge case 3.** A function with only a declaration, `declare function f()`, is no node. The code that runs is elsewhere, and nothing in the file proves where.
- **Inside a macro, the tool says what is a call.** The parser cannot see into a macro's input. A name there that is followed by a group in parentheses has the shape of a call. Type-based resolution asks the tool about each such name: it is a call when the tool answers a function or a method, and it is dropped when the tool answers another symbol. A name the tool gives no answer for, since name-based resolution has no tool or the tool cannot read the macro, is an unresolved call with a may edge, rule `macro-input`, to the one node the file's own scopes, or a `use` or a module's path there, give for the name: a function, a tuple struct, a static or a const, or, for a tuple variant written `E::V(...)` or `Self::V(...)`, also in a pattern, its enum.
  - **Example 1.** `println!("{}", total(cart))`. The tool answers that `total` is a function, so the call resolves to it.
  - **Example 2.** `assert_eq!(parse(x), Some(Item(1)))`. `parse` is a call. `Some` and `Item` are a variant and a tuple struct to the tool, so they are dropped.
  - **Edge case 1.** Name-based resolution has no tool to ask. It keeps each such name as an unresolved call. `Item(1)` is then one more unresolved call: name-based resolution cannot tell it from a call.
  - **The may edge.** No rule proves the macro makes a call of the name, or declares no item of that name itself, so the edge is a may edge, with one candidate. The candidate is found as a call written as code finds its target in the file, a block with a glob import or a macro invocation not ending the lookup. `fn pay() { assert_eq!(total(1), 3); }` beside `fn total` in the file gets a may edge from `pay` to `total`. Where the file gives none, the candidate is what the same call written as code at that place resolves to, a function of another file included: `assert_eq!(total(1), 3)` after `use crate::cart::total;`, and `println!("{}", crate::cart::total(1))`. Where that call is unresolved, there is no edge.
  - **Names that get no may edge.** A method's name (`xs.count()`), a name whose path starts at no module the scopes prove (`a::b::trim()` with no `a`) or goes through a type, a name after `fn` or `struct`, a name inside an attribute, a name bound in the function, a name the input itself binds, as a closure's parameter, in a `let` pattern or by a `use`, a name of another file in a module the input writes or beside a glob import there, and a name the same macro input also writes with no group in parentheses after it, as a macro that binds its own names does. Such a name read as a value there gets no may edge either. A nested macro's name before `!`, a keyword and a struct expression `Name { … }` have no group in parentheses after the name, so they are no call at all.
  - **When the tool cannot read the macro.** Rust: rust-analyzer gives no symbol at the macro's own name, as for a macro of a crate that is not on disk. Each name in its input is then answered as name-based resolution answers it. In a macro the tool does name, a name with no symbol is an unresolved call with the tool's reason and no may edge: `stringify!(total(1))` makes no call.
  - **Edge case 2.** A word the parser treats as a keyword and the language does not, such as `default` in Rust, is a name: `default()` in a macro's input is a call. The language's own keyword list decides.
  - **Edge case 3.** C and C++: the parser already reads a macro's arguments as code, so calls there are found without this rule.
- **Overload stubs are one function.** The stubs are no nodes; the one definition that runs is the node, in either resolution. Stubs with no definition after them, as in a Python `Protocol`, are one node together: a method with only a declaration. A call that the tool resolves to a function's `@overload` stubs resolves to the function itself.
- **A Python stub file is no node; a declaration in it resolves to its source.** A stub (`.pyi`, PEP 484 and PEP 561) declares types for the type checker and never runs, so it has no node, not even a file node; pyright reads it. Type-based resolution takes pyright's own "go to definition" answer: a declaration in a stub gives way to its source when the repo or its environment has one, and stays unresolved when there is none.
  - **Example 1.** `pkg/mod.py` and `pkg/mod.pyi` both declare `f`. A call of `f` resolves to `pkg/mod.py:f`. A value typed by a class the stub declares is that class's source, for its may edges too.
  - **Example 2.** `typings/pkg/__init__.pyi` in the repo, with `pkg` installed in the repo's environment. A call into `pkg` is external.
  - **Edge case.** `pkg/native.pyi` with no `.py`, as for a compiled extension. A call into it is unresolved: nothing in the repo or its environment runs it.
- **A stub of the repo leads to the `.py` beside it.** pyright's "go to definition" stops at the stub when it cannot reach the source itself, as when the `.py` beside the stub only re-exports the name from a package whose own stub does not declare it. A declaration of a class or a function in a `.pyi` of the repo with a `.py` of the same folder and stem beside it (a package's `__init__.pyi` beside its `__init__.py`) then gives way to the def or class of the same qualified name, module path plus class and member names, that the `.py` binds: one class, one def (`@overload` stubs before it read as it, so a stub's overloads are its one implementation), or one `from m import name` of a module of the repo, looked up in that module, or in the `.py` beside it when pyright resolves `m` to its stub, at most 8 imports deep; a member is looked up in its class's body. The call is then a must edge to it. The rule is in [the Python module's README](../src/languages/python/README.md).
  - **Example.** `attrs/__init__.pyi` declares `define` with two `@overload`s, `attrs/__init__.py` has `from attr import define`, `attr/__init__.pyi` does not declare it and `attr/__init__.py` has `from ._next_gen import define`. A call of `attrs.define(...)` resolves to `attr/_next_gen.py:define`. `Maker().make()` through the same re-exports resolves to `make` in the class the chain ends at.
  - **Edge case 1.** A name the `.py` binds any other way, such as an assignment (`define = _build()`), two defs, a wildcard import, a `global` statement, or an import of a name its module never binds: the call keeps pyright's answer and its state, so a declaration that stays in the stub stays unresolved. Never by name alone ([Edges on proof](#edges-on-proof)).
  - **Edge case 2.** A stub outside the repo, in typeshed or the environment's packages, is never followed, and neither is an import in the `.py` that leads outside the repo: such a call stays external, or unresolved, as before.
- **A called value resolves by its type.** In Python's type-based resolution, a call whose callee pyright defines as a variable, a parameter or an attribute of the repo, which is no node, is answered from the type pyright gives the callee at the call, as it narrows it there: one function or bound method that is a node, held by classes alone up to its file's top, is that node when the bindings prove it, since pyright types two functions of one signature as one: every binding of the callee is a plain assignment of a single target whose right-hand side is a name or a member access that pyright's definition names as that node, directly or through at most four such aliases, each step proven the same way, and any other binding, such as a conditional expression, a call or a parameter, leaves it unresolved. The bindings are read from the syntax, reachable or not, as well as from pyright's declarations, since pyright leaves out a binding in a branch it judges unreachable, such as the `else` of `if TYPE_CHECKING:`: every binding of the name in the scope of each declaration and of the use, at any nesting of if, try, with, for, while or match but not in a nested def or class, a parameter included, and for an attribute every binding of it in its class's body and every `self.<attr>` its methods bind; a `global` or `nonlocal` statement naming it leaves it unresolved, and an import that is a name's only binding in its scope is followed as pyright follows it; an instance or an overloaded function whose bindings lead through plain aliases to one such node is that node, never external, as an alias of a repo function that a library decorator wraps in an instance of its own class; any other instance is the `__call__` that pyright's member lookup finds on its class, when that is one such node, external when it is declared only outside the repo, and unresolved when the class that gives it is one any callable satisfies, a class of the `builtins` or `types` module (`type`, the function types) or a Protocol class wherever it is declared, since such a value holds whatever was passed; a class object gets what a direct call of that class gets when the bindings prove the class the same way, every declaration leading through plain aliases to one class of the repo (`K: type[Base] = Sub; K()` is `Sub()`), since a declared type such as `type[Base]` stands for any subclass: a parameter or a bare annotation declared so follows the next rule, a call of a class object that may be a subclass, and two classes bound in if/else, a conditional expression, a call or a `for` target leave it unresolved, and so does any called attribute `recv.attr` the rule answers when, for some class S of the repo below the receiver's class, a class before the receiver's class in S's method resolution order binds `attr` in its own body or by `self.attr = …` in a method: a class between them, or a sibling base, since `class Sub(Mixin, Base)` puts `Mixin` before `Base` and `self.handler()` in `Base` then stays unresolved when `Mixin` binds `handler`, while `class Sub(Base, Mixin)` keeps the must edge; a class outside the repo there counts when pyright's member lookup finds `attr` on it other than on `object`, and when S's order cannot be built, as for a base that is a call or bases with no consistent order, the call stays unresolved; a function type declared only outside the repo is external, and a class only when the bindings lead there too; a type outside the repo is external only when pyright gave every binding the syntax shows, and an instance only when every argument of every call in the chain that builds it, such as `wrap(...)(f)`, is a literal or a name or attribute whose declarations are all outside the repo: `functools.lru_cache(maxsize=None)(len)` is external, while built from a parameter, a name of the repo, a starred argument or a `**` unpacking it stays unresolved. External needs the same proof as a must edge. A union, Unknown, Any, an overloaded function, a nested function, a lambda or any other declaration stays unresolved. A call that resolves without the rule keeps its answer and is never asked its type. The rule's edges are must edges, but for an alias of a bound method, `f = obj.m; f()`, which gets the may edges to overrides that `obj.m()` gets at the alias. A module-level variable is a node, so a call of it resolves to the variable's node; the rule is then asked for it too, and what it proves, a function, what `C()` gets for a class or an instance's `__call__`, is added as further targets beside the variable's node, which stays the call's target: `marker = Marker("x")` then `@marker` reaches `marker` and `Marker.__call__`. An instance's `__call__` is added only when every binding constructs it from the class its type is; what the rule leaves external or unresolved adds nothing. An instance's `__call__` written as standard `@overload` stubs before exactly one implementation, in one class body with the implementation last, is that implementation wherever the rule answers an instance, a module-level variable included: `m = Mark(); m(1)` resolves to `Mark.__call__`. Stubs with no implementation, an implementation that is not last, another binding of `__call__` in the class body, or an `overload` not proven the standard library's add nothing, and the call keeps its answer. A call of a construction, `C(1)(x)`, runs `C.__call__` on the new instance: it resolves to the `__call__` a called instance of `C` gets when the inner callee's definition is exactly one class `C` of the repo, pyright types the inner call as an instance of that class, `C` gets `__new__` from `object` and its metaclass gets `__call__` from `type`; a `__call__` outside the repo leaves it unresolved. A call of a function's result, `f(1)(x)`, resolves as a must edge to the named symbol around the def `f` is proven to return, directly or through returned calls of other defs of the repo; a function returning an instance or a class object stays as it was. The rule is in [the Python module's README](../src/languages/python/README.md).
- **A call of a class object that may be a subclass.** In Python's type-based resolution, a call of a class object that holds a class `C` of the repo or any class below it is answered as a method call through a value is: a must edge to what `C` gives, and a may edge for each class below that gives its own (Class Hierarchy Analysis, [Edges on proof](#edges-on-proof)).
  - **The rule.** The call gets what a construction `C(...)` gets, the class `C` and, as a must edge, the `__init__` Python's lookup proves its construction runs, found as for `C()` ([the Python module's README](../src/languages/python/README.md), "Calls"); and a may edge, rule `override`, to each `__init__` a class of the repo below `C`, at any depth, defines in its own body. The callee is one of four. `cls` in a classmethod of `C`, by `@classmethod` or as `__init_subclass__` or `__class_getitem__`; `self.__class__` or `type(self)`, `type` proven the builtin, in an instance method of `C`. These three are read from the syntax: the name's one binding that Python's lookup reaches is the method's first parameter, `C` is a class of the repo that is a node and no metaclass, and the method has no decorator but `classmethod`, `property`, `abc.abstractmethod` or `typing.override`. The fourth is a value declared `type[C]` or `type[Self]`, a parameter, a name or an attribute written with that annotation, whose bindings prove no one class: `C` is the one class of the repo pyright's type of the callee is at the call, as it narrows it there, `Self` read as the class it stands for.
  - **Example.** `class Base:` with `def __init__(self)` and `@classmethod def make(cls): return cls()`; `class Sub(Base):` with its own `def __init__(self)`; `class Mid(Base): pass`. `cls()` in `make` reaches `Base` and `Base.__init__` as must edges, and `Sub.__init__` as a may edge, labelled "possible, 1 of 1". `def build(k: type[Mid]): return k()` reaches `Mid` and the inherited `Base.__init__`, with no may edge.
  - **Edge case 1.** A class whose construction proves no `__init__`, such as one with a `__new__`, a metaclass, a class decorator or a library class first in its order, reaches the class alone, and keeps its may edges. A class below `C` that inherits `__init__` is no candidate; a class below it that defines one is.
  - **Edge case 2.** A receiver that may hold something else leaves the call as it was: `cls` bound again in the method, a static method or `__new__`, whose first parameter a caller passes, a method with another decorator, a method of a metaclass, whose `cls` is any class it makes, and `cls.__class__`, the metaclass. `self.__class__` and `type(self)` also stay as they were when a class in `C`'s class tree binds `__class__`, in its body or on `self`, or a class outside the repo in one of their orders gives one, as a proxy does.
  - **Edge case 3.** A type pyright infers with no annotation proves no class: `def f(k=Base)`, whose callers may pass any class, and `k = make()`. A union `type[A] | type[B]` and a class outside the repo stay as they were. A value whose bindings prove one class keeps the answer above: `K: type[Base] = Sub; K()` is `Sub()`, with no may edge.
  - **Edge case 4.** `cls.m()` is a call of a method and keeps its answer. A metaclass's `__call__`, and a `__new__` beyond what a construction reads, are not read.
- **A called attribute follows Python's attribute lookup.** In Python's type-based resolution, a call `recv.attr(...)` whose answer is one def `D` that a class `A` of the repo defines keeps its must edge to `D` only when no class before `A` in the method resolution order of the receiver's class `R`, pyright's type of `recv`, `R` included, binds `attr` in its own body another way: an assignment, an annotated assignment with a value, an import, a def, any binding the syntax shows, reachable or not. pyright may name `D` although Python's lookup finds another binding first, as when a library types a wrapper by the function it wraps: with `class Group(Base): route = lazy(Base.route)`, where `lazy` returns its nested def, `g.route()` for `g: Group` runs `lazy`'s wrapper. Then the call is answered from the first binding class's bindings by the called-value rule above, with its proofs, so it reaches `lazy` as a must edge; when the rule proves nothing, as for a factory that returns its parameter or two bindings in if/else, the call is unresolved, never external unless the rule says so, and a class below `R` that rebinds `attr` leaves it unresolved as the rule does. The walk is the order: `class Sub(Mixin, Base)` with `Mixin` binding `route` hides `Base.route`, `class Sub(Base, Mixin)` does not. A class outside the repo on the walk counts when pyright's member lookup finds `attr` on it other than on `object`. An ordinary override by a def is not this rule, since pyright names the nearer def. When `R` is no one class of the repo or its order cannot be built, the call keeps its answer; `self.attr = …` in a method does not stop the walk. The rule is in [the Python module's README](../src/languages/python/README.md).
- **A decorator's calls.** In Python's type-based resolution, a decorator line reaches the decorator, and a call of a decorated def reaches that def, each also gaining the named symbol around the wrapper a decorated def's name holds when it calls one (below): no edge leads into a function nested in another, such as the wrapper a decorator returns or the def a factory returns, since the graph's depth is the named symbol ([Granularity](#granularity)). A bare decorator `@x.m` is a call of `x.m` ([What a call site is](#the-three-states-of-a-call-site)) and resolves as `x.m(f)` would; `@f(...)` is a written call of `f`. A rule that proves a call's target from source, a called value, a called fixture parameter, a called module-level variable or a called instance, and proves it is one def whose nearest enclosing scope, classes skipped, is a function or a lambda, or one lambda, answers with the named symbol around it, by [Granularity](#granularity): no self edge, and with no named symbol around it the call is answered as without the rule. A construction's `__init__` is never so mapped, and a top-level function, a method or a class stays a target.
  - **A call of a decorated def runs the wrapper its name holds.** `@g` above `def f` rebinds the name `f` to `g(f)`, and `@g(args)` to `g(args)(f)`. When a call resolves to exactly one def `f` of the repo, its decorators are read from the top one down, since the top one is applied last: one proven to return its argument unchanged passes to the next one down; one proven to return a def nested in it, a wrapper, adds the named symbol around that wrapper as a further must edge, a separate row at the call's place, and the reading stops; anything else stops it with nothing added. `f`'s own edge stays as it is: whether the wrapper calls `f` is not judged. A bare `@g` is proven when `g` is one undecorated def of the repo, not async and no generator, whose every return gives its value parameter (pass-through), or that is proven to return a nested def (wrapper): every return gives the same def nested directly in it, read through `functools.wraps(…)(W)`, `functools.update_wrapper(W, …)` and `typing.cast`, or a call of one undecorated def of the repo that returns that def by the same reading, at most four calls deep. A factory `@g(args)` is proven when such a `g` is proven to return a nested def `D`, and `D` is read as a bare decorator is. `@staticmethod`, `@classmethod` and `@functools.wraps(…)`, proven the builtins' and the standard library's, are pass-through. A call on a decorator line, the written call of `@f(args)` or the bare `@g`, is a call like any other and gains the wrapper's named symbol when what it calls is a decorated def: Python runs `f(args)`, and `g(f)`. A decorator line `@g(args)` whose `g` is proven to return a nested def also gains the named symbol around that def, the second call's target, unless the call already reaches it. The rules are in [the Python module's README](../src/languages/python/README.md).
    - **Example.** `def logged(fn): @functools.wraps(fn) def wrapper(*a): return fn(*a); return wrapper`, then `@logged def work(): ...`. In `run`, `work()` reaches `work` and, as a further must edge, `logged`; no edge leads into `wrapper`.
    - **Edge case 1.** A pass-through decorator, `def mark(fn): return fn`: `@mark def work()` adds nothing, and `@mark` above `@logged` is read through, so `work()` gains `logged`.
    - **Edge case 2.** An unproven decorator adds nothing and stops the reading: a class or an instance, a parameter, a library function such as `@functools.cache`, a decorator that is itself decorated, async or a generator, or one whose returns differ, as the optional-argument form `if fn is None: return decorate` does.
    - **Edge case 3.** Stacked wrapping decorators, `@logged` above `@timed`: only the top one, `logged`, is added, since its wrapper is what the name holds.
    - **Edge case 4.** No self edge: a call of `work`, or a decorator line `@work`, written inside `logged` itself adds nothing. A decorator line whose decorator is undecorated, pass-through-decorated or unproven gains nothing new, a property's getter and `@x.setter` and `@overload` stubs stay as they are, and nothing is added twice.
    - **Edge case 5.** A factory whose decorator gives its argument back, `def register(name): def deco(f): return f; return deco`, then `@register("x") def work(): ...`: `work()` reaches `work` alone, as under a pass-through decorator, also when the factory is typed as returning `Any` or is a method of an instance, `@router.route("/")`. A factory whose decorator returns a wrapper that calls `f` adds the named symbol around the wrapper, the factory's when the decorator is nested in it.
  - **Example.** `def logged(f):` defines `def wrapper(*a, **k): return f(*a, **k)` and returns `functools.update_wrapper(wrapper, f)`. After `@logged def work(): ...`, the line `@logged` resolves to `logged` and `work()` to `work`, never to `wrapper`; `@route("/")`, where `route` is undecorated and returns its nested `decorator`, resolves to `route` alone; were `route` itself under `@logged`, the line would also reach `logged`.
  - **Edge case, a factory that also works as a plain decorator.** `def task(maybe=None, **kw):` defines `def wrap(c): ...`, then `if maybe is None: return wrap` and `return wrap(maybe)`. `@task()` and `@task(x=1)` take the path that returns `wrap`, yet each line resolves to `task` alone: `wrap` is nested in `task`.
- **A class rebound by a decorator call.** In Python's type-based resolution, `C = decorate(C)` or `C = decorate(C, ...)`, at module or class level, is a decorator applied by hand: when `decorate` is one undecorated def of the repo, no method, whose every `return` gives its first parameter, written as a plain name and bound nowhere else in it, and whose body ends in a `return`, the name `C` still holds the class. A call `C()` then reaches the class, and the `__init__` its construction runs when that is proven ([A construction resolves to the class](#type-based-resolution-per-language)), and `C.m()` reaches `C.m`, as without the rebinding, in the module and through an import. The rebinding is read as an alias of its argument, as the bindings of a called value are ([A called value resolves by its type](#type-based-resolution-per-language)), so every binding of `C` must still lead to the one class. The proof is what `decorate` returns, never its name. A factory's call, `C = register("x")(C)`, is read the same way when `register`'s call is proven to return a nested def that gives its parameter back ([A decorator's calls](#type-based-resolution-per-language)).
  - **Example.** `def tagged(cls): cls.tag = 1; return cls`, then `class Job: def __init__(self): ...` and `Job = tagged(Job)`. `Job()` reaches `Job` and `Job.__init__`, and `Job.run(j)` reaches `Job.run`; before the rule, `Job()` was unresolved, since pyright gives both the class and the variable.
  - **Edge case 1.** `decorate` typed as returning `Any`, `def tagged(cls, *more) -> Any: return cls`: the class all the same, since the proof is the returned value, not the type.
  - **Edge case 2.** Nothing changes when `decorate` returns anything else, `return object()`; when a path may fall off its end and return None, `if flag: return cls` as its last statement; when it is outside the repo, `C = functools.total_ordering(C)`; when it is decorated, async, a generator or a method; or when the argument is passed by keyword or unpacked. Such a `C()` stays unresolved.
  - **Edge case 3.** A def rebound so, `f = tagged(f)`, is not this rule: a call of it through an import keeps pyright's definition, and one in the same module stays unresolved; a def held so in a class body, `route = keep(Base.route)`, leaves `k.route()` unresolved as before ([A called attribute follows Python's attribute lookup](#type-based-resolution-per-language)).
- **Type-based resolution for Python uses the developer's own Python.** A developer who works on Python code has a Python environment, so pyright runs with it, together with the project config, which may name a `src` layout. code-graph never stands in for a missing Python. With none found, type-based resolution for Python does not run: the name-based edges stand, and the answer's freshness says "no Python environment found".
  - **Which environment.** The one the project's config names, else the one folder at the top of the repo that holds `pyvenv.cfg`, else `python` on the PATH. The config is the settings file Pyrefly reads at the repo's top; in a `mypy.ini`, or in the `[tool.mypy]` table of a `pyproject.toml` that Pyrefly takes mypy's settings from, `python_executable` names the interpreter. The config's choice counts also when it names a folder outside the repo. An interpreter it names stands for the virtual environment that holds it, whose folder is read; a conda environment, for the one folder of its name in conda's own record of its environments, `~/.conda/environments.txt`. Pyrefly's `site-package-path` setting names more folders of packages and chooses no environment: Pyrefly reads those folders first, then the environment's, the order Pyrefly itself uses. A relative folder is one of the commit's, in the settings file's folder, or one git ignores, read from disk (edge case 12). The folders hold for the code Pyrefly gives that settings file to, the code in its folder and below, down to the next one, and for no other. They are read only while every Python file is under a settings file of Pyrefly's, or no environment is found (edge case 5). The variable `PYREFLY_CONFIG`, which names one settings file for Pyrefly to read instead of the repo's, is removed from Pyrefly's environment at every start, so the repo's settings files decide, whoever runs the command.
  - **Example, two projects.** `one/pyrefly.toml` and `two/pyrefly.toml` each say `site-package-path = ["libs"]`, and each `libs` holds its own `extpkg`. A call of `extpkg.go()` in `one/` resolves to `one/libs/extpkg`, and in `two/` to `two/libs/extpkg`. In `three/`, whose settings name no folder, it is external when the environment holds `extpkg`, else unresolved. With `tool.py` added at the root, under no settings file, and an environment that holds `extpkg`, all these calls are external (edge case 5). A `pyproject.toml` with no `[tool.pyrefly]` table is no settings file of Pyrefly's: the one above it holds.
  - **Edge case 1.** The config names a folder that is not there, or two or more folders hold `pyvenv.cfg` and no config names one. That is no environment, and `python` on the PATH is not tried: the project chose an environment, or holds several, and a guess could read the wrong packages. Freshness says which.
  - **Edge case 2.** The only interpreter started is the `python` on the PATH, only to ask where its packages are. One the config names is not started, unless it is that same `python`: when it is in no virtual environment, no environment is found, and freshness says so. The folders `site-package-path` names are read all the same, and freshness says that only those are. A repo's own virtual environment counts as the developer's Python.
  - **Edge case 3.** A snapshot built with no Python environment is rebuilt once one is found, and when the environment found changes.
  - **Edge case 4.** Pyrefly runs with every settings file of its own (edge case 6) in full, or not at all: they decide where imports are found, so without one a call could resolve to a folder of the repo with a package's name. Pyrefly is not started when a `pyrefly.toml` or a `.pyrefly.toml`, or the `[tool.pyrefly]` table of a `pyproject.toml`, sets `build-system` or `script-command`, which name a program for Pyrefly to start, or `extends`, which names another settings file; nor when a file that is or may be one of these is not read as TOML 1.0. A `pyproject.toml` may also hold another tool's settings that Pyrefly takes its import paths from when it has none of its own: `mypy_path` in `[tool.mypy]`, and `extraPaths` in `[tool.pyright]` or `[tool.basedpyright]`. So one that is not read as TOML 1.0 stops Pyrefly when its text holds `pyrefly`, `mypy`, `pyright` or a backslash, by which an escaped key can spell any of them. A `mypy.ini` and a `pyrightconfig.json` have no setting by which Pyrefly starts a program (it is told to start no interpreter) or reads another settings file: it ignores pyright's `extends`. When Pyrefly itself reports a settings file of its own it cannot read, such as one with a value of the wrong type, or a `pyproject.toml` with a key set twice, its answers are not used. Name-based resolution then makes Python's edges, and the layer's note names the file and says why; once the file is fixed and committed, the next `index` runs Pyrefly. Settings for mypy or pyright that Pyrefly cannot read cost themselves alone, in a `mypy.ini`, a `pyrightconfig.json` or their tables in a `pyproject.toml`: Pyrefly takes none of that file's, as in the repo itself, its answers are kept, and the layer's note names the file. Examples: `python_version = 3.11` in `[tool.mypy]`, a number where Pyrefly wants a string, and a `mypy.ini` with a section left open. Any other `pyproject.toml` without Pyrefly's table stops nothing, whichever keys another tool's table sets, also when it is not read as TOML 1.0: it then only marks its folder, as when it is read; a key set twice in one still does, since Pyrefly reports that file too. Example: `pyrefly.toml` says `site-package-path = ["libs"]` and `extends = "more.toml"`. The note says "pyrefly.toml names a program for Pyrefly to start, or a settings file it extends, so Pyrefly was not started". ty's `project-manager` settings ask it to start uv; code-graph turns that off with `TY_UV=off`.
  - **Edge case 5.** Some settings file names folders, an environment is found, and some Python file is under no settings file of Pyrefly's. Pyrefly reads the environment's packages for every file and none of the named folders, and the layer's note says so and names one such file. A call into a named folder's package is then external when the environment holds a package of that name, else unresolved; a settings file at the root, even an empty `pyrefly.toml`, brings the folders back. Pyrefly runs once and takes packages for files under no settings file only as arguments, which replace the folders of every settings file. Without them, such a file's import of an installed package could find a folder of the repo by that name, and a call through a value it makes would lead there.
  - **Edge case 6.** Pyrefly 1.5.3 reads five settings files, as runs of it show, and each reaches it: `pyrefly.toml`, `.pyrefly.toml`, `pyproject.toml`, `mypy.ini` and `pyrightconfig.json`. It reads no `setup.cfg`, `tox.ini`, `.mypy.ini` or `basedpyrightconfig.json`. For a Python file it takes one, in this order:
    1. Its own, in the nearest folder at or above the file that holds one: `pyrefly.toml`, else `.pyrefly.toml`, else a `pyproject.toml` with a `[tool.pyrefly]` table. One in a parent folder comes before a `mypy.ini` beside the code.
    2. With none, the project's root is the nearest folder whose `pyproject.toml` has a table for mypy, pyright or ruff, else the nearest that holds a `pyproject.toml`, a `mypy.ini` or a `pyrightconfig.json`. In that one folder it takes `mypy.ini`, else `pyrightconfig.json`, else the tables of `pyproject.toml`.

    Example: `pyproject.toml` has `[tool.ruff]`, and `mypy.ini` beside it says `mypy_path = libs`: `import reqs` finds `libs/reqs.py`. A `shop/mypy.ini` is then not read, as the root is the folder above. With mypy's settings, Pyrefly also reads installed packages as mypy does: a call into one that holds no `py.typed` file is unresolved, not external. For a call into a module that `mypy.ini` gives `follow_imports = skip`, Pyrefly itself names no target, also when the module is the repo's own: with that line under `[mypy-app.*]`, `box.go()` with `box` typed as `app`'s `Box` is unresolved. Only a call whose def code-graph's own reading of the code proves, such as `m.go()` after `from app import m`, keeps its edge. `stubPath` in a `pyrightconfig.json`, or in the `[tool.pyright]` or `[tool.basedpyright]` table of a `pyproject.toml` that Pyrefly takes pyright's settings from, names a folder Pyrefly reads as `site-package-path`: when that folder holds `.py` files, it is read before the environment's packages if Pyrefly takes that file for all the Python code, and Pyrefly is not started if it does for a part of it, as Pyrefly takes the environment's packages only for all code at once. Such a folder outside the repo, named by its full path, counts for whether the layer is out of date, by the size and the time of change of each Python file in it.

    Limits, against Pyrefly run in the repo itself. A table for mypy or pyright counts only where Pyrefly 1.5.3 reads it: its head begins a line as `[tool.mypy]`, and one set by a dotted key or an inline table is not read. An interpreter named in a `[tool.mypy]` table that Pyrefly cannot take for another key's value still chooses the environment; the note names the file. A `mypy.ini` is read for its interpreter by code-graph's own reader, not by Pyrefly's line rules: Pyrefly takes `python_executable` also when it is indented right under `[mypy]` or the head is followed by text, where code-graph does not, and takes nothing of a file with an indented head left open, where code-graph does. A folder named by a relative path that leaves the repo is not found.
  - **Edge case 8, ty's settings files.** ty reads `ty.toml` at the repo's root, else the `[tool.ty]` table of the `pyproject.toml` there, never both, and no settings file further down when it is run on the repo, as runs of ty 1.5.0 show. Both files reach it. When ty cannot take all of its settings, its answers are kept, as ty goes on in the repo itself, and the layer's note gives its reason and names the file. ty takes nothing of a file it cannot read, such as one with an unknown key; for one folder that is not there it leaves out that setting alone. Example: `extra-paths = ["libs"]` in `ty.toml` makes `import reqs` find `libs/reqs.py`; with `extra-paths = ["libs", "made"]` and `made` neither committed nor ignored by git, the note says "ty could not take all its settings: ty.toml: made does not point to a directory". ty gives one reason only: when it is that the chosen environment cannot be read, the note says so, what to do, and that not all of the settings file may be in use. Limits: `environment.python` does not choose the environment, since a repo's settings would then have ty read a folder elsewhere on the machine; when it names another than the one code-graph chose, the note says so. A `ty.toml` or `pyproject.toml` in a folder above the repo, which ty reads for a repo with no settings of ty's, is not the commit's and is not read. ty is given no `.pyi` file of the commit either, so a `typeshed` or `extra-paths` folder of stub files alone is one that is not there.
  - **Edge case 9, the environment ty is given.** ty reads an environment by its folder, and takes the folder above an interpreter's `bin` for it. So ty is given the folder: a virtual environment's own, and, for the `python` on the PATH, the `sys.prefix` it reports in the same answer that names its packages (edge case 2). Example: `~/.local/bin/python3` is a link into uv's Python; ty is given that Python's own folder, not `~/.local`. macOS's `/usr/bin/python3`, which starts another Python, stands for the one it starts, and the `python` of an active virtual environment for that environment, not for the Python its link leads to. When ty cannot read the folder, the note gives ty's reason and what to do: make the virtual environment again, or make one at the top of the repo, and install the packages there. With an environment to read, ty's definition of a standard library class leads to Python's own source, where `typing.Mapping` is no class; the bases of such a class are read from its declaration in typeshed, so `Shelf()`, with `class Shelf(Mapping[str, str])`, still reaches `Shelf.__init__`. Limit: Pyrefly is given every folder the `python` on the PATH imports from, ty the environment alone, so a package installed for the user (`pip install --user`) is not read by ty.
  - **Edge case 10, what the shell has set.** A tool reads installed packages only from the environment code-graph chose, and none when it chose none, whatever else the shell has set. ty with no environment looks for one by `VIRTUAL_ENV`, `CONDA_PREFIX` and the PATH, so code-graph then gives it an empty one, made in the scratch copy; the standard library is read as before, and the Python version is the one ty's settings or the project name, else ty's default. ty also reads the folders in `PYTHONPATH`, and the user's own `ty/ty.toml` in `XDG_CONFIG_HOME` or `~/.config`, on Windows in `%APPDATA%`, whose `extra-paths` may name any folder: neither reaches it. When the environment chosen is the `python` on the PATH, the folders `PYTHONPATH` names are among those it imports from, so they are read. Example: with `env1` and `env2` at the top of the repo and `env1` active, a call into a package of `env1` is unresolved, as it is with neither active. Pyrefly reads none of these variables when it starts no interpreter, as runs of 1.5.3 show.
  - **Edge case 11, a script with no `.py` ending** ([python_scripts.rs](../rust/tools/src/python_scripts.rs)). Pyrefly and ty read a file as Python by its ending. So a Python file without one, such as `bin/serve` found by its `#!` line, is in the scratch copy under a name that ends in `.py` and that no `import` and no pytest pattern can match: `import serve` does not find `bin/serve` in Python either. The graph and the note name the real file. A script beside a module of its own name, `serve` beside `serve.py`, is not given to the tool: its calls get name-based resolution, and the note says so as information, with nothing for the user to do. A type the script imports and names in an annotation has its use like one in a `.py` file.
  - **Edge case 12, a folder of packages git ignores** ([python_ignored.rs](../rust/tools/src/python_ignored.rs)). A repo's settings may name a folder of installed packages that git ignores, such as `libs` filled by `pip install --target libs`. The commit holds none of it, so its `.py`, `.pyi` and `py.typed` files are read from disk, as a git-ignored Go `vendor` folder is, and written in the scratch copy at the same path. The settings are Pyrefly's `site-package-path` and `search-path`, mypy's `mypy_path`, pyright's `stubPath` and `extraPaths`, and for ty `environment.extra-paths` and `environment.root` at the repo's root. A call into such a folder is external, as its files are no nodes, and a call through a value its types describe resolves. Example: with `libs/` in `.gitignore` and `extra-paths = ["libs"]` in `ty.toml`, `import reqs` finds `libs/reqs`. The layer is out of date when the packages in the folder change, or when a folder that was not there is made. Limits: a folder the commit holds a file of stays as the commit has it; a file git does not ignore is work not committed yet and is not read; a folder or link that leads out of the repo is not followed; and a setting pyright keeps for one part of a project, in `executionEnvironments`, is not read, as Pyrefly does not read it.
  - **Edge case 7.** Pyrefly is given no stub file of the repo (`.pyi`), beside the code or in a folder such as `typings`. What a stub alone declares, such as the types of a compiled extension, is unknown to it: a call through a value of such a type is unresolved. With a stub beside its `.py`, Pyrefly answers a call with the stub's def, which is no node, and the call would lose its edge to the `.py`. Example: with `m.py` and `m.pyi` both declaring `f`, `m.f()` resolves to `m.py`, since the stub is left out.
  - **Example.** A laptop with no Python at all opens a Python repo. The graph is built by name-based resolution, and freshness says "no Python environment found".
- **Type-based resolution for Go reads the packages already on the machine.** Go's module cache is its installed packages. The helper runs the user's `go` with downloads off and with the user's own Go settings.
  - **Example.** A call into a module in the cache is external. A call into a module that is not there is unresolved.
  - **Edge case 1.** A file that needs a C compiler to be read (cgo) is left out of the tool's run. Its functions are nodes, and its calls are unresolved.
  - **Edge case 2.** A module replaced by a folder outside the repo. Its calls are unresolved.
- **Type-based resolution for Java reads the sources and the JDK, and no build file.** Reading a Maven or Gradle file for its class path means running the build tool, which runs the repo's code. A call that needs a library's types is unresolved.
  - **Example.** A test calls `assertEquals(a, cart.total())`. JUnit is not on the class path, so javac reports an error at the call and it is unresolved. A call between the repo's own classes is resolved.
  - **Edge case 1.** A repo with several modules is read as one set of sources.
  - **Edge case 2.** A method reference, `Cart::total`, is a use and no call. A constructor is named as Java names it, `Cart.Cart`.
- **Type-based resolution for Rust reads the Cargo workspaces the repo declares.** A file in no workspace is not loaded, and its calls are unresolved. No build script and no macro program is run.
  - **Edge case 2.** `Self(x)` in a tuple struct's own code. The tool gives no answer for it, so it is unresolved.

### Complementary modules for dynamic languages

In a dynamic language, the program decides at run time what the source does not state, so a type checker cannot see it. A test framework passes a function its arguments by name. The calls that depend on it stay unresolved. A complementary module closes one such gap, on top of the language's tool. It is the one exception to [the tool's answer stands](#type-based-resolution-per-language).

- **A module tells the tool a type it cannot infer, on a documented rule of the language or of a framework.** It never guesses, and like every rule it names no repo ([Name-based and type-based resolution](#name-based-and-type-based-resolution)).
  - **Example.** pytest passes `def test_index(app)` the fixture named `app`, which returns an `App`. The fixture module tells pyright that `app` is an `App`, and pyright resolves `app.route()` to `App.route`.
  - **Edge case.** The tool types a fixture's value as a class outside the repo, or as no single class. The module tells the tool nothing, and the call keeps the tool's own answer.
- **A module supplies what the run time decides, never what the tool could infer.** It closes a gap only where the program or a framework decides, by a documented rule, something no type checker models: such as a framework passing arguments by name. Every type a module uses is the tool's own answer about another expression, so the module never re-implements the tool's inference. A gap the tool could close from the code alone is the tool's, and stays unresolved.
  - **Example.** A fixture `def app(): return App()` gives pyright's own answer, `App`, at `App()`. The fixture module only carries that answer to the parameter `app` pytest fills by name; it never works out a type itself.
  - **Edge case.** `def total(cart): return cart.sum()` has an unannotated parameter. No framework fills `cart`, so no documented rule says its type, and no module types it: `cart.sum()` stays unresolved.
- **Out of scope for every module:**
  - edges into a function nested in another, such as the wrapper a decorator returns ([a decorator's calls](#type-based-resolution-per-language)): below the graph's depth ([Granularity](#granularity)). A bare decorator's second call, of what it returns, a wrapper's call of the decorated def inside it, and a decorator of any shape but a name or a dotted name are not followed; a call of a decorated def gains only the named symbol around a proven wrapper ([a decorator's calls](#type-based-resolution-per-language));
  - the types of unannotated parameters in general, and inferred return types: pyright's to infer, or no one's;
  - dynamic dispatch, a call whose callee only the run time picks: that is may edges ([Edges on proof](#edges-on-proof)), not a module;
  - fixtures from plugins and pytest's built-ins, such as `tmp_path`: their code is outside the repo;
  - code that runs at import, metaclasses and classes built by a call such as `type(...)`: following them means running or simulating the program.
- **Only a dynamic language has modules.** In a statically typed language the compiler's answer is the program's own, and the tool's answer stands with no exception.
- **A module runs no code of the repo and changes no file.** It reads the syntax tree and asks the tool; any text it gives the tool lives in the tool's memory only.
- **The modules, by language:**
  - **Python, on pyright.** The code is four layers, each importing only the ones below it: the tool, which opens pyright and walks the rules; the modules, one folder per framework, listed in a registry the tool asks before any call; the rules, one file per rule, listed in their own registry; and the facts, every question a rule or a module asks about the code. Adding a framework is one folder and one registry line, and the tool names no framework. The contracts of rules and modules, and the rules' order with the modules' place in it, are in [the Python module's README](../src/languages/python/README.md#layout).
    - **Fixture module.** Problem: pytest fills a test's parameters, and a fixture's, with fixtures by name, so no type checker knows a parameter's type and every call on it is unresolved. It finds the fixture pytest gives each such parameter, asks the tool the type of that fixture's value, and tells the tool that type on the parameter. Its rules, the lookup's order among them, are in [the Python module's README](../src/languages/python/README.md#the-fixture-module).
      - **A class object is no instance.** A fixture is typed only when the tool's type of its value is an instance of the class. **Example.** `@pytest.fixture def maker(): return Maker` passes the class itself, so `maker()` constructs a `Maker`: `maker()` and `maker.make()` in a test are unresolved, not `Maker.__call__` and `Maker.make`. `return Maker()` still gives both.
      - **A called fixture parameter.** When every value of the fixture is one undecorated def of the repo that is no def nested in a function, proven from the syntax and the tool's definitions, such as a module-level function returned as it is, a call of the parameter is a must edge to that def's own node. **Example.** `@pytest.fixture def purger(): return purge`, with `purge` at its module's top: `purger("m")` in a test resolves to `purge`. **Edge case.** `@pytest.fixture def url(): return prepare(1)`, where `prepare` returns its nested `inner`, a def nested in the fixture, a lambda, `functools.partial`, different defs on different paths, an async fixture, `yield from`, a def decorated other than by `functools.wraps`, the parameter rebound in the test, a name `parametrize` gives, and a call inside a def nested in the test leave the call unresolved. The rule is in [the Python module's README](../src/languages/python/README.md#a-called-fixture-parameter).
      - **A `pytest_generate_tests` hook.** A hook in the test's module or a `conftest.py` on its lookup path whose `.parametrize(...)` names the parameter, or names its parameters other than by a string literal, may pass another value: the parameter gets neither a type nor a called def. **Example.** `def pytest_generate_tests(metafunc): metafunc.parametrize("url", [str.upper])` in `tests/conftest.py` leaves `url("/get")` unresolved under `tests/`; `metafunc.parametrize("other", [1])` leaves it resolved.

### Finding and installing a tool: cases

The cases of [Where a language's tool comes from](#where-a-languages-tool-comes-from).

- **The user's copy comes first.** A copy on the machine at or above the lowest version code-graph supports is used as it is. code-graph installs no second one.
  - **Example 1.** A Rust developer has rust-analyzer from rustup. code-graph uses it.
  - **Example 2.** A machine has no clangd. code-graph installs its pinned clangd into its tools folder, once, for every project on the machine.
  - **Edge case 1.** The user's copy is older than code-graph supports. code-graph uses its own copy and says why.
  - **Edge case 2.** A setting names the path of a tool. That copy is used and nothing is searched. It is not held to the lowest version: the user named it, and the snapshot records its version. The setting does not apply to the TypeScript compiler or pyright: only code-graph's pinned copy is used.
  - **Edge case 3.** Apple's clangd reports Apple's own version number. code-graph takes it as the LLVM release it is built from.
- **The path setting and code-graph's tools folder are per machine.** Both sit in code-graph's state folder, which each release channel keeps for itself. The setting is a file the user edits.
  - **Every name in the state folder.** `tools/`, `tools.json` and `scratch/`. The package exports them as `STATE_FOLDER_NAMES`, from the constants the code itself uses (`STATE_FOLDER_NAMES` in [lib.rs](../rust/tools/src/lib.rs)), so a host that removes its own state folder knows which names in it are code-graph's.
  - **Example.** A machine has the stable and the dev channel. Each keeps its own tools, so a pin that changes on dev never changes what stable uses.
- **The lowest version code-graph supports** is per tool:

  | Tool | Lowest version |
  |---|---|
  | rust-analyzer | The one in Rust toolchain 1.92.0, or a standalone release built on or after 2025-09-14 |
  | clangd | 16 |
  | `go` | 1.22 |
  | JDK | 11 |
  | Pyrefly | 1.5 |
  | ty | 1.5.0 |
- **Only what a repo needs.** A tool is looked for when a repo in its language is indexed.
  - **Example.** A Python repo on a machine with no Rust. rust-analyzer is never looked for or installed.
- **code-graph installs a tool, never a language.** The `go` command, a JDK, the Rust toolchain and a Python environment are the user's. A repo cannot be built on a machine without them, and they are too large to add unasked.
  - **Example.** A Java repo on a machine with no JDK. Name-based resolution builds the graph and the answer says a JDK is missing.
  - **The note.** One per language, in `code-graph tools` and `code-graph tools install`: why the tool is missing, with its path, the failed command and its error or the version found against the lowest supported; the one fix; and that name-based resolution makes the language's edges. The fix is the language's toolchain for a language's own command, and `code-graph tools install` for a tool code-graph installs, Python's Pyrefly and ty among them: the command offers that tool, and a note names it only when installs are off or code-graph has no release of it for the machine. When a setting names a copy that is missing or does not run, the fix is that setting: point it at a copy that runs, or remove it from the tools.json in code-graph's state folder. A copy that does not run is named by its command, not as a JDK: on macOS, `/usr/bin/java` exists with no JDK installed.
    - `` java: a JDK is missing: no `java` on PATH; install the language's toolchain, as code-graph installs no language; name-based resolution makes its edges ``
    - `` java: the `java` at /usr/bin/java does not run (`java -version` failed: The operation couldn’t be completed. Unable to locate a Java Runtime.); install the language's toolchain, as code-graph installs no language; name-based resolution makes its edges ``
    - `` go: the `go` at /usr/local/bin/go is go version go1.21.0 darwin/arm64, older than Go 1.22, the lowest code-graph supports; install the language's toolchain, as code-graph installs no language; name-based resolution makes its edges ``
    - `` python: the `pyrefly` command is missing: no `pyrefly` on PATH or in /home/me/.local/bin or in /home/me/.cargo/bin or in code-graph's tools folder; installs are off in ~/.local/state/code-graph/tools.json; name-based resolution makes its edges ``
    - `` java: the setting names /opt/jdk/bin/java for `java`, which is not a program that runs; point `paths.java` in ~/.local/state/code-graph/tools.json at a `java` that runs, or remove it; name-based resolution makes its edges ``
- **A call uses the environment as it was when the call began.** code-graph copies the environment once as a call starts ([environment.rs](../rust/tools/src/environment.rs)). Every program the call starts, git and the language tools alike, gets exactly that copy, and every variable the call reads comes from it: the PATH, the home folder, the folder for temporary files, the tools' own settings, a download's proxy. A command of the command line copies it as the command starts, and so does the MCP server over stdio, for all it answers.
  - **Why.** On Node, a write to `process.env` changes the environment of the whole process at once. A build runs on another thread, so without the copy its programs could fail to start, or start with different environments.
  - **Example.** A host starts a build and then removes `PATH`. The build still finds `git` and the tools. The next call does not.
  - **What still reads the process's own environment.** Libraries that read it by themselves, so on Node a write during a build or an install can still reach them: the system's lookup of a server's name in a download (such as `RES_OPTIONS`), SQLite's choice of a folder for temporary files (`SQLITE_TMPDIR`, `TMPDIR`), and Rust's settings for its own errors and threads (`RUST_BACKTRACE`, `RUST_MIN_STACK`). On Bun code-graph holds such a write back until the running builds and installs end.
- **An install is made by a build or by `code-graph tools install`, checked, and never part of a read**: the rule is in [where a language's tool comes from](#where-a-languages-tool-comes-from).
  - **How.** The pinned release comes from the tool's own release page and is checked against a checksum code-graph carries. A failed check installs nothing and leaves nothing behind.
  - **A download that stalls ends by itself.** A download fails when nothing arrives for 60 seconds once a connection is open: a proxy's answer, the TLS handshake, the server's answer or the rest of it. Without a proxy in the environment, it also fails when connecting, the TLS handshake included, takes longer than 30 seconds. Each request of a redirect has these limits. There is no limit on the whole download, so a slow one that still moves goes on. The next missing tool is then tried, with the same limits.
  - **Edge case 1.** A setting on the machine turns installs off, for a machine that may not download programs. Every tool is then the user's own or missing; a build installs nothing, and the note says installs are off and that `code-graph tools install` installs the tool once they are on.
  - **Edge case 2.** The tool has no release for this machine, such as clangd on Linux arm64. The note says so and offers nothing.
  - **Edge case 3.** code-graph's pin moves to a newer release. A copy code-graph already installed is still used; a new one is installed only when none on the machine is usable.
  - **Edge case 4.** The pin of the TypeScript compiler or pyright moves. Only the pinned version is used, so the installed copy counts as missing and the next build installs the new pin.
  - **How, for the TypeScript compiler and pyright.** The pinned package comes from the npm registry and is checked the same way.
  - **Edge case 5.** The repo has no index yet, and the command names no language. It refuses: the index is how code-graph knows the repo's languages.
  - **Edge case 6.** A tool's project publishes no checksum file. code-graph's checksum is the hash of the official download, matched to the release page's own digest.
  - **Edge case 7.** A build's install fails: the machine is offline, the server or a proxy stops answering, or the download fails its checksum. Nothing is installed and the build does not fail: it resolves the language by name, the layer's note says why the install failed and names `code-graph tools install`, and `code-graph index` writes the failure on its error stream.
  - **Edge case 8.** A read rebuilds a stale layer, or `code-graph diff` builds its sides. Neither installs: each uses the copies the find order finds, else name-based resolution.
- **The snapshot records whose copy built it**, with its version, so an answer can say which tool it rests on and a changed copy rebuilds the snapshot.
- **`code-graph tools` lists them.** For each language in the repo: the tool, whose copy, its version, or that it is missing.

| Language | Tool | The user's copy | code-graph installs |
|---|---|---|---|
| TypeScript, JavaScript | The TypeScript compiler | Not looked for | The pinned compiler |
| Python | Pyrefly or ty, as [the rule](#where-a-languages-tool-comes-from) chooses | `pyrefly` or `ty` on PATH, in `~/.local/bin` or in `~/.cargo/bin`; a Python environment is needed | Only when neither is found: the pinned ty 1.5.0 with uv or ruff, else the pinned Pyrefly 1.5.3, each a PyPI wheel checked by its sha256 |
| Go | go/types | The `go` command, needed | Nothing: code-graph builds its small helper from source it carries, with the user's `go` |
| Java | javac | A JDK, needed | Nothing: code-graph carries a small adapter |
| Rust | rust-analyzer | From rustup or on PATH; the Rust toolchain is needed | The pinned rust-analyzer |
| C, C++ | clangd | On PATH; the compile database is needed | The pinned clangd |

- **Go's helper is built once, from source code-graph carries.**
  - **When.** The first time a Go repo is indexed. It is a local compile and downloads nothing, so a setting that turns installs off does not stop it.
  - **With the user's `go`,** the same one that then runs it. A helper built by an older `go` gives wrong answers, so it is rebuilt when the user's `go`, code-graph's source or the machine's kind changes. The old one is removed once the new one is finished, so a build under way in another session is not cut off.
  - **The build takes none of the user's Go settings,** not the environment's and not Go's own settings file, and uses no network. The run takes them as before. The build uses the user's Go build cache.
  - **A failed build** means name-based resolution for Go, with a note that gives the whole error. It is not tried again until the user's `go` or code-graph's source changes, or the user asks for a rebuild.
  - **The snapshot records** the user's `go` and the helper: its source and the `go` that built it, also when the build failed. `code-graph tools` lists the helper with Go.
  - **Edge case 7.** The user sets Go to build for another operating system. The helper is still built for this machine.
  - **Edge case 8.** The helper cannot check a package at all, such as a module of the repo or one of its dependencies that needs a newer Go than the user's. The calls of that module are unresolved, a tool error, the repo's other modules keep their type-based answers, and the layer's note names the module ([Go's README](../src/languages/go/README.md#several-modules)). With no module left, it is an error and name-based resolution is used. The helper tells these cases by Go's own signals, never by the text of a message. An ordinary type error in a file is not this case: its calls are unresolved, and counted.

### The launcher and language modules

Planned (a local issue, not on GitHub yet). Until it is built, every language module is part of the compiled code-graph, and the rest of this page describes that build: where it says code-graph carries a grammar, a parser, a helper or an adapter, the language's module will carry it.

The source is the Human's direction of 2026-12-05: "The CG in a plain code-graph build will be a pure launcher, it downloads language extension/tool (whatever you name it) to handle detected languages by linguist", and "a Python code-graph user only needs Python tools, so he doesn't need to download TS tools".

**The code graph in code-graph's build is a launcher: it holds no language.** A language module ([Languages](#languages)) holds everything that reads one language. It is downloaded, and only for the languages Linguist finds in the repo. A developer who writes only Python downloads only what reads Python.

```mermaid
flowchart LR
    X["An index starts"] --> L["Linguist names each file's language"]
    L --> H{"The language's module on the machine, the one this build names?"}
    H -->|"yes"| R["Read the language"]
    H -->|"no"| F{"Download allowed, and a network?"}
    F -->|"yes"| V{"Checksum matches?"}
    V -->|"yes"| R
    V -->|"no"| U["The language's files stay unread, and the answer says why"]
    F -->|"no"| U
```

- **What the launcher keeps.** Linguist's data, the tree-sitter runtime, the graph's storage and schema, the lookups, areas and concepts, the loader, and the questions every language module answers.
  - **Why Linguist's data stays.** It is how the launcher knows a repo's languages before it holds any of them ([What is not read, and a file's language](#what-is-not-read-and-a-files-language)).
- **What one module holds.** The language's grammar, its rules for nodes and edges, its generated tables, the source of its helper or adapter, and the pin and checksum of its type-based tool.
  - **Example.** Go's module holds the Go grammar, Go's rules and the source of Go's helper. The helper is still built with the user's `go`.
  - **Edge case 1.** The tool itself is not in the module. The TypeScript compiler, pyright, rust-analyzer and clangd are found or installed as [Where a language's tool comes from](#where-a-languages-tool-comes-from) says.
  - **Edge case 2.** SQL has no type-based tool. Its module holds its parser.
- **One download per module of [Languages](#languages)**, and settings:

  | Module | Reads | Also needs |
  |---|---|---|
  | TypeScript | TypeScript, TSX, JavaScript | SQL, for SQL in strings; settings, for the names of settings keys |
  | Python | Python | SQL, for SQL in strings |
  | Go | Go | Nothing |
  | Java | Java | Nothing |
  | Rust | Rust | Nothing |
  | C family | C, C++ | Nothing |
  | bash | bash | SQL, for SQL in strings |
  | Perl | Perl | Nothing |
  | SQL | SQL and its dialects | Nothing |
  | Settings | JSON, TOML, YAML, `.env` | bash, whose grammar reads `.env` |
  | CSS | CSS | Nothing |

  - **A module is downloaded with what it needs.** A repo with only Python downloads Python's module and SQL's, and nothing else.
  - **Edge case.** A repo with Python and one `.env` file downloads Python, SQL, settings and bash. It never downloads TypeScript.
- **A build names its modules by their SHA-256.** code-graph's build carries the hash of each module it was built with. A module is one archive for every operating system, published under its hash, and a build uses only the modules it names.
  - **Example 1.** code-graph is updated and Python's rules changed. The new build names a new Python module; the old one is no longer used.
  - **Example 2.** Between two builds only Python's rules changed. Go's module is the same file, and a machine that holds it downloads nothing for Go.
  - **Checked as the build is.** The downloaded bytes must have the hash the build names. A failed check installs nothing and leaves nothing behind.
- **Modules are published where a build of any age finds them.** The dev channel deletes and recreates its release at each push ([RELEASE.md](https://github.com/trustmybot/tmb/blob/2ac0641a19632365305ac150ed3033a807f06ebe/docs/contributing/RELEASE.md)), so a module published only there would be gone for an older dev build.
  - **Planned workflow change, not made.** The release workflows publish each module under its hash to a place no later release deletes, and skip one already there. Releases are the Human's to change.
- **Stored once per machine**, in the tools folder of code-graph's state folder, which each release channel keeps for itself. Every project on the machine uses the same copy.
- **Downloaded at an index, for the languages in the repo, and never by a lookup.** An index names each file's language first, then downloads the modules it misses. It asks nothing: indexing the repo is the ask.
  - **Example.** `code-graph init` on a Go repo downloads Go's module, then reads the repo.
  - **Edge case 1.** A lookup needs a module the machine no longer has. It answers from the stored graph and downloads nothing; the answer's freshness names the command that downloads it.
  - **Edge case 2.** The machine turns installs off, or has no network. The language's files are kept as files and not read, as a language with no module is, and the answer says which module is missing and why. The other languages are read.
  - **Edge case 3.** A language code-graph has no module for is unread, as today.
  - **`code-graph tools install` downloads them too**, with the tools, and `code-graph tools` lists each language's module, or that it is missing.
- **The download follows the updater's rules** ([Channels and updates](https://github.com/trustmybot/tmb/blob/2ac0641a19632365305ac150ed3033a807f06ebe/docs/reference/README.md#channels-and-updates)): it is silent, it never blocks a session start, and it uses the updater's time limit and lock, so two sessions never download one module twice.
  - **`code-graph update` brings the new build's modules** for the languages whose modules the machine already holds. A language the machine has not read yet waits for the index that finds it.
  - **Edge case.** The update installed the build and a module's download failed. The next index downloads it, or reports the language unread.
- **What changes in the rules above.** "code-graph installs nothing while it builds a graph" becomes: an index downloads the modules of the repo's languages, which are parts of code-graph itself; it still installs no dependency of the project and no tool unasked. "A read of the graph downloads nothing" stands.
- **Tests and the benchmark load each module from source.** A check fails when code-graph's build holds a language's grammar, rules or parser.
- **The gain is the separation, not the size.** All the languages together are about an eighth of code-graph's download today.

Not settled yet:

- Where the modules are published: a release of their own, or assets kept apart from the dev release.
- How a machine that may not download gets a module.
- Loading a module from disk is proven on macOS only.

### Data sources: cases

The cases of [Data sources](#data-sources).

```mermaid
flowchart LR
    F1["saveOrder()"] -->|writes| T["Table: orders"]
    F2["listOrders()"] -->|reads| T
    F3["exportReport()"] -->|writes| B["Object storage"]
    T -.->|"not in the code graph"| X["Columns, keys, links between tables"]
```

- **A data source is one node: its kind and its name.** It has no members and no edges to another data source. The edges are reads and writes, from the code that touches it.
  - **Example 1.** A task changes the table `orders`. The graph answers which functions read or write `orders`, so the worker reads those and not the whole repo.
  - **Example 2.** A function sends a file to a bucket named in a setting. The name is not in the code, so the edge goes to the store alone: object storage.
  - **Edge case 1.** An index is inside the store, so it is no node. A trigger is code that runs in the store, so it is a function node, with an edge to its table. So is each `CREATE FUNCTION` and `CREATE PROCEDURE`: its signature says what it is (`trigger name`, `function name`, `procedure name`), and two overloads of one name are two nodes. In an `.sql` file, a routine whose statement the parser reads in no dialect is still a node: its head (`CREATE`, the kind, the name) says what it defines. It has no table edges, since its body is unknown, and the statement is still counted as not read. A string of code that does not parse gives no node: it may be a label.
  - **Edge case 2.** The store runs a trigger; no code calls it by name. So no call ever resolves to a trigger, even one that shares its name. No call resolves to an SQL function or procedure either: a call from another language does not say which store it reaches, and calls between SQL routines are not read yet.
  - **Edge case 3.** A trigger written in a string inside a method is still a function, and the method is its parent. Its kind follows SQL, where it is declared outside any type.
  - **A node names its own language when it differs from its file's.** A trigger in a TypeScript string is an SQL node in a TypeScript file. Every other node has its file's language.
- **Whatever a statement names as a table is a table node.** The graph does not judge which tables matter.
  - **Example 1.** A view, a virtual table and a system table such as `sqlite_master` are each a table node.
  - **Example 2.** `CREATE TABLE orders` and `CREATE INDEX … ON orders` change `orders`, so each is a write to `orders`. The index itself is no node.
  - **Example 3.** A trigger's body reads and writes tables. Those edges start at the trigger. A function's or a procedure's body does the same, where the parser gives it as statements or a query, or as a string that reads as SQL; a body in another language, such as PL/pgSQL, gives the node and no edge.
  - **Edge case 4.** A foreign key is a link between two tables, so it is no edge in the code graph. Planned: it is a relationship in the database's diagram ([A database's entity-relationship diagram](#a-databases-entity-relationship-diagram)).
- **A table's name is its last part.** `main.orders` and `orders` are one node. The graph does not know which database a statement runs on, so two databases that each hold an `orders` share one node.
- **A name the code does not state gives the kind alone.** This holds for a table as for a bucket.
  - **Example 1.** A statement built around a table name held in a variable has an edge to the store, not to a table.
  - **Example 2.** A placeholder stands where a table's name would be. The statement names no table there.
  - **Edge case 5.** `COPY orders FROM 's3://reports/…'` is a write to the table `orders`. The address is not read as a bucket: code-graph keeps no list of address schemes of its own.
- **A data source belongs to no file.** It is one node for the repo, wherever its name is written. A trigger, a function and a procedure are code, so each lives where it is written: in its file, or in the function that holds its string.
- **The names come from a tool.** A table name in an SQL statement, in a file or in a string in code, comes from an SQL parser chosen as every tool is ([Name-based and type-based resolution](#name-based-and-type-based-resolution)). A call that reaches a store is known from the call's own answer: it is external, to a package.
  - **The parser.** code-graph carries sqlparser-rs, built from its source at a pinned version and loaded only when a repo has SQL.
  - **Edge case 6.** The parser cannot read a statement. The statement gives no edge and is counted in the snapshot's note. code-graph keeps no pattern of its own beside the parser.
- **SQL in a string is found by parsing it.** Any string that starts like a statement is given to the parser, in any letter case. An interpolated value becomes a placeholder. A table counts only when the statement parses cleanly.
  - **Example 1.** `"select * from orders where id = " + id` parses, so it is a read of `orders`.
  - **Example 2.** The label `"Insert row"` starts like a statement and does not parse, so it gives nothing.
  - **Example 3.** `all(db, "select name from orders")` is a read of `orders` when the call is proven to reach a function of the repo that hands that parameter unchanged to a database call ([SQL, "SQL in strings"](../src/languages/sql/README.md#sql-in-strings), rule 6).
  - **Edge case 7.** The string does not say which dialect it is. The parser tries every dialect. The tables count when every dialect that parses the string names the same ones.
  - **Edge case 8.** A label can also be a valid statement. So a string in code counts only when its statement is complete, by the parsed statement's shape and no list of words (trustmybot/tmb#350). Three shapes are incomplete and give nothing from a string: a `DELETE` with no `FROM` and no `WHERE` (`"Delete row"`), a `CREATE TABLE` with no column list, query, `LIKE` or `CLONE` (`"Create table manually"`), and a `COPY` to or from a file name that is not quoted (`"Copy name to clipboard"`). A string of several statements drops only its incomplete ones. An `.sql` file reads all three as before. The cost: a real full-table `DELETE t`, with no `FROM`, in a string gives no edge. The gap: a label shaped like a full statement, such as `"Select one from the list"`, still gives a table.
- **A pipeline's own graph is not rebuilt.** A tool that runs steps as a graph draws it itself. The functions its steps run are ordinary code nodes.
  - **Example.** A scheduled pipeline has five steps. The graph holds the five functions and what each reads and writes, not the order the pipeline runs them in.

- **The list of store packages is generated, never written by hand.** It joins two sources from the OpenTelemetry project at pinned commits: its list of store systems, and its instrumentations, which say which package reaches which system. Planned (trustmybot/tmb#378): the list is generated, and no call gets an edge to a store through it yet.
  - **Example 1.** A call into `pg` is an edge to a relational database. A call into `kafkajs` is an edge to a queue.
  - **Example 2.** A store package the sources do not cover gives no data source node. Its SQL strings still give table nodes.
  - **Edge case 9.** A package serves several stores, such as a cloud provider's SDK. The package alone does not say the kind, so the call gives no data source node.

  - **Edge case 10.** Python code imports a module, and the list names the package it was installed from. The installed package's own metadata, in the Python environment type-based resolution found, says which package holds the module. With no environment, the call gives no data source node.

**Four kinds of call give no edge, since nothing in the code proves the store or the access:**

- A call into a store package that does not say read or write, such as `pool.query(sql)`.
- A package that serves several stores, where the package alone does not say the kind.
- A store in a language's standard library, such as Python's `sqlite3`. The sources list packages only.
- Object storage. The sources name no object store.

### A database's entity-relationship diagram

Partly built (a local issue, not on GitHub yet). Built: each statement's table shape is stored at index time in tables of its own ([`table_shapes`](#table_shapes), [`shape_columns`](#shape_columns), [`shape_foreign_keys`](#shape_foreign_keys)); the planner's named databases are stored in [`databases`](#databases) (`src/engine/graph/knowledge/databases.ts`); `databaseDiagram` (`src/engine/graph/diagrams.ts`) answers one database's diagram, or that of the tables in no named database; `databaseOverview` answers the planner's list; `diagramMermaid` renders a diagram as Mermaid `erDiagram` text; four tools write, remove, list and read them (`src/engine/tools/handlers/graph-databases.ts`, see the tools below); and the dashboard's Code page shows them in its Databases part (see the dashboard page below).

**What the diagram answers, as built.** Each table with its columns in order (name, type, not null, primary key), whether the repo defines it, and its marks; and each link from a foreign key: the table that holds it, its columns, the referenced table and columns. Tables are listed by name and links by the table that holds them, so one layer gives one answer.

- **A table with a creating write is defined** (`CREATE TABLE`, `CREATE VIEW` and the like). Its columns are those of its creating statement with a column list, then each column an `ALTER TABLE` adds. A created table with no column list, such as `CREATE TABLE … AS SELECT` or a view, is defined with no columns.
- **The marks are a closed set:**

  | Mark | When |
  |---|---|
  | `not_defined_in_repo` | No statement of the repo creates the table: the code only reads or writes it, or a foreign key names it. It is listed by name alone, with no columns and no links of its own |
  | `reshaped` | An `ALTER TABLE` drops, renames or retypes something of it, so its columns as stated may not be its columns once the statements have run |
  | `stated_differently` | Two creating statements state it with different columns. Its columns are those of the first by path and line |

  - **Example.** `migrations/001.sql` creates `orders (id, total)` and `src/db.ts` creates it again as `orders (id)`. The diagram gives `orders` the columns `id, total`, marked `stated_differently`.

**Named databases, as built.** The planner names each database and says where its creating statements are written, as it writes an area's patterns ([Areas](#areas)): a name, a one-line purpose, and glob patterns to include and to leave out, by the rules areas use. They are kept across rebuilds, as areas are.

- **A table is in a database when a statement that creates it is written in a file the database's patterns hold.** Only that database's statements shape its entity: its columns, its links and its marks.
  - **Example.** `db/shop/` creates `orders (id, customer_id)` and `db/audit/` creates `orders (id, event)`. The diagram of `shop` has `orders` with `id, customer_id`, and that of `audit` has `orders` with `id, event`. The code graph still has one node `orders`.
- **A foreign key to a table the database does not create** is drawn to that table marked `not_defined_in_repo`, even when another database creates it: the mark means "not defined by this diagram's statements".
- **The tables in no named database are their own diagram**: those created only in files no database holds, and those the code only uses, with no creating statement anywhere. With no database written, that diagram holds every table, as before databases were named.
- **A file belongs to one database at most**, so a statement does too. A write whose patterns would hold a file of the base branch that another database holds is refused, naming both databases and the file. A file added later that two databases hold goes to the first by name.
- **The planner's list** gives each database with its purpose, its patterns and how many tables its statements create, marks one whose patterns hold no creating statement at the layer, and counts the tables in no named database.

**The Mermaid text, as built.** `diagramMermaid` gives a diagram as `erDiagram` text, keeping to the grammar of [Mermaid's erDiagram](https://mermaid.js.org/syntax/entityRelationshipDiagram.html):

| Part | How it is written |
|---|---|
| A table | An entity under its name in double quotes, which may hold any character but a double quote; a double quote becomes `'` and a line break a space. A table with no known columns is an entity with no body |
| A column | `type name keys "comment"`. Keys are `PK` for a primary key column and `FK` for a column of a link from its table, `PK, FK` for both. The comment says `NOT NULL`, and the type or the name as written when either was changed |
| A type or a column's name | Mermaid's type and name start with a letter and hold only letters, digits, `-`, `_`, parentheses and square brackets. Each run of other characters becomes `_`, and what comes before the first letter is dropped. A column with no type is `untyped`; a name with no letter left is `unnamed` |
| A link | One relationship, many to one: `"orders" }o--\|\| "customers" : "customer_id"`, labelled with its columns |
| A mark | A comment line before its entity: `%% "warehouses" is marked not_defined_in_repo`. Mermaid draws no comment, so a reader of the text sees the marks and the drawing does not |

  - **Example.** A column `kind ENUM('a', 'b') NOT NULL` is written `ENUM(_a_b_) kind "NOT NULL; type ENUM('a', 'b')"`, and `price DOUBLE PRECISION` is written `DOUBLE_PRECISION price "type DOUBLE PRECISION"`. `VARCHAR(20)` is written as it is.

**The tools, as built.** Writing takes `code_graph.write`, as the area tools do; reading takes `code_graph.read`, which every role holds.

| Tool | What it does |
|---|---|
| `code_graph_database_set` | Names a database: a name, a one-line purpose, the patterns to include (at least one) and to leave out. An existing one of the same name is replaced. A write whose patterns would hold a file another database holds is refused, naming both databases, the file and the fix: narrow the include patterns or add an exclude pattern |
| `code_graph_database_remove` | Removes a database by name or id; its tables go back to the diagram of the tables in no named database. An unknown name is not found, and the refusal names `code_graph_database_list` |
| `code_graph_database_list` | The planner's list: each database with its purpose, patterns, table count and the mark for patterns that hold no creating statement, and how many tables are in no named database |
| `code_graph_database_diagram` | One database's diagram: its tables and links, and the same as Mermaid `erDiagram` text. With no database given, the tables in no named database, which is every table while none is named. It reads a feature branch's or an open task's layer as the other lookups do. An unknown database is not found, naming the value given and `code_graph_database_list` |

  - **Which code reads or writes a table** stays the code graph's answer: `code_graph_symbol` on the table's name.

**The dashboard page, as built.** The Code page has two parts, the code graph and Databases, linked at its top; the Databases part is at `#/code/databases`, and its address names one database (`?db=<name>`) or the tables in no named database (`?nodb=1`), so a link opens one diagram. It reads the base branch's layer, as the rest of the Code page does, and only reads: naming a database stays the planner's tool call.

| Part | What it shows |
|---|---|
| The list | Each named database with its purpose and table count, marked when its patterns hold no creating statement, and an entry for the tables in no named database with its count. With no database named, the one diagram of every table shows directly, with a line saying the planner can name databases |
| A diagram | Each table an entity with its columns: name, type, `PK`, `FK` (a column of a link from its table) and not null. Each mark is written in words on its entity; a table not defined in this repo is dashed and shows by name alone. Each foreign key is a line from its table to the table it references, labelled with its columns, and listed as text below the drawing |
| The Mermaid text | The same diagram as `erDiagram` text in a code block with a copy button. Mermaid's library is not in code-graph's build; the page draws the diagram itself |
| Empty states | No SQL table in the project; a database with no tables |

- **Drawn in HTML and SVG, with no library added.** Each entity is an HTML box whose columns are a table element, so a screen reader reads it as text; the lines are SVG under the boxes. The layout (`src/dashboard/web/views/code/diagramLayout.ts`) sizes each entity from its text and packs the entities in rows, linked tables together, so no two overlap; a large diagram scrolls and zooms by buttons. The page is `src/dashboard/web/views/code/DatabasesView.tsx`, the drawing `DiagramCanvas.tsx` beside it.
- **The routes.** `GET /api/graph/databases` answers the list; `GET /api/graph/database?name=<name>` answers one database's diagram with its Mermaid text, and with no name, or a blank one, that of the tables in no named database. A name the planner never gave is a 404 whose message names the databases there are. Each takes `repo` in a workspace and answers as the other code graph routes do (`src/dashboard/routes/routes.ts`).

The source is the Human's direction of 2026-12-06: "The storage level in the graph is just an icon to state there is external data api, db, or etc. The ERD is the one for sql itself", and "our code-graph codebase should have at least three graphs, one is the TS (since we have TS codebase); the other two are the graph.db, the trajectory.db to state the table relationship".

**A project has one code graph, and one entity-relationship diagram for each SQL database it defines.** The code graph answers which code touches a table. A diagram answers what a database holds and how its tables relate. Neither holds the other's facts.

```mermaid
flowchart LR
    subgraph CG["Code graph"]
        F1["saveOrder()"] -->|writes| T1["Table: orders"]
        F2["listOrders()"] -->|reads| T1
    end
    subgraph ERD["Diagram of the database shop"]
        O["orders"] -->|"customer_id"| C["customers"]
    end
    T1 -.->|"the same table"| O
```

- **Example.** tmb's own repo gives three: the code graph of its TypeScript, the diagram of `graph.db` and the diagram of `trajectory.db`.

| Fact | In the code graph | In a database's diagram |
|---|---|---|
| A table exists | Yes, one node | Yes, one entity |
| Which code reads or writes the table | Yes, read and write edges | No |
| A table's columns and their types | No | Yes |
| A primary key, a foreign key | No | Yes |
| A link between two tables | No | Yes, from a foreign key |

- **A table stays a node of the code graph.** It keeps its read and write edges from code ([Data sources](#data-sources)). It is the one thing both hold, so an answer about a table can name its diagram, and a diagram's table can name the code that touches it.
  - **Why.** "What reads or writes table X" is hypothesis H8 and needs the table in the code graph. A diagram with no way back to the code would only repeat the schema.
- **A diagram is built from the statements in the repo**, as the code graph is: `CREATE TABLE` gives a table's columns, types and keys, and a foreign key gives a link to the table it names. No database file is opened and no database is asked.
  - **Example.** `CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id))` gives the entity `orders` with two columns, and a link from `orders` to `customers` by `customer_id`.
  - **Edge case 1.** A statement in a string in code counts as one in an `.sql` file does, under the same rules ([Data sources: cases](#data-sources-cases)).
  - **Edge case 2.** A foreign key names a table no statement creates. The link is drawn to a table marked as not defined in the repo.
  - **Edge case 3.** Tables related only by a naming habit, such as a column `customer_id` with no foreign key, get no link. The diagram does not guess.
- **A diagram's facts are stored apart from nodes and edges.** A column is no node and a foreign key is no edge, so no lookup of callers, writers or scope changes.
- **A diagram holds only what the repo states, and says what it lacks.** Many repos use data whose definition is elsewhere: another team's database, a large organisation's warehouse, a service behind an API. code-graph never connects to a database and never asks for access to one, so what the repo does not state is not drawn, and the answer says so. The source is the Human's question of 2026-12-06: "What if this is just an api? or a lot of dbs and tables in a big org and code-graph has no permission to load the DDL?"

  | What the repo holds | Code graph | Diagram |
  |---|---|---|
  | The creating statements | A table node, with reads and writes | The table with its columns, keys and links |
  | Statements that use a table, and none that creates it | A table node, with reads and writes | The table by name alone, marked as not defined in this repo: no columns, no links |
  | A statement whose table name the code does not state | The store alone ([Data sources](#data-sources)) | Nothing |
  | A call to an API or a client package, with no SQL | An external call ([The three states of a call site](#the-three-states-of-a-call-site)) | Nothing |

  - **Example 1.** A service queries `orders` and `customers` of a shared warehouse and holds no `CREATE` for either. The code graph has both tables and the functions that touch them. The diagram lists both by name, marked as not defined in this repo, and draws no link between them.
  - **Example 2.** A service reads its orders from another team's HTTP API. There is no table and no diagram. The call is external, as any call out of the repo is.
  - **Edge case 4.** A repo creates some tables and only uses others. The diagram draws the first in full and the second by name alone, so a reader sees which part is known.

**Not settled. Each is the planner's proposal until the Human answers:**

- **How tables are grouped into databases.** The code rarely proves which database a statement runs on ([Data sources](#data-sources)). Proposal, built in the engine (see named databases above): the planner names each database and says where its creating statements are written, as it writes an area's patterns ([Areas](#areas)). Until it does, one diagram holds every table.
  - **Example.** In code-graph, the creating statements under the graph's database folder are `graph.db`, and those under the record's folder are `trajectory.db`.
  - **Edge case.** Two databases each hold a table `orders`. They share one node of the code graph, and each diagram has its own entity.
- **A schema changed by later statements.** `ALTER TABLE … ADD COLUMN` adds to the table it names. A statement that drops or renames depends on the order the statements run in, which the code does not always prove. Proposal: the diagram applies the additions and marks a table that a drop or a rename also touches.
- **How far a diagram goes.** Proposal: tables, columns with their types, primary keys and foreign keys. Indexes, triggers and views' queries stay out.
- **Where it shows.** Built: `code_graph_database_diagram` answers one database as Mermaid `erDiagram` text (see the tools above), and the dashboard's Code page draws it (see the dashboard page above).
- **A schema kept outside the repo.** A team may hold an exported schema file for a database its repo only uses. Proposal: not read for now; a diagram comes from the repo alone.
- **Stores that are not SQL.** A queue, a bucket or a collection has no diagram: it stays a leaf of the code graph.

### Areas: cases

The cases of [Areas](#areas).

- **An area holds functions, not only files** (trustmybot/tmb#308).
  - **Example 1.** `billing/` holds only billing code. One path pattern places every function in it.
  - **Example 2.** `utils.ts` holds `formatInvoice` and `hashPassword`. The first is in billing and the second in login.
  - **Example 3.** A test file tests both billing and login. Its billing tests are in billing and tests, its login tests in login and tests. The file is in all three.
  - **Example 4.** Billing places the class `Invoice`. Its method `Invoice.total` is in billing with it. Login then places `Invoice.sign` by name, so that one method is in login and the rest of the class stays in billing.
  - **Edge case 1.** Two overloads share one qualified name. A placement names both: the name is the key.
  - **Edge case 2.** A function is renamed. The placement still names the old one, so the next re-check marks the area broken and the planner places the new name. code-graph does not follow a rename.

  | Case | What happens |
  |---|---|
  | A placement names a symbol the base branch does not hold | The write is refused, with the name and how to look the name up |
  | An area is written with placements and no pattern | Allowed; an area with neither is refused |
  | A symbol an area names is gone at a re-check | The area is marked broken, with the name, and its list marks that symbol gone |
  | A file no pattern matches holds a placed function | The file counts as placed |
  | Not placed yet | Still a list of files; each area's answer adds how many symbols it places by name |
  | An area's size moved by more than a quarter | Counted in files, as today; placements are not counted |
  | A search or a scope stays inside an area | It keeps a function when any of the function's areas matches, and a file when any of the file's does |
- **A file can be in several areas, and has one main area**, by the order in the chart.

```mermaid
flowchart TD
    A[A file is in several areas] --> B{In a nested area?}
    B -- yes --> M1[The nested area is its main area]
    B -- no --> C{One pattern the most exact?}
    C -- yes --> M2[That area is its main area]
    C -- no --> D[The name that sorts first is its main area]
    T["tests always comes last"] -.-> C
```

- **Example 1.** A test file inside billing has billing as its main area and is also in tests.
- **Example 2.** A test file that both a billing pattern and a login pattern match is in billing, login and tests. Its main area is the one with the most exact pattern.
- **Why the most exact pattern wins.** In a CODEOWNERS file, the usual standard for "who owns which paths", the last matching pattern wins. Areas have no order between them, so the most exact pattern wins, as in URL routing.

| Case | What happens |
|---|---|
| A pattern matches no file | Refused, with the reason |
| A file is in no area | Listed, with the count, so the planner sees what is not placed yet |
| A rebuild | Areas are kept and re-checked, as concepts are |
| An area matches no file at a re-check | Marked broken |
| An area's size moved by more than a quarter since it was written | Marked for the planner to look at |
| An area is imported while none of its files is there | Broken, with no size yet. The first check that finds files its patterns include gives it its size |
| A search or a scope names an unknown area | Refused, with the list of areas |

Where an area shows:

- **Answers.** Every file's answer names the file's areas, and every function's its own, main one first: a function placed by name shows its placements before its file's areas.
- **Search and scoping** can stay inside one area and the areas nested in it, or leave areas out, such as tests. A filter matches any area a file is in, and for a function any of the function's own areas. The anchors a caller names stay in a scope regardless.
  - **An area to keep chooses a scope's product files, not its tests.** Tests usually sit in an area of their own, so a test file that covers a widened symbol (a `test:<name>` reason) stays whatever its area, with its reasons and order. A test file that is in scope only as a caller, an importer or a table's definer is kept to the asked area, as product files are.
  - **An area to skip leaves out everything in it, tests too.** Skipping `tests` leaves a scope's tests out, with or without an area to keep, those written in product files included.
- **The dashboard's Code page** names each file's and folder's main area in a column of the folder's list.

#### Test code and production code

**Everything the graph holds is test code or production code.** The tests area says which files are test code. A function or a class in a test file is test code too. In a production file, a placement by name decides first, then the mark its own language gives a test.

- **A file is test code when the tests area holds it**: the built-in test rule, plus the area's patterns to include, less its patterns to leave out. A placement never makes a file test code.
  - **Example.** The built-in rule misses `qa/`. The planner adds `qa/**` to tests, and every file in it is test code.
  - **Edge case.** The rule matches `src/fixtures/rates.ts`, which production code runs. The planner leaves it out of tests, and it is production code.
- **For a function, a class or another symbol, the first of these that applies decides** (`test_code_of` in [card.rs](../rust/read/src/card.rs), the one function every answer asks):
  1. **It is placed in tests**, by name or by its path: test code.
  2. **It is in a test file**: test code.
  3. **It is placed by name in another area**: production code, whatever its language's mark says.
  4. **Its language marks it as a test**: test code, with nothing set up ([The language's own mark](#the-languages-own-mark)).
  - **Its placement by name** is its own when it has one, else that of the nearest placed symbol around it.
  - **Example.** `src/money.rs` holds `round` and a module `tests`. The module is under `#[cfg(test)]`, so the module and the functions in it are test code; `round` and the file stay production code.
  - **Edge case 1.** The mark gives a symbol no area, and an area given to a path does not undo it. The planner gives all of `src/` to the area core: `tests.rounds_half_up` is in core, and is test code.
  - **Edge case 2.** The nearest placement decides, and an outer one is not added to it. A helper in the module `tests`, `tests.sample_rates`, is placed in billing by name. The helper is production code, and the other functions of the module stay test code, whether by the mark or by the module's own placement in tests.
  - **Edge case 3.** An area says which part of the project code belongs to, so it does not take a test out of tests. `open_till`, a helper in a test file, is placed in billing by name. It is in billing, and is test code.
- **Everything else is production code.**
- **The stored values** are the file's `lane` and the symbol's mark, `marked_test`. The lane is "test" or "product", on each file. It is written from the tests area at each build, and for every layer when the tests area is written, so a new pattern holds without a rebuild.
- **Answers say it.** A file's answer and a search hit on a file carry the file's `codeType`; a function's answer and a search hit on a function carry the function's own.
- **A symbol's tests** are the test code that calls or imports it, directly or through its production callers at any depth: a test file by its path, and test code inside a production file as `path#QualifiedName`. A test's own callers are not followed.
  - **Example.** `round` is called only by `tests.rounds_half_up` in the same file. Its tests are `src/money.rs#tests.rounds_half_up`.
- **A scope's split** into files and tests goes by the file's code type. A covering test written inside a production file is in neither list, so the scope names it in `productFileTests`, as `tests-for` does (`path#QualifiedName`), with its file, its symbol, its `test:<name>` reasons and its own areas (trustmybot/code-graph#195); the text answer lists them under `Tests in product files:`. An area to keep leaves none of them out, and an area to skip those that are in it. The field is absent when there is none, and `draft` holds files alone.
- **A caller file's tests in a close** (`callerFilesOf`) are named the same way: the test code that reaches the calling code, and each test inside that file that calls the changed symbol itself.
- **A close reads the same area** when it tells a task's test files from its other files: for the changelog reminder and for the report of existing tests a task changed. That read is read-only: it never upgrades the graph and waits at most a second on one another process has locked. With no graph for the repo, a locked graph, or one of another schema version, it uses the built-in rule.

##### The language's own mark

A mark is something the language or its test framework reads to build or run a test. A name, such as a module's `tests`, is never one. The extractor sets it on each symbol ([test_marks.rs](../rust/extract/src/rust/test_marks.rs)), and the build on those of a file only tests load. Rust is the only language read for it.

- **A Rust function with a test attribute is test code**, and so is all it holds. The attribute's path ends in `test`, with or without arguments: `#[test]`, `#[tokio::test]`, `#[async_std::test]`.
  - **Attributes of another name that count**, by the last segment of their path, as each makes a test of the function it is on: `#[rstest]`, `#[test_case(…)]` and `#[test_matrix(…)]`, `#[quickcheck]`, `#[property_test]` and `#[wasm_bindgen_test]`. The built-in `#[bench]` counts, since only `rustc --test` builds it.
  - **What does not count.** `#[divan::bench]`, which is built without the test harness, and `#[fixture]`, which gives tests a value and is no test. A function written in the input of `proptest!` is no node, as a macro's input is tokens to the parser.
- **Everything an item under `#[cfg(P)]` holds is test code, at any depth, when `P` can be true only in a test build**: `test`, an `all(…)` with such a part, or an `any(…)` whose every part is one. A struct's field with such a `cfg` counts too.
  - **Example.** `#[cfg(all(test, unix))] mod checks { … }` marks the module, its helpers, its types and their methods. `#[cfg(test)] impl Cart { … }` marks the methods it holds, not `Cart`.
  - **What marks nothing.** `cfg(any(test, feature = "x"))`, as a build with the feature has the code too; `cfg(not(test))`, and any other `not(…)`; and a `cfg` that a `cfg_attr` writes.
  - **Two functions of one name.** `now` is written under `#[cfg(test)]` and again under `#[cfg(not(test))]`. Each is judged by its own mark. A lookup that has only the file and the name takes them as test code when both are marked.
- **`#![cfg(test)]`** marks what the file, or the module it is written in, holds.
- **A file that only a test build loads is test code**: every symbol in it is marked, helpers included. The rule: every `mod name;` line that loads the file, up to a crate's root, is under a `cfg(P)` as above, or is in a file that is itself loaded by such lines alone.
  - **The file a line loads** is found by Rust's own rules (items/modules.html#module-source-filenames): `name.rs`, `name/mod.rs`, the file a `#[path]` attribute names, and the folders of the inline modules around the line. `#[cfg_attr(test, path = "fake.rs")] mod real;` loads `fake.rs` in a test build alone.
  - **Example.** `src/lib.rs` holds `#[cfg(test)] mod testutil;`, and `src/testutil.rs` holds `mod deep;`. Every symbol of `src/testutil.rs` and of `src/testutil/deep.rs` is test code. <!-- doc-review-ignore: missing_path -->
  - **What marks nothing.** A file that another line loads without such a `cfg`, a line of a test or bench target's own file included; one an `include!` takes in; and one that is a crate's root or has a `fn main`.
  - **Not proven, a limit**: a file that a macro may load as well, or whose package has a Rust file that is not read ([its README](../src/languages/rust/README.md), "What a file is follows from who may declare it"). It stays as its own marks say.
  - **The mark is worked out at each build** from every file's `mod` lines ([rust_modules.rs](../rust/resolve/src/rust_modules.rs), `only_in_tests`), so it follows the declaring file when that alone changes. The file itself keeps the lane the tests area gives it.

### Answers and the Code page

The cases of [Consumers](#consumers).

- **The dashboard has a Code page** with three kinds of page. None draws every function at once.
  - **A folder** shows the repo's folder tree beside the folder's subfolders and files, as a list (files, functions, language, main area) or as a treemap sized by functions.
  - **A file** shows the file's dependency graph: the files that use it on the left, the file in the middle, the files it uses on the right, and the files two hops away when asked, each grouped by folder. A link between two files is weighted by its count of proven edges, per kind (calls, imports, runs, sources, instantiates). Below the graph, a table lists the file's functions, each unnamed callback folded into the named function around it.
  - **A function** shows its callers on the left and what it calls on the right, grouped by file. Its address names the file and the qualified name (`#/code?file=<path>&fn=<name>`), so a link survives a rebuild of the graph. An unnamed function, and an old link by number, open by the symbol's id.
  - **While the graph rebuilds** for a moved base branch, the page says so and names the commit it is updating to. The page reads the graph again when the graph's commit changes, not on every change to the record.
- **The Code page's Databases part** draws each SQL database's entity-relationship diagram ([A database's entity-relationship diagram](#a-databases-entity-relationship-diagram)), in every project.
- **In a multi-repo workspace** the Code page opens on the list of repos, and the page's address names the repo, so a link to one repo's graph can be shared. Its top folder shows the repo's files per language ([What is not read, and a file's language](#what-is-not-read-and-a-files-language)).
- **Each caller and each callee is listed once, with its lines**, in the tools' answers, on the command line and on the dashboard. A row shows at most 10 lines and counts the rest. The cap of 50 counts distinct rows, and the answer says how many were cut.
  - **Example.** A test file full of unnamed callbacks is one caller with many lines, not one row per call.
  - **Edge case.** A call and a construction of the same target are two rows.
- **`find` lists exact matches first, then word matches merged by rank, product code before test code in each step.** The exact matches are the symbols of that name, settings keys and selectors included, then the files, then the folders whose path equals the query or ends with it at a folder boundary, then the files whose path does so without its extension, case ignored and a leading `./` dropped, each group by path, product code before test code among those of one name. The word matches are searched in the symbols, the files and the folders, each ranked by its own bm25 score, and the three lists are merged by reciprocal rank fusion: a hit scores 1 / (60 + its rank in its own list), summed, with 60 the constant of the method's paper (Cormack, Clarke and Büttcher, 2009), and a tie keeps symbols, files, folders order. bm25 scores of different tables are not comparable, so a raw merge would let the table with more rows, the symbols, fill the list. A word is a run of letters and digits of any script, with the marks on them, and camelCase is split. A symbol's words are its split name, kind and file name, its doc, and the words of its signature, so `find "value is Record<string, unknown>"` finds every function of that signature whatever its name; a symbol matched only through its signature ranks after every symbol matched by its name or doc. When every word together, as typed, matches too few hits, any word is matched as well; an area filter applies to the whole list. A query of one word is ranked by its names first ([below](#answers-and-the-code-page)), and bm25 orders what that leaves equal.
  - **Example.** `CODE_GRAPH.md` and `architecture/CODE_GRAPH.md` both list `docs/architecture/CODE_GRAPH.md` first, ahead of every symbol that mentions the name; `architecture/` lists the folder `docs/architecture`.
  - **Edge case.** `GRAPH.md` is no exact match of `docs/architecture/CODE_GRAPH.md`, since it ends mid-word; the file can still come as a word match.
  - **Edge case.** `test_box` is no exact match of `test_box.fixture.ts`, since only what follows the last dot is the extension.
- **A word of a search finds its other endings** ([word_endings.rs](../rust/read/src/word_endings.rs)). A query's word matches every word that starts with it, so a word typed in part still finds the names it starts. It also matches its other English inflections as whole words: the plural and the forms in -s, -ed and -ing, with the spelling changes that go with them (`copy` and `copied`, `map` and `mapping`). This holds for names, paths, docs and summaries alike. The endings are made from the query's word when the search runs, so the search indexes hold the words as written.
  - **Example.** `closing`, `closed` and `close` each find `closeStore`, a doc that says "Closes the file" and a folder `closed/`.
  - **The word as typed comes first.** An ending counts for slightly less than the word as typed however rare it is, so of two symbols alike in all else, the one with the word as typed is listed first.
  - **Limits.** A word made with another suffix is another word: `closing` does not find `closure`, nor `validate` find `validator`. An irregular form is not known: `ran` does not find `run`. A made form can be a word of its own, as `evening` also finds `even`.
- **One word is read as a name being typed, in any script** ([find.rs](../rust/read/src/find.rs), `MatchedBy`). A query with no space finds every symbol, file and folder whose name holds it, letter case ignored, beside what its words match. A file's or folder's name is the last part of its path, or the whole path when the query holds a `/`; a symbol's is its short name, or its qualified name when the query holds a `.`, so `Basket.pa` finds `Basket.pay`. The hits are ranked:
  1. the names that start with it, or that have a word that does;
  2. the names that hold it elsewhere;
  3. the names that hold its words with another ending or in another order;
  4. the docs and summaries that hold its words;
  5. the matches on the path, the container or the kind alone, then those on the signature alone.
  - **In each rank the word as typed comes before its other endings, then the shorter name comes first.** Docs and summaries are ordered by bm25 instead. Every match is ranked before the list is cut, so the best is never left out.
  - **Product code comes before test code in the ranks 1 to 4 together, and again in rank 5**, so a match on the path alone follows every name, a test's too.
  - **Example.** `hand` lists `handle` first among hundreds of names like `handleItem7`, and `handleA` lists `handleArrow`. `üb` finds `über`, `处理` finds `处理订单`, and `Зак` finds `обработатьЗаказ`. `syn` lists `startSyncer`, then `resync`, and `ended` of `src/sync.ts` last.
  - **Limits.** One letter alone is no search, save in a script with no capitals, where a letter can be a word. Accents are ignored in the words (`ub` finds `über`), but not where a name only holds what was typed.
- **A word counts by how rare it is in the graph** ([find.rs](../rust/read/src/find.rs), `COMMON_SHARE`). bm25 weighs each word by its inverse document frequency in the search tables. A word is common when more than 2% of the graph's symbols, files and folders hold it in any of its forms, and more than 50 of them, the most a search lists. Among the matches of any word, those that hold a word that is not common come before those that hold only common ones.
  - **`onlyCommonWords` says that an answer rests on common words alone.** It lists the query's common words when the query names no hit, no hit holds a word of it that is not common, no hit listed holds two of its words, and the query is neither a single word nor a name being typed that matched. Two of the words in one place, or every word, say what was asked for however common each is. The command line says it in a last line. An agent then searches again with a name or a rarer word.
  - **Example.** In a repo where `file` and `path` are common and `dashboard` is not, `file paths dashboard settings` lists what holds `dashboard` first. `every quokka in the file` finds `file` alone and answers `"onlyCommonWords": ["file"]`. `the file at a path` finds a symbol that holds both words, so the field is left out.
  - **Limits.** A fixed list of English function words, such as `the` and `how`, is left out of every query first ([words.rs](../rust/read/src/words.rs)): in code such words are often rare, so their rarity would raise them.
- **The order of a search has three steps, and in each, product code comes before test code** ([find.rs](../rust/read/src/find.rs)). Tests are ranked lower, never left out.
  1. What the query names exactly, whatever its kind: the symbols, then the files, then the folders, then the files named without their extension. Among those of one name, letter case included, product code is first. So a test the query names comes before every word match, and before a code symbol whose name differs by case.
     - **Settings keys and selectors are among the symbols.** Code of exactly the name comes before them. One written in full, a selector with its mark or a key below another with its path, comes next, and then code whose name differs by case. A key or selector written as a bare name follows both.
     - **Example.** `tool.uv` lists that key first, however many functions match the words `tool` and `uv`. `retry`, the name of a function and of a key, lists the function, then the key, then the word matches. `test_testing` lists the file `tests/test_testing.py` before them, after a symbol of that name.
  2. The matches of every word: product code, then test code. For one word, the matches on the path or signature alone follow both.
  3. The matches of any word, taken when fewer than three hits hold every word as typed: product code, then test code. The matches of common words alone follow both.
  - **What is test code** is what the answer shows as the hit's `codeType`: a file's own, and a symbol's by its areas and its language's mark, so a Rust test inside a product file counts as test code.
  - **A folder has no code type.** A folder whose files are all test code goes with test code, and every other one with product code.
  - **Settings keys and selectors that match only by their words** follow the code of their step, test code included, the selectors first. They come before the code of the next step.
  - **Edge case.** Forty tests match a word better than the one function they test. The function is still listed first: each list is read until it has enough product code, not cut at its best rows.
- **A lookup by name takes the exact name first** ([find.rs](../rust/read/src/find.rs), `named_rows`). A name is read in this order, and the first step that finds code answers, with all the code it finds:
  1. The code whose full or stored short name it is, letter case included, as the languages tell names apart. Only a method is stored with a short name of its own.
  2. The code whose full name ends in a dot and the name, letter case included. So a type, a function, a variable or a field whose full name holds the namespace or the type it is written in is found by its short name, and by any longer part of its full name from its end.
  3. The code whose full or stored short name it is with letter case ignored, as `request.form` finds the method `Request.form`.

  Code whose full name only ends in the name with letter case ignored is no answer. Such a name may mean code the graph does not hold, as `ExecutorService` means the JDK's type where a project imports it and has a field `Builder.executorService`, and the graph cannot always tell. So that code comes first among the nearest names instead (below).

  A settings key or a selector is not code: it neither makes the name of a code symbol ambiguous nor hides one of a later step, and it answers only when no step finds code, the exact names first. Written in full, a selector with its mark or a key below another with its path, it also answers when no code has exactly that full or short name; on an exact tie the code answers. Its file given with the name reaches it whatever the code is named. Every one of these lookups takes the file in both forms, as `path#name` or apart as `--path <file>` (`path` in the MCP tools), which is then the file of every symbol the command names. The file narrows each step. A name that a type shares with its own constructors means the type. The rule is one for every language and holds for `symbol`, `impact`, `tests-for`, `path`, the name `unresolved` takes and a scope's anchors; `find` is a search and lists what each word matches too, the exact name first.
  - **Example.** A project has the function `invoiceTotals` and the type `InvoiceTotals`. `code-graph tests-for invoiceTotals` answers for the function; `tests-for INVOICETOTALS` names both as candidates.
  - **Example.** `Status` finds the class `leveldb.Status`, and `Status.ok` its method `leveldb.Status.ok`. `run`, a function of the namespaces `build` and `check` and of nothing else, names `build.run` and `check.run` as candidates. When a function `run` stands outside any namespace, `run` means that one alone, and `build.run` still reaches the other.
  - **Edge case 1.** Two files each define `reopen`: the name stays ambiguous, and the file given with it picks one: `impact src/jobs.ts#reopen`, or `impact reopen --path src/jobs.ts`. Given in both forms with two files, as `symbol src/jobs.ts#reopen --path src/queue.ts`, the lookup is refused, and the message names both files.
  - **Edge case 2.** A file given with the name narrows first: `impact src/types.ts#invoiceTotals` finds `InvoiceTotals` when that file has no `invoiceTotals`, whatever another file defines. A nested `run` in the file asked for is found in the same way.
  - **Edge case 3.** A project has the function `Panel`, the selector `.panel` and the settings key `panel`. `impact panel` answers for `Panel`; `.panel` reaches the selector. A key with nothing above it has no longer name, so its file tells it from the code: `symbol config/ui.json#panel` or `tests-for panel --path config/ui.json`. `symbol panel` says that it left out two selectors or settings keys of that name (`leftOut` in the JSON answer) and how to see them. A key below another is reached by its path, `server.panel`.
  - **Edge case 4.** Code has exactly the full name: a private method `#side` beside the selector `#side`, or a static method `port` of the class `server` beside the key `server.port`. `#side` and `server.port` answer for the methods. The file reaches the others: `symbol 'src/ui.css##side'` and `impact config/ui.json#server.port`. The `#` of a private method ends no file: `symbol 'Drawer.#side'` is the method `#side` of `Drawer`.
  - **Edge case 5.** In Java and C++ a constructor has its class's name. `impact Element` answers for the class `Element`, and `impact Element.Element` for its constructor, or names each overload when there are several. A constructor leads to its class in a namespace or in another class too, in the first step: `Status` is `leveldb.Status` when that class writes a constructor. The other types whose full name ends in exactly that name are then candidates beside it, unless a type has the name in full. Two types, or a type and a function, of one name stay ambiguous, and no constructor of such a type is among the candidates. With a file that holds a constructor and not its class, the name means the constructor. `symbol Element` gives the class's card and says how many constructors it left out and the full name that reaches them (`constructors` in the JSON answer). A scope's anchor takes in the files of those constructors with the class's.
- **A lookup that finds nothing names the nearest names**: up to five, each with its file, from the names the graph holds. Code that has the whole name comes first, in the order above and then code whose full name only ends in it in another letter case, so `symbol ExecutorService` names the field `Builder.executorService` first. Then come names whose last part is equal but for case, then names that share a prefix or differ by a small edit, the shorter first. `symbol`, `impact`, `tests-for`, `path` and a scope's anchor that stays unresolved all name them. Unnamed functions stay out, and the miss is still recorded.
  - **Example.** A lookup of `symbolCards` finds no symbol and names `symbolCard`, with its file.
- **The symbol lookup of a name the project calls but never defines answers with its callers**, as `callsTo`: the name, how many calls name it, the count in each call state ([The three states of a call site](#the-three-states-of-a-call-site)), and the calling symbols grouped by state, each with its file and lines, capped at 50 rows per state with how many were cut. Only calls count, not imports, and only those that reach no symbol of the project. The match is exact and case-sensitive. A member call is stored as the member's name with its receiver beside it, so `crypto.createHash` matches the calls written that way, and `createHash` matches every call of that name. With no card, the nearest names come after the calls when a file was given with the name, or when code has the name but for letter case; beside the calls of any other name they would be noise.
  - **Example.** `code-graph symbol createHash` in a repo that imports it from `node:crypto` lists the two functions that call it, under external.
  - **Edge case 1.** A name that is a project symbol's full or stored short name keeps its cards, with no `callsTo`; with `--path` naming another file, the name is still defined, so no `callsTo` either, and the nearest names start with that symbol.
  - **Edge case 2.** When a symbol has the name only at the end of its full name, in exactly its letters, or as its full or stored short name in another case, both may be meant: the answer gives the symbol's card and, beside it, `callsTo` with the calls of the name that lead to no code. `append`, an option's field and a method of a library's object, gives the field's card and the calls of the method; `search` gives the class `Search` and the calls of `search`. The text prints the cards first, then the calls.
  - **Edge case 3.** Code whose full name only ends in the name, in another case, gets no card: `File` lists the calls of `new File(path)` and then names the field `Store.file` as the nearest.
  - **Edge case 4.** A file given with the name that does not hold it: in a project that calls `net.ParseIP` and defines `parseIP` in `gin.go`, `symbol ParseIP --path context.go` lists the calls of `ParseIP` and then names `parseIP`.
- **The unresolved calls are listed without a name to start from**, by `code_graph_unresolved` and `code-graph unresolved` ([unresolved.rs](../rust/read/src/unresolved.rs)), so a planner can tell a defect of the graph from an expected miss such as a dynamic import, a runtime global or SQL. They are grouped by reason, a call with none under `not-stated` ([The three states of a call site](#the-three-states-of-a-call-site)), each group with its top called names; or by called name, written `receiver.member` when the receiver is stored, each with its reasons. Each group gives its count and its first 5 call sites (caller, file, line) with how many were cut; `sites` (`--sites`) asks for up to 100. The groups come most calls first, then by key, 20 to a page (at most 100) with `offset` for the next, and the answer gives the total groups and calls. A reason, a name or an area of the caller's file narrows the list; an unknown reason or area is refused, naming the ones there are.
  - **A name lists every unresolved reference to it**, by the definition a card and `code-graph diff` count them with ([card.rs](../rust/read/src/card.rs), `UNRESOLVED_REFERENCE`), so on one commit the listing for a symbol's name holds each reference they list for it. That adds the reads of a value, whose site has a `kind` (`references`) and prints `(read, not a call)`; with no name the list is of calls alone. The name is looked up as every lookup by name is, and a symbol's qualified name lists the references to its short name, since the receiver of an unresolved one proves no class.
  - **Example.** `bag.on(shop.onOpen)`, with no type for `shop`, is listed for `onOpen` and for `Shop.onOpen`.
  - **Edge case 1.** `db.exec`, when no symbol has that name, lists only the member written on `db`.
  - **Edge case 2.** A symbol whose name differs by case is taken only when no unresolved reference is written as asked. One whose full name ends in exactly the name asked is always taken.
  - **Example.** `code-graph unresolved --by name --skip-area tests` lists the names production code calls that the graph could not resolve, the most called first, each with its reasons.
- **The duplicates listing groups named symbols that look like copies** (`code-graph duplicates`, the tool `code_graph_duplicates`, `duplicates`; [duplicates.rs](../rust/read/src/duplicates.rs)), so a planner can scope "remove duplicated helpers" without knowing their names. By name, a group is one short name in one kind family (functions and methods together, each other kind alone) defined in two or more files. By signature, a group is functions and methods only, never a type alias or another kind, with one signature once the declaration head and parameter names are set aside, types and the return part kept and whitespace collapsed; a type predicate's parameter counts as a name, and a Go parameter's name comes before its type, read by the file's language when the symbol stores none. A signature with no parameter list, or with no parameter type and no return part, such as `()` or `(a, b)`, forms no group, since it would join unrelated code; one whose parameter list does not close is compared as written. Files and unnamed functions never appear. Name groups come first, then signature groups. In each, a group whose members share an identical body across two or more files ranks first when that body has three lines or more, its declaration's first line included, by duplicated lines (the body's lines times the members that share it), most first; the other groups follow by count, most first. A group says how many members share a body (`sameBody`) and its lines (`bodyLines`), both 0 with none, and lists the members of a ranked body first. A group lists at most 20 members and counts the rest. `kind`, `min`, the area filters, `limit` (20, at most 100) and `offset` narrow and page the groups.
  - **Example.** `isRecord(v: unknown): v is Record<string, unknown>`, `isPlainObject(value: unknown): value is Record<string, unknown>` and `const asTable = (x: unknown): x is Record<string, unknown> =>` form one signature group, `(unknown): _ is Record<string, unknown>`.
  - **Edge case.** A name defined twice in one file, as an overload, forms no name group: it needs two files.
  - **Identical** means one hash (`body_hash` of `symbols`): the whole declaration with comments cut out and white space collapsed. So the keys of an object, constructors and the methods of one interface rank first only when their code is the same. A name written in the declaration is part of its text, so a function copied under another name does not count as identical. Python, TypeScript, JavaScript, Rust, Go, Java, C, C++, Bash and Perl symbols have a hash; SQL routines, stylesheet selectors and settings keys have none, and rank by count.
  - **Example.** A three-line `isRecord` written alike in three files comes before a `constructor` with a different body in each of forty.
- **A class's card lists who calls its members, apart from its own callers.** `callers` holds the references to the class itself, such as `new Shop()`; `memberCallers` holds each symbol outside the class that calls one of its members, once, with the lines of those calls and the members it calls (trustmybot/code-graph#76). A member calling another member of the class is left out. The list is cut as `callers` is, with the count of the rest in `more.memberCallers`, and both are absent when no member is called from outside. What is a member comes from containment in the graph, so the rule is the same for every language. The card's `tests` are those `tests-for` gives for the class, and a scope anchored on the class widens by them, never by `memberCallers`.
  - **Example.** With `const q = new Queries(); q.summary()` in `report`, the card of `Queries` lists `report` in `callers` for the construction, and in `memberCallers` with the member `Queries.summary`.
- **A type's card lists the code that uses it as a type, in `typeUsers`**, apart from `callers`: one row per symbol with a `uses_type` edge to it ([Edges on proof](#edges-on-proof)), test code included, cut as `callers` is with the rest counted in `more.typeUsers`. A value named by a `typeof` in a type has the list too. Both are absent when there is none.
- **A card's tests are those `tests-for` gives**, by name. `testsThrough` adds, for each test that reaches it by a script run in a process of its own, or that reads the file asked about as text, that hop; a caller of a file that runs it has the hop as `through`. With no test, the card has `notFollowed`, as `tests-for` does, so an empty list is not read as untested. Both are absent otherwise.
- **The dead-code listing finds unused and test-only code without a name to start from**: `code_graph_dead`, `code-graph dead` and `deadCode` ([dead_code.rs](../rust/read/src/dead_code.rs)). It reads the card's own edges and its rule for test code, so the listing and the card agree, and gives four lists: `unused`, a production function, method or class with no caller, importer or may edge into it; `test-only`, one that tests alone reach, by a call or a may edge from test code or from production code that itself is such a symbol, and whose name no unresolved use in production code has; `file-local`, an exported one used only in its own file; and `unwritten-table`, a table the repo creates, production code reads and no production code writes, where a `CREATE` defines the table and counts as no write. A call of a symbol from itself is no use of it. A class that code outside it names in a type, or in Java before a dot, is used by that code; what is written inside the class, a class nested in it included, is not outside. In TypeScript, TSX and JavaScript the getter and the setter of one accessor, of a class or of an object literal, are used or unused together, since a read reaches the getter alone and an assignment neither. So are the parts of one Python property: the methods of one class that share a name, one under a decorator whose name ends in `property` and the others under its `.setter`, `.getter` or `.deleter`. A use of one part by another is no use of either. Only functions, methods and classes are judged, and what is a class comes from the language's own declaration, as its extractor marks it (`makesObjects`, stored in the symbols' column `makes_objects`), never from a type's text: a type alias, an interface or a field is never called, so it is never listed, and nothing in test code is. A class's constructor, as its language declares one (a TypeScript `constructor`, a Python `__init__` or `__new__`, a Java or C++ constructor; the column `constructs`), counts as used whenever its class is: a construction such as `new Shop()` or `Store()` links to the class. One of several constructors of a class is judged by its own uses instead where the graph names the constructor of every construction of the class, as Java's type-based resolution does, so an overload nothing runs is listed; one that an unresolved construction, `this(…)` or `super(…)`, or a construction with an edge to the class alone may run is not. A table of the database's own catalog is never `unwritten-table`: SQLite reserves the names that begin with `sqlite_`, and reads its pragmas as table-valued functions named `pragma_` and the pragma. The answer gives each list's total and a page of rows (`limit` 50 by default, at most 200, and `offset`), narrowed by `category`, `kind` and the area fields, which keep a table by its production readers' areas. Its `testOnlyLeftOut`, a line of its own in the CLI's text, counts the symbols `test-only` would list, chain rows included, if unresolved same-name uses were ignored, and that no list has with them, 0 when there are none; `kind` and the area fields narrow it as they do the totals, and it lists no names.
  - **Each row says who uses it, in `reachability`**: `unused`, nothing; `re-export-only`, nothing, but some file re-exports it; `test-only`, test code alone; `test-only-chain`, production code, but only such as tests alone reach, followed at any depth and through a cycle; `production`, some production user not known to be so. A chain needs a test at its start: two functions that only call each other are `production`. A use at the top of a file, or in the value of a variable or a field, is a production use, and a symbol an unresolved use in production code may reach ends the chain there. A symbol in a chain is in the list `test-only`, whichever file its callers are in. A table's class is that of its production readers.
    - **Example.** A test calls `top`, `top` calls `mid` and `mid` calls `leaf`: all three are in `test-only`, `top` as `test-only`, `mid` and `leaf` as `test-only-chain`.
    - **A symbol is `re-export-only` in TypeScript, TSX, JavaScript, Python and Rust** when a `re_exports` edge ends at it, or when it is exported, is not its file's default export and some file has `export * from` its file. It stays in the list `unused`, and the CLI's text marks it `re-export only`: nothing in the repo uses it, but it may be public API. An import that its file only exports again, `import { x } from "./m"; export { x }`, is no use of `x` when nothing else uses it. A constructor goes with its class. One real caller, through a re-export or not, takes the symbol out of the list.
      - **Edge case.** A function that its own file exports apart from its declaration, `function f() {}` and then `export { f }`, is in no list: that `export` reads its name.
    - **What `testOnlyLeftOut` counts.** The listing is judged twice, with the unresolved uses and as if there were none, and the count is the difference. In the chain above, an unresolved `cfg.mid()` in production code leaves `mid` and `leaf` out, so both are counted, and `top` stays listed; with an unresolved use of `leaf` too, the count is still 2. A symbol that a proven production use, or a caller a base class outside the repo may call, keeps out is not counted, whatever unresolved use has its name, nor is one that `file-local` lists or `outsideBaseLeftOut` counts.
  - **Each row has its `lineCount`**, the lines its declaration takes, none for a table, and the answer the `totalLineCount`, the lines the rows the filters keep take, on this page or not. A line two of these rows share is counted once there: the lines of a nested function listed with the function around it, or of a method listed with its class, are in both rows and once in the total.
  - **A table's row is at the production statement that creates it**, or at its first production reader when only test code creates it. A table nothing in the repo creates is left out: another program may own it. When production code writes a table whose name it makes at run time, ``db.run(`INSERT INTO ${table} …`)``, that write may be to any table, so none is listed and `unwrittenTablesHeldBack` counts them, narrowed as `testOnlyLeftOut` is.
  - **A method is judged with the types above its class.** The rules on a declaration with no body and on a use of an interface's method hold in Python, Java, Go and Rust as in TypeScript and JavaScript, whose words the examples use; those on a base outside the repo and on a computed name are of TypeScript and JavaScript alone.
    - **In the other languages, a declaration with no body** is a method of a Java interface or an `abstract` one, a Go interface's method, a Rust trait's function that ends in `;`, and a Python method marked `@abstractmethod`, or of a class that names `Protocol` as a base, whose body is nothing but a docstring, `...`, `pass` or `raise NotImplementedError`. A Java `native` method is judged as one with a body.
    - **The types above a type** are those the graph has an edge to: a Python class's bases, a Java type's `extends` and `implements`, and the trait of a Rust `impl`. No Go type names its interfaces, so there a use of an interface's method reaches the methods of the types that satisfy it only through the may edges of type-based resolution.
    - **A method with a body, of a Rust trait or a Java interface**, is used by a use of its name that nothing resolves, as the methods that override it are. A call through `super` uses the method it names and no override of it.
    - **In Java, a use of a member counts by the parameter types of the methods that may implement it.** For each class below the member's type, the listing takes every method of the member's name that the class declares or inherits from a superclass below that type, together.
      - **A sure match** has the same parameter types as the member (JLS 8.4.2), and no parameter type of either is or contains a type parameter, of the method, of its class or interface, or of a declaration around them. An `abstract`, a `private` or a `static` method is no sure match, nor is one that is not `public` for a `public` member: it does not implement the member.
      - **When there is a sure match, only the sure matches carry the use.** With `void put(String s)` in `interface Sink`, and `put(String)` and `put(int)` in `class Impl implements Sink`, a call `sink.put("x")` keeps `Impl.put(String)` out of the list, and `Impl.put(int)` stays listed.
      - **When there is none, every one that takes as many parameters carries it.** With `interface Slot<T> { void put(T t); }`, `class Base { public void put(String s) {} }` and `class Impl extends Base implements Slot<String> { public void put(Long l) {} }`, a call `slot.put("x")` keeps out both `Base.put(String)`, which runs, and `Impl.put(Long)`, which does not: the listing does not work out what `T` stands for.
      - **Limits.** An unused overload that takes as many parameters as a used generic member is therefore not listed, nor is a superclass's method that a sure match in the class overrides. A type is compared by its simple name, less its type arguments, so `java.util.Date` and `java.sql.Date` are the same. A method whose signature the graph keeps cut, or with a `//` comment in it, may take anything, so it carries every use of the member.
    - **In Rust, a method implements a trait's only in the implementation block of that trait**, `impl Trait for Type`, by its `implements` edge ([Edges on proof](#edges-on-proof)). So a use of `One`'s `hit` counts neither for the `hit` of `impl Two for S` nor for one of `impl S`. Limits: by name, a call `a.hit()` may be of any trait that declares a `hit`, so it keeps out the methods of each trait's block, `unusedLeftOut` counts them, and only an inherent one stays listed; and a method in the block of a trait that nothing proves, as one a glob import names or one of another crate, counts as one of any trait of its type that has a method of the name.
    - **A member of an interface or of an object type is never listed.** `interface Store { load(): string }` and `type Store = { load(): string }` declare `load` with no body, so there is no code to remove.
    - **An abstract method is never listed**, for the same reason, and a use of it is a use of each method that overrides it, by the rule below for an interface's method. Example: with `abstract class Reader { abstract close(): void }` and `class Tape extends Reader { close() {} }`, a call `reader.close()` on a `Reader` keeps `Tape.close` out of `unused`. A method with overload signatures is one node, its implementation, and is judged by its callers.
    - **A method of a class written with no body is never listed** either: one of a `declare class`, or an optional one, `stop?(): void`. A use of it counts for a method that overrides it, as an abstract one's does. An optional method written with a body is judged as any other.
    - **A use of an interface's method is a use of each method that implements it.** The class names the interface in its `implements` clause, or a base class or a parent interface does; a method the class inherits counts as its own. In TypeScript the clause may name a class, whose methods have bodies, and the rule is the same. Example: with `class Disk implements Store`, a call `store.load()` or `store.load?.()` on a `Store` keeps `Disk.load` out of `unused` and `test-only`. An unresolved use of the method's name counts as well, in production code or in a test, since name-based resolution leaves a call on a value an interface types unresolved. The answer's `unusedLeftOut`, a line of its own in the CLI's text when there are any, narrowed as `testOnlyLeftOut` is, counts the symbols `unused` would list if unresolved same-name uses were ignored, and that no list has with them: such methods alone, since an unresolved use takes nothing else out of `unused`. Example: `class Disk implements Store` and `class Plain` each have a `get` nothing else calls, and `cfg.get()` is called on an `any`: `Plain.get` is listed as `unused`, and `Disk.get` is counted. A method the interface does not declare is judged by its own callers.
    - **A method of a class with a base outside the repo is left out of `unused` and `test-only`.** The base class may call it, as Node's `Transform` calls `_transform`, and nothing in the repo shows which methods it calls. The base may be any class up the `extends` chain, and counts as outside the repo when the graph links the clause to no class of the repo: `extends Transform`, `extends stream.Transform`, `extends Error`, or a `const` that holds `mixin(Base)`. The answer's `outsideBaseLeftOut`, a line of its own in the CLI's text when there are any, counts these methods, narrowed as `testOnlyLeftOut` is. A `private` or a static method of such a class is left out and counted too, since JavaScript lets the base class call either. A `#private` method is not: no code outside its class can name it, so it is judged as any other method. A constructor is judged by its class as before.
    - **A member under a computed name is used where what holds it is used**, since no name links a use to it: `class Bag { [Symbol.iterator]() {} }` is iterated by `for (const x of bag)`. In a class it has the uses of its class, as a constructor has, one C++ defines apart from its class's header included. In a class expression, which is a value, it is used where the class is written or, for one a variable of the file holds, where the variable is read. In an object literal it follows the rule of any function there ([Edges on proof](#edges-on-proof)). So it is listed only with a class or a literal nothing uses. `["load"]() {}` is named `load` and judged by that name.
    - **Code that reads a `const` that holds a class calls none of the class's methods**, as with a class declaration (trustmybot/code-graph#80). Example: with `const Anon = class { idle() {} }`, a function in another file that returns `Anon` does not keep `idle` out of `unused`. A function in a table or a map is still used where the table is read. Limits: a class expression has no symbol to link its methods to what declares them, so a method still counts as used where the `const` is read when the class has a base or an `implements`, when the `const` has a type of its own, when the class is only a part of its value, or when an unresolved use has the method's name.
    - **Limits.** A class that fits an interface and does not name it, an object literal typed by one, an interface's property of a function type (`stop: () => void`), a type alias that stands for an interface or combines several, and a type argument (`implements Partial<Store>`) link no method. A member with a plain name that is read only by a computed key, `obj[key]`, on an object or a class is listed; one of a namespace import is not ([may edges](#edges-on-proof)). A call by a string key, `x["load"]()`, on a receiver nothing proves is no unresolved use of `load`. Neither does an interface declared outside the repo, or a base written as a call (`extends mixin(Base)`).
  - **False positives.** The graph links a call only on proof, so an entry point, a handler a framework calls, and a function reached through a call the graph could not prove are listed too. What the listing cannot see:
    - a function passed as a value in a language with no `references` edges yet ([Edges on proof](#edges-on-proof)) shows as unused, and so does a method read on a receiver nothing proves, with that read among the unresolved uses its row counts in TypeScript, TSX, JavaScript, Java, Python and, by name, Go;
    - a method that only a base class outside the repo calls is listed in every language but TypeScript and JavaScript, as `run` of a Python `Thread` is, and in Java an `@Override` method of a named or an anonymous class; so is one that fits a Python protocol its class does not name, one of a Java type whose supertype the rules cannot place, and one of a Rust type declared in another file than its `impl`, or whose trait a glob import or another crate of the workspace gives;
    - in TypeScript, TSX and JavaScript, a function a value position holds is used even when that value goes nowhere, as in `x.f = () => 1` with `x.f` never read ([Edges on proof](#edges-on-proof));
    - a table written by a statement the graph does not read, such as one built outside a string of code, shows as unwritten. Each row counts the unresolved uses that share its short name, calls and members read as a value; the count is shown and filters nothing out but by two rules: the one for `test-only` below, and the one above for a method that implements an interface's or an abstract one, which such a use leaves out of `unused`. Each list sorts surest first: the fewest such uses, then by path and line.
  - **A `test-only` row is left out when production code may use it.** An unresolved call, or a member read as a value, in production code that has the symbol's short name may be a use of it, as a may edge from production code is, so the symbol is in no list. Such a use in test code leaves the row in. For a constructor the name of its class counts too. This holds for every language. `code-graph symbol` still shows the symbol's callers and the unresolved references to its name.
    - **Example.** Tests call `charged` in `src/till.ts`, and production code has `till.charged()` on a receiver nothing proves: `charged` is not listed.
  - **Example.** `insertOutcome` called only from tests is `test-only`, and its table, read by production code, is `unwritten-table`.
- **Three reads size a change and pick its tests without reading files** ([impact.rs](../rust/read/src/impact.rs)): `code-graph impact`, `tests-for` and `path`, and the tools `code_graph_impact`, `code_graph_tests_for` and `code_graph_path` (trustmybot/code-graph#25). A name is resolved as `symbol` resolves it, a file by its path first, and a name several symbols share answers with the candidates, walking nothing.
  - **`impact` walks a symbol's callers at every depth** over must edges of the kinds `calls`, `instantiates` and `references`, a level at a time; a symbol is taken once, at its least depth, so a cycle ends the walk. A constructor's callers are what constructs its class ([Type-based resolution per language](#type-based-resolution-per-language)). A file's impact walks from each of its symbols, and a class's (any type's) from the class and every symbol it contains: its methods, constructor, accessors, fields and nested types (trustmybot/code-graph#76). A settings key's walks from the key and every key below it. Code that runs a script in a process of its own (a `runs` edge) is reached from what the script calls, and from what a script something runs imports; it has `through`, the run as "startSync runs src/sync.ts", and the text output says it runs the script. Production code that uses what was asked about as a type is listed at depth 1 with `typeUse`, as "open uses Row as a type", and the walk does not go on from it: a type use runs nothing, so it brings no test. A symbol the walk starts from is never listed as a caller; a test method that calls another member of its own class still counts as a test. Each caller comes with its depth, the symbol it calls on its way and the line of that call, nearest first, paged by `limit` (50, at most 500) and `offset`, which page the tests too; `depth` caps the walk, none by default. Test code, by the card's rule ([Test code and production code](#test-code-and-production-code)), is never a caller and is not walked through: it is a covering test. The answer ends with the tests that reach the symbol or any caller by a call, an import or a `covers` edge, or use the data asked about, each with the symbol it reaches and its depth, one past that symbol's, and with `testTotal` and `testMore`, how many there are and how many follow the page.
    - **Code that uses data is a caller of that data.** When what is asked about is, or contains, a field (a Java constant among them), a settings key or a table, the production symbols with a must edge `reads_field`, `writes_field`, `reads_config`, `reads_data` or `writes_data` to it are at depth 1, and the walk goes on from them over the kinds above. Such a row has `dataUse`, as "addItem reads and writes Cart.items", and the text output says it reads or writes. Code that calls what was asked about as well is listed by its call, without `dataUse`. Test code with such an edge is a covering test.
      - **A use of data is followed only into what was asked about, never further on.** Two functions that share a field or a table are no proof that one affects the other, so the impact of a writer does not hold the data's other readers; the card of a table's writer lists them as `tableReaders`.
      - **Example.** `restock` writes `Cart.items`, `total` reads it, and `report` calls `total`. `impact Cart.items` lists `restock` and `total` at depth 1 and `report` at depth 2, and so does `impact Cart` when nothing else uses the class. `impact restock` lists neither `total` nor `report`.
      - **Edge case.** A function that takes a `Cart` and reads `cart.items` uses the type both as a type and by its field: its one row has `dataUse` and `typeUse`, and the walk goes on from it, as the read runs.
    - **A test that runs a script** covers what the script imports and calls, one step past the script, and has `through` too. A script that is itself test code is listed as a test, and so is the test code that runs it.
    - **A test that reads a file as text** covers the file, not the symbols in it: it is listed only when the file is what was asked about, its `through` "tests/page.test.ts reads src/page.ts as text".
    - **Example.** `seed.test.ts` runs `scripts/seed.ts`, whose top calls `insertRows`: `insertRows` has the caller `scripts/seed.ts` at depth 1 and the test `seed.test.ts` at depth 2.
  - **With `include_possible`, may edges are walked too**, and the callers reached only through one are listed apart as `possibleCallers`, labelled `possible, 1 of N` when their own call is the may edge and `possible` when they call a possible caller, with their own total and their tests as `possibleTests`, paged and counted alike (`possibleTestTotal`, `possibleTestMore`). The must list, its total and its tests are the same with or without it ([Edges on proof](#edges-on-proof)).
  - **With `unreachable`, the answer also says what a removal leaves without a use** ([unreachable.rs](../rust/read/src/unreachable.rs)): the functions, methods and classes whose every production user is the symbol asked about or another on the list, followed to the end. The word is garbage collection's: an object is unreachable once the last reference that kept it is gone. The symbol may be of any kind, or a file, and goes with all it contains. The option is `--unreachable` on the command, `unreachable` on the tool and in the package; without it the answer is as before.
    - **It judges by the uses the dead-code listing reads**, that listing's rules on methods, accessors, holders and test code included, so a symbol that listing would call used once these are gone is not listed. The one exception is a cycle: symbols that only use each other are listed when their last outside user goes, though the dead-code listing takes a cycle for used. A symbol that only what it contains uses, as a class made by its own method, counts as one. A symbol nothing used before the removal is not listed, and a variable, a type alias or an interface, which that listing does not judge, is never a row and keeps what it uses.
    - **Each row** has the symbol's path and line, its `lineCount`, `lastUser`, the removed symbol that used it last (one of the cycle when nothing outside it uses the row), and `reachability`: `test-only` when test code still uses it, else `unused`. The nearest to the removed symbol come first. A class's members go with it: they are no rows, and their lines, wherever they are written, are in its `lineCount`. It stays when code outside uses a member by a proven call or read. `unreachableTotal` and `unreachableLineCount` are of the whole list; `limit` and `offset` page it with the callers, and `unreachableMore` counts what follows. `depth` does not limit it.
    - **A possible use keeps a symbol off the list, and `unreachableLeftOut` counts it**, with the symbols that only such a symbol uses: a may edge, an unresolved use of its name in production code, an import in a file with no other use of it, a re-export (what the dead-code listing calls `re-export-only`), or a base class outside the repo. An `export` alone is no use, as in the dead-code listing. An import whose file uses the symbol only in what goes is taken to go with those uses. A symbol that only an unresolved use in what goes may have reached had no known user before, so it is neither listed nor counted, though the dead-code listing may move it from `testOnlyLeftOut` to `test-only` after the removal.
    - **`unreachableTests` are the tests that reach nothing else**: each reaches the removed symbol or a row, and no other production code by a call, a value import, a run or a read as text, through the test helpers it uses too. A test file is one test, so a file that tests something else as well is not listed. `unreachableTestsLeftOut` counts those that only a possible use of other production code keeps out: a may edge, an unresolved use of a name, or an import that ends at a file though it names something the graph did not find there. A read of a Python method as a value that is not proven, such as `run = self.step` where the class also assigns `self.step`, leaves no use in the graph, so a symbol or a test with only such a use of other code can be listed. Test code keeps no production symbol, unless what is removed is itself test code.
    - **Example.** `report` alone calls `format`, and `format` calls `pad` and `shared`, which other code calls too: `impact report --unreachable` lists `format`, last used by `report`, and `pad`, last used by `format`. A test of `format` alone is listed, one that calls `shared` too is not.
    - **Edge case.** `begin` calls `even`, and `even` and `odd` call each other: removing `begin` lists both.
  - **`tests-for` is the set to run for a change**: the tests `impact` finds for each named symbol, must edges only, each once at its least depth, with the symbol asked about and the symbol it reaches. The tests that reach a symbol only through a may edge are listed apart, as `possibleTests`, when there are any: the first `limit` of them (50, at most 500), nearest first, with `possibleTestMore` when it leaves some out. The sure tests are all to be run, so they have no limit but the answer's cap (below). A name that matches no single symbol is listed as a miss, with candidates or the nearest names. When a symbol has no test, the answer names the test files that hold an `import()` or a `require()` whose path cannot be known, or start a process with an argument list that cannot, as `notFollowed`: each at its first such line, 20 at most, with the count of the rest. Such a file may test the symbol, and only reading it tells.
  - **`path` lists the call paths from one symbol to another** over must edges of the kinds `calls`, `instantiates` and `references`, never through a run script, shortest first, at most 10, each as its symbols with file and line and the line of each call; a symbol appears once in a path. The cap on a path's calls is 8 by default, at most 20. With no path within the cap, the answer says so and names the cap.
  - **Example.** `code-graph impact leaf` in a repo where `mid` calls `leaf` and `top` calls `mid` lists `mid` at depth 1 and `top` at depth 2, then a test file that calls `top`, at depth 3.
  - **Edge case.** `ping` and `pong` calling each other are each listed once.

### Benchmark detail

The repos, the scoring rules and the judging rules of [the graph's own scores](#the-graphs-own-scores).

| Language | Repos | Ground truth for nodes (files, types, functions) | Ground truth for edges |
|---|---|---|---|
| TypeScript and JavaScript | code-graph, hono | The TypeScript compiler | The TypeScript compiler |
| Python | flask, datasette, requests, rich, httpx | Python's own parser | code-graph's pinned pyright: where it says each call points. A call it cannot answer, such as one into an installed package, is counted and not judged |
| Go | gin | Go's own parser | Go's type checker |
| Java | jsoup | javac | javac |
| Rust | ripgrep | rust-analyzer | rust-analyzer |
| C, C++ | libuv, leveldb | libclang | libclang |

- **A tool's answer is at most 20,000 characters, and loses its least sure rows first** ([answer_cap.rs](../rust/read/src/answer_cap.rs)). The command line's output has no cap.
  - **The order.** The lists whose name starts with `possible` are cut first, wherever they are in the answer, and to nothing before a sure row goes. Then the other lists are cut, the large ones to the same length, so a short list stays whole. A row that alone passes the cap keeps its place, and its own lists are cut the same way, then its longest texts.
  - **It is always valid JSON**, except the answer of `code_graph_stats`, which is text and is cut at a line. `answer_cut` says which lists were cut and by how many rows, a list that several rows hold named once, as `changed.items[].callers.items`, and how to get the rest. A count the answer has for a list, such as `testMore`, or `more.callers` on a card, grows by the rows cut; `tests` and `possibleTests` get theirs when they had none.
  - **A page cut goes on at `nextOffset`**, after the fewest rows it shows of a list, so the next page may repeat rows of another list and misses none. Possible rows cut to nothing are not on a later page: `answer_cut` says that they need a lower `limit`.
  - **Example.** `code_graph_tests_for` finds 130 sure and 130 possible tests, with `limit` 500: the answer has the 130 sure ones and as many possible ones as fit, and `possibleTestMore` counts the others. With 280 of each it has only sure ones, and both counts.
- **The scores are kept in a file in the repo**, one set per resolution, per language and per repo. Precision is a test on every pull request: for TypeScript and JavaScript on code-graph and hono, for Python on a small repo kept in the tests. Planned ([Planned](#planned)): a runner checks every other score and fails when one falls; today they are checked only when the benchmark is run by hand.
- **Every repo is at a fixed commit, code-graph's own included.** New code in code-graph would otherwise move the scores with no change to the graph. A pin moves only in a pull request that runs the benchmark again.
- **Recall is scored against the ground truth**: of the in-repo edges the ground truth gives, the share the graph has. Unresolved calls are not the measure, because some of them reach outside the repo.
- **Recall gets a second ground truth: the calls seen when the repo's own tests run.** Every call seen at runtime is real, so recall against it is trusted, and it catches calls the compiler misses. The compiler stays the ground truth for precision: an edge the tests never run is not wrong, since tests do not run every path. The one exception is H3's Python arm, which judges precision on the lines the tests ran ([Outcome measures](#outcome-measures)). Call-graph research measures recall this way ([References](#references)). Built for Python and shown in the scores, not yet enforced; how the calls are collected and matched is in [the benchmark README](../tests/benchmark/README.md#runtime-edge-recall). The other languages have no collector.
  - **Example.** The tests run `handlers[name](req)` and record a call to `getUser`. The compiler cannot say where `handlers[name]` points, so only the runtime ground truth counts the edge the graph missed.
- **The ground truth counts what the graph counts.** A call through a global variable that holds a function resolves to the variable, so the ground truth counts the variable as its target. Where the page says a thing is no node, such as an overload stub, the ground truth leaves it out too.
- **A ground truth that grows may raise name-based resolution's false negatives.** When the ground truth starts to count edges name-based resolution cannot prove, its false negatives rise with no edge lost. The new score is recorded with the issue, as an accepted fall is.
- **A language with no module is not scored.** It joins the benchmark when its module does (trustmybot/tmb#141).
- **The repos are named only in the benchmark.** No code of the graph names one ([Name-based and type-based resolution](#name-based-and-type-based-resolution)).
- **Every edge is judged, in the same file or across files.**
- **Type-based resolution needs a second judge.** In each language the ground truth is also type-based resolution's source: the compiler for TypeScript, pyright for Python. So the ground truth judges the name-based edges and the recall of type-based resolution. The precision of type-based resolution is judged by a second tool for Python, Jedi. Planned ([Planned](#planned)): a second judge for TypeScript, Go, Java, Rust, C and C++; until then the precision of their type-based resolution is not verified.
  - **Edge case 1.** Jedi names a later binding of the same variable, `convert = staticmethod(convert)` after `def convert`. It agrees with the type-based edge when both are bindings of the same name in the same scope. These are counted on their own.
  - **Edge case 2.** Jedi gives no answer, or an answer that is not where the name is written. The edge is not judged, and is counted as not judged.
  - **Edge case 3.** The judge is test setup only: code-graph never installs it for a user.
- **An edge the compiler places outside the repo is a false positive.** The graph has edges only to the repo's own code, so an edge to a repo symbol for a name the compiler declares only outside the repo fails the test.
- **When an edge is a true positive.** It names a declaration the compiler gives for that name. A false negative lowers recall but fails no test. An edge the compiler cannot answer for is counted and not judged.
- **Must edges and may edges are scored apart.** Every precision score, target and floor of this page counts must edges only. Recall is given twice: by must edges alone, and by must and may edges together.
  - **May edges are judged against the calls seen at runtime, as confirmed or unconfirmed.** On a call line the tests ran, a may edge is confirmed when a call from that line reached its target, and unconfirmed when none did. The share confirmed is printed. It has no target or floor yet.
  - **Example.** `s.area()` has may edges to `Circle.area` and `Square.area`. The tests ran the line with circles only: one confirmed, one unconfirmed, 50%.
  - **Edge case 1.** Unconfirmed is not wrong. The tests passed no `Square`, and another caller may. A must edge the runtime contradicts is wrong; a may edge only claims that some run might take it.
  - **Edge case 2.** A may edge on a line no test ran is neither, and is counted on its own.
  - **Why no floor yet.** Tests exercise few of a class's subclasses, so the share confirmed measures the tests as much as the rule. The rule itself is held by a test: every may edge must be one its rule licenses ([Edges on proof](#edges-on-proof)).
  - **Must edges are judged against the calls seen at runtime too, in two rows, printed and not stored.** As judged: on its call line, a must edge is right when an explicit call from its node reached its target, or a def nested in the same named symbol; contradicted when calls stand there and no explicit one did; unseen when none stands there. The second row judges each contradicted edge again, with may edges and without targets that cannot run. The first row keeps its rule, so older numbers stay comparable. How each is counted is in [the benchmark README](../tests/benchmark/README.md#runtime-edge-recall).
  - **Example.** `pump.start()` has a must edge to `Pump.start` and a may edge to `Rotary.start`. The tests ran `Rotary.start`: contradicted as judged, right by a may edge in the second row. The must edge stays a must edge: it says where the name binds.
  - **Edge case 1.** Before a contradicted edge is set aside, the second row looks for proof it was right, in this order: a may edge of the same call that names what ran, the same node, line and position, so in `self.maker(p.start())` a may edge of `p.start` never clears the must edge of `self.maker`, and an edge with no position is cleared by none; for a class, a call on the line that reached that class's own `__init__` or `__new__`, `Part()` in `def build()` starting `Part.__init__`, and for an edge straight to that `__init__` or `__new__`, a call on the line that started it, counted right by the class's own constructor, never by a subclass's or a base's; for a decorated function, the call followed through its decorator's wrapper to it, as "what uses X" follows it, `fill(1)` under `@logged` reaching `logged`'s `wrapper` with the runtime recording `wrapper` calling `fill`, counted right through its decorator's wrapper. Without that record, or under a decorator from outside the repo such as `@functools.cache`, the edge stays contradicted. How many of those rest only on a callee the runtime cannot tell from a same-named decorated def is printed inside that count: `Tray.save` and `Rack.save`, both under `@traced`, whose wrapper the runtime records calling both, so `self.save()` in `Tray.go` is right through the wrapper, but its own target is not proven to have run.
  - **Edge case 2.** A target that is never what runs is not judged in the second row, each class counted on its own. A variable, `s = attrs` then `s()`. A method of a class with `Protocol` among its bases, `Sink.put`. A method decorated with `abstractmethod`, `Pump.start` with no may edge to what ran. A class, or its `__init__` or `__new__`, the runtime cannot name: a class defined inside a function that writes no `__init__` or `__new__` of its own, `class Bit` in `def mold()`, or a class defined elsewhere with no `__init__` or `__new__` written in its class chain in the repo, `class Coord(NamedTuple)`. A class defined inside a function that writes its own `__init__` or `__new__`, `class Part` in `def build()`, is judged, since the runtime names that `__init__`: with calls seen on the line and `Part.__init__` never started, the edge stays contradicted. `Protocol` and `abstractmethod` count only from the standard library: `typing.Protocol` or `abc.abstractmethod` when the file has a plain `import typing` or `import abc`, never when `from pkg import typing` or a relative import binds the name. They count behind an alias of their module or of their name too, `import typing as t` then `t.Protocol`, read from the import's text, since the graph stores the module and the name and not the alias. Each is read from the graph and the syntax it stores, never from a list of names.
  - **Edge case 3.** Unseen and not-judged edges are left out of both precisions. No floor or target is set.
- **Why name-based resolution has false negatives.** Two reasons:
  - It leaves a call unresolved when proving it needs the type of the thing it is called on ([Edges on proof](#edges-on-proof)).
  - It links a name only where the language's own scoping leaves one declaration, with no type inferred ([Name-based and type-based resolution](#name-based-and-type-based-resolution)). The edges past that rule are the tool's to find, not name-based resolution's bugs.
  - **Example.** C's name-based resolution misses thousands of calls by bare name in libuv: the scope of such a call holds a header's declaration with no body, and which file's definition it runs is the linker's choice. clangd, the language's tool, makes those edges.

### Schema

The code graph lives in its own SQLite file, apart from the record, so a build never holds the record's write lock: `.code-graph/graph.db`, or in a multi-repo workspace one per repo, `.code-graph/graphs/<repo>.db`. Its schema is `src/engine/graph/database/db.ts`.

- **A linked worktree uses its main checkout's file**, `<main checkout>/.code-graph/graph.db`, and gets no `.code-graph/` of its own. One rule gives the file (`graph_file` in [repo.rs](../rust/cli/src/repo.rs)) to the command, `code-graph mcp`, `GraphSession` and the package's `graphDbPath`. Only the file is shared: the worktree has its own [layer](#what-the-file-holds), the commit asked about is its own HEAD or `--ref`, answers name it as the repo, and `diff` reads its index and files.
  - **How the main checkout is found.** In a linked worktree `.git` is a file, and git's folder for it differs from the common one. The main checkout is the one `git worktree list` gives first, when it is an existing folder, is not bare, has the common folder as its own git folder and holds at least one of the files its index lists. An index that lists none, as after `git clone --no-checkout`, says nothing against it. So while every tracked file is missing from an ordinary main checkout, its worktrees use their own file.
  - **What keeps its own file.** A worktree of a bare repo; a worktree whose main checkout is missing, or cannot be told, as with a separate git folder (`git clone --separate-git-dir`), whatever that folder is called; and a submodule, which is a repo of its own. Each uses `.code-graph/graph.db` in its own top folder.
  - **A host's own data folder is not moved.** In the package the rule holds only for the default data folder with no repo named: a `dataDir` given, or one repo of a workspace, is always inside the project folder.
  - **A database a host gives a `GraphSession`** is read in place of this file: by path, or open in `bun:sqlite` or `node:sqlite`, then through the file it names. One that names no file (in memory, temporary, an empty path, any other object) is refused with a `TypeError`, never replaced by the repo's own graph.
  - **An old graph in a worktree**, built by a version that kept one there, is no longer read. No command changes or deletes it; delete the worktree's `.code-graph/` to free the space.

**The graph is rows in SQLite tables, not a graph database.** A node is a row and an edge is a row that names two nodes. "Graph" is what the data means. The storage is relational.

- **Example.** "Who calls `tax`?" is one lookup: the rows of `edges` whose target is `tax`.

Every table and column of the graph file. Where the file lives is in [Schema](#schema).

#### How the graph is stored

**The graph is rows in SQLite tables, not a graph database.** A node is a row and an edge is a row that names two nodes. "Graph" is what the data means. The storage is relational.

```mermaid
flowchart LR
    subgraph M["What it means: a graph"]
        A["Cart.total, a method"] -- calls --> B["tax, a function"]
    end
    subgraph S["How it is stored: tables"]
        R1["symbols: one row for Cart.total, one for tax"]
        R2["edges: one row, from Cart.total to tax, kind calls"]
    end
    M --> S
```

| What the graph has | Where it is stored |
|---|---|
| A node: a directory, a file, a symbol | A row in `dirs`, `files` or `symbols` |
| An edge: holds, calls, imports, reads, writes | A row in `edges`, naming the two nodes and the edge type |
| The commit a graph was built at | A row in `layers` |

- **Example 1.** "Who calls `tax`?" is one lookup: the rows of `edges` whose target is `tax`.
- **Example 2.** "What does a change to `tax` reach?" follows edges several steps. code-graph repeats the one-step lookup. The storage has no path query of its own.
- **The diagram below is an entity-relationship diagram.** It fits because the storage is tables: it shows the tables and how their rows point at each other. It is not a picture of a project's graph. What a node and an edge mean is in [Node labels](#node-labels) and [Edges on proof](#edges-on-proof).

**Why SQLite.**

| Reason | What it means |
|---|---|
| Many programs open it at once | Several sessions, the dashboard and git's hook read and write the same graph. SQLite lets many programs read while one writes. The embedded graph database tested (Kuzu) and DuckDB let one program hold the file, so every other session had no graph |
| Nothing to install or run | SQLite is inside the code-graph program. A graph database is a server to run, or a native engine to install beside code-graph that can be missing or crash, and code-graph runs no background program ([PRINCIPLES.md](https://github.com/trustmybot/tmb/blob/2ac0641a19632365305ac150ed3033a807f06ebe/docs/architecture/PRINCIPLES.md#9-gate-the-outcome-never-babysit)) |
| One file per repo | The graph is a cache built from git. It is thrown away and rebuilt as one file, and it works offline |
| One step per write | A whole snapshot is applied in one transaction, so a reader sees the old graph or the new one |
| Search is built in | Search by name uses SQLite's own text index |
| The same store as the record | One kind of storage to upgrade, check and debug |
| The questions are short | Almost every question is one step or a few: who calls this, what is in this file. A graph database earns its place on long path queries, which code-graph does not ask |

- **Example.** Two sessions work in one repo and a commit lands. Git's hook updates the graph while both sessions keep reading it.
- **Edge case 1.** Two programs write at the same moment. The second waits for the first, then writes. So do two that make the graph file at the same moment: each open waits up to 30 seconds, then fails with `database is locked`.
- **Edge case 2.** A question that needs many steps over a very large repo would be slower than in a graph database. No such question is asked today.

#### What the file holds

**This section lists every table and column of the graph file.** A schema change updates it in the same pull request. [graph-schema.test.ts](https://github.com/trustmybot/tmb/blob/2ac0641a19632365305ac150ed3033a807f06ebe/tests/lint/graph-schema.test.ts) checks it against a fresh graph file in both directions, under `bun run lint:schema`, and names each drift (trustmybot/tmb#440).

| Group | Tables | Rebuilt from |
|---|---|---|
| Layers | `layers` | the next read or build |
| Map | `dirs`, `files`, `symbols`, `edges`, `may_edges` | a commit in git, one copy per layer |
| Table shapes | `table_shapes`, `shape_columns`, `shape_foreign_keys` | a commit in git, one copy per layer |
| Parse cache | `parsed` | file contents, keyed by blob, language and extractor version |
| Concepts, areas and databases | `concepts`, `concept_anchors`, `areas`, `area_placements`, `databases` | nothing: agents write them, or a person from the command line, a rebuild keeps them and re-checks the concepts and areas, and [an export](#exporting-and-importing-what-is-declared) is their only copy outside the file |
| Misses | `misses` | nothing: lookups that found nothing, or that an agent reported wrong |
| Search | `symbols_fts`, `files_fts`, `dirs_fts` | the rows they index |

- **Layers.** One file holds the layers of one host program, such as tmb, and those of the `code-graph` command. Each writes and drops only its own, so building one never replaces another's:

  | Layer | Holds | Written by | Dropped |
  |---|---|---|---|
  | `base` | The base branch's commit | The host | Never |
  | `task:<id>` | An open task's commit laid on top | The host | By the host |
  | `feature:<id>` | The tip of a feature branch that is neither merged nor closed | The host | By the host |
  | Any other name but `checkout:…` and `diff:…` | What the host builds into it | The host | By the host |
  | `checkout:main` | HEAD, or `--ref`, of the main checkout | `code-graph index` | Never |
  | `checkout:<name>` | HEAD, or `--ref`, of the linked worktree git keeps as `<name>` under `<git common dir>/worktrees/` | `code-graph index` | By an `index`, once git no longer lists the worktree |
  | `diff:<commit>` | One side of a `code-graph diff` | `code-graph diff` | By a later diff ([Consumers](#consumers)) |

  - **A host names its layers as it likes**, except that a name starting `checkout:` or `diff:` belongs to the command, whose `index` and `diff` may write or drop it. `task:<id>` and `feature:<id>` are not special: `taskLayer` and `featureLayer` in the package are ready-made helpers for two common kinds.
  - **An answer names the layer it read**, as `freshness.layer` in the JSON and in the first line of the text, for every command, `code-graph mcp` and `GraphSession`. `diff` reads two, and names each side's: `base.layer` and `candidate.layer` in the JSON, both in the first line of the text.
  - **A worktree git names `main`** has the layer `checkout:worktrees/main`. A worktree's name holds no `/`, so no other checkout's layer can have that name.
  - **A worktree whose folder is missing** keeps its layer while git still lists it, as it does until `git worktree prune`, and for as long as the worktree is locked. When git cannot list the worktrees, nothing is dropped.
  - **Which layer a read uses.** A layer the caller names is read as named. With none named, every command, `code-graph mcp` and `GraphSession` choose by one rule (`read_layer` in [repo.rs](../rust/cli/src/repo.rs)) between the checkout's own layer and `base`: the one at the commit asked about (HEAD, or `--ref`); with both there, the one this version's extractor built, then the checkout's own; with neither there, the checkout's own, then `base`, and the answer says the graph is behind. When neither is at that commit but the main checkout's layer is, a linked worktree reads that one, so a new worktree has answers before its first `index`.
  - **`index` builds nothing** when either of the two already holds the commit as it would build it: the same extractor version, strategy and language tools. `--force` builds the checkout's own layer. In a graph with no host's mark, when that layer is not the one built last, `index` still re-checks the declared rows against it ([Concepts](#concepts)).
  - **Parses are shared.** `parsed` is keyed by a file's content, so a file parsed for one layer is not parsed again for another.
  - **A graph an older `code-graph index` built** holds the command's layer as `base`. It answers until the next `index` at another commit writes the checkout's own layer. It stays in the file. With no host's mark, it does not hold the declared rows back: each `index` re-checks them against the layer it builds. Where nothing is declared in the graph, deleting `.code-graph/` and running `index` again starts without it.
  - **A read answers from one state of the file.** Choosing the layer and every lookup of one answer run in one read transaction, for a command and for each call of `code-graph mcp` and `GraphSession`. A layer its host drops meanwhile is still read whole, and the next call names it as missing. The transaction ends with the call, so a graph kept open between calls sees new builds and does not stop SQLite from checkpointing the WAL.
- **A host's mark.** The file's `application_id`, in SQLite's file header, says that a host uses the file ([host_mark.rs](../rust/knowledge/src/host_mark.rs)). It is 0 in a graph only the `code-graph` command uses.
  - **One host per graph file.** The mark says that a host uses the file, not which, so nothing stops a second host from opening it. With two, each replaces the other's `base`, and the declared rows follow the one built last. The host with the newer code-graph upgrades the schema, and the older host can then no longer read the file. A second host gives a data folder of its own (`dataDir`).
  - **Who sets it.** The first open for write by a program that names itself, as a host does with `openGraphDb`'s `program`. The command, and an open that names no program, set nothing. No rebuild, cleanup or schema upgrade removes it.
  - **What the command refuses.** `index`, `tools install`, `diff` and the MCP server's `code_graph_diff` refuse a marked file of an older schema, since the host could not read it once upgraded. They read the mark and the version on a read-only connection first, so no byte of the graph file changes. The refusal names the two ways out: update the host, which upgrades its own file, or run the host's own `code-graph`, if it has one. The command still upgrades an unmarked file.
  - **A re-check when it is first set.** A file that already holds `base` may have statuses that follow a checkout. The mark then has a second value, a re-check due, written in the same transaction. The host's open checks the concepts and areas against `base` at its commit and records it done, also in one transaction, so a host that exits before it builds leaves them right.
  - **Edge case.** Git cannot read `base`'s commit for a concept's design page, or another program is writing the file. No row changes, the re-check stays due and the open succeeds. The host's next open does it, or its next build of `base`, even one that finds the layer current.
- **Its own schema version.** The graph file has its own version and upgrade steps, apart from the record's. A file a newer code-graph made is refused. A snapshot built by another version's extractor is rebuilt by the program whose layer it is: a host's at its next read, a checkout's at the next `code-graph index`.
- **No link across the two files.** A graph row holds a task id, a feature id or a commit as a plain value.
- **Every graph has the `tests` area** from the start, marked `builtin`.

#### Diagram

```mermaid
erDiagram

    concepts ||--o{ concept_anchors : "concept_id (CASCADE)"
    areas |o--o{ areas : "parent_id (SET NULL)"
    areas ||--o{ area_placements : "area_id (CASCADE)"
    layers {
        TEXT layer PK
        TEXT commit_sha "NOT NULL"
        INTEGER extractor "NOT NULL"
        TEXT built_at "NOT NULL"
        INTEGER files "NOT NULL"
        INTEGER symbols "NOT NULL"
        INTEGER edges "NOT NULL"
        INTEGER unresolved "NOT NULL"
        INTEGER unresolved_imports "NOT NULL"
        INTEGER functions "NOT NULL"
        INTEGER not_parsed "NOT NULL"
        TEXT not_read "NOT NULL"
        TEXT strategy "NOT NULL"
        TEXT strategy_note
        TEXT built_with
        TEXT actionable_note
    }
    dirs {
        TEXT layer PK "NOT NULL"
        TEXT path PK "NOT NULL"
        TEXT parent
        INTEGER depth "NOT NULL"
        TEXT summary "NOT NULL"
        TEXT summary_source "NOT NULL"
        INTEGER file_count "NOT NULL"
    }
    files {
        TEXT layer PK "NOT NULL"
        TEXT path PK "NOT NULL"
        TEXT dir "NOT NULL"
        TEXT lang
        TEXT blob "NOT NULL"
        INTEGER size "NOT NULL"
        TEXT lane "NOT NULL"
        TEXT summary "NOT NULL"
        TEXT summary_source "NOT NULL"
        TEXT parse_error
        TEXT language
        TEXT language_type
    }
    symbols {
        INTEGER id PK
        TEXT layer "NOT NULL"
        TEXT path "NOT NULL"
        TEXT kind "NOT NULL"
        TEXT qualified_name "NOT NULL"
        TEXT name "NOT NULL"
        TEXT signature "NOT NULL"
        TEXT doc "NOT NULL"
        INTEGER start_line
        INTEGER end_line
        INTEGER exported "NOT NULL"
        INTEGER parent_id
        INTEGER unnamed "NOT NULL"
        INTEGER named_id
        TEXT lang "NOT NULL"
        INTEGER makes_objects "NOT NULL"
        INTEGER constructs "NOT NULL"
        INTEGER marked_test "NOT NULL"
        TEXT body_hash
        INTEGER default_export "NOT NULL"
    }
    edges {
        TEXT layer "NOT NULL"
        INTEGER src_id "NOT NULL"
        INTEGER dst_id
        TEXT dst_name "NOT NULL"
        TEXT kind "NOT NULL"
        TEXT resolution "NOT NULL"
        INTEGER line
        INTEGER pos
        TEXT hint
        TEXT call_state
        TEXT strategy
        TEXT reason
        INTEGER type_only "NOT NULL"
    }
    may_edges {
        TEXT layer "NOT NULL"
        INTEGER src_id "NOT NULL"
        INTEGER dst_id "NOT NULL"
        TEXT kind "NOT NULL"
        INTEGER line
        INTEGER pos
        INTEGER candidates "NOT NULL"
        TEXT rule "NOT NULL"
    }
    table_shapes {
        INTEGER id PK
        TEXT layer "NOT NULL"
        TEXT path "NOT NULL"
        INTEGER line "NOT NULL"
        TEXT op "NOT NULL"
        TEXT table_name "NOT NULL"
        INTEGER reshapes "NOT NULL"
    }
    shape_columns {
        INTEGER shape_id PK "NOT NULL"
        TEXT layer "NOT NULL"
        INTEGER ordinal PK "NOT NULL"
        TEXT name "NOT NULL"
        TEXT type "NOT NULL"
        INTEGER not_null "NOT NULL"
        INTEGER primary_key "NOT NULL"
    }
    shape_foreign_keys {
        INTEGER shape_id PK "NOT NULL"
        TEXT layer "NOT NULL"
        INTEGER ordinal PK "NOT NULL"
        TEXT columns "NOT NULL"
        TEXT referred_table "NOT NULL"
        TEXT referred "NOT NULL"
    }
    parsed {
        TEXT blob PK "NOT NULL"
        TEXT lang PK "NOT NULL"
        INTEGER extractor PK "NOT NULL"
        TEXT extraction
        TEXT error
    }
    concepts {
        TEXT id PK
        TEXT name "NOT NULL; UNIQUE"
        TEXT kind "NOT NULL"
        TEXT body "NOT NULL"
        TEXT design_page
        TEXT status "NOT NULL"
        TEXT status_reason
        TEXT checked_at
        TEXT checked_sha
        TEXT created_by "NOT NULL"
        TEXT updated_by "NOT NULL"
        TEXT created_at "NOT NULL"
        TEXT updated_at "NOT NULL"
    }
    concept_anchors {
        TEXT concept_id PK,FK "NOT NULL; → concepts.id"
        INTEGER ordinal PK "NOT NULL"
        TEXT path "NOT NULL"
        TEXT qualified_name "NOT NULL"
        INTEGER present "NOT NULL"
    }
    areas {
        TEXT id PK
        TEXT name "NOT NULL; UNIQUE"
        TEXT purpose "NOT NULL"
        TEXT parent_id FK "→ areas.id"
        TEXT include "NOT NULL"
        TEXT exclude "NOT NULL"
        INTEGER builtin "NOT NULL"
        TEXT status "NOT NULL"
        TEXT status_reason
        INTEGER file_count "NOT NULL"
        INTEGER written_count "NOT NULL"
        TEXT checked_sha
        TEXT created_by "NOT NULL"
        TEXT updated_by "NOT NULL"
        TEXT created_at "NOT NULL"
        TEXT updated_at "NOT NULL"
    }
    area_placements {
        TEXT area_id PK,FK "NOT NULL; → areas.id"
        INTEGER ordinal PK "NOT NULL"
        TEXT path "NOT NULL"
        TEXT qualified_name "NOT NULL"
        INTEGER present "NOT NULL"
    }
    databases {
        TEXT id PK
        TEXT name "NOT NULL; UNIQUE"
        TEXT purpose "NOT NULL"
        TEXT include "NOT NULL"
        TEXT exclude "NOT NULL"
        TEXT created_by "NOT NULL"
        TEXT updated_by "NOT NULL"
        TEXT created_at "NOT NULL"
        TEXT updated_at "NOT NULL"
    }
    misses {
        INTEGER id PK
        TEXT at "NOT NULL"
        TEXT lookup "NOT NULL"
        TEXT query "NOT NULL"
        TEXT detail "NOT NULL"
        TEXT actor "NOT NULL"
    }
```

#### Tables

##### `layers`

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `layer` | TEXT | nullable |  | PK |
| `commit_sha` | TEXT | NOT NULL |  |  |
| `extractor` | INTEGER | NOT NULL |  |  |
| `built_at` | TEXT | NOT NULL |  |  |
| `files` | INTEGER | NOT NULL |  |  |
| `symbols` | INTEGER | NOT NULL |  |  |
| `edges` | INTEGER | NOT NULL |  |  |
| `unresolved` | INTEGER | NOT NULL |  |  |
| `unresolved_imports` | INTEGER | NOT NULL | `0` |  |
| `functions` | INTEGER | NOT NULL | `0` |  |
| `not_parsed` | INTEGER | NOT NULL | `0` |  |
| `not_read` | TEXT | NOT NULL | `'{}'` |  |
| `strategy` | TEXT | NOT NULL | `'name-based'` |  |
| `strategy_note` | TEXT | nullable |  |  |
| `built_with` | TEXT | nullable |  |  |
| `actionable_note` | TEXT | nullable |  |  |

##### `dirs`

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `layer` | TEXT | NOT NULL |  |  |
| `path` | TEXT | NOT NULL |  |  |
| `parent` | TEXT | nullable |  |  |
| `depth` | INTEGER | NOT NULL |  |  |
| `summary` | TEXT | NOT NULL | `''` |  |
| `summary_source` | TEXT | NOT NULL | `'none'` |  |
| `file_count` | INTEGER | NOT NULL | `0` |  |

Table constraints:

- PRIMARY KEY `(layer, path)`

##### `files`

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `layer` | TEXT | NOT NULL |  |  |
| `path` | TEXT | NOT NULL |  |  |
| `dir` | TEXT | NOT NULL |  |  |
| `lang` | TEXT | nullable |  |  |
| `blob` | TEXT | NOT NULL |  |  |
| `size` | INTEGER | NOT NULL |  |  |
| `lane` | TEXT | NOT NULL |  |  |
| `summary` | TEXT | NOT NULL | `''` |  |
| `summary_source` | TEXT | NOT NULL | `'none'` |  |
| `parse_error` | TEXT | nullable |  |  |
| `language` | TEXT | nullable |  |  |
| `language_type` | TEXT | nullable |  |  |

Table constraints:

- PRIMARY KEY `(layer, path)`

##### `symbols`

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `id` | INTEGER | nullable |  | PK |
| `layer` | TEXT | NOT NULL |  |  |
| `path` | TEXT | NOT NULL |  |  |
| `kind` | TEXT | NOT NULL |  |  |
| `qualified_name` | TEXT | NOT NULL |  |  |
| `name` | TEXT | NOT NULL |  |  |
| `signature` | TEXT | NOT NULL | `''` |  |
| `doc` | TEXT | NOT NULL | `''` |  |
| `start_line` | INTEGER | nullable |  |  |
| `end_line` | INTEGER | nullable |  |  |
| `exported` | INTEGER | NOT NULL | `0` |  |
| `parent_id` | INTEGER | nullable |  |  |
| `unnamed` | INTEGER | NOT NULL | `0` |  |
| `named_id` | INTEGER | nullable |  |  |
| `lang` | TEXT | NOT NULL | `''` | The node's own language when it differs from its file's |
| `makes_objects` | INTEGER | NOT NULL | `0` | 1 on a type whose objects are made from it, a class |
| `constructs` | INTEGER | NOT NULL | `0` | 1 on a constructor |
| `marked_test` | INTEGER | NOT NULL | `0` | 1 on a symbol its own language marks as test code |
| `body_hash` | TEXT | nullable |  | The hash of its code without comments and spacing, which identical copies share; null on a file, a setting, a selector, an SQL routine, a table and a method of a TypeScript class written with no body, unless it is `abstract` |
| `default_export` | INTEGER | NOT NULL | `0` | 1 on a declaration written as its file's default export, `export default function f` |

##### `edges`

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `layer` | TEXT | NOT NULL |  |  |
| `src_id` | INTEGER | NOT NULL |  |  |
| `dst_id` | INTEGER | nullable |  |  |
| `dst_name` | TEXT | NOT NULL |  |  |
| `kind` | TEXT | NOT NULL |  |  |
| `resolution` | TEXT | NOT NULL |  | CHECK `resolution IN ('exact', 'name', 'unresolved')` |
| `line` | INTEGER | nullable |  |  |
| `pos` | INTEGER | nullable |  |  |
| `hint` | TEXT | nullable |  |  |
| `call_state` | TEXT | nullable |  | CHECK `call_state IN ('resolved', 'external', 'unresolved')` |
| `strategy` | TEXT | nullable |  | CHECK `strategy IN ('name-based', 'type-based')` |
| `reason` | TEXT | nullable |  | CHECK `reason IN ('indirect', 'untyped-receiver', 'no-declaration', 'tool-error', 'ambiguous', 'outside-type-only', 'outside-produced')` |
| `type_only` | INTEGER | NOT NULL | `0` | 1 on an import, or a re-export, that takes a type alone and loads no code |

`reason` says why an unresolved call has no target ([The three states of a call site](#the-three-states-of-a-call-site)): set only on a row whose `call_state` is unresolved, null when its language states none. Built for TypeScript, TSX, JavaScript and Python in type-based resolution; Planned for the other languages, whose unresolved calls are all null until then.

##### `may_edges`

One row per may edge ([Edges on proof](#edges-on-proof)), from the call at `line` and `pos` in `src_id` to `dst_id`. A table of its own, so no lookup, count or score of must edges counts a may edge.

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `layer` | TEXT | NOT NULL |  |  |
| `src_id` | INTEGER | NOT NULL |  |  |
| `dst_id` | INTEGER | NOT NULL |  |  |
| `kind` | TEXT | NOT NULL |  |  |
| `line` | INTEGER | nullable |  |  |
| `pos` | INTEGER | nullable |  |  |
| `candidates` | INTEGER | NOT NULL |  | CHECK `candidates >= 1`; the number of may edges of the call site |
| `rule` | TEXT | NOT NULL |  | The rule that made the edge, such as `override`, `parameter`, `macro-input`, `whole-module`, `several-bindings`, `selector-name` or `selector-key` |

##### `table_shapes`

One row per statement that states a table's shape ([A database's entity-relationship diagram](#a-databases-entity-relationship-diagram)), at its file and line: a `CREATE TABLE` with a column list, or an `ALTER TABLE` that adds or reshapes. Apart from `symbols` and `edges`, so a column is no node and a foreign key no edge, and no lookup of the code graph counts one. A layer is rebuilt whole, so a file read again replaces its rows with the layer.

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `id` | INTEGER | nullable |  | PK |
| `layer` | TEXT | NOT NULL |  |  |
| `path` | TEXT | NOT NULL |  | The file the statement is written in |
| `line` | INTEGER | NOT NULL |  | The line the statement starts on |
| `op` | TEXT | NOT NULL |  | `create` for a creating statement, `alter` for an `ALTER TABLE` |
| `table_name` | TEXT | NOT NULL |  | The table, by the last part of its name, in lower case |
| `reshapes` | INTEGER | NOT NULL | `0` | 1 on an `ALTER TABLE` that drops, renames or retypes |

##### `shape_columns`

The columns a statement of `table_shapes` states, in order: a creating statement's columns, or those an `ALTER TABLE` adds.

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `shape_id` | INTEGER | NOT NULL |  | The row of `table_shapes` |
| `layer` | TEXT | NOT NULL |  |  |
| `ordinal` | INTEGER | NOT NULL |  | The column's place, from 0 |
| `name` | TEXT | NOT NULL |  |  |
| `type` | TEXT | NOT NULL |  | As written; `''` when none is |
| `not_null` | INTEGER | NOT NULL |  | 1 when the column says `NOT NULL` |
| `primary_key` | INTEGER | NOT NULL |  | 1 when the column is part of the primary key |

Table constraints:

- PRIMARY KEY `(shape_id, ordinal)`

##### `shape_foreign_keys`

The foreign keys a statement of `table_shapes` states, each a link of the diagram.

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `shape_id` | INTEGER | NOT NULL |  | The row of `table_shapes` |
| `layer` | TEXT | NOT NULL |  |  |
| `ordinal` | INTEGER | NOT NULL |  | The foreign key's place, from 0 |
| `columns` | TEXT | NOT NULL |  | Its own columns, a JSON array of names |
| `referred_table` | TEXT | NOT NULL |  | The table it references, by the last part of its name |
| `referred` | TEXT | NOT NULL |  | The columns it references there, a JSON array; `[]` when none are written |

Table constraints:

- PRIMARY KEY `(shape_id, ordinal)`

##### `parsed`

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `blob` | TEXT | NOT NULL |  |  |
| `lang` | TEXT | NOT NULL |  |  |
| `extractor` | INTEGER | NOT NULL |  |  |
| `extraction` | TEXT | nullable |  |  |
| `error` | TEXT | nullable |  |  |

Table constraints:

- PRIMARY KEY `(blob, lang, extractor)`

##### `concepts`

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `id` | TEXT | nullable |  | PK |
| `name` | TEXT | NOT NULL |  | UNIQUE |
| `kind` | TEXT | NOT NULL |  | CHECK `kind IN ('flow', 'rule')` |
| `body` | TEXT | NOT NULL |  |  |
| `design_page` | TEXT | nullable |  |  |
| `status` | TEXT | NOT NULL |  | CHECK `status IN ('verified', 'broken')` |
| `status_reason` | TEXT | nullable |  |  |
| `checked_at` | TEXT | nullable |  |  |
| `checked_sha` | TEXT | nullable |  |  |
| `created_by` | TEXT | NOT NULL |  |  |
| `updated_by` | TEXT | NOT NULL |  |  |
| `created_at` | TEXT | NOT NULL |  |  |
| `updated_at` | TEXT | NOT NULL |  |  |

##### `concept_anchors`

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `concept_id` | TEXT | NOT NULL |  | FK → `concepts.id` ON DELETE CASCADE |
| `ordinal` | INTEGER | NOT NULL |  |  |
| `path` | TEXT | NOT NULL |  |  |
| `qualified_name` | TEXT | NOT NULL | `''` |  |
| `present` | INTEGER | NOT NULL | `1` |  |

Table constraints:

- PRIMARY KEY `(concept_id, ordinal)`

##### `areas`

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `id` | TEXT | nullable |  | PK |
| `name` | TEXT | NOT NULL |  | UNIQUE |
| `purpose` | TEXT | NOT NULL |  |  |
| `parent_id` | TEXT | nullable |  | FK → `areas.id` ON DELETE SET NULL |
| `include` | TEXT | NOT NULL |  |  |
| `exclude` | TEXT | NOT NULL |  |  |
| `builtin` | INTEGER | NOT NULL | `0` |  |
| `status` | TEXT | NOT NULL |  | CHECK `status IN ('ok', 'broken', 'review')` |
| `status_reason` | TEXT | nullable |  |  |
| `file_count` | INTEGER | NOT NULL | `0` |  |
| `written_count` | INTEGER | NOT NULL | `0` |  |
| `checked_sha` | TEXT | nullable |  |  |
| `created_by` | TEXT | NOT NULL |  |  |
| `updated_by` | TEXT | NOT NULL |  |  |
| `created_at` | TEXT | NOT NULL |  |  |
| `updated_at` | TEXT | NOT NULL |  |  |

##### `area_placements`

One row per function or class an area places by name ([Areas](#areas)): its path and its exact qualified name, not a row id, so a placement holds across a rebuild. `present` says whether the last re-check found the symbol in the base branch.

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `area_id` | TEXT | NOT NULL |  | FK → `areas.id` ON DELETE CASCADE |
| `ordinal` | INTEGER | NOT NULL |  |  |
| `path` | TEXT | NOT NULL |  |  |
| `qualified_name` | TEXT | NOT NULL |  |  |
| `present` | INTEGER | NOT NULL | `1` |  |

Table constraints:

- PRIMARY KEY `(area_id, ordinal)`

##### `databases`

One row per SQL database the planner names ([A database's entity-relationship diagram](#a-databases-entity-relationship-diagram)): where the statements that create its tables are written, by glob patterns as an area's ([Areas](#areas)). Not derived from git, so a rebuild keeps it. Its tables are read from `table_shapes` and the creating writes at the layer asked for, not stored.

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `id` | TEXT | nullable |  | PK |
| `name` | TEXT | NOT NULL |  | UNIQUE |
| `purpose` | TEXT | NOT NULL |  | One line |
| `include` | TEXT | NOT NULL |  | The patterns of the files its creating statements are written in, a JSON array |
| `exclude` | TEXT | NOT NULL |  | The patterns it leaves out, a JSON array |
| `created_by` | TEXT | NOT NULL |  |  |
| `updated_by` | TEXT | NOT NULL |  |  |
| `created_at` | TEXT | NOT NULL |  |  |
| `updated_at` | TEXT | NOT NULL |  |  |

##### `misses`

| Column | Type | Null | Default | Constraints |
|---|---|---|---|---|
| `id` | INTEGER | nullable |  | PK |
| `at` | TEXT | NOT NULL |  |  |
| `lookup` | TEXT | NOT NULL |  |  |
| `query` | TEXT | NOT NULL |  |  |
| `detail` | TEXT | NOT NULL | `''` |  |
| `actor` | TEXT | NOT NULL |  |  |

#### Foreign keys

| Column | References | On delete |
|---|---|---|
| `concept_anchors.concept_id` | `concepts.id` | CASCADE |
| `areas.parent_id` | `areas.id` | SET NULL |
| `area_placements.area_id` | `areas.id` | CASCADE |

The graph file opens with `foreign_keys = ON`.

#### Search indexes

All are FTS5 virtual tables.

| Index | File | Indexed columns | Unindexed columns | Tokenizer |
|---|---|---|---|---|
| `symbols_fts` | graph | `terms`, `doc` | `symbol_id`, `layer` | default |
| `files_fts` | graph | `terms`, `summary` | `layer`, `path` | default |
| `dirs_fts` | graph | `terms`, `summary` | `layer`, `path` | default |

#### Indexes

| Index | Table | Columns | Unique |
|---|---|---|---|
| `files_dir` | `files` | `layer, dir` | no |
| `symbols_named` | `symbols` | `named_id` | no |
| `symbols_parent` | `symbols` | `parent_id` | no |
| `symbols_path` | `symbols` | `layer, path` | no |
| `symbols_qualified` | `symbols` | `layer, qualified_name COLLATE NOCASE` | no |
| `symbols_name` | `symbols` | `layer, name COLLATE NOCASE` | no |
| `edges_name` | `edges` | `layer, dst_name` | no |
| `edges_dst` | `edges` | `dst_id` | no |
| `edges_src` | `edges` | `src_id` | no |
| `may_edges_dst` | `may_edges` | `dst_id` | no |
| `may_edges_src` | `may_edges` | `src_id` | no |
| `table_shapes_table` | `table_shapes` | `layer, table_name` | no |
| `shape_columns_layer` | `shape_columns` | `layer` | no |
| `shape_foreign_keys_layer` | `shape_foreign_keys` | `layer` | no |

### References

The research and tools the edge labels and the [Benchmark](#benchmark) rest on.

| Source | What it shows |
|---|---|
| [PyCG: Practical Call Graph Generation in Python](https://arxiv.org/abs/2103.00587), Salis et al., ICSE 2021 | Python call graphs scored by precision and recall, each on its own: about 99% precision and 70% recall |
| [Jarvis: Scalable and Precise Application-Centered Call Graph Construction for Python](https://arxiv.org/abs/2305.05949), 2023 | A later Python tool scored by precision and recall against PyCG, with recall measured from test runs |
| [On the Recall of Static Call Graph Construction in Practice](https://2020.icse-conferences.org/details/icse-2020-papers/47/On-the-Recall-of-Static-Call-Graph-Construction-in-Practice), Sui et al., ICSE 2020 | Recall measured against the calls seen at runtime; more precision does little for recall, so the two are separate measures |
| [Total Recall? How Good Are Static Call Graphs Really?](https://2024.issta.org/details/issta-2024-papers/10/Total-Recall-How-Good-Are-Static-Call-Graphs-Really-), ISSTA 2024 | Runtime ground truths for static call graphs, and how far a test-based one can understate recall |
| [Reducing Static Analysis Unsoundness with Approximate Interpretation](https://cs.au.dk/~amoeller/papers/approx), Laursen, Xu and Møller, PLDI 2024 | Recall raised from 75.9% to 88.1% with negligible loss of precision: the trade of recall first above a precision floor |
| [Jelly](https://github.com/cs-au-dk/jelly), Aarhus University | A JavaScript and TypeScript call-graph tool that compares call graphs by precision and recall and records runtime call graphs to measure recall |
| [Optimization of Object-Oriented Programs Using Static Class Hierarchy Analysis](https://doi.org/10.1007/3-540-49538-X_5), Dean, Grove and Chambers, ECOOP 1995 | Class Hierarchy Analysis: a method call through a value of class `B` can reach `B`'s method or any override in a subclass of `B`, read from the class hierarchy alone |
| [Sourcegraph: precise code navigation](https://sourcegraph.com/docs/code-navigation/precise-code-navigation) | Two tiers of results, precise from a compiler index and search-based from heuristics, with each result marked by its tier |
| [GitHub: introducing stack graphs](https://github.blog/open-source/introducing-stack-graphs) | Precise name resolution built on tree-sitter, beside search-based results |
| Code-graph servers for agents: [codegraph](https://glama.ai/mcp/servers/Doublehead/codegraph), [code-graph-mcp](https://github.com/danweinerdev/code-graph-mcp), [code-graph](https://github.com/brandyn-s/code-graph) | Each call edge labelled by certainty, such as exact, inferred or ambiguous, with the candidate count or the resolver that made it |

### Planned

| Piece | Tracked in |
|---|---|
| May edges beyond dispatch to an override (Python, Java, Go, Rust and C++ are built), a call of a parameter, a call of an attribute that holds a callable and a call of a value typed as an instance in Python, and a call of a parameter, of a member that holds a callable and of a local bound once in TypeScript, TSX and JavaScript: dispatch to an override in TypeScript, TSX and JavaScript, the other languages for the other rules, name-based resolution beyond the default of a holder in TypeScript, TSX, JavaScript and Python and a call in a Rust macro's input, a callable stored in an attribute of a receiver whose class is not known, a local or a container, a parameter used as a receiver, a class that fits a protocol, and a 1 of N label on a call the tool answers with several declarations ([Edges on proof](#edges-on-proof)) | A local issue, not on GitHub yet |
| Precision and recall of import edges ([Benchmark](#benchmark)) | A local issue, not on GitHub yet |
| A type's fields are nodes, with read and write edges | trustmybot/tmb#312 |
| A bucket and a collection are data sources ([Data sources](#data-sources)) | trustmybot/tmb#398 |
| A runner checks every benchmark score and fails when one falls ([Benchmark detail](#benchmark-detail)) | A local issue, not on GitHub yet |
| A second judge of type-based resolution's precision for TypeScript, Go, Java, Rust, C and C++ ([Benchmark detail](#benchmark-detail)) | A local issue, not on GitHub yet |
| A call into a store package gets an edge to the store | trustmybot/tmb#378 |
| Each SQL database of a project has its own entity-relationship diagram, apart from the code graph ([A database's entity-relationship diagram](#a-databases-entity-relationship-diagram)) | A local issue, not on GitHub yet |
| code-graph's build holds no language: the code graph is a launcher, and each language's module is downloaded for the languages a repo holds ([The launcher and language modules](#the-launcher-and-language-modules)) | A local issue, not on GitHub yet |
| The rules of the languages tree-sitter reads are written as tree-sitter queries, the form GitHub's code navigation and Neovim use; TypeScript's rules move to that form after | trustmybot/tmb#141 |
| The planner keeps concepts and areas written: a rule for when it writes them, and a view of the code not yet placed | trustmybot/tmb#310 |
| The benchmark scores files and types found, as it scores functions | A local issue, not on GitHub yet |
| The outcome measures of H1 and H2; of H3, uses that are no calls, and for TypeScript and JavaScript file level and whether a missed relation is reported as unresolved; and a measure designed for each of H4 to H9 ([Outcome measures](#outcome-measures)) | A local issue, not on GitHub yet |
| Nested and unnamed functions stop being nodes; their calls move to the named symbol around them ([Granularity](#granularity)) | A local issue, not on GitHub yet |
| Edge scores rolled up to relations between named symbols and between files for the compiler's ground truth and the other languages; Python's runtime recall has them ([The graph's own scores](#the-graphs-own-scores)) | A local issue, not on GitHub yet |
| A concept's check reads a flow's order, a rule's guard and an area's dependencies, and follows a rename ([Concepts](#concepts)) | A local issue, not on GitHub yet |
