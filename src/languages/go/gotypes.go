// The Go helper code-graph carries for type-based resolution (trustmybot/tmb#352): Go's own type checker, go/types, answers
// for every call of a repo's Go files, and for every other use of a name one of them declares. It uses only Go's standard library and the user's own `go`:
// `go list` names each package's files and imports under the default build configuration, and
// go/types checks them from source, the dependencies too. It runs no code of the repo and
// downloads nothing: the caller sets GOPROXY=off, so a module not already on disk is not found,
// and what depends on it is unresolved.
//
// Which files are loaded: each module's packages and their tests, as the go command lays them out when
// it runs in the module's folder: in the workspace of the nearest go.work of the repo at or above it,
// when that one uses the module, else on its own (layOuts). Then, per folder, the .go files
// no module loaded that the default build configuration keeps, read through go/build's MatchFile
// with the build context the go command reports: they are listed by name, `go list <files>`, which
// the go command loads as one package, command-line-arguments ("go help packages"), with their tests.
// When `go list` reports that the files belong to no module, they are checked from source like any
// other package; when it reports a module, they are not answered, since a module's files are only
// answered as that module lays them out. A folder whose files do not form one package, as with two
// package names, keeps the type checker's answers that hold and is otherwise unresolved; it is no
// package the type checker could not check at all.
//
// A path of the repo's copy may have a file elsewhere on disk stand in for it, as each file of a
// vendored package has: the variable CODE_GRAPH_GO_OVERLAY names the file that says so, in the form
// of the go command's -overlay ("go help build"), which is given it. Such a file is outside the repo.
//
// Usage: gotypes <go> <repo dir> <mark>, where <go> is the `go` that lays the packages out: the one
// that built the helper. It writes one JSON value a line on stdout, each line starting with <mark>,
// so that nothing else printed there is taken for an answer:
//
//	{"file": file, "calls": [{"file", "pos", "off", "line", "name", "callee", "kind", "answer", "may"}],
//	 "reads": [{"pos", "to"}], "fields": [{"pos", "file", "holder"}]}
//	                                             every call, read and field of one file, once the file is answered
//	{"file": file, "lost": error}                a file it failed at: no call of it has an answer
//	{"unread": package, "error": error}          a package it failed at, its declarations too
//	{"may": what, "error": error}                a question for may edges it failed at
//	{"cannotCheck": what}                        see below
//	{"end": {"go": "go1.27.4", "modules": [dir, ...], "errors": n, "firstErrors": [...], "loaded": [file, ...]}}
//	                                             the last line: every file has its line
//
// What it fails at costs a place or a file, never the repo ("When the helper fails", README.md): a
// panic while it answers a call leaves that call unresolved, with "error" set on it; one while the
// type checker reads a package has the package checked again without the function bodies of the files
// it panics at, so their declarations still answer the calls of other files.
//
// A call is every ast.CallExpr of a loaded file of the repo, a conversion included ("Calls",
// "Conversions"). Its pos is where the name it calls is written, in UTF-16 units of the file's
// text, else where the call starts; off is the same place in bytes. Its answer is one of:
//
//	{"repo": {"file", "line", "name", "what"}}  the declaration, in a file of the repo
//	{"external": what}                           a declaration outside the repo, or predeclared
//	{"own": true}                                 the code of a function literal of the call's own
//	                                              function declaration (ownLiterals)
//	{"unresolved": why, "reason": reason}         no answer
//
// An answer is no answer while the type checker reports an error inside the call, or when the
// declaration's package could not be checked without errors. An unresolved answer, and a repo
// answer whose declaration is a variable, a parameter or a field, carries the reason the type
// checker's facts give (README.md, "Why a call is unresolved"); none when no reason is true of them.
//
// A call of an interface method, x.m(..) with x of an interface type, the repo's or another
// package's, also lists in may each repo method it may run by dispatch, as {"file", "line", "name",
// "what"}: the method m of each repo type that implements the interface (implementers). It is
// absent when there is none, and for any other call.
//
// A read is any other use of a name whose declaration in the repo go/types gives as a node may be one:
// a package-level var, const, func or type, a type declared in a function, or a method, which is then
// a method value or a method expression. Its pos is where the name is written, as a call's is, and
// "to" is the declaration, as a "repo" answer's. The variable an element of which is called, the
// `hooks` of `hooks[0]()`, is read. One in a package with a file missing, or where the type checker
// reports an error, is left out.
//
// A field is a use of a name that go/types gives as a field of a struct type declared at package level in
// the repo, and that is not called: the x of v.x and of T{x: v}. Its pos is where the name is written,
// file is where the struct is declared, and holder the type declared as that struct: of a promoted
// field the one embedded, and of a generic type's the type itself. One is left out where a read is.
//
// cannotCheck names a package the type checker could not check at all, or a module or a workspace
// `go list` could not lay out at all, with why. The files of such a module are lost, as are those
// `go list` laid out with such a package; those of such a workspace are checked module by module.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/build"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// How many errors are kept in full, for a reader.
const keptErrors = 20

// The code go/types gives an error when a file needs a newer Go than the type checker knows, read
// from a types.Error as go/types' own documentation of the field says a tool may read it
// (go/types, api.go, Error.go116code; internal/types/errors, codes.go, TooNew). The type checker
// then "may produce spurious errors or fail to report real errors" (the same).
const tooNewCode = 151

// One package as `go list -json` names it.
type listed struct {
	ImportPath string
	Dir        string
	Name       string
	GoFiles    []string
	Imports    []string
	ImportMap  map[string]string
	ForTest    string
	Standard   bool
	Module     *struct {
		Dir       string
		Main      bool
		GoVersion string
	}
	Error *struct{ Pos, Err string }
}

type declared struct {
	File string `json:"file"`
	Line int    `json:"line"`
	Name string `json:"name"`
	What string `json:"what"`
}

type answer struct {
	Repo       *declared `json:"repo,omitempty"`
	External   string    `json:"external,omitempty"`
	Own        bool      `json:"own,omitempty"`
	Unresolved string    `json:"unresolved,omitempty"`
	// Why the call has no target: one of UNRESOLVED_REASONS (contract.ts); empty when none is stated.
	Reason string `json:"reason,omitempty"`
}

type call struct {
	File string `json:"file"`
	Pos  int    `json:"pos"`
	Off  int    `json:"off"`
	Line int    `json:"line"`
	Name string `json:"name"`
	// How the callee is written: a name (f), through a package's name (pkg.F), a selector (x.f), or other.
	Callee string `json:"callee"`
	Kind   string `json:"kind"`
	Answer answer `json:"answer"`
	// The repo's methods a call of an interface method may run by dispatch (implementers); absent when none.
	May []declared `json:"may,omitempty"`
	// What the helper failed with at this call, which then has no answer.
	Error string `json:"error,omitempty"`
}

// A use of a name that is no call, and its declaration in the repo.
type read struct {
	Pos int      `json:"pos"`
	To  declared `json:"to"`
	off int
}

// A use of a field, and where the repo declares it.
type field struct {
	Pos    int    `json:"pos"`
	File   string `json:"file"`
	Holder string `json:"holder"`
	off    int
}

// The last line: what the run read.
type output struct {
	Go          string   `json:"go"`
	Modules     []string `json:"modules"`
	Errors      int      `json:"errors"`
	FirstErrors []string `json:"firstErrors"`
	Loaded      []string `json:"loaded"`
}

// One line of the output; see the usage above.
type line struct {
	File        string  `json:"file,omitempty"`
	Calls       *[]call `json:"calls,omitempty"`
	Reads       []read  `json:"reads,omitempty"`
	Fields      []field `json:"fields,omitempty"`
	Lost        string  `json:"lost,omitempty"`
	Unread      string  `json:"unread,omitempty"`
	May         string  `json:"may,omitempty"`
	Error       string  `json:"error,omitempty"`
	CannotCheck string  `json:"cannotCheck,omitempty"`
	End         *output `json:"end,omitempty"`
}

// A checked package: its types, its syntax and info when it is the repo's, and whether checking it
// or what it imports reported an error.
type checked struct {
	pkg   *types.Package
	files []*ast.File
	info  *types.Info
	errs  []types.Error
	// Whether a file of it is missing or cannot be parsed, so a declaration may be missing.
	incomplete bool
	// Whether checking it, or anything it imports, reported an error.
	broken bool
	// The files the type checker panicked at, by path, each with the panic: none of their calls has an answer.
	lost map[string]string
}

type run struct {
	// The go command that lays the packages out.
	gocmd string
	// The file of stand-ins, "" for none, and what it says: by path, the file on disk to read.
	overlay  string
	standIns map[string]string
	// What each line of the output starts with.
	mark       string
	root       string
	fset       *token.FileSet
	out        *output
	byID       map[string]*listed
	done       map[string]*checked
	incomplete map[*types.Package]bool
	seen       map[string]bool
	// How many times something could not be checked at all.
	cannot int
	// The last of them, and why.
	why string
	// Whether one was a package of the standard library, which every module's packages rest on.
	noStd bool
	// The repo's folders whose go.mod holds the packages being answered, by path.
	own map[string]bool
	// The folder of the last `go list`, which its error places are relative to.
	listed string
	// The go.work file each module of a workspace was laid out with, by the module's folder.
	works map[string]string
	// Whether the files being checked are a folder's files that no module holds.
	noModule bool
	// The standard library's packages that are checked: the same for every module, as one `go` reads
	// them all under one build configuration.
	std map[string]*checked
	// The type declared as the struct that declares each field of the repo, by the place of the field's name.
	holders map[token.Pos]string
	// The repo's named types of the packages one `go list` laid out, the candidates of dispatch
	// (implementers), and, per interface, those that implement it.
	repoTypes  []*types.Named
	implements map[*types.Interface][]*types.Named
}

func main() {
	if len(os.Args) != 4 {
		fmt.Fprintln(os.Stderr, "usage: gotypes <go> <repo dir> <mark>")
		os.Exit(2)
	}
	root, err := filepath.Abs(os.Args[2])
	if err == nil {
		root, err = filepath.EvalSymlinks(root)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	out := &output{Go: runtime.Version(), Modules: []string{}, FirstErrors: []string{}, Loaded: []string{}}
	r := &run{gocmd: os.Args[1], mark: os.Args[3], root: root, fset: token.NewFileSet(), out: out, incomplete: map[*types.Package]bool{}, seen: map[string]bool{}, std: map[string]*checked{}, works: map[string]string{}, holders: map[token.Pos]string{}}
	if r.overlay = os.Getenv("CODE_GRAPH_GO_OVERLAY"); r.overlay != "" {
		var said struct{ Replace map[string]string }
		text, err := os.ReadFile(r.overlay)
		if err == nil {
			err = json.Unmarshal(text, &said)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		r.standIns = said.Replace
	}
	files := moduleFiles(root)
	for _, l := range r.layOuts(files) {
		for _, dir := range l.modules {
			out.Modules = append(out.Modules, r.at(dir))
		}
		r.modules(l, files)
	}
	r.outside()
	sort.Strings(out.Loaded)
	r.write(line{End: out})
}

// Writes one line of the output, in one write. It starts on a line of its own whatever was printed before it.
func (r *run) write(l line) {
	text, err := json.Marshal(l)
	if err == nil {
		_, err = os.Stdout.WriteString("\n" + r.mark + " " + string(text) + "\n")
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// Runs one step, and returns what it panicked with, in one line, or "". What ends the whole process,
// such as a stack or a memory that runs out, is no panic: the lines written before it stand.
func guarded(step func()) (failure string) {
	defer func() {
		if p := recover(); p != nil {
			failure, _, _ = strings.Cut(strings.TrimSpace(fmt.Sprint(p)), "\n")
			if failure == "" {
				failure = "a panic with no message"
			}
		}
	}()
	step()
	return ""
}

// The .go files of each of the repo's modules that has one, by the module's folder: a file is in the
// module of the nearest go.mod at or above it ("Modules, packages, and versions", Go Modules Reference).
func moduleFiles(root string) map[string][]string {
	files := map[string][]string{}
	filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() && strings.HasSuffix(p, ".go") {
			if dir := nearest(root, filepath.Dir(p), "go.mod"); dir != "" {
				files[dir] = append(files[dir], p)
			}
		}
		return nil
	})
	return files
}

// The nearest folder at or above dir, up to the repo's root, that holds a file of the name; "" for none.
func nearest(root, dir, name string) string {
	for {
		if info, err := os.Stat(filepath.Join(dir, name)); err == nil && !info.IsDir() {
			return dir
		}
		if dir == root || dir == filepath.Dir(dir) {
			return ""
		}
		dir = filepath.Dir(dir)
	}
}

// Modules one `go list` lays out: those of the workspace of the go.work file work, or one on its own.
type layOut struct {
	work    string
	modules []string
}

// How the go command lays each module out when it runs in the module's folder ("Workspaces", Go
// Modules Reference): it takes the nearest go.work at or above the folder. When that one uses the
// module, the workspace lays it out, with the other modules it does. When it does not, the go command
// lists the module only outside the workspace, so the module is laid out on its own, as is one below
// no go.work. A go.work above the repo is never read.
func (r *run) layOuts(files map[string][]string) []layOut {
	dirs := make([]string, 0, len(files))
	for dir := range files {
		dirs = append(dirs, dir)
	}
	sort.Strings(dirs)
	var outs []layOut
	uses := map[string]map[string]bool{}
	at := map[string]int{}
	for _, dir := range dirs {
		space := nearest(r.root, dir, "go.work")
		if space != "" && uses[space] == nil {
			uses[space] = r.usedBy(space)
		}
		if !uses[space][dir] {
			outs = append(outs, layOut{"off", []string{dir}})
			continue
		}
		i, ok := at[space]
		if !ok {
			i = len(outs)
			at[space] = i
			outs = append(outs, layOut{work: filepath.Join(space, "go.work")})
		}
		outs[i].modules = append(outs[i].modules, dir)
	}
	return outs
}

// The folders the go.work file in dir uses, as the go command reads it.
func (r *run) usedBy(dir string) map[string]bool {
	used := map[string]bool{}
	text, said, err := r.goCommand(dir, "off", "work", "edit", "-json", filepath.Join(dir, "go.work"))
	var file struct{ Use []struct{ DiskPath string } }
	if err == nil {
		err = json.Unmarshal(text, &file)
	}
	if err != nil {
		if said == "" {
			said = err.Error()
		}
		r.noWorkspace(dir, said)
		return used
	}
	for _, use := range file.Use {
		path := filepath.FromSlash(use.DiskPath)
		if !filepath.IsAbs(path) {
			path = filepath.Join(dir, path)
		}
		used[filepath.Clean(path)] = true
	}
	return used
}

// A path of the repo as the output names it.
func (r *run) at(path string) string {
	rel, _ := filepath.Rel(r.root, path)
	return filepath.ToSlash(rel)
}

// Records a workspace the go command cannot load.
func (r *run) noWorkspace(dir, why string) {
	r.cannotCheck("the workspace at "+r.at(dir)+", so each of its modules is checked on its own", why)
}

func (r *run) error(msg string) {
	r.out.Errors++
	if len(r.out.FirstErrors) < keptErrors {
		r.out.FirstErrors = append(r.out.FirstErrors, msg)
	}
}

// Records what the type checker could not check at all, and why: an error too.
func (r *run) cannotCheck(what, why string) {
	r.error(fmt.Sprintf("%s: %s", what, why))
	if r.cannot < keptErrors {
		r.write(line{CannotCheck: fmt.Sprintf("%s: %s", what, why)})
	}
	r.cannot++
	r.why = fmt.Sprintf("%s: %s", what, why)
}

// The code go/types gives an error; 0 when it gives none.
func errorCode(e types.Error) int64 {
	f := reflect.ValueOf(e).FieldByName("go116code")
	if !f.IsValid() || f.Kind() != reflect.Int {
		return 0
	}
	return f.Int()
}

// What the go command prints in dir with the workspace file work, or "off", and what it says on stderr.
func (r *run) goCommand(dir, work string, args ...string) ([]byte, string, error) {
	cmd := exec.Command(r.gocmd, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GOWORK="+work)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	text, err := cmd.Output()
	// A line that says what it would fetch is no error, and nothing is fetched.
	var said []string
	for _, line := range strings.Split(strings.TrimSpace(stderr.String()), "\n") {
		if !strings.HasPrefix(line, "go: downloading ") {
			said = append(said, line)
		}
	}
	return text, strings.Join(said, "\n"), err
}

// What `go list` prints, with the stand-ins the run has.
func (r *run) goList(dir, work string, args ...string) ([]byte, string, error) {
	list := func(flags ...string) ([]byte, string, error) {
		return r.goCommand(dir, work, append(append([]string{"list"}, flags...), args...)...)
	}
	if r.overlay == "" {
		return list()
	}
	text, said, err := list("-overlay=" + r.overlay)
	if err != nil && len(text) == 0 {
		// The go command lists nothing when the vendored modules are not those go.mod requires, as
		// after an update not vendored yet: the module cache may hold them.
		if again, _, err := list("-mod=readonly"); err == nil {
			return again, "", nil
		}
	}
	return text, said, err
}

// Checks the modules one `go list` lays out, and answers the calls of their files.
func (r *run) modules(l layOut, files map[string][]string) {
	dir := l.modules[0]
	if l.work != "off" {
		dir = filepath.Dir(l.work)
	}
	args := []string{"-e", "-json", "-deps", "-test"}
	r.own = map[string]bool{}
	for _, module := range l.modules {
		// "./..." does not reach into another module ("go help packages").
		pattern := "./..."
		if rel, _ := filepath.Rel(dir, module); rel != "." {
			pattern = "./" + filepath.ToSlash(rel) + "/..."
		}
		args = append(args, pattern)
		r.own[r.at(module)] = true
	}
	text, said, err := r.goList(dir, l.work, args...)
	if err == nil || len(text) > 0 {
		for _, module := range l.modules {
			r.works[module] = l.work
		}
		r.answerListed(dir, text)
		return
	}
	if l.work != "off" {
		// One module the go command cannot read stops it for the whole workspace.
		r.noWorkspace(dir, said)
		for _, module := range l.modules {
			r.modules(layOut{"off", []string{module}}, files)
		}
		return
	}
	// `go list` laid out nothing, as for a module that needs a newer Go: no package of it is checked.
	what := "the module at " + r.at(dir)
	r.cannotCheck(what, said)
	for _, file := range files[dir] {
		r.lose(r.at(file), notChecked(what, said))
	}
}

// Why a file has no answers when what holds it could not be checked at all.
func notChecked(what, why string) string { return fmt.Sprintf("could not check %s: %s", what, why) }

// Records a file that gets no answers, with why.
func (r *run) lose(rel, why string) {
	if !r.seen[rel] {
		r.seen[rel] = true
		r.write(line{File: rel, Lost: why})
	}
}

// Checks the packages one `go list -json -deps` in dir laid out, and answers the calls of the repo's own.
func (r *run) answerListed(dir string, text []byte) {
	r.listed = dir
	r.byID = map[string]*listed{}
	r.done = map[string]*checked{}
	var order []*listed
	dec := json.NewDecoder(bytes.NewReader(text))
	for {
		p := &listed{}
		if err := dec.Decode(p); err == io.EOF {
			break
		} else if err != nil {
			r.error(fmt.Sprintf("go list in %s: %v", dir, err))
			return
		}
		r.byID[p.ImportPath] = p
		order = append(order, p)
	}
	cannot := r.cannot
	// Every package is checked before any call is answered, so a call's dispatch candidates are the
	// repo's types of all of them (implementers).
	for _, p := range order {
		if r.ownPackage(p) {
			r.check(p.ImportPath)
		}
	}
	if failure := guarded(r.collectRepoTypes); failure != "" {
		r.write(line{May: "the repo's types", Error: failure})
	}
	// Each file of the repo is answered once: in its package, else in the package its tests make.
	for _, p := range order {
		if !r.ownPackage(p) {
			continue
		}
		c := r.check(p.ImportPath)
		for _, f := range c.files {
			abs := r.fset.File(f.FileStart).Name()
			rel, ok := r.rel(abs)
			if !ok || r.seen[rel] {
				continue
			}
			if r.cannot > cannot || r.noStd {
				// The type checker's answers beside a package it could not check may be wrong ones.
				r.lose(rel, notChecked("a package it is checked with", r.why))
				continue
			}
			r.seen[rel] = true
			r.out.Loaded = append(r.out.Loaded, rel)
			r.answerFile(rel, abs, f, c)
		}
	}
}

// A package of the repo's own modules, or of a folder's files no module holds, not the program
// `go test` writes to run a package's tests.
func (r *run) ownPackage(p *listed) bool {
	if p.Standard {
		return false
	}
	if r.noModule {
		if p.Module != nil {
			return false
		}
		if _, in := r.rel(p.Dir); p.Dir == "" || !in {
			return false
		}
	} else if p.Module == nil || !p.Module.Main || !r.own[r.at(p.Module.Dir)] {
		// A package another module holds is answered where that module is laid out.
		return false
	}
	return !(p.Name == "main" && p.ForTest == "" && strings.HasSuffix(p.ImportPath, ".test"))
}

// Checks, per folder, the Go files no module loaded that the default build configuration keeps,
// as the go command loads a list of files: one package, command-line-arguments ("go help packages").
func (r *run) outside() {
	var dirs []string
	filepath.WalkDir(r.root, func(p string, d os.DirEntry, err error) error {
		if err == nil && d.IsDir() {
			dirs = append(dirs, p)
		}
		return nil
	})
	sort.Strings(dirs)
	var ctxt *build.Context
	r.noModule = true
	defer func() { r.noModule = false }()
	for _, dir := range dirs {
		names := r.unseenGoFiles(dir)
		if len(names) == 0 {
			continue
		}
		if ctxt == nil {
			if ctxt = r.buildContext(dir); ctxt == nil {
				return
			}
		}
		var kept []string
		for _, name := range names {
			// A file named on `go list`'s command line is loaded whatever its build constraints say, so
			// the files the default build configuration leaves out are not named.
			if ok, err := ctxt.MatchFile(dir, name); err == nil && ok {
				kept = append(kept, filepath.Join(dir, name))
			}
		}
		if len(kept) == 0 {
			continue
		}
		// The files of a module that its packages leave out, as those in testdata, import what it does.
		// Files no module holds are in no workspace either.
		work := "off"
		if in, ok := r.works[nearest(r.root, dir, "go.mod")]; ok {
			work = in
		}
		text, said, err := r.goList(dir, work, append([]string{"-e", "-json", "-deps", "-test"}, kept...)...)
		if err != nil && len(text) == 0 {
			// Its calls are unresolved; the rest of the repo keeps its answers.
			rel, _ := filepath.Rel(r.root, dir)
			r.error(fmt.Sprintf("go list of the files in %s: %s", filepath.ToSlash(rel), said))
			continue
		}
		r.answerListed(dir, text)
	}
}

// The .go files of a folder that no module loaded, by name.
func (r *run) unseenGoFiles(dir string) []string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") {
			continue
		}
		if rel, ok := r.rel(filepath.Join(dir, e.Name())); ok && !r.seen[rel] {
			names = append(names, e.Name())
		}
	}
	return names
}

// The build context the go command loads packages with, as `go list` reports it (its template's
// context function), for go/build to say which files the default build configuration keeps; nil when
// it does not say.
func (r *run) buildContext(dir string) *build.Context {
	const sep = "\x1f"
	format := strings.Join([]string{"{{context.GOOS}}", "{{context.GOARCH}}", "{{context.CgoEnabled}}", "{{context.Compiler}}",
		`{{join context.BuildTags ","}}`, `{{join context.ToolTags ","}}`, `{{join context.ReleaseTags ","}}`}, sep)
	text, said, err := r.goList(dir, "off", "-e", "-f", format, "unsafe")
	fields := strings.Split(strings.TrimSpace(string(text)), sep)
	if err != nil || len(fields) != 7 {
		r.error(fmt.Sprintf("go list gave no build context: %s", said))
		return nil
	}
	tags := func(s string) []string {
		if s == "" {
			return nil
		}
		return strings.Split(s, ",")
	}
	ctxt := build.Default
	ctxt.GOOS, ctxt.GOARCH, ctxt.CgoEnabled, ctxt.Compiler = fields[0], fields[1], fields[2] == "true", fields[3]
	ctxt.BuildTags, ctxt.ToolTags, ctxt.ReleaseTags = tags(fields[4]), tags(fields[5]), tags(fields[6])
	return &ctxt
}

func (r *run) rel(abs string) (string, bool) {
	rel, err := filepath.Rel(r.root, abs)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

// Whether an error `go list` places at pos, as "file:line:column", is at a //go:embed directive: no file
// matches its pattern, since the repo's copy holds only its Go code. The directive gives a variable
// its value and never its type (package embed), so every declaration of the package still stands.
func (r *run) atEmbed(pos string) bool {
	parts := strings.Split(pos, ":")
	n := len(parts)
	if n < 3 {
		return false
	}
	at, err := strconv.Atoi(parts[n-2])
	file := strings.Join(parts[:n-2], ":")
	if !filepath.IsAbs(file) {
		file = filepath.Join(r.listed, file)
	}
	if other, ok := r.standIns[file]; ok {
		file = other
	}
	text, readErr := os.ReadFile(file)
	lines := strings.Split(string(text), "\n")
	return err == nil && readErr == nil && at >= 1 && at <= len(lines) && strings.HasPrefix(strings.TrimSpace(lines[at-1]), "//go:embed")
}

// Checks a package and what it imports, from source. A dependency's function bodies are not read:
// only its declarations can be named from the repo.
func (r *run) check(id string) *checked {
	if c, ok := r.done[id]; ok {
		return c
	}
	p := r.byID[id]
	if p != nil && p.Standard {
		if c, ok := r.std[id]; ok {
			r.done[id] = c
			return c
		}
	}
	c := &checked{}
	r.done[id] = c
	if p != nil && p.Standard {
		r.std[id] = c
	}
	if p == nil {
		c.broken, c.incomplete = true, true
		return c
	}
	if p.Error != nil && !r.atEmbed(p.Error.Pos) {
		c.broken, c.incomplete = true, true
		r.error(fmt.Sprintf("%s: %s", p.ImportPath, p.Error.Err))
	}
	own := r.ownPackage(p)
	mode := parser.SkipObjectResolution
	if own {
		mode |= parser.ParseComments
	}
	for _, name := range p.GoFiles {
		file := name
		if !filepath.IsAbs(file) {
			file = filepath.Join(p.Dir, name)
		}
		if other, ok := r.standIns[file]; ok {
			file = other
		}
		f, err := parser.ParseFile(r.fset, file, nil, mode)
		if err != nil {
			c.broken, c.incomplete = true, true
			r.error(err.Error())
		}
		if f != nil {
			c.files = append(c.files, f)
			if own {
				r.holdFields(f)
			}
		}
	}
	// Whether the type checker reported an error as it checked, one that is left out below too.
	reported := false
	// The files whose function bodies this check leaves out.
	var emptied map[string]string
	conf := types.Config{
		IgnoreFuncBodies: !own,
		Importer: importerFunc(func(path string) (*types.Package, error) {
			if path == "unsafe" {
				return types.Unsafe, nil
			}
			dep := path
			if mapped, ok := p.ImportMap[path]; ok {
				dep = mapped
			}
			d := r.check(dep)
			if d.broken {
				c.broken = true
			}
			if d.pkg == nil {
				return nil, fmt.Errorf("package %s not found", path)
			}
			return d.pkg, nil
		}),
		Error: func(err error) {
			reported = true
			if te, ok := err.(types.Error); ok {
				// A file with no bodies uses none of its imports, and says so by a soft error: one that
				// leaves every declaration as it is (types.Error, Soft). It is no failure of the check.
				if _, out := emptied[r.place(te.Pos).Filename]; out && te.Soft {
					return
				}
				c.errs = append(c.errs, te)
			}
			c.broken = true
			r.error(err.Error())
		},
		Sizes: types.SizesFor("gc", runtime.GOARCH),
	}
	if p.Module != nil && p.Module.GoVersion != "" {
		conf.GoVersion = "go" + p.Module.GoVersion
	}
	path := p.ImportPath
	if i := strings.Index(path, " ["); i >= 0 {
		path = path[:i]
	}
	// Checks the package, the files `without` holds with no function bodies.
	importsBroken := c.broken
	attempt := func(without map[string]string) (pkg *types.Package, err error, failure string) {
		c.errs, c.broken, reported = nil, importsBroken, false
		emptied = without
		if own {
			c.info = &types.Info{Uses: map[*ast.Ident]types.Object{}, Defs: map[*ast.Ident]types.Object{}, Types: map[ast.Expr]types.TypeAndValue{}, Selections: map[*ast.SelectorExpr]*types.Selection{}}
		}
		files := make([]*ast.File, len(c.files))
		for i, f := range c.files {
			files[i] = f
			if _, ok := without[r.pathOf(f)]; ok {
				files[i] = declarationsOf(f)
			}
		}
		failure = guarded(func() { pkg, err = conf.Check(path, r.fset, files, c.info) })
		return
	}
	pkg, err, failure := attempt(nil)
	if failure != "" && own {
		pkg, err, failure = r.checkWithout(c, failure, attempt)
	}
	c.pkg = pkg
	if failure != "" {
		// Not even its declarations could be read: a file of it has no answer, and calls into it name nothing.
		c.pkg, c.broken, c.lost = nil, true, map[string]string{}
		for _, f := range c.files {
			c.lost[r.pathOf(f)] = failure
		}
		r.error(fmt.Sprintf("%s: %s", path, failure))
		r.write(line{Unread: path, Error: failure})
		return c
	}
	cannot := r.cannot
	// A package the type checker could not check at all: it gave no package; it returned an error it
	// never reported, as Check reports each error it finds while it checks to Config.Error and
	// returns the first ("Config.Check", "Config.Error"), so that one stopped it before it checked;
	// or a file needs a newer Go than it knows.
	switch {
	case pkg == nil:
		c.broken = true
		r.cannotCheck(path, "the type checker gave no package")
	case err != nil && !reported:
		c.broken = true
		r.cannotCheck(path, err.Error())
	default:
		for _, e := range c.errs {
			if errorCode(e) == tooNewCode {
				r.cannotCheck(path, e.Msg)
				break
			}
		}
	}
	r.noStd = r.noStd || p.Standard && r.cannot > cannot
	if c.incomplete && c.pkg != nil {
		r.incomplete[c.pkg] = true
	}
	return c
}

// Checks a package again that the type checker panicked at, with the panic: each file is checked
// alone with its function bodies, the other files' left out, and those it panics at have theirs left
// out of the package. When no file alone panics, every body is left out.
func (r *run) checkWithout(c *checked, first string, attempt func(map[string]string) (*types.Package, error, string)) (*types.Package, error, string) {
	all := map[string]string{}
	for _, f := range c.files {
		all[r.pathOf(f)] = first
	}
	c.lost = map[string]string{}
	for _, f := range c.files {
		file := r.pathOf(f)
		others := map[string]string{}
		for other := range all {
			if other != file {
				others[other] = first
			}
		}
		if _, _, failure := attempt(others); failure != "" {
			c.lost[file] = failure
		}
	}
	if len(c.lost) > 0 && len(c.lost) < len(all) {
		if pkg, err, failure := attempt(c.lost); failure == "" {
			return pkg, err, ""
		}
	}
	c.lost = all
	return attempt(all)
}

// Notes the type that holds each field of the structs a file declares at package level ("Struct
// types"). An embedded field is at its type's name, as go/types places it.
func (r *run) holdFields(f *ast.File) {
	for _, d := range f.Decls {
		decl, ok := d.(*ast.GenDecl)
		if !ok {
			continue
		}
		for _, s := range decl.Specs {
			spec, ok := s.(*ast.TypeSpec)
			if !ok {
				continue
			}
			shape, ok := ast.Unparen(spec.Type).(*ast.StructType)
			if !ok {
				continue
			}
			for _, field := range shape.Fields.List {
				for _, name := range field.Names {
					r.holders[name.Pos()] = spec.Name.Name
				}
				if len(field.Names) > 0 {
					continue
				}
				t := field.Type
				if star, ok := t.(*ast.StarExpr); ok {
					t = star.X
				}
				if name := calleeName(t); name != nil {
					r.holders[name.Pos()] = spec.Name.Name
				}
			}
		}
	}
}

// The path of a parsed file on disk.
func (r *run) pathOf(f *ast.File) string { return r.fset.File(f.FileStart).Name() }

// Where a place is on disk. A `//line` directive, as in generated code, names another file and line,
// which the repo may not hold.
func (r *run) place(pos token.Pos) token.Position { return r.fset.PositionFor(pos, false) }

// A file with its declarations and no function bodies.
func declarationsOf(f *ast.File) *ast.File {
	out := *f
	out.Decls = make([]ast.Decl, len(f.Decls))
	for i, d := range f.Decls {
		out.Decls[i] = d
		if fd, ok := d.(*ast.FuncDecl); ok && fd.Body != nil {
			bodiless := *fd
			bodiless.Body = nil
			out.Decls[i] = &bodiless
		}
	}
	return &out
}

type importerFunc func(path string) (*types.Package, error)

func (f importerFunc) Import(path string) (*types.Package, error) { return f(path) }

// A generic function's instantiation, f[T], is f ("Instantiations").
func unindex(fun ast.Expr) ast.Expr {
	fun = ast.Unparen(fun)
	switch t := fun.(type) {
	case *ast.IndexExpr:
		return t.X
	case *ast.IndexListExpr:
		return t.X
	}
	return fun
}

// Whether a file imports a package with `.`, which declares its names in the file's block ("Import declarations").
func dotImports(f *ast.File) bool {
	for _, spec := range f.Imports {
		if spec.Name != nil && spec.Name.Name == "." {
			return true
		}
	}
	return false
}

// The name a call's callee is written with: `f`, the `f` of `x.f`, through parentheses and a
// generic function's type arguments ("Calls", "Instantiations"); nil when it is no name.
func calleeName(fun ast.Expr) *ast.Ident {
	switch t := ast.Unparen(unindex(fun)).(type) {
	case *ast.Ident:
		return t
	case *ast.SelectorExpr:
		return t.Sel
	}
	return nil
}

// Answers every call of one file, or says what it failed with.
func (r *run) answerFile(rel, abs string, f *ast.File, c *checked) {
	if why, ok := c.lost[abs]; ok {
		r.write(line{File: rel, Lost: why})
		return
	}
	var found []call
	var err error
	failure := guarded(func() { found, err = r.calls(rel, abs, f, c) })
	if err != nil {
		failure = err.Error()
	}
	if failure != "" {
		r.write(line{File: rel, Lost: failure})
		return
	}
	// The reads and the fields only add to the calls' answers, so those stand without them.
	var reads []read
	var fields []field
	if lost := guarded(func() { reads, fields = r.reads(abs, f, c) }); lost != "" {
		reads, fields = nil, nil
		r.write(line{May: rel + ", its reads", Error: lost})
	}
	r.write(line{File: rel, Calls: &found, Reads: reads, Fields: fields})
}

// Every use of a name of one file that is no call and whose declaration is in the repo, those of a field
// apart, in the order of the text.
func (r *run) reads(abs string, f *ast.File, c *checked) ([]read, []field) {
	if c.incomplete {
		return nil, nil
	}
	src, err := os.ReadFile(abs)
	if err != nil {
		return nil, nil
	}
	called := map[*ast.Ident]bool{}
	members := map[*ast.Ident]*ast.SelectorExpr{}
	var found []read
	var fields []field
	ast.Inspect(f, func(n ast.Node) bool {
		switch t := n.(type) {
		case *ast.CallExpr:
			ident := calleeName(t.Fun)
			_, isVar := c.info.Uses[ident].(*types.Var)
			if ident != nil && !(isVar && unindex(t.Fun) != ast.Unparen(t.Fun)) {
				called[ident] = true
			}
		case *ast.SelectorExpr:
			members[t.Sel] = t
		case *ast.Ident:
			to, holder := r.readOf(t, members[t], c)
			if to == nil || called[t] {
				break
			}
			off := r.place(t.Pos()).Offset
			if holder != "" {
				fields = append(fields, field{File: to.File, Holder: holder, off: off})
			} else {
				found = append(found, read{To: *to, off: off})
			}
		}
		return true
	})
	sort.SliceStable(found, func(i, j int) bool { return found[i].off < found[j].off })
	at := unitsOf(src)
	for i := range found {
		found[i].Pos = at(found[i].off)
	}
	sort.SliceStable(fields, func(i, j int) bool { return fields[i].off < fields[j].off })
	at = unitsOf(src)
	for i := range fields {
		fields[i].Pos = at(fields[i].off)
	}
	return found, fields
}

// The declaration in the repo a name names, when a node may be one, and for a field the type that
// holds it; member is the selector it is the last name of.
func (r *run) readOf(ident *ast.Ident, member *ast.SelectorExpr, c *checked) (*declared, string) {
	obj := c.info.Uses[ident]
	holder := ""
	switch o := obj.(type) {
	case nil:
		return nil, ""
	case *types.Func:
		obj = o.Origin()
	case *types.Var:
		if o.IsField() {
			obj = o.Origin()
			if holder = r.holders[obj.Pos()]; holder == "" {
				return nil, ""
			}
		}
	}
	kind := what(obj)
	if obj.Pkg() == nil || kind == "local" || r.incomplete[obj.Pkg()] {
		return nil, ""
	}
	for _, e := range c.errs {
		if e.Pos >= ident.Pos() && e.Pos <= ident.End() {
			return nil, ""
		}
	}
	// As for a call: a type with an error may hold the name nearer.
	if member != nil && c.broken {
		if s := c.info.Selections[member]; s != nil && len(s.Index()) > 1 {
			return nil, ""
		}
	}
	at := r.place(obj.Pos())
	rel, in := r.rel(at.Filename)
	if !in {
		return nil, ""
	}
	return &declared{File: rel, Line: at.Line, Name: obj.Name(), What: kind}, holder
}

// Turns places in bytes, asked in order, into places in UTF-16 units, as the graph counts them.
func unitsOf(src []byte) func(off int) int {
	units, done := 0, 0
	return func(off int) int {
		for done < off && done < len(src) {
			ru, size := utf8.DecodeRune(src[done:])
			done += size
			if ru >= 0x10000 {
				units += 2
			} else {
				units++
			}
		}
		return units
	}
}

// Every call of one file, with its answer.
func (r *run) calls(rel, abs string, f *ast.File, c *checked) ([]call, error) {
	src, err := os.ReadFile(abs)
	if err != nil {
		return nil, err
	}
	found := []call{}
	own := ownLiterals(f, c)
	ast.Inspect(f, func(n ast.Node) bool {
		ce, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		ident := calleeName(ce.Fun)
		at, name, callee := ce.Pos(), "", "other"
		if ident != nil {
			at, name, callee = ident.Pos(), ident.Name, "name"
		}
		if sel, ok := ast.Unparen(unindex(ce.Fun)).(*ast.SelectorExpr); ok {
			callee = "selector"
			if x, ok := ast.Unparen(sel.X).(*ast.Ident); ok {
				if _, isPkg := c.info.Uses[x].(*types.PkgName); isPkg {
					callee = "pkgname"
				}
			}
		}
		kind := "call"
		if tv, ok := c.info.Types[ce.Fun]; ok {
			if tv.IsType() {
				kind = "conversion"
			} else if tv.IsBuiltin() {
				kind = "builtin"
			}
		}
		p := r.place(at)
		var a answer
		failure := guarded(func() { a = r.answer(ce, ident, f, c, own) })
		if failure != "" {
			a = answer{Unresolved: "the helper failed at the call", Reason: toolError}
		}
		var may []declared
		if a.Repo != nil || a.External != "" {
			// The question only adds to the answer, so the answer stands without it.
			if lost := guarded(func() { may = r.implementers(ce, c) }); lost != "" {
				r.write(line{May: fmt.Sprintf("%s:%d", rel, p.Line), Error: lost})
			}
		}
		found = append(found, call{File: rel, Off: p.Offset, Line: p.Line, Name: name, Callee: callee, Kind: kind, Answer: a, May: may, Error: failure})
		return true
	})
	sort.Slice(found, func(i, j int) bool { return found[i].Off < found[j].Off })
	at := unitsOf(src)
	for i := range found {
		found[i].Pos = at(found[i].Off)
	}
	return found, nil
}

// The reasons a call has no target (UNRESOLVED_REASONS, contract.ts; README.md, "Why a call is unresolved").
const (
	indirect        = "indirect"
	untypedReceiver = "untyped-receiver"
	noDeclaration   = "no-declaration"
	toolError       = "tool-error"
)

// The type checker's answer for one call.
func (r *run) answer(ce *ast.CallExpr, ident *ast.Ident, f *ast.File, c *checked, own map[*types.Var]bool) answer {
	if c.incomplete {
		return answer{Unresolved: "a file of the call's package is missing or cannot be parsed", Reason: toolError}
	}
	for _, e := range c.errs {
		if e.Pos >= ce.Pos() && e.Pos < ce.End() {
			return answer{Unresolved: "the type checker reports an error in the call", Reason: toolError}
		}
	}
	if ident == nil {
		return answer{Unresolved: "the callee is no name", Reason: nameless(ce, c)}
	}
	obj := c.info.Uses[ident]
	if obj == nil {
		return answer{Unresolved: "the type checker names no declaration", Reason: undeclared(ce, c)}
	}
	if v, ok := obj.(*types.Var); ok && own[v] && ast.Unparen(ce.Fun) == ident {
		return answer{Own: true}
	}
	switch o := obj.(type) {
	case *types.Func:
		obj = o.Origin()
	case *types.Var:
		obj = o.Origin()
	}
	if obj.Pkg() == nil {
		// A name a failed dot import would have declared is found in the universe instead.
		if c.broken && dotImports(f) {
			return answer{Unresolved: "a predeclared name, in a file with a dot import, in a package with errors", Reason: toolError}
		}
		return answer{External: "predeclared"}
	}
	if r.incomplete[obj.Pkg()] {
		return answer{Unresolved: "a file of the declaration's package is missing or cannot be parsed", Reason: toolError}
	}
	// A promoted method or field is found through embedded fields; one whose type has an error
	// might have held the name at a shallower depth ("Selectors").
	if sel, ok := ast.Unparen(unindex(ce.Fun)).(*ast.SelectorExpr); ok && c.broken {
		if s := c.info.Selections[sel]; s != nil && len(s.Index()) > 1 {
			return answer{Unresolved: "a promoted method, in a package with errors", Reason: toolError}
		}
	}
	at := r.place(obj.Pos())
	rel, in := r.rel(at.Filename)
	if !in {
		return answer{External: what(obj)}
	}
	a := answer{Repo: &declared{File: rel, Line: at.Line, Name: obj.Name(), What: what(obj)}}
	// A variable no package-level declaration binds, a local, a parameter or a field, holds the
	// function the call runs: no node, and the call is of a value.
	if _, ok := obj.(*types.Var); ok && a.Repo.What != "var" {
		a.Reason = indirect
	}
	return a
}

// Why a call whose callee is no name has no target: a value, such as a call's result, an element
// or a function literal, is indirect; a type that declares nothing, such as []byte or func(), has no
// declaration. A conversion to a type with a declaration, as (*T)(x), states none: no reason is
// true of it.
func nameless(ce *ast.CallExpr, c *checked) string {
	tv, ok := c.info.Types[ce.Fun]
	if !ok || !tv.IsType() {
		return indirect
	}
	t := tv.Type
	for {
		p, ok := t.(*types.Pointer)
		if !ok {
			break
		}
		t = p.Elem()
	}
	switch t.(type) {
	case *types.Named, *types.Alias, *types.TypeParam, *types.Basic:
		return ""
	}
	return noDeclaration
}

// Why a call whose name the type checker names no declaration for has no target: a member of a
// value whose type it could not give (invalid), as one of a package it could not import, is
// untyped-receiver; any other name, one through a package's name included, has no declaration.
func undeclared(ce *ast.CallExpr, c *checked) string {
	sel, ok := ast.Unparen(unindex(ce.Fun)).(*ast.SelectorExpr)
	if !ok {
		return noDeclaration
	}
	if x, ok := ast.Unparen(sel.X).(*ast.Ident); ok {
		if _, isPkg := c.info.Uses[x].(*types.PkgName); isPkg {
			return noDeclaration
		}
	}
	if tv, ok := c.info.Types[sel.X]; ok && tv.Type != nil && tv.Type != types.Typ[types.Invalid] {
		return noDeclaration
	}
	return untypedReceiver
}

// What a declaration is: func, method, interface method, type, one declared in a function too,
// package-level var or const, or any other name (a local, a parameter, a type parameter, a field).
func what(obj types.Object) string {
	atPackage := obj.Parent() != nil && obj.Pkg() != nil && obj.Parent() == obj.Pkg().Scope()
	switch o := obj.(type) {
	case *types.Func:
		sig, _ := o.Type().(*types.Signature)
		if sig != nil && sig.Recv() != nil {
			if types.IsInterface(sig.Recv().Type()) {
				return "interface method"
			}
			return "method"
		}
		return "func"
	case *types.TypeName:
		if _, isParam := o.Type().(*types.TypeParam); !isParam {
			return "type"
		}
	case *types.Var:
		if atPackage {
			return "var"
		}
		if o.IsField() {
			return "field"
		}
	case *types.Const:
		if atPackage {
			return "const"
		}
	}
	return "local"
}

// The local variables of a file whose every call that runs code runs one function literal written
// in the same top-level function declaration, so the call runs code of its own named symbol
// (CODE_GRAPH.md, "A call proven to run code of its own named symbol is resolved, with no edge").
// A local variable is declared inside a function body and seen only there ("Declarations and
// scope"), so the whole function declaration holds every place it is given a value. It holds one
// literal when, over that declaration, it gets a value exactly once and that value is a function
// literal:
//   - declared with it, `x := func…` or `var x = func…`, one name and one value, and never assigned;
//   - or declared with no value, `var x func(…)`, one name, and assigned once, `x = func…`. A call
//     before that assignment calls a nil function, which panics and runs no code ("Calls").
//
// Nothing else may change it: its address is never taken (`&x`), it is never the operand of a
// selector (a method with a pointer receiver takes its address, "Calls"), of `++` or `--`, of an
// assignment operation, of an assignment of several values, or of a range clause. A function
// declaration the type checker reports an error in proves none, as its facts may be missing.
func ownLiterals(f *ast.File, c *checked) map[*types.Var]bool {
	proven := map[*types.Var]bool{}
	for _, d := range f.Decls {
		fd, ok := d.(*ast.FuncDecl)
		if !ok || fd.Body == nil || errorIn(c, fd) {
			continue
		}
		eligible := map[*types.Var]bool{}
		spoiled := map[*types.Var]bool{}
		values := map[*types.Var][]ast.Expr{}
		// The local variable a name refers to, or declares when declares is true.
		local := func(e ast.Expr, declares bool) *types.Var {
			id, ok := ast.Unparen(e).(*ast.Ident)
			if !ok {
				return nil
			}
			obj := c.info.Uses[id]
			if declares {
				obj = c.info.Defs[id]
			}
			v, _ := obj.(*types.Var)
			if v == nil || v.IsField() {
				return nil
			}
			return v
		}
		spoil := func(e ast.Expr) {
			if v := local(e, false); v != nil {
				spoiled[v] = true
			}
		}
		ast.Inspect(fd.Body, func(n ast.Node) bool {
			switch s := n.(type) {
			case *ast.AssignStmt:
				single := len(s.Lhs) == 1 && len(s.Rhs) == 1
				for _, l := range s.Lhs {
					if v := local(l, true); v != nil {
						if s.Tok == token.DEFINE && single {
							eligible[v] = true
							values[v] = append(values[v], s.Rhs[0])
						}
						continue
					}
					if v := local(l, false); v != nil {
						if s.Tok == token.ASSIGN && single {
							values[v] = append(values[v], s.Rhs[0])
						} else {
							spoiled[v] = true
						}
					}
				}
			case *ast.ValueSpec:
				if len(s.Names) == 1 && len(s.Values) <= 1 {
					if v := local(s.Names[0], true); v != nil {
						eligible[v] = true
						values[v] = append(values[v], s.Values...)
					}
				}
			case *ast.IncDecStmt:
				spoil(s.X)
			case *ast.RangeStmt:
				if s.Tok == token.ASSIGN {
					if s.Key != nil {
						spoil(s.Key)
					}
					if s.Value != nil {
						spoil(s.Value)
					}
				}
			case *ast.UnaryExpr:
				if s.Op == token.AND {
					spoil(s.X)
				}
			case *ast.SelectorExpr:
				spoil(s.X)
			}
			return true
		})
		for v := range eligible {
			if spoiled[v] || len(values[v]) != 1 {
				continue
			}
			if _, isLiteral := ast.Unparen(values[v][0]).(*ast.FuncLit); isLiteral {
				proven[v] = true
			}
		}
	}
	return proven
}

// Whether the type checker reports an error inside a declaration.
func errorIn(c *checked, d ast.Node) bool {
	for _, e := range c.errs {
		if e.Pos >= d.Pos() && e.Pos < d.End() {
			return true
		}
	}
	return false
}

// Lists the named types declared in the repo's files, of every package the current `go list` laid
// out and the type checker checked: each package-level type, and each type a function of the
// repo's own packages declares. An interface, and a type that is no named type, is none.
func (r *run) collectRepoTypes() {
	r.repoTypes, r.implements = nil, map[*types.Interface][]*types.Named{}
	seen := map[*types.TypeName]bool{}
	add := func(tn *types.TypeName) {
		if seen[tn] || tn.IsAlias() {
			return
		}
		seen[tn] = true
		named, ok := tn.Type().(*types.Named)
		if !ok || types.IsInterface(named) {
			return
		}
		if _, in := r.rel(r.place(tn.Pos()).Filename); !in {
			return
		}
		r.repoTypes = append(r.repoTypes, named)
	}
	ids := make([]string, 0, len(r.done))
	for id := range r.done {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		c := r.done[id]
		if c.pkg == nil {
			continue
		}
		scope := c.pkg.Scope()
		for _, name := range scope.Names() {
			if tn, ok := scope.Lookup(name).(*types.TypeName); ok {
				add(tn)
			}
		}
		if c.info == nil {
			continue
		}
		var local []*types.TypeName
		for _, obj := range c.info.Defs {
			if tn, ok := obj.(*types.TypeName); ok && tn.Parent() != scope {
				local = append(local, tn)
			}
		}
		sort.Slice(local, func(i, j int) bool { return local[i].Pos() < local[j].Pos() })
		for _, tn := range local {
			add(tn)
		}
	}
}

// The methods a call x.m(..) of an interface method may run by dispatch (CODE_GRAPH.md, "The first
// may edges are dispatch to an override"): for each repo type T where T or *T implements the
// interface x's type is, the method m T's method set picks, a promoted one included, when a file of
// the repo declares it and it is no interface's method. A generic type is checked through its
// origin, so one that implements the interface only through a type parameter is none. None for a
// call on a concrete type, a type parameter, or a method expression.
func (r *run) implementers(ce *ast.CallExpr, c *checked) []declared {
	sel, ok := ast.Unparen(unindex(ce.Fun)).(*ast.SelectorExpr)
	if !ok {
		return nil
	}
	s := c.info.Selections[sel]
	if s == nil || s.Kind() != types.MethodVal {
		return nil
	}
	if _, isParam := s.Recv().(*types.TypeParam); isParam {
		return nil
	}
	iface, ok := s.Recv().Underlying().(*types.Interface)
	if !ok {
		return nil
	}
	method, ok := s.Obj().(*types.Func)
	if !ok {
		return nil
	}
	impls, done := r.implements[iface]
	if !done {
		for _, named := range r.repoTypes {
			if types.Implements(named, iface) || types.Implements(types.NewPointer(named), iface) {
				impls = append(impls, named)
			}
		}
		r.implements[iface] = impls
	}
	var out []declared
	seen := map[string]bool{}
	for _, named := range impls {
		obj, _, _ := types.LookupFieldOrMethod(types.NewPointer(named), false, method.Pkg(), method.Name())
		fn, ok := obj.(*types.Func)
		if !ok {
			continue
		}
		fn = fn.Origin()
		if sig, _ := fn.Type().(*types.Signature); sig == nil || sig.Recv() == nil || types.IsInterface(sig.Recv().Type()) {
			continue
		}
		at := r.place(fn.Pos())
		rel, in := r.rel(at.Filename)
		if !in {
			continue
		}
		d := declared{File: rel, Line: at.Line, Name: fn.Name(), What: "method"}
		key := fmt.Sprintf("%s\x00%d\x00%s", d.File, d.Line, d.Name)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, d)
	}
	return out
}
