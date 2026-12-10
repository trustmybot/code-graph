"""The benchmark's ground truth for C and C++ (trustmybot/tmb#355): the compiler's own answer, through
libclang, clang's C API, for every translation unit of the repo's compile database.

Usage: python3 -I c_ground_truth.py <libclang library> <folder of the `clang` Python package, or "installed"> <repo root> <compile_commands.json>

It parses each file the database compiles, with the database's command for it, and writes one JSON
document:

  {"version": "clang version …",
   "units": [{"file", "errors", "first"}],          each unit the database names, its errors
   "functions": {path: ["start-end", …]},           each function in a file of the repo
   "fields": {path: ["start-end", …]},              each field in a file of the repo
   "calls": [{"file", "line", "col", "name", "owner", "construction", "targets": [{"file", "start", "end"}]}]}

A function, by CODE_GRAPH.md's "Node labels" and C11 6.9.1, C++ [dcl.fct.def.general] and
[expr.prim.lambda]: a function, a method, a constructor, a destructor, a conversion and a function
template that is defined, a deleted or defaulted one included ([dcl.fct.def.delete],
[dcl.fct.def.default]); a pure virtual method, which is a node though it has no body; and a lambda.
Its lines are its extent, from its first token, a template's `template` included, to its last.

A field, by CODE_GRAPH.md's "Node labels: cases", C11 6.7.2.1 and C++ [class.mem]: each named data
member of a struct, a union or a class that has a type node, one with a tag or a typedef name; a
static data member declared in its class, and not its definition outside it; and a variable of a
named C++ namespace, one in an unnamed namespace inside it included, that is a definition: an
`extern` declaration with no initial value is none. A bit-field with no name is none. The members of
a struct or a union with no name and no declarator are the fields of the type around it; with a
declarator, they are none. A member only a macro's expansion declares is none, and so is a member of a
type declared inside a function. Its lines are its
extent, from its first token to its last.

A call (CODE_GRAPH.md, "The three states of a call site") is a call expression whose callee's name is
written where the compiler puts it, and a `new T(…)`, at the name of T. An implicit construction,
conversion or operator is no call written in the file, nor is a cast, nor a call with neither a
name nor a declaration, as `(*f)(x)` or one a macro's body makes. `line` and `col` are where the
name is spelled, the column in UTF-8 bytes; a call written in a macro's body is spelled there, and
is counted once. `owner` is the innermost function around the call, "start-end", or "" outside
every function.

A call's targets are the nodes of the repo the compiler binds it to: every definition of the
declaration it names, across units, by clang's USR, which carries the file for an entity with
internal linkage; a pure virtual method's own declaration; and, for a construction, the class's
definition too, as the page's example resolves `new Cart` to `Cart`, and the class alone when the
compiler names no constructor, as a placement `new (p) T(…)` in a template does. A call through a
file-level variable, as `fp(x)` with `static int (*fp)(int);`, has that variable as its target, its
definition across units by USR, else its own declaration when that is not `extern`: a call resolves to a
file-level name whatever it holds. A call with no target in the repo reaches outside it, or a
function the repo declares and never defines.
"""

import ctypes
import json
import os
import shlex
import sys

LIBCLANG, CINDEX_DIR, ROOT, CDB = sys.argv[1:5]
if CINDEX_DIR != "installed":
    sys.path.insert(0, CINDEX_DIR)
from clang import cindex  # noqa: E402

cindex.Config.set_library_file(LIBCLANG)
K = cindex.CursorKind
ROOT = os.path.realpath(ROOT) + os.sep

FUNCTION_KINDS = {K.FUNCTION_DECL, K.CXX_METHOD, K.CONSTRUCTOR, K.DESTRUCTOR, K.CONVERSION_FUNCTION, K.FUNCTION_TEMPLATE}
NAME_KINDS = {K.DECL_REF_EXPR, K.MEMBER_REF_EXPR, K.OVERLOADED_DECL_REF}
CLASS_KINDS = {K.STRUCT_DECL, K.CLASS_DECL, K.UNION_DECL, K.CLASS_TEMPLATE, K.CLASS_TEMPLATE_PARTIAL_SPECIALIZATION}
FILE_LEVEL = {K.TRANSLATION_UNIT, K.NAMESPACE, K.LINKAGE_SPEC}
# KeepGoing: a unit with an error is still parsed to its end, as an editor's clangd does.
PARSE_OPTIONS = 0x200

lib = cindex.conf.lib
lib.clang_getSpellingLocation.argtypes = [cindex.SourceLocation, ctypes.POINTER(cindex.c_object_p), ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint)]
lib.clang_getSpellingLocation.restype = None
lib.clang_getClangVersion.restype = cindex._CXString
lib.clang_getClangVersion.errcheck = cindex._CXString.from_result


def spelling(loc):
    """Where a location's characters are written: file, line, byte column (1-based)."""
    f = cindex.c_object_p()
    line, col, off = ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint()
    lib.clang_getSpellingLocation(loc, ctypes.byref(f), ctypes.byref(line), ctypes.byref(col), ctypes.byref(off))
    if not f:
        return None
    return os.path.realpath(cindex.File(f).name), line.value, col.value


def rel(path):
    return path[len(ROOT):] if path is not None and path.startswith(ROOT) else None


def extent(cursor):
    """A cursor's place in the repo: relative file and lines; None outside it."""
    e = cursor.extent
    if e.start.file is None:
        return None
    r = rel(os.path.realpath(e.start.file.name))
    return None if r is None else {"file": r, "start": e.start.line, "end": e.end.line}


line_cache = {}


def token_at(path, line, col):
    """The name written at a place, read from the file the compiler read."""
    if path not in line_cache:
        try:
            with open(path, "rb") as fh:
                line_cache[path] = fh.read().split(b"\n")
        except OSError:
            line_cache[path] = []
    lines = line_cache[path]
    if line - 1 >= len(lines):
        return ""
    text = lines[line - 1][col - 1 :]
    n = 0
    while n < len(text) and (chr(text[n]).isalnum() or text[n] in b"_~"):
        n += 1
    return text[:n].decode("utf-8", "replace")


def callee_name_cursor(call):
    """The cursor naming the callee: the first name reference under the call, outside its arguments."""
    stack = list(call.get_children())[:1]
    while stack:
        c = stack.pop(0)
        if c.kind in NAME_KINDS:
            return c
        if c.kind in (K.UNEXPOSED_EXPR, K.PAREN_EXPR):
            stack = list(c.get_children())[:1] + stack
    return None


def is_function(c):
    if c.kind == K.LAMBDA_EXPR:
        return True
    if c.kind not in FUNCTION_KINDS:
        return False
    return c.is_definition() or (c.kind == K.CXX_METHOD and c.is_pure_virtual_method())


def file_level_variable(c):
    """A variable declared outside every function and class: a name of the file."""
    return c is not None and c.kind == K.VAR_DECL and c.semantic_parent is not None and c.semantic_parent.kind in FILE_LEVEL


def in_global_namespace(c):
    """Whether a declaration is in the global namespace: only unnamed namespaces and `extern` blocks around it."""
    p = c.semantic_parent
    while p is not None and p.kind != K.TRANSLATION_UNIT:
        if p.kind not in (K.NAMESPACE, K.LINKAGE_SPEC) or (p.kind == K.NAMESPACE and p.spelling):
            return False
        p = p.semantic_parent
    return p is not None


def place(cursor):
    """A cursor's key: its file and the byte offset its extent starts at."""
    e = cursor.extent
    return (os.path.realpath(e.start.file.name) if e.start.file is not None else None, e.start.offset)


def text_of(path):
    if path not in line_cache:
        try:
            with open(path, "rb") as fh:
                line_cache[path] = fh.read().split(b"\n")
        except OSError:
            line_cache[path] = []
    return b"\n".join(line_cache[path])


def no_declarator(record):
    """Whether a struct or union's definition is followed by its `;`: it declares no member or variable."""
    e = record.extent
    if e.end.file is None:
        return False
    text = text_of(os.path.realpath(e.end.file.name))
    i = e.end.offset
    while i < len(text):
        if text[i : i + 1].isspace():
            i += 1
        elif text[i : i + 2] == b"/*":
            close = text.find(b"*/", i + 2)
            i = len(text) if close < 0 else close + 2
        elif text[i : i + 2] == b"//":
            close = text.find(b"\n", i)
            i = len(text) if close < 0 else close
        else:
            return text[i : i + 1] == b";"
    return False


def typedef_named(cursor, out):
    """Every struct or union with no tag that a typedef names: the graph names its type node by that name."""
    for c in cursor.get_children():
        if c.kind == K.TYPEDEF_DECL:
            d = c.underlying_typedef_type.get_declaration()
            if d is not None and d.kind in CLASS_KINDS and d.is_anonymous():
                out.add(place(d))
        typedef_named(c, out)


def in_function(record):
    """Whether a record is declared inside a function, or in a record that is: there its members are locals."""
    p = record.semantic_parent
    while p is not None and p.kind in CLASS_KINDS:
        p = p.semantic_parent
    return p is not None and p.kind in FUNCTION_KINDS


def holds_fields(record, named_by_typedef):
    """Whether a record's members are fields of a type node: its own, or, for an anonymous member, the type around it."""
    if record is None or in_function(record):
        return False
    r = record
    while r is not None and r.kind in CLASS_KINDS:
        if not r.is_anonymous() or place(r) in named_by_typedef:
            return True
        if not no_declarator(r):
            return False
        r = r.semantic_parent
    return False


def from_macro(c):
    """Whether a declaration's name is written in a macro's body, not where the declaration is."""
    at = spelling(c.location)
    return at is None or (at[1], at[2]) != (c.location.line, c.location.column)


def is_field(c, named_by_typedef):
    if not c.spelling or from_macro(c):
        return False
    if c.kind == K.FIELD_DECL:
        return holds_fields(c.semantic_parent, named_by_typedef)
    if c.kind != K.VAR_DECL or c.lexical_parent is None:
        return False
    if c.lexical_parent.kind in CLASS_KINDS:
        return holds_fields(c.lexical_parent, named_by_typedef)
    # A definition outside its class or namespace, `int Cart::total = 0;`, is no second node.
    if not c.is_definition() or c.semantic_parent is None or c.semantic_parent != c.lexical_parent:
        return False
    p = c.lexical_parent
    while p is not None and (p.kind == K.LINKAGE_SPEC or (p.kind == K.NAMESPACE and not p.spelling)):
        p = p.semantic_parent
    return p is not None and p.kind == K.NAMESPACE and bool(p.spelling)


def own_declaration(c):
    """A file-level variable's declaration that is no `extern`: a definition, a tentative one included."""
    return extent(c) if c.storage_class != cindex.StorageClass.EXTERN else None


def units_of(cdb):
    """Each file the database compiles, once, with its command's arguments less the output and the file."""
    units = []
    seen = set()
    for e in json.load(open(cdb)):
        argv = e.get("arguments") or shlex.split(e["command"])
        path = os.path.realpath(os.path.join(e["directory"], e["file"]))
        if path in seen:
            continue
        seen.add(path)
        args = []
        skip = False
        for a in argv[1:]:
            if skip:
                skip = False
                continue
            if a in ("-o", "-MF", "-MT", "-MQ"):
                skip = True
                continue
            if a == "-c" or os.path.realpath(os.path.join(e["directory"], a)) == path:
                continue
            args.append(a)
        units.append({"file": path, "args": args, "directory": e["directory"]})
    return units


def main():
    index = cindex.Index.create()
    functions = {}
    fields = {}
    defs = {}
    calls = {}
    report = []
    for u in units_of(CDB):
        cwd = os.getcwd()
        os.chdir(u["directory"])
        try:
            tu = index.parse(u["file"], args=u["args"], options=PARSE_OPTIONS)
        except cindex.TranslationUnitLoadError as err:
            report.append({"file": rel(u["file"]) or u["file"], "errors": 1, "first": [str(err)]})
            continue
        finally:
            os.chdir(cwd)
        errors = [d.spelling for d in tu.diagnostics if d.severity >= cindex.Diagnostic.Error]
        report.append({"file": rel(u["file"]) or u["file"], "errors": len(errors), "first": errors[:3]})
        named_by_typedef = set()
        typedef_named(tu.cursor, named_by_typedef)

        # `bound` is the line a file-level variable's declaration starts on, while the walk is in
        # its value: a lambda that is that value is paired with the declaration, the graph's
        # function of that name, and starts where it starts (CODE_GRAPH.md, "Node labels: cases").
        def visit(cursor, owner, bound=None):
            for c in cursor.get_children():
                f = c.location.file
                if f is None or rel(os.path.realpath(f.name)) is None:
                    continue
                own = owner
                if is_function(c):
                    ext = extent(c)
                    if ext is not None:
                        start = bound if c.kind == K.LAMBDA_EXPR and bound is not None else ext["start"]
                        span = f"{start}-{ext['end']}"
                        functions.setdefault(ext["file"], set()).add(span)
                        own = (ext["file"], span)
                        if c.kind != K.LAMBDA_EXPR and c.is_definition() and c.get_usr():
                            defs.setdefault(c.get_usr(), {})[(ext["file"], ext["start"], ext["end"])] = ext
                if is_field(c, named_by_typedef):
                    ext = extent(c)
                    if ext is not None:
                        fields.setdefault(ext["file"], set()).add((ext["start"], ext["end"], c.get_usr() or str(place(c))))
                if file_level_variable(c) and c.get_usr():
                    ext = own_declaration(c)
                    if ext is not None:
                        defs.setdefault(c.get_usr(), {})[(ext["file"], ext["start"], ext["end"])] = ext
                if c.kind == K.CALL_EXPR:
                    record_call(c, own)
                elif c.kind == K.CXX_NEW_EXPR:
                    record_new(c, own)
                inner = None
                if c.kind == K.VAR_DECL and file_level_variable(c) and in_global_namespace(c):
                    ext = extent(c)
                    inner = ext["start"] if ext is not None else None
                elif c.kind == K.UNEXPOSED_EXPR:
                    inner = bound
                visit(c, own, inner)

        def record(at, name, own, ref):
            key = (rel(at[0]), at[1], at[2])
            entry = calls.get(key)
            if entry is None:
                owner = own[1] if own is not None and own[0] == key[0] else ""
                entry = calls[key] = {"file": key[0], "line": at[1], "col": at[2], "name": name, "owner": owner, "construction": False, "refs": []}
            if ref is None:
                return
            entry["construction"] = entry["construction"] or ref.kind in (K.CONSTRUCTOR, *CLASS_KINDS)
            r = {"usr": ref.get_usr(), "pure": None, "class": None, "variable": None}
            if ref.kind in CLASS_KINDS:
                cls_def = ref.get_definition()
                r["class"] = extent(cls_def) if cls_def is not None else None
            if file_level_variable(ref):
                r["variable"] = own_declaration(ref)
            if ref.kind == K.CXX_METHOD and ref.is_pure_virtual_method():
                r["pure"] = extent(ref)
            if ref.kind == K.CONSTRUCTOR:
                cls = ref.semantic_parent
                cls_def = cls.get_definition() if cls is not None else None
                r["class"] = extent(cls_def) if cls_def is not None else None
            d = ref.get_definition()
            r["def"] = extent(d) if d is not None else None
            if r not in entry["refs"]:
                entry["refs"].append(r)

        def record_call(c, own):
            ref = c.referenced
            name_cursor = callee_name_cursor(c)
            if ref is not None and ref.kind == K.CONSTRUCTOR:
                at = spelling(c.location)
                want = ref.spelling
            elif name_cursor is not None:
                # A call through a variable: the compiler names no function, the name names the variable.
                if ref is None and file_level_variable(name_cursor.referenced):
                    ref = name_cursor.referenced
                # An operator the code does not name, as `->` on a smart pointer, is not written as a
                # call; a call through an object's `operator()` is.
                if ref is not None and ref.spelling != name_cursor.spelling and ref.spelling != "operator()":
                    return
                at = spelling(name_cursor.location)
                want = name_cursor.spelling
            elif ref is not None:
                at = spelling(c.location)
                want = ref.spelling
            else:
                # Neither a name nor a declaration: a call through an expression, as `(*f)(x)`, or one a
                # macro's body makes, has no name written where the call is.
                return
            if at is None or rel(at[0]) is None:
                return
            token = token_at(at[0], at[1], at[2])
            if not token or token != want:
                return
            record(at, token, own, ref)

        def record_new(c, own):
            for t in c.get_children():
                if t.kind in (K.TYPE_REF, K.TEMPLATE_REF):
                    at = spelling(t.location)
                    if at is None or rel(at[0]) is None:
                        return
                    token = token_at(at[0], at[1], at[2])
                    ctor = next((x.referenced for x in c.get_children() if x.kind == K.CALL_EXPR and x.referenced is not None), None)
                    if ctor is None and t.referenced is not None and t.referenced.kind in CLASS_KINDS:
                        ctor = t.referenced
                    if token:
                        record(at, token, own, ctor)
                    return

        visit(tu.cursor, None)

    out_calls = []
    for entry in calls.values():
        targets = {}
        for r in entry.pop("refs"):
            for t in [r["def"], r["pure"], r["class"], r["variable"], *defs.get(r["usr"], {}).values()]:
                if t is not None:
                    targets[(t["file"], t["start"], t["end"])] = t
        entry["targets"] = list(targets.values())
        out_calls.append(entry)
    out = {
        "version": lib.clang_getClangVersion(),
        "units": report,
        "functions": {f: sorted(s) for f, s in functions.items()},
        "fields": {f: sorted(f"{start}-{end}" for start, end, _ in s) for f, s in fields.items()},
        "calls": out_calls,
    }
    json.dump(out, sys.stdout)


main()
