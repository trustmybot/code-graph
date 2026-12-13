# bash and sh

The code graph's rules for the files GitHub Linguist's list and rules call Shell (trustmybot/tmb#154): `.sh`, `.bash`, `.zsh` and Linguist's other Shell endings and file names, and a file whose first line names a shell such as bash or sh. They are read through tree-sitter's bash grammar ([bash/mod.rs](../../../rust/extract/src/bash/mod.rs)).

## What it reads

- Each named function definition is one function node, named as written, with the comment above it as its doc. By bash's own syntax (Bash Reference Manual, "Shell Functions"):
  - Every form is one: `name() …`, `function name …` and `function name() …`, with any compound command as the body: `{ }`, `( )`, `[[ ]]`, `(( ))`, `if`, `for`, `select`, `while`, `until` and `case`, on one line or several, with a redirection after it or not.
  - A name is kept as written, `-`, `.`, `:` and `::` in it included.
  - bash has one flat function namespace: a function defined inside another function, an `if`, a loop, a `case`, a subshell, a brace group or a command substitution is a function of the whole shell once its definition runs. So the file holds every function node, wherever its definition is written.
  - A name defined twice in one file is one node, at its first definition; the calls, sources and runs written in the later body are that node's too. The graph's collector keeps one symbol per kind and name unless a language tells two apart, and bash does not.
  - None: definition text in a here-document, a single- or double-quoted string, a comment, or the words of another command such as `echo function name`.
- Inside a function or at the top of the file, a command makes an edge as one of these, owned by the function whose body it is written in, nested or not, or by the file:
  - a call of a function, unless it is a builtin or a common tool;
  - a run of another script;
  - a `source` of one.
- SQL held in a command's strings resolves to the tables it reads or writes, through the [SQL module](../sql/index.ts).

## Bodies tree-sitter cannot read

Where tree-sitter-bash 0.25 misreads valid bash, the definition lands in an error node. Two known gaps are repaired, so the body parses: the file is parsed again with a stretch of its text left out of what tree-sitter reads, every other token at its own line and column ([repair.rs](../../../rust/extract/src/bash/repair.rs)). The repaired tree is kept only when it has no more errors than the first.

- The grammar takes only `{ }`, `( )`, `[[ ]]`, `(( ))` and `if` as a function's body. With a `for`, `select`, `while`, `until` or `case` body, the function's head is left out, so the body reads as the command it is.
- In a case pattern, a glob and then a quoted part holding a blank, such as `--name=*' '*)`, is lexed so the quotes after it pair wrongly, and the rest of the file can read as strings. The blanks inside that quoted part are left out.

A body that still does not parse, such as one with `[ 1 $op 2 ]`, a `[` command with two operands that the grammar reads as a test expression, gives a function node from its head alone. A head is `name ( )`, `function name` or `function name ( )`, read from tree-sitter's own tokens at the start of a command inside an error node; definition text in a string, a here-document or a comment is a token of its own and is none. Its node is held by the file, as every function is, and:

- it starts at its head and ends on the line before the next function definition in the file, parsed or not, or at the end of the outermost error node holding the head, whichever comes first;
- the calls, sources and runs inside the error on its lines are its own, but tree-sitter may have read the unparsed body wrongly, so edges inside it may be missing, and code after the body's real end, up to the node's end, is counted as its.

## Second parser

[bash-functions.test.ts](../../../tests/benchmark/bash-functions.test.ts) builds the graph from the shell files written for it ([bash-corpus](../../../tests/benchmark/bash-corpus)) and the repo's own `.sh` and `.bash` files, and matches its functions, by name and start line, one to one with the `FuncDecl` nodes of `shfmt --to-json` ([bash.ts](../../../tests/benchmark/bash.ts)), a name defined twice kept at its first. shfmt only parses; nothing runs the code it reads. A file shfmt cannot parse is reported and left out. The test skips when `shfmt` is not on PATH. The definition forms and the texts that are none are proven by expectations written in [bash.test.ts](../../../tests/unit/bash.test.ts).
