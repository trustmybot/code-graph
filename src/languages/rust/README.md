# Rust

The code graph's rules for the files GitHub Linguist's list and rules call Rust (trustmybot/tmb#154): `.rs` files that Linguist's heuristics tell from RenderScript, and `.rs.in` files. They are read through tree-sitter's Rust grammar ([rust/mod.rs](../../../rust/extract/src/rust/mod.rs)). Each rule names the page of [the Rust Reference](https://doc.rust-lang.org/reference/) it reads.

## What it reads

- Structs, enums, unions and type aliases are type nodes, and so is a trait. A module written with a body, `mod m { … }`, is a type node too: a type-like container whose items are named through it, `m.f`, and held by it. `mod m;` names another file and is no node.
- A function item is a function node. A function in a function's body is local to its block: named by its own name and held by the function around it.
- An implementation is no node. Its functions are method nodes of the type it is for, `T.f`, an implementation of a trait for a type included. They are held by that type's node when the scope the implementation is written in declares the type; otherwise they are held by the file and named by the type's last path segment.
- A trait's functions are method nodes named through the trait, `Tr.f`, the ones with no body included.
- A function of an `extern` block is a declaration whose code is elsewhere: no node.
- A function with a test attribute, and what an item under `#[cfg(test)]` holds, are marked as test code: [CODE_GRAPH.md, "The language's own mark"](../../../docs/CODE_GRAPH.md#the-languages-own-mark).
- A closure is an unnamed function, inside the node around it.
- A `const` or a `static` at a file's top level is a global variable node. One in a block is a local.
- A field node is data on a type or a module (trustmybot/tmb#312):
  - A named field of a struct or a union declared at file level or in a `mod` body is a field node `S.f`, held by its type's node (items/structs.html, items/unions.html). `pub struct Cart { pub items: Vec<Item>, count: usize }` gives `Cart.items` and `Cart.count`.
  - A `const` or a `static` in a `mod` body is a field `m.X`, held by the module. An associated constant in an implementation is a field `T.X`, held and named as that implementation's methods are: by the type's node when the scope declares the type, else by the file and the type's last path segment. In an implementation of a trait for a type it is the type's. An associated constant in a trait is `Tr.X`, with or without a value (items/associated-items.html#associated-constants).
  - A field is exported as every Rust node is, when it is plain `pub`, never `pub(crate)`, `pub(super)`, `pub(self)` or `pub(in path)`; a trait's constant follows its trait. Its signature is its declaration on one line, clipped.
  - Edge case 1: a tuple struct's positional fields are no nodes. Nor is an enum variant, or a variant's named fields.
  - Edge case 2: a field of function type, `on_change: fn(u8) -> bool`, stays a field and is no callable node.
  - Edge case 3: a type, a constant or an implementation inside a function, or inside any block, has no field nodes, a `mod` there included.
  - Edge case 4: a field only a macro writes is no node: a macro's input is tokens to the parser.
  - Edge case 5: two declarations of one name under `cfg` are two field nodes of one name, as two methods of one name are.
  - Edge case 6: an unnamed constant, `const _: () = …;`, declares no name, so in a `mod` body, an implementation or a trait it is no node.
  - A field gives no edge. A call in a field's value belongs to what holds it, as below.
- Enum variants, `use` declarations, `macro_rules!` macros and derives are no nodes.
- A file's summary is the comment block at its top. An inner doc comment, `//!` or `/*!`, is read without its marker, like `//` and `///` (comments.html#doc-comments).
- A node starts at its first outer attribute or doc comment, across plain comments and blank lines. Its doc is the comments right above it, attributes skipped. A comment written after code on its line, `a: u8, // note`, is that code's, never the doc of the item below. It is exported when it is `pub`; a trait's function follows its trait.
- Calls are call expressions and method calls. A call's position is at the name it calls: the last segment of a path, or a method's name. A call is in the innermost function or closure around it. In a file-level constant's value it is in the constant; in an associated constant's value, in the type; in a module's constant's value, in the module. A macro's input is tokens to the parser, nested groups included: a name there (a word that is no strict or reserved keyword, [keywords.ts](keywords.ts): `default` is a name) followed by a group in parentheses is written as a call, in the function around the macro, and only the tool says whether it is one. Name-based resolution has no tool to ask: it keeps each such name as a call that is unresolved, with no edge, a tuple struct's or a variant's included. [Type-based resolution](#type-based-resolution-rust-analyzer) asks rust-analyzer. A `macro_rules!` body and an attribute are no macro's input.
- Every call is resolved, external, or unresolved. No call is resolved by its name alone, only by these rules:
  - A bare name `f(…)` is looked up in the items of each block around it, innermost first, then the items of its module, the file's or the `mod` body's (names/scopes.html). A module does not see its parent's items. The first scope that declares the name decides: one function there is resolved to; a tuple struct is its type, whose name is its constructor (items/structs.html); a file-level constant or static is its node. Two items of the name there, as `cfg` writes them, a `use`, an extern function or any other item is unresolved.
  - A scope with a glob import or a macro invoked where an item goes may hold a name it does not write out: a name it does not declare is unresolved there.
  - A local variable of the name anywhere in the function around the call, a parameter included, hides the items: unresolved.
  - `E::V(…)`, where `E` is an enum the scope declares and `V` a variant of it with fields in parentheses, resolves to the enum (items/enumerations.html). `Self(…)` and `Self::V(…)` in an implementation do the same for the type the implementation is for, when the file declares it in the same scope.
  - Every other call is unresolved: a method call, an associated function by its type's path, a path through another module, a name a `use` brings, a prelude function. [Type-based resolution](#type-based-resolution-rust-analyzer) gives these. Name-based resolution finds no external call.

## Type-based resolution: rust-analyzer

[rust/mod.rs](../../../rust/tools/src/rust/mod.rs) runs the user's own `rust-analyzer`. Its `scip` command gives, for each name in the repo's code, the symbol the name refers to and where it is defined; [scip.rs](../../../rust/tools/src/rust/scip.rs) reads that index. Its `diagnostics` command gives the errors.
- The repo's `.rs` files are taken from the commit and written to a scratch folder, with each `Cargo.toml` and `Cargo.lock`. Each Cargo workspace is indexed from its root: a folder with a `Cargo.toml` and none above it.
- It runs no code of the repo and downloads nothing.
  - Cargo runs offline (`CARGO_NET_OFFLINE`), and rustup installs no toolchain (`RUSTUP_AUTO_INSTALL=0`).
  - No proc macro is expanded.
  - No build script is compiled or run. `scip` asks Cargo for the build scripts' output even when they are turned off, so the command it runs for that output is replaced by `rust-analyzer --version`.
  - A crate is read from Cargo's home on disk, if it is there. A call into a crate that is not there is unresolved.
  - When a crate this platform needs is not on disk, `cargo metadata` fails, and rust-analyzer goes on with no dependency at all. The layer's note then counts the packages of the workspace's `Cargo.lock` that are not on disk ([missing.rs](../../../rust/tools/src/rust/missing.rs)).
    - `Cargo.lock` holds every platform's packages and not which platform needs which, so code-graph asks `cargo metadata --offline --filter-platform <this platform>` in the scratch folder, only when a package is not on disk. When Cargo has all it needs there is no note, as after a `cargo build`, which downloads no crate that only another platform needs. Otherwise the count is of all platforms together, as the note says.
    - A package in a folder that `[source]` replaces a source with is on disk (The Cargo Book, "Source Replacement"). The settings are read on disk: `.cargo/config.toml` in the workspace's folder and each above it, and Cargo's home. rust-analyzer's scratch copy holds neither them nor the vendored folder, so calls into a vendored crate can be unresolved with no note.
    - A workspace with no `Cargo.lock` in the commit gives no note.
- A call is resolved when the symbol at its name is defined in the repo, at one place, and that place is one node: in the same file, of the same name, its lines holding the definition; when two hold it, the one that starts on its line.
  - A variant is its enum's, so `E::V(…)` resolves to the enum (items/enumerations.html).
  - A tuple struct's name is its symbol, so `S(…)` resolves to the struct.
- A name written as a call in a macro's input is a call when the symbol at it is a function or a method (a SCIP method descriptor, `name().`); it is then resolved, external or unresolved as above. Any other name there is dropped: a tuple struct or a variant is written the same way in a pattern, so neither is taken as a call there.
- It is external when the symbol belongs to no package of the repo: the standard library, or a crate on disk.
- A call of a local closure is the function's own code: resolved, with no edge ([CODE_GRAPH.md](../../../docs/CODE_GRAPH.md#the-three-states-of-a-call-site), "A call proven to run code of its own named symbol").
  - Reason: a local bound once, by a `let` whose value is a closure written there, holds that closure and nothing else (The Rust Reference, "let statements", "Closure expressions"); the closure's code is part of the function it is written in.
  - Example: in `fn total(v: &[u32]) -> u32 { let at = |i: usize| v[i]; at(0) }`, `at(0)` is resolved, with no edge.
  - It holds only when all of these do: the callee is a plain name; the one symbol rust-analyzer gives at it is a local; the local is bound at one place, by a `let` with no `mut` and no `else`, whose pattern is that name alone and whose value is a closure expression; the `let` and the call are in the same function item, a call inside another closure of the function included; nothing assigns the local again; and rust-analyzer reports no error inside the call.
  - Edge cases, each unresolved: a local bound with `mut` or assigned again; one holding a parameter, a field, a call's result, or the value of an `if` or a `match`; one bound by a pattern such as `let (f, _) = …`; one declared by `let f;` and assigned later; one shadowed by a second `let` of the name, whose call names the second binding; a call of a local closure in a macro's input; a closure in a `const` or `static` initializer, which no function item holds; an error rust-analyzer reports inside the call.
- A call whose callee is a path to a free function keeps rust-analyzer's answer despite an error inside the call.
  - Reason: Rust resolves a path to an item by the scopes alone, never by the arguments' types or a trait bound (The Rust Reference, "Paths", "Name resolution"), so no error inside the call changes which function the path names. rust-analyzer reports an argument's error on the argument, and an unmet bound on the callee's path.
  - Example: `fn bake(n: u32) -> u32`; `bake(1, 2)`, `bake("s")`, `bake(nope)` and `shelf::stack(true)` each resolve to their function. So does `fire(3u32)` where `fire<T: Glaze>` and `u32` has no `Glaze`.
  - A free function is a symbol whose SCIP descriptors are namespaces and then one method, `ns/name().`; the callee is a plain name, a path, or either with turbofish arguments.
  - Edge cases, each keeping the rule that an error inside the call leaves it unresolved: a method call `x.f(…)`, whose method is chosen by the receiver's type; an associated path `T::f(…)`, `<T>::f(…)`, `<T as Tr>::f(…)` or `Self::f(…)`, whose function is chosen by the type; a call in a macro's input; any other callee, such as a field or a call's result.
- A method a built-in derive writes on a repo type that is one node resolves to the type's node, as a variant does to its enum.
  - Reason: `#[derive(Default)]` and the other built-in derives write the implementation from the type's own definition (The Rust Reference, "Derive"); the method has no definition in the repo to resolve to, and its code is the type's.
  - What the index gives: at `a::Tables::default()` the symbol `rust-analyzer cargo kiln 0.1.0 a/impl#[Tables][Default]default().`, of the repo's package, with no definition occurrence anywhere; a method call `t.clone()` gives `impl#[Tables][Clone]clone().` the same way. At each name in the `derive` attribute it gives the derive macro's symbol, of the standard library's package `core`, such as `default/Default:` or `clone/Clone:`. A proc macro's derive name gives a symbol of its own crate, and the method it writes gets no symbol at all, as no proc macro is expanded.
  - Example: `#[derive(Default, Clone)] pub struct Tables { n: u32 }`; `Tables::default()` and `t.clone()` resolve to `Tables`.
  - It holds when the type in the method's symbol is defined in the repo at one place, a struct, an enum or a union, and a `derive` attribute on it, comments and other attributes between them allowed, holds a name whose symbol is that trait's derive macro in `core`, `alloc` or `std`.
  - Edge cases: a generic type and an enum resolve the same; two types of one name in two modules each take their own calls, as the symbol holds the module; a proc macro's derive stays unresolved; a hand-written implementation resolves to its method, as it has a definition; a derive written through `cfg_attr` is not read and stays unresolved.
- A call whose symbol is a trait's method may run the method each implementation of that trait in the repo defines: each gets a may edge labelled `override` ([CODE_GRAPH.md](../../../docs/CODE_GRAPH.md), "The first may edges are dispatch to an override"). The call keeps its own answer: resolved to the trait's method for a repo trait, external for a trait of the standard library or a dependency.
  - Reason: a call through `&dyn Trait`, or through `T` with `T: Trait`, runs the method of whichever type the value has at run time; each type below the trait is one the repo writes `impl Trait for Type` for.
  - Example: `trait Shape { fn area(&self) -> f64; }`, `impl Shape for Circle` and `impl Shape for Square`; `s.area()` on `s: &dyn Shape` resolves to `Shape::area`, with may edges to `Circle::area` and `Square::area`. `it.next()` on `&mut dyn Iterator<Item = u8>` stays external, with a may edge to the repo's `impl Iterator for Counter`'s `next`.
  - What the index gives: rust-analyzer writes no relationship (`is_implementation`) in SymbolInformation, and an implementation's method symbol names its trait by its name alone, `impl#[Circle][Shape]area().`. So the trait is matched by its full symbol at the trait's name in the `impl Trait for X` header, `rust-analyzer cargo shapes 0.1.0 geo/Shape#`, and the call's symbol must be that symbol then the method's descriptor, `geo/Shape#area().`. Two traits of one name in two modules are told apart.
  - Edge cases: an implementation that keeps the trait's default method defines none, so gives no candidate; an implementation of another trait with a method of the same name gives none; a blanket implementation, `impl<T: A> B for T`, is one candidate, its own method; a call on a concrete type, which rust-analyzer answers with the implementation's own method, gets none; a call on a concrete type whose implementation keeps the default method is answered with the trait's method, so gets the same may edges as a call through the trait. The call's own must-edge node is never also a may edge, a node is named once, and a method that is no one node is dropped. An unresolved call gets none.
- It is unresolved in every other case:
  - a local that is not a closure as above;
  - an error rust-analyzer reports inside any other call;
  - a symbol defined at two places, such as one function written twice under `cfg`;
  - a symbol of the repo with no definition that no rule above gives a node;
  - a file rust-analyzer does not load: one `cfg` leaves out, or one in no Cargo workspace;
  - `Self(…)`, which rust-analyzer answers with the implementation, not the type.
- Each unresolved call states why, as [below](#why-a-call-is-unresolved).
- The layer records what it was built with: `rust-analyzer --version`; of each crate a Cargo.lock resolves from a registry, whether Cargo has unpacked it under `$CARGO_HOME/registry/src`; of each package a Cargo.lock resolves from git, whether Cargo has checked its commit out under `$CARGO_HOME/git/checkouts` (The Cargo Book, "Cargo Home"); and the toolchain rust-analyzer's run sees: `rustc --version`, `rustc --print sysroot`, and whether `<sysroot>/lib/rustlib/src/rust/library` holds the standard library's sources. The `rustc` is the one rust-analyzer finds (`$RUSTC`, else PATH, else `$CARGO_HOME/bin`), asked in the state folder, above rust-analyzer's scratch folder, with rust-analyzer's environment, so rustup answers with the toolchain the run uses; no rust-toolchain file of the commit reaches the scratch folder. A read that finds any of them changed rebuilds the layer (trustmybot/tmb#325, trustmybot/tmb#385).
  - Edge case 1: a git dependency is found by its commit's short id, a checkout folder whose name is a prefix of the commit, in any repository's folder; that folder's name, a hash of the URL, is not worked out.
  - Edge case 2: with no `rustc`, the record says `toolchain: none`, and the layer is rebuilt once one is found.
- Without `rust-analyzer` on PATH, type-based resolution for Rust does not run. Name-based resolution makes the edges, and the layer's note names what is missing.

The coverage test compares the functions, calls and fields with Rust's own parser, rust-analyzer's (`rust-analyzer parse`), through [rust.ts](../../../tests/benchmark/rust.ts).

## Why a call is unresolved

Type-based resolution gives each unresolved call the reason rust-analyzer's own facts at the call give ([CODE_GRAPH.md, "The three states of a call site"](../../../docs/CODE_GRAPH.md#the-three-states-of-a-call-site)), read in [rust/mod.rs](../../../rust/tools/src/rust/mod.rs) from the SCIP index and the errors `diagnostics` reports, never from the call's text:

| Reason | rust-analyzer's fact |
|---|---|
| `indirect` | The one symbol at the name is a local, which rust-analyzer gives to a binding, a variable or a parameter (an item, one in a function's body too, has a global symbol); or the definition in the repo is no node and its SCIP kind holds a value: a `Constant`, a `Field` or a `StaticVariable`, as a `const` or a `static` in a block or a field of a type in a function |
| `no-declaration` | rust-analyzer gives no symbol at the name, an error it reports there included, as a name never declared or a method only a proc macro writes; or it gives no document for the file, which it does not load (one of no Cargo workspace); or the symbol is of the repo and has no definition, as `Self(…)`, which names the implementation |
| `tool-error` | rust-analyzer reports an error inside the call, on a symbol it gives there, and no rule keeps the answer; or the file is in a workspace whose `scip` or `diagnostics` run failed |
| `ambiguous` | rust-analyzer gives more than one symbol at the name; or the symbol is defined at two places, as when a library and a program each define the module of one path from their own file; or two nodes hold the definition and none starts on its line |

- Edge case: a function in the repo that is no node, as one a `macro_rules!` macro writes or one of an `extern` block, states no reason: rust-analyzer gives its definition, so none of the reasons is true of it. Neither does a variant whose symbol names no type.
- SCIP gives no type of an expression, so Rust states no `untyped-receiver`; and a symbol outside the repo is external, so it states no `outside-type-only`.
