# Go

The code graph's rules for `.go` files. They are read through tree-sitter's Go grammar ([go/mod.rs](../../../rust/extract/src/go/mod.rs)). Each rule names the part of the [Go spec](https://go.dev/ref/spec) it reads.

## What it reads

- Functions, methods and types, each with its doc comment, its signature and whether it is exported (an upper-case first letter).
- A method is the node `T.M`, named by its receiver's base type: `T` in `(r *T)` and `(r T[K])`. Its container is the type when the same file declares it, else the file.
- An interface type at package level holds its methods: each method spec is a method node `I.M` with no body.
- A struct type at package level holds its fields ("Struct types"): each name of a field declaration is a field node `T.f`, with the declaration's doc comment and lines, and exported by an upper-case first letter. An alias `type P = struct{…}` holds its fields too, since its type node holds the struct. `a, b int` gives two fields over the same lines. A generic `Pair[K, V]` names its fields `Pair.key`. An embedded field is named by its type's name without the package, the `*` or type arguments: `io.Reader` is `T.Reader`, `*Owner` is `T.Owner`. `_` declares nothing. A field of function type is a field, no callable. The fields of a struct type with no type node of its own are no nodes: a field's `struct{ X int }`, a `var v struct{…}`, and a struct in a signature. An interface has no fields.
- A type declared inside a function is a type node too, named by its own name and held by the function around it, as `type row struct{…}` in `func load()`. Two of one name in two functions, or in two blocks of one, are two nodes. Its fields and an interface's methods are no nodes, as every other name inside a function ([CODE_GRAPH.md](../../../docs/CODE_GRAPH.md)).
- A package-level `var` that binds one name to one function literal, `var f = func() {}`, is the function `f`. It starts at `var` for a lone declaration, else at its name. Every other package-level `var` and `const` name is a global variable. `_` declares nothing.
- A function literal anywhere else is an unnamed function, inside the function around it.
- Calls, conversions included, since Go writes `T(x)` as a call. A call's position is at the name it calls: `f`, the `f` of `x.f`, or the `F` of `pkg.F`. A call is in the innermost function around it. Outside every function it is in the package-level declaration that binds one name, else in the file.
- A name read as a value and not called ([CODE_GRAPH.md](../../../docs/CODE_GRAPH.md#edges-on-proof), "A name read as a value") gives a `references` edge to the package-level `var`, `const` or function of that name the same file declares ([go/reads.rs](../../../rust/extract/src/go/reads.rs)), else to the one another file declares, as [below](#a-name-another-file-declares). The edge starts at the symbol that would own a call there, and a symbol has one edge to a name.
  - A use is any place an expression's name is written: an operand, an argument, an assigned, returned or sent value, a condition, a range clause's operand, an element of a composite literal, an array's length, and the operand of a selector or of an element access, also when that selector or element is written (`Table[0] = 1` reads `Table`). `Hooks[name]()` on a package-level variable calls an element of it and reads `Hooks`.
  - No use: the callee of a call, instantiated (`f[int]()`) or not; a declaration's own name; a name a statement binds or writes (`x := v`, `x = v`, `x++`, a range clause's, a receive's, a type switch's); a label; a name in a type; and the key of a composite literal that may be a struct's field. A key is read only when the literal states a map, slice or array type where it is written, as in `map[int]string{Rate: "a"}`: a named type or an elided one shows no shape there.
  - A name is not linked when the package-level declaration around the read binds it anywhere inside, as a call's name is not: a receiver, a parameter, a result, a type parameter, or a name a `var`, `const`, `type`, `:=`, `range`, type switch or `select` case declares. The name before the dot of `pkg.Name` is hidden so too. So a name bound in one branch of a function hides the file's in the whole function: a doubtful read makes no edge.
  - For example, `var HOOKS = map[string]func(){"a": hookA}` references `hookA` from `HOOKS`, `apply(helper)` in `Price` references `helper` from `Price`, and `func Shadowed(limit int) int { return limit }` references nothing.
  - Not read: a struct field, and a method value or a method expression, `t.M` or `T.M`, which type-based resolution [links](#a-read-and-a-use-of-a-type-by-type); and what [the next section](#a-name-another-file-declares) leaves out.
- A name written as a type gives a `uses_type` edge ([CODE_GRAPH.md](../../../docs/CODE_GRAPH.md#edges-on-proof), "A use of a type") to the package-level type of that name the same file declares ([go/type_uses.rs](../../../rust/extract/src/go/type_uses.rs)), else to the one another file declares, as [below](#a-name-another-file-declares).
  - A use is a type in a parameter, a result, a field, a variable, a type argument, a constraint, a type assertion or a type switch's case, the body of another type, an embedded type, the type of a composite literal, and an argument of `new` or `make`.
  - The edge starts at the symbol that would own a call there. In a type's declaration it starts at the type, and in an interface's method at the method.
  - No use: a method's receiver, a declaration's own name, and the type a conversion calls, `T(x)`, which is a call. `(*T)(x)` is a use.
  - A type parameter of the name hides it, the receiver's included. Inside a function's body, so does any name the package-level declaration binds, by the rule for a value above; in a signature a parameter's name hides nothing, so `func f(row row)` is a use of `row`.
  - A type declared inside a function is the use's target from its name to the end of the block around it, where no nearer declaration has the name ("Declarations and scope"): in `func load() { type row struct{}; var r row }`, `load` has an edge to its own `row`. Elsewhere in that function the name is one it binds, by the rule above.
- Every call is resolved, external, or unresolved:
  - A plain name resolves to the function or the global variable of that name the same file declares at package level. It is not resolved when the package-level declaration around the call binds the name itself, since Go looks a name up there first: a receiver, a parameter, a result, a type parameter, or a name a `var`, `const`, `type`, `:=`, `range`, type switch or `select` case declares.
  - A predeclared function or type, such as `len` or `int`, is external, unless a file of the repo declares the name at package level. [builtins.ts](builtins.ts) holds them. [builtins.gen.ts](builtins.gen.ts) writes it from the universe scope of the Go on PATH, and names that Go's release. A test fails when the two differ, and is skipped, saying why, without that Go.
  - A name the file neither declares nor binds around the call, and the `F` of `pkg.F()`, resolve to the function or the global variable of that name [another file declares](#a-name-another-file-declares), on that section's proof.
  - Every other call is unresolved: a call of a method or field through a value, of a package outside the module, or of a name that may be another's; and a conversion to a type of another file. Type-based resolution, Go's own type checker, gives these.

## A name another file declares

A name read as a value that the file does not declare gives a `references` edge to the package-level `var`, `const` or function of that name in another file of the repo, and a call of it resolves to the function or the `var`, on the Go specification's proof ("Packages", "Declarations and scope"). The lookup is [go_packages.rs](../../../rust/resolve/src/go_packages.rs). It reads the source alone. In type-based resolution [the type checker's answer](#a-read-and-a-use-of-a-type-by-type) stands before it, and it answers a read or a use of a type the type checker does not, as in a file the default build leaves out. For a call it is name-based resolution's answer alone.

- **The same package.** `const Rate = 3` in `pkg/a.go` and `return Rate + 1` in `pkg/b.go` give an edge, and `helper()` there resolves to the `func helper()` of `pkg/a.go`. A package is the files of one folder with one package clause. An external test package, `p_test`, is a package of its own.
- **An imported package.** After `import "ex.com/m/pkg"`, `return pkg.Open` gives an edge to `Open`, and `pkg.Open()` is a call of it. The name before the dot is the import's alias, else the name in the imported package's own clause, which may differ from its folder's. Only an exported name is reached so.
  - The import path is the module path of the nearest `go.mod` above the file, plus the folder. A nested `go.mod` starts another module.
  - A `package main` file beside the package, such as a generator, does not change the package's name.
- **A test file.** What a `_test.go` file declares is seen only by the test files of its own folder, the external test package's among them through its import.
- **An instantiation.** `f[int]()` is a call of the generic function `f` that another file declares. When `f` is a variable there, it calls an element of `f`: the variable is read, and the call is unresolved.
- **A type.** `func Total(c Cart)` gives `Total` an edge to the `type Cart` of another file of the package, and `pkg.Cart` to that of an imported one.
- **A conversion**, `T(x)` or `pkg.T(x)` of a type another file declares, is unresolved.
- **No edge and an unresolved call, since the name may be another's:**
  - A name that more than one file of the package declares, as `a_linux.go` and `a_windows.go` may, a type of that name included. Type-based resolution answers it. A name only one file declares, under a build constraint, gives no edge when the folder holds a Go file the graph does not read, such as a generated one.
  - An exported name in a file with a dot import, `import . "path"`, whatever that package declares.
  - A predeclared name, such as `max`, or a name before a dot that an import may give, when the file that reads it or the one that declares it has a build constraint: the two may never be built together. Such an import has no alias and its package's name is not known. A package of the standard library is named by its path.
  - A name in a declaration the parser cannot read whole.
  - A name the package-level declaration around the use binds anywhere inside, by the rule of the [section above](#what-it-reads). So the call in `helper := helper()` is unresolved.
- **Limits, each with no edge:** a package of another module, one of the same repo or a vendored one included, since `replace` directives, `go.work` and `vendor` folders are not read; a package in a repo with no `go.mod`; and a file the go command ignores, whose name starts with `_` or `.`.

## Type-based resolution: Go's type checker

[go.rs](../../../rust/tools/src/go.rs) runs the helper [gotypes.go](gotypes.go) with the user's own `go`. The helper uses only Go's standard library. `go list` lays out the repo's packages and their tests under the default build configuration. `go/types` then checks them from source.

Which files are loaded:
- Each module's packages and their tests, as the go command lays them out in the module's folder: in a workspace or on its own, by the rule [below](#several-modules).
- Then, per folder, the `.go` files no module loaded that the default build configuration keeps: go/build's `MatchFile` reads their build constraints with the build context `go list` reports. They are listed by name, `go list <files>`, which the go command loads as one package, `command-line-arguments` ("go help packages"), with the tests among them. When `go list` reports they belong to no module, they are checked from source like any other package, by the same rules below. The files of a module that its packages leave out, as in its `testdata` folder, are listed the same way, in the module's workspace when it has one, so they import what the module does. When `go list` reports a module for the listed package, they are not answered.
  - Edge case: a `//go:embed` whose file is not found, since only Go code is written to the scratch copy, is no error of the package: the directive gives a variable its value, never its type.
  - Edge case: a folder whose files do not form one package, such as two package names, is an error, and its calls are unresolved; the rest of the repo keeps type-based resolution. A file that imports a module not on disk leaves the calls into it unresolved, and its other calls keep their answers.

The helper is built once, the first time a Go repo is indexed, and every later graph build runs it:
- It is built with the user's `go`, the one the find order finds, and its `go list` runs that same `go`: a helper built by an older Go gives wrong answers.
- It is kept in code-graph's tools folder under its name and key: `<state>/tools/gotypes/<key>/gotypes`. The key is a sha256 of the helper's source, the build's `go.mod` and recipe, the exact `go env GOVERSION`, and the machine's `GOHOSTOS`/`GOHOSTARCH`. A new key builds a new helper; once it is built, the helpers of other keys are removed.
- It is built in a folder of its own, under a `go.mod` that says `go 1.22`, so the source compiles at the language level of the lowest Go code-graph supports. It is built to a temporary name and moved into place, so two builds at once each leave a whole program.
- The build takes none of the user's Go settings: every variable `go env` reports is left out, with its settings file (`GOENV=off`), and it builds with `GOPROXY=off`, `GOTOOLCHAIN=local`, `GOWORK=off`, `CGO_ENABLED=0`, `GOFLAGS=` and `-trimpath -buildvcs=false`. It uses the user's Go build cache. It downloads nothing, so the setting that turns installs off does not stop it.
- A failed build means name-based resolution for Go, and the layer's note names the error.
- `code-graph tools` lists the helper beside Go: where it is kept, and whether it is built yet.
- The repo's files are taken from the commit and written to a scratch folder, with the module settings files (`go.mod`, `go.sum`, `go.work`, `go.work.sum`) of each folder that holds Go code or a `go.mod` and of each above it. The packages the repo vendors are read as [below](#vendored-packages).
- It runs no code of the repo and downloads nothing: `GOPROXY=off`, `GOSUMDB=off`, `GOTOOLCHAIN=local`, `CGO_ENABLED=0`. A module is read from the repo's `vendor` folder or the module cache on disk, as the go command chooses, if it is there. A call into a module that is not there is unresolved.
- A call is resolved when the declaration `go/types` names is in the repo, is a function, method, interface method, type, `var` or `const`, and is one node: the innermost node of that name in that file whose lines hold the declaration.
- <a id="a-read-and-a-use-of-a-type-by-type"></a>**A read and a use of a type, by type.** The helper also names the declaration of every name that is read or used as a type and that a file of the repo declares: a package-level `var`, `const`, function or type, a type declared in a function, and a method. The edge goes there when it is one node.
  - So these have an edge, which no name alone proves: a name declared once per build constraint, as `Size` in `size_linux.go` and `size_other.go`, whose edge goes to the one the default build holds; a method value `t.M` and a method expression `T.M`; a name the function binds only elsewhere, as in `n := limit; limit := 2`; one a dot import gives; and the key of a literal of a named map type, `table{Rate: "a"}`.
  - None: a name in a package with a file missing, at an error the type checker reports, or a method promoted through embedding in a package with errors. The rules of [the section above](#a-name-another-file-declares) then answer it.
- It is external when the declaration is outside the repo: a predeclared name, the standard library, a module on disk or a vendored package the graph does not read.
- A call of a local variable that holds one function literal of the same function declaration is the function's own code: resolved, with no edge ([CODE_GRAPH.md](../../../docs/CODE_GRAPH.md#the-three-states-of-a-call-site), "A call proven to run code of its own named symbol").
  - Reason: a variable declared in a function body is seen only inside that function ("Declarations and scope"), so the whole function declaration holds every place it gets a value. When it gets one value, a function literal, every call of it that runs code runs that literal, and the literal is part of the named symbol around it.
  - Example: in `func Span(xs []int) int { span := func(n int) int { return n * 2 }; …; total += span(x) … }`, `span(x)` is resolved, with no edge. So are both `visit` calls in `var visit func(d int) int; visit = func(d int) int { … return visit(d - 1) }; return visit(n)`.
  - It holds only when all of these do:
    - the callee is a plain name, parentheses allowed, that go/types resolves to a variable declared inside the function body: no parameter, result, field or package-level variable;
    - over the whole top-level function declaration, the call's own included, the variable gets a value exactly once, and that value is a function literal: either its declaration gives it (`x := func…`, `var x = func…`, one name and one value) and nothing assigns it again, or its declaration gives none (`var x func(…)`, one name) and exactly one assignment `x = func…` does;
    - its address is never taken (`&x`), and it is never the operand of a selector (a method with a pointer receiver takes its address, "Calls"), of `++` or `--`, of an assignment operation, of an assignment of several values, or of a range clause;
    - the type checker reports no error inside the function declaration.
  - In the declared-then-assigned form, a call that runs before the assignment calls a nil function, which panics and runs no code ("Calls"): every call that runs any code runs the literal. This holds when the one assignment is in a branch, too.
  - A call inside another literal of the same function declaration is resolved the same way, the recursive call inside the literal itself included. A named function that calls itself keeps its edge to its own node.
  - Edge cases, each unresolved: a variable assigned twice, or in branches as one of several values; one holding a call's result, another function or variable, or a method value; a parameter or a field of function type; a variable whose address is taken, or that is the operand of a selector, of a multi-value assignment or of a range clause; one declared with no value and never assigned; one declared with others, `var a, b func()`; a variable of a literal held by a package-level variable, `var f = func() { g := func(){}; g() }`, which is in no function declaration; an error the type checker reports in the call, or anywhere in the function declaration.
  - A shadowing variable of the same name is a variable of its own, judged on its own values.
  - A package-level variable keeps its answer: the variable's node.
- It is unresolved in every other case: any other local, a parameter or a field, an error the type checker reports inside the call, a package it could not load whole (one `go list` reports an error for, as two package names in one folder), or a file the build leaves out.
- Each unresolved call states why, as [below](#why-a-call-is-unresolved).
- What `go/types` cannot check at all costs the module it is in, and the layer's note names it: the calls of the module's files are unresolved, `tool-error`, and the other modules keep their answers. For a package in a workspace, that is every module laid out with it. When no file of the repo has an answer, that is an error, and name-based resolution makes the edges. It is one of these: a module `go list` cannot lay out, as one that needs a newer Go; a package `go/types` gives none for; an error `Check` returns without reporting it to `Config.Error`, which stopped it before it checked; or a file that needs a newer Go than `go/types` knows (its `TooNew` code). An ordinary type error is not this case: the calls it touches are unresolved, and counted.
- The helper needs Go 1.22 or later (`ast.Unparen`). If it cannot be built, or answers no file, name-based resolution makes the edges, and the layer's note says why.
- What an error costs is [below](#when-the-helper-fails).
- Without `go` on PATH, type-based resolution for Go does not run. Name-based resolution makes the edges, and the layer's note names what is missing.
- The layer records what it was built with: `go version`; the helper's key, its source's sha256 and the `go env GOVERSION` that built it; for each module version the `go.sum` and `go.work.sum` files of every module and workspace list, whether the module cache holds it; what each folder that may vendor packages [holds](#vendored-packages); and the `go env` settings, run as the helper runs, that select which files and packages are loaded, one line each sorted by name: GOFLAGS, GOOS, GOARCH, CGO_ENABLED, GOEXPERIMENT, GOFIPS140, GOWORK, GO111MODULE, GOROOT, GOPATH, GOTOOLCHAIN, and the architecture settings `go env` reports for the host (GO386, GOAMD64, GOARM, GOARM64, GOMIPS, GOMIPS64, GOPPC64, GORISCV64, GOWASM), from `go help environment` and go/build's documentation. A read that finds any of them changed rebuilds the layer (trustmybot/tmb#325, trustmybot/tmb#385).
  - Edge case: a setting that holds a temporary path, such as GOGCCFLAGS, or the scratch folder's GOMOD, is left out, as are the build cache, telemetry, proxy and checksum database settings, which do not change what is loaded: two reads with nothing changed give the same record.

## Several modules

Each `go.mod` of the repo starts a module, and every module's calls are answered. The helper asks for a module's packages as the go command would lay them out when it runs in the module's folder ([Go Modules Reference, "Workspaces"](https://go.dev/ref/mod#workspaces)):

- **In a workspace.** The nearest `go.work` at or above the folder counts, and only one inside the repo. When it uses the module, the module is laid out in that workspace, in one `go list` with the other modules it uses.
- **On its own.** Any other module is laid out outside every workspace (`GOWORK=off`): one with no `go.work` above it, and one the nearest `go.work` does not use, which the go command lists only so. A `go.work` that uses a folder beside it, `use ../tool`, does not count for that module, since the go command does not find it from there.
- **A call from one module into another** resolves to its function when the go command takes the import from the repo's folder: in a workspace that uses both, or through a `replace` to a path in the repo. It is external when the go command takes another copy, vendored or from the module cache, even one of a module the repo holds too. With no copy on disk it is unresolved.
  - Example: with `go.work` using `./loom` and `./mill`, `loom.New()` in `mill` resolves to `loom/loom.go`'s `New`. With no `go.work` and `require example.test/loom v1.0.0` alone, it is external when the module cache holds that version.
- **A module that cannot be listed** costs its own calls, which are unresolved, `tool-error`. The layer's note names up to three such modules, with the go command's error.
- **A workspace that cannot be loaded**, as when one of its modules needs a newer Go than its `go.work` states, has each of its modules laid out on its own, and the note says so. Calls between them then resolve only through a `replace`.
- **A `go.work.sum` that is not committed.** The go command adds the checksums it lacks, in the scratch copy, from the module cache. It asks no checksum database about them, which would be a request over the network (`GOSUMDB=off`).
- The modules are laid out one after another. The standard library is checked once for all of them.
- **Limit.** May edges lead to the types of the modules one `go list` lays out and of those they import, not to those of a module that only imports them.

## Vendored packages

The go command reads the packages `go mod vendor` and `go work vendor` write to `vendor` ([Go Modules Reference, "Vendoring"](https://go.dev/ref/mod#vendoring)). [vendored.rs](../../../rust/tools/src/go/vendored.rs) lays them out for it, so a call that needs a vendored package's types resolves as it does in the repo itself, and a call into the package is external.

- **Which folders.** The `vendor` folder beside each `go.work`, and the one beside each `go.mod` that requires a module. In a workspace the go command reads the `go.work`'s only; a module's own counts when the module is laid out on its own. It counts when it has a `vendor/modules.txt`, in the commit or on disk.
- **Where a file is read from.** The commit's Go files have the commit's text. What the commit does not hold is read on disk: a `vendor` folder git ignores, and a file a package embeds. A package the commit holds Go files of takes no other Go file from disk, where another version of it may be.
- **How.** None of these files is in the scratch copy: the go command's `-overlay` flag names, for each path of the copy, the file to read instead. So a declaration in one lies outside the repo. A vendored file the graph reads, as `linguist-vendored` in `.gitattributes` may ask, is the repo's own code and stays in the copy: a call into it resolves.
- **Only inside the repo.** Links are followed first. A folder or a file that then lies outside the repo is not read.
- **No folder on disk.** When the commit holds a `vendor/modules.txt` and no Go file of a package, and there is no folder on disk, the go command looks in the module cache, as it does in the repo.
- **Out of step with `go.mod`.** The go command lists nothing when `vendor/modules.txt` does not fit `go.mod`. The packages are then listed again with `-mod=readonly`, from the module cache.
- **The record.** For each such folder the layer records the text of the `vendor/modules.txt` on disk and which of the packages it lists have no folder there. So vendoring, or vendoring anew, makes the layer out of date with no new commit.
- **Limits.** A vendored file edited by hand on disk, with the same `modules.txt`, does not make the layer out of date.

## When the helper fails

A panic of the type checker, or of the helper's own code, costs the place or the file it is at, not the language. No Go code is known to cause one; the tests put one in a copy of the helper.

- **Its output.** The helper writes one line for each file, when that file is answered, and a last line that says it is done. Each starts with a mark code-graph makes for the run ([marked.rs](../../../rust/tools/src/marked.rs)). Any other text on standard output is skipped and changes no edge.
- **A place.** The call is stored unresolved, `tool-error`. A panic in the search for its may edges leaves the call's answer and costs those edges.
- **A file.** When the type checker panics on a package, the package is checked again without the function bodies of the file it panicked at. That file's calls are unresolved, `tool-error`; its declarations still answer the calls of other files. What the checker reports only because the bodies are left out, such as an import that nothing uses, is no failure. A file is known by its path on disk, whatever its `//line` directives name.
- **A package.** One the type checker panics at without any body is left out: its calls are unresolved, `tool-error`, and so are the calls into it.
- **The process.** One that ends midway, as when it runs out of memory or stack, which Go cannot recover from, keeps the files it had answered. The calls of the others are unresolved, `tool-error`. It is not started again. One that ends before it answered a file leaves Go to name-based resolution.
- **The note.** The layer's note says how many calls in how many files got no answer, which packages were left out and how many places have no may edges, each with one example and its error.

## May edges: dispatch through an interface

A call of an interface method may run, by dispatch, the method of any type that implements the interface. Go has no subclassing, so an interface is its only dispatch: a type is "below" an interface when it implements it ([CODE_GRAPH.md](../../../docs/CODE_GRAPH.md), "The first may edges are dispatch to an override"). The helper, [gotypes.go](gotypes.go), lists the candidates; [go.rs](../../../rust/tools/src/go.rs) maps each to a node, as it maps a must edge.

- A call `x.m(..)` whose selection `go/types` gives is a method of an interface type, the repo's or another package's such as `fmt.Stringer`, gets a may edge, rule `override`, to the method `m` of each repo-declared named type `T` where `T` or `*T` implements that interface (`types.Implements`). The method is the one `T`'s method set picks, a method promoted from an embedded type included.
  - Example: `type Shape interface{ Area() float64 }`, `func (c Circle) Area() float64` and `func (q *Square) Area() float64`; then `s.Area()` on `s Shape` keeps its must edge to `Shape.Area` and gets may edges to `Circle.Area` and `Square.Area`.
  - A call of a standard-library interface method, such as `s.String()` on `s fmt.Stringer`, stays external and gets a may edge to each repo type's `String` that implements it.
- The call keeps its state: a repo interface method stays resolved with its must edge; an external one stays external.
- The candidates are deduplicated, and the call's own must-edge node is never also a may edge. A candidate whose declaration is no node, or several, is dropped, as is one declared outside the repo or a method of an embedded interface.
- The candidate types are the named types declared in the repo's files, at package level or in a function, of every package one `go list` lays out, so all are checked before any call is answered. Which of them implement an interface is computed once per interface per run.
- Edge cases, each with no may edge: a call on a concrete type; a type with no method of that name, or one of another type; a call on a value of a type parameter; a method expression `Shape.Area(s)`; a call `go/types` gives no answer for. A call whose interface method is in the repo but is no one node is unresolved and keeps its may edges.
- A generic type is checked through its origin, its instantiations are not enumerated: `Box[T]` with `Get() T` does not implement `interface{ Get() int }`.

The coverage test compares the functions, calls and fields with Go's own parser, `go/parser`, through [go_ground_truth.go](../../../tests/benchmark/go_ground_truth.go).

## Why a call is unresolved

Type-based resolution gives each unresolved call the reason `go/types`' own facts at the call give ([CODE_GRAPH.md, "The three states of a call site"](../../../docs/CODE_GRAPH.md#the-three-states-of-a-call-site)). The helper, [gotypes.go](gotypes.go), decides it and passes it in its answer; [go.rs](../../../rust/tools/src/go.rs) stores it:

| Reason | `go/types`' fact |
|---|---|
| `indirect` | The name's object is a `*types.Var` that no package-level declaration binds: a local, a parameter or a field, as `f(...)` of a parameter `f`; or the callee is no name and no type, as a call's result, an element, `(*p)` or a function literal |
| `untyped-receiver` | It names no object for the member, and the type of the value before the dot is invalid, as a variable of a type from a module not on disk |
| `no-declaration` | It names no object for the name and the value before any dot has a type, or is a package's name, one it could not import included; or the callee is a type that declares nothing, as `[]byte` or `func()`; or it has no call at the place, as in a file the build leaves out |
| `tool-error` | It reports an error inside the call; or the helper failed at the call or its file, or ended before it answered it ([When the helper fails](#when-the-helper-fails)); or a file of the call's package, or of the declaration's, is missing or cannot be parsed; or the package has errors and the answer is a predeclared name in a file with a dot import, or a promoted method |
| `ambiguous` | Several nodes of the declaration's name hold its line alike |

- Edge case: a conversion to a type that has a declaration but is no name, as `(*T)(x)`, states no reason; neither does a declaration in the repo that no node holds. None of the reasons is true of them.
- A declaration outside the repo is external, so Go states no `outside-type-only`.
