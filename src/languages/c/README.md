# C

The code graph's rules for C files. They are read through tree-sitter's C grammar ([c/mod.rs](../../../rust/extract/src/c/mod.rs)); the rules are in [family.rs](../../../rust/extract/src/c/family.rs), which C++ shares ([../cpp/README.md](../cpp/README.md)). Each rule names the section of the C standard, ISO/IEC 9899:2011 ("C11"), it reads.

## Which files

- A file is C when GitHub Linguist's list and rules say so (trustmybot/tmb#154): `.c`, `.cats`, `.h.in` and `.idc` files. A `.h` file is decided by Linguist's heuristics for the ending: Objective-C when its text has a construct only Objective-C has, else C++ when it has one only C++ has (`#include <vector>`, `template <`, `namespace x`, `std::` and the like), else C. A header written for both languages is read as C unless it has one of them.

## What it reads

- Each function definition is a function node, named by the name its declarator declares (6.9.1, 6.7.6), with its comment above and its signature. A prototype, which has no body, is no node. A `static` function is not exported; the others are.
- A macro among the words before a name, `const char * ZEXPORT zError(int err) {…}`, leaves the name: the function is `zError` ([names.rs](../../../rust/extract/src/c/names.rs)). A word is found to be a macro only on proof from the file's text: a `#define` of it with no parameters, two fields of one structure that share it, or a built-in type before the name, as in `int naxes GUARDED;` ([proofs.rs](../../../rust/extract/src/c/proofs.rs)). With no proof the name is the one the grammar gives. Where the text proves that name false, as a keyword, a type before a `*` or a parameter, there is no node. Line breaks change nothing.
- A function whose head a macro's parentheses wrap, `M(static int f(int n)) { … }`, is the function `f`: a body at file level can only be a function's. The macro's name and parentheses are blanked before parsing, so every line and column stays where it is.
- A conditional (6.10.1) is read by the grammar where a declaration or a statement may stand, each group on its own. One that cuts a construct, as the head of a `for` or an initializer, is read with its first group, the code compiled when its condition holds: the compiler reads one group (5.1.1.2 phase 4, 6.10.1 p6), and its directives and other groups are blanked, every line and column kept. Innermost first. The constructs after it are read as they are. A definition in a kept group is resolved to only from inside that group, and a macro a blanked group defines is still the file's.
- A function a macro's expansion defines, `M(x)` at file level, is not found: the rules read no macro's expansion. Type-based resolution takes it from clangd ([Functions a macro defines](#functions-a-macro-defines)).
- A structure, union or enumeration with a body is a type node, named by its tag, else by the typedef name it is given (6.7.2.1, 6.7.2.2, 6.7.8). A tag is in the file's scope wherever it is written (6.2.1 p4).
- Each name a member declaration of a structure or union with a type node declares is a field node (`field`), `jar.size`, held by the type, over the whole declaration, with its comment above and its signature (6.7.2.1). `int a, b;` gives two. A field is exported when its type is: C has no access control. A structure or union declared inside a function has no fields. A named bit-field is a field; one with no name is none. The members of a structure or union with no tag and no declarator, an anonymous one (6.7.2.1 p13), are fields of the type around it; with a declarator, `struct { int x; } pos;`, only `pos` is a field. A function pointer member stays a field. CODE_GRAPH.md has the rule ([Node labels: cases](../../../docs/CODE_GRAPH.md#node-labels-cases)).
- A variable at file level is a global variable node (`global_variable`). A declaration that is no definition is none: a prototype and an `extern` declaration with no initializer (6.9.2). Enumerators, parameters and locals are no nodes.
- Calls are call expressions, at the name they call: `f` in `f(x)`, and the field's name in `o.f(x)` and `p->f(x)`. A call is in the function around it; in a variable's initializer it is that variable's, or the file's when the declaration declares several. A call through an expression, as `(*f)(x)`, has no name and is no call; nor are a `sizeof` and a cast.
- Every call is resolved or unresolved. No call is resolved by its name alone, only by this rule:
  - `f(…)` by a plain name resolves to the file's one definition of `f` (6.2.1, 6.2.3: one namespace of ordinary identifiers in a file's scope, and no overloading), when no block around the call declares `f`, the file has no other declaration of `f` that is not a function's, no `#define` of `f`, and the definition is compiled wherever the call is: in the same conditional groups of `#if`, `#ifdef` and `#else`.
  - A call written in the arguments of a macro the file defines is unresolved: the macro decides what its input becomes (6.10.3).
  - Every other call is unresolved: a function another file defines, a call through a field or a pointer, a macro, a function a macro writes the head of. Type-based resolution, clangd with the project's compile database, gives these ([Type-based resolution: clangd](#type-based-resolution-clangd)).

## Uses of a type

A type's name in a type position gives a `uses_type` edge ([CODE_GRAPH.md](../../../docs/CODE_GRAPH.md#edges-on-proof), "A use of a type is a `uses_type` edge"), the same by name and by type: clangd is not asked. The extractor writes what a file declares and includes and where it uses a name ([type_uses.rs](../../../rust/extract/src/c/type_uses.rs)), and the resolver looks the one up in the other ([c_types.rs](../../../rust/resolve/src/resolver/c_types.rs)).

- The edge goes from the function, the structure or the variable that writes the name; for a prototype, a typedef and a declaration of several variables, from the file.
- A name a block of the function declares before the use is that one (6.2.1): an edge to a structure with a body there, none to anything else.
- Any other name is looked up among the file's own declarations and those of the headers it includes, at any depth. `struct foo` finds a tag and `foo` a typedef name (6.2.3). A typedef that is another name of one type is followed to it (6.7.8 p3); a typedef of a structure with no tag is that structure's node.
- `#include "x.h"` names the file at that path from the includer's folder, else the one file of the repo whose path ends so, as an include folder has it. A path several files end with proves nothing, and a name one of them declares differently has no edge. `<string.h>` and the other headers of the C and POSIX standard libraries are the system's.
- `struct foo;` or `typedef struct foo foo_t;` with no body in reach names the one `struct foo` the repo defines (6.2.7 p1). With two, no edge.
- What stands under a condition, `#if` or `#ifdef`, a declaration or an `#include`, is proof only for a use under the same condition, compared as text. An include guard is none, and `__cplusplus` is known from the language. For example, `struct wide` under `#ifdef FARM_WIDE` has an edge from code under `#ifdef FARM_WIDE` alone.
- A name the file or a header it includes defines as a macro, and one in the arguments of a macro of the file, make no edge. Neither does one in what looks like a function's head with no return type, `TEST(Shop, Opens) { … }`: each function states its type (6.9.1), so that is a macro's call. In C++, a constructor's, a destructor's and a conversion's parameters are uses.

## Reads and writes of a field

An access of a field gives a `reads_field` or a `writes_field` edge ([CODE_GRAPH.md](../../../docs/CODE_GRAPH.md#edges-on-proof), "A read or a write of a field links to the field, on the proof a call needs") from the symbol a call there would be of. The extractor writes how each access names its object ([field_uses.rs](../../../rust/extract/src/c/field_uses.rs)), and the resolver follows it through the types ([c_fields.rs](../../../rust/resolve/src/resolver/c_fields.rs)).

- **A write** is what an assignment changes, one with an operator included (`p->x = v`, `p->x += v`), what `++` and `--` change, and what a designated initializer names (6.7.9 p7): `.x = v`.
- **A read** is every other access: `&p->x`, `p->items[0] = v` of `items`, `p->at.x = v` of `at`, `.at.x = v` of `at`, and `p->open(v)` of `open`, since what C calls through a structure is a field. That call stays a call of its own, unresolved.
- **By name, the object's type is the one it is declared with**, looked up as [a use of the type](#uses-of-a-type) there is, and the field is that type's. The object is a local variable, a parameter or a variable the file declares; a member of such an object, at any depth; an element of it, `p[i].x`, or what it points to, `(*p).x`; or a cast, `((struct jar *)p)->x`. The pointers must fit: `->` needs one, `.` none.
- A designated initializer is of the type its variable, its compound literal, its member or its array is declared with.
- **No edge by name:** an object that is a call's result, one of `void *`, a typedef of a pointer, or a type two headers may declare; a field two groups of a conditional declare differently, unless the access is under the condition of one; and a type whose end a macro among its members hides from the parser.
- **clangd's answer decides where it gives one** (`textDocument/symbolInfo` at the field's name). It is asked about each access whose name some field of the repo has, 64 at a time, as each answer comes from a syntax tree clangd holds already. Where it gives none, as in a file or a conditional group the compile database does not compile, or at an error, the rules above decide.
- **No edge at all:** what a macro's definition accesses; a positional initializer, `{1, 2}`, which names no field; a member of a structure with no name and a declarator, `p->pos.z`, which is no node; and `offsetof(struct jar, x)`, for which clangd 17 gives no symbol. An access in the arguments of a macro of the file is clangd's alone to answer.

## Type-based resolution: clangd

C and C++ share one tool, the user's own `clangd` ([clangd.rs](../../../rust/tools/src/clangd.rs)). It reads the repo as the project's compile database says, and a file's language is what the database's command for it says, not its ending.

- The database is `compile_commands.json` at the repo's root, else in `build/`. With none, or a partial one, type-based resolution does not run, and the layer's note says why. A partial database is one with an entry clangd cannot read, or with an entry whose file is not on disk.
- The database's own files are asked first, each with its command; then the headers they include, which clangd reads with the command of a file that includes them. Any other file, such as another platform's source, gets no command from the database, so its calls are unresolved, and the note counts those files.
- Each call is asked at the name it calls, by clangd's syntax tree alone (`textDocument/symbolInfo`), never by a search of the text. Inside a macro, clangd's answer is the only one: a name it does not answer is unresolved.
- A call resolves to the node of the definition clangd names, else of its declaration: of its name, in its file, the innermost over its line. A construction resolves to the class. A call clangd answers with a declaration outside the repo, the system's headers, is external. A function the repo declares and never defines, a call through a field, and a call with an error clangd reports at it are unresolved.
- A clangd that ends midway keeps the calls it had answered. Every other call of the files it was asked about is unresolved, `tool-error`, and the layer's note says how many and why. One that ends before its first answer leaves C and C++ to name-based resolution. Text on its standard output that is no message is skipped.
- clangd runs with no background index, so it writes nothing into the repo, and without `--query-driver`, so it runs no compiler.

### Functions a macro defines

Each file clangd opens is also asked for its document symbols (`textDocument/documentSymbol`), and the functions its macros' expansions define become nodes of the type-based layer ([macro_functions.rs](../../../rust/extract/src/c/macro_functions.rs); CODE_GRAPH.md has the rule and its examples, [Type-based resolution per language](../../../docs/CODE_GRAPH.md#type-based-resolution-per-language)). The rule reads only clangd's kinds, tags, nesting and ranges, and names no macro:

- A function, method or constructor directly under a macro call's symbol, tagged a definition, is a node with clangd's name, its parts joined by `.`, and clangd's lines: `DBTest_Empty_Test.TestBody` for a `TEST_F`, nine functions for a red-black tree generator.
- A member of a class under the call, and a symbol tagged only a declaration, is none.
- A parser node of the same name starting on its first line is kept alone; a parser node over exactly its lines under another name, the call read as a function named after the macro, takes clangd's name.
- A clangd that tags no symbol, such as Apple's clangd 17, adds none, and the layer's note says so.

The benchmark compares the functions, calls and edges with clang's own answer, through libclang and the project's compile database ([c_ground_truth.py](../../../tests/benchmark/c_ground_truth.py)); the ground truth also lists the fields, which a coverage test matches one to one where libclang runs.
