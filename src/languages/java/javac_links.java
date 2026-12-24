// Type-based resolution for Java (trustmybot/tmb#353): the adapter code-graph carries, run by the user's own `java` in its
// source-file mode. It asks javac, through the JDK's compiler API (javax.tools and com.sun.source),
// which declaration each call of the repo names; it does not imitate javac. It uses only the JDK.
//
// Usage: java javac_links.java <folder> <empty folder>. It reads every .java file under the folder
// and writes:
//
//   {"java": "21.0.1", "errors": n, "firstErrors": ["file:line: message", ...],
//    "calls": [{"file", "pos", "line", "name", "callee", "answer"}]}
//
// "callee" is how the call is written: "name" (`m()`), "qualified" (`x.m()`, `T.m()`), "creation"
// (`new C()`), "this" or "super" (`this(…)`, `super(…)`), or "reference" (`x::m`). "answer" is one of:
//   {"repo": {"file", "name", "start", "end"}}  a declaration in the repo: its file, its simple name,
//                                               and its first and last lines; a construction's is
//                                               the class
//   {"external": "java.lang.Math.max"}           a declaration javac reads from outside the repo
//   {"unresolved": "why"}                         no answer
// and a call answered "repo" or "external" may add "may": [{"file", "name", "start", "end"}, ...],
// the repo's methods that may run instead of the one javac names (below).
//
// How javac is run (javac's documented options):
// - Annotation processing is off (-proc:none): no code of the repo, or of anyone else, runs.
// - The class path is the empty folder: no build tool lays out the repo's dependencies, and nothing
//   is downloaded, so a call into a library is unresolved.
// - The source path is the repo's source roots, each found from a file's package declaration and
//   its path (JLS 7.4.1): the folder that holds the package's folders.
// - A module declaration (module-info.java, JLS 7.7) is left out, by tool.ts, which does not write
//   it to the folder, and here, so every file is read in the unnamed module, which reads every
//   module of the JDK (JLS 7.7.5).
// - The language level is the JDK's own default: no --release is given.
//
// A call is unresolved when javac's answer rests on an error, since javac answers on with what it
// has (JLS 15.12, "An answer given on an error is no answer" in CODE_GRAPH.md):
// - javac reports an error at the call;
// - an argument's type, or a parameter's type of the method it chooses, is one javac cannot find:
//   the overload it chooses is not proven (15.12.2);
// - a type that is searched for the method has a supertype javac cannot find, which may declare
//   the method or an overload of it: the type of the expression before the dot, or, for a simple
//   name, each class around the call out to the one the method is a member of (15.12.1);
// - a simple name of a type the file imports from where javac cannot find it, when javac finds
//   another type of that name instead (6.4.1): every call in that file, since that type may be any
//   value's;
// - a method found through a static import, in a file with a static import javac cannot find,
//   which may import an overload of it (6.4.1, 15.12.1);
// - two files declare the same class (7.6): every call in either file, and every call that names a
//   member of it.
// A declaration the language makes and no file writes, such as an enum's values() (8.9.3) or a
// record's accessor (8.10.3), are unresolved too. An anonymous class has no name, so its creation
// resolves to the class it extends, or the one interface it implements (15.9.5).
//
// A call's "may" list is dispatch to an override (CODE_GRAPH.md, "The first may edges are dispatch
// to an override", Class Hierarchy Analysis). The call names an instance method (not static, not
// private, not final, of a class that is not final; not a constructor), and dispatches on a value:
// `m()` on the class around the call that m is a member of, or `x.m()`; not `super.m()`,
// `T.super.m()`, `this(…)`, `super(…)` or `new`. Each method a type of the repo declares, an
// anonymous class or an enum constant's body included, with a body, that overrides the named method
// (javax.lang.model.util.Elements.overrides, which compares erasures as javac does), and whose type
// is a subtype of the value's static type, may run instead. A type that inherits m without
// declaring it is no candidate: the method it runs is already named.
import com.sun.source.tree.AnnotatedTypeTree;
import com.sun.source.tree.ClassTree;
import com.sun.source.tree.CompilationUnitTree;
import com.sun.source.tree.ExpressionTree;
import com.sun.source.tree.IdentifierTree;
import com.sun.source.tree.ImportTree;
import com.sun.source.tree.MemberReferenceTree;
import com.sun.source.tree.MemberSelectTree;
import com.sun.source.tree.MethodInvocationTree;
import com.sun.source.tree.NewClassTree;
import com.sun.source.tree.ParameterizedTypeTree;
import com.sun.source.tree.Tree;
import com.sun.source.util.JavacTask;
import com.sun.source.util.SourcePositions;
import com.sun.source.util.TreePath;
import com.sun.source.util.TreePathScanner;
import com.sun.source.util.Trees;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import javax.lang.model.element.Element;
import javax.lang.model.element.ElementKind;
import javax.lang.model.element.ExecutableElement;
import javax.lang.model.element.Modifier;
import javax.lang.model.element.NestingKind;
import javax.lang.model.element.PackageElement;
import javax.lang.model.element.QualifiedNameable;
import javax.lang.model.element.TypeElement;
import javax.lang.model.element.VariableElement;
import javax.lang.model.type.ArrayType;
import javax.lang.model.type.DeclaredType;
import javax.lang.model.type.IntersectionType;
import javax.lang.model.type.TypeKind;
import javax.lang.model.type.TypeMirror;
import javax.lang.model.type.TypeVariable;
import javax.lang.model.type.UnionType;
import javax.lang.model.type.WildcardType;
import javax.lang.model.util.Elements;
import javax.lang.model.util.Types;
import javax.tools.Diagnostic;
import javax.tools.DiagnosticCollector;
import javax.tools.JavaCompiler;
import javax.tools.JavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;

public final class javac_links {
  static final String SOURCE = ".java";
  static final String MODULE_DECLARATION = "module-info.java";
  /** How many of javac's errors the output quotes. */
  static final int QUOTED_ERRORS = 3;

  public static void main(String[] args) throws Exception {
    Path root = Paths.get(args[0]).toAbsolutePath().normalize();
    String classPath = Paths.get(args[1]).toAbsolutePath().normalize().toString();
    List<Path> paths;
    try (Stream<Path> walk = Files.walk(root)) {
      paths = walk.filter(p -> p.toString().endsWith(SOURCE) && !p.getFileName().toString().equals(MODULE_DECLARATION) && Files.isRegularFile(p)).sorted().collect(Collectors.toList());
    }
    JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
    if (compiler == null) {
      System.err.println("this Java has no compiler: type-based resolution needs a JDK");
      System.exit(2);
    }
    List<String> base = List.of("-proc:none", "-encoding", "UTF-8", "-Xlint:none", "-nowarn", "-classpath", classPath);

    // The source roots, from a parse of every file.
    DiagnosticCollector<JavaFileObject> parseDiags = new DiagnosticCollector<>();
    StandardJavaFileManager parseFm = compiler.getStandardFileManager(parseDiags, Locale.ROOT, StandardCharsets.UTF_8);
    JavacTask parsing = (JavacTask) compiler.getTask(null, parseFm, parseDiags, base, null, parseFm.getJavaFileObjectsFromPaths(paths));
    Set<String> roots = new LinkedHashSet<>();
    for (CompilationUnitTree cu : parsing.parse()) {
      Path dir = Paths.get(cu.getSourceFile().toUri()).getParent();
      String pkg = cu.getPackageName() == null ? "" : cu.getPackageName().toString();
      Path rootOf = dir;
      for (String part : reversed(pkg.isEmpty() ? new String[0] : pkg.split("\\."))) {
        if (rootOf == null || rootOf.getFileName() == null || !rootOf.getFileName().toString().equals(part)) {
          rootOf = null;
          break;
        }
        rootOf = rootOf.getParent();
      }
      if (rootOf != null) roots.add(rootOf.toString());
    }
    parseFm.close();

    List<String> options = new ArrayList<>(base);
    options.addAll(List.of("-Xmaxerrs", String.valueOf(Integer.MAX_VALUE)));
    if (!roots.isEmpty()) options.addAll(List.of("-sourcepath", String.join(File.pathSeparator, roots)));
    DiagnosticCollector<JavaFileObject> diags = new DiagnosticCollector<>();
    StandardJavaFileManager fm = compiler.getStandardFileManager(diags, Locale.ROOT, StandardCharsets.UTF_8);
    JavacTask task = (JavacTask) compiler.getTask(null, fm, diags, options, null, fm.getJavaFileObjectsFromPaths(paths));
    List<CompilationUnitTree> units = new ArrayList<>();
    for (CompilationUnitTree cu : task.parse()) units.add(cu);
    task.analyze();
    Trees trees = Trees.instance(task);
    Types types = task.getTypes();
    SourcePositions sp = trees.getSourcePositions();

    // javac's errors, by file: the spans they are reported at.
    Map<String, List<long[]>> errors = new HashMap<>();
    int errorCount = 0;
    List<String> firstErrors = new ArrayList<>();
    for (Diagnostic<? extends JavaFileObject> d : diags.getDiagnostics()) {
      if (d.getKind() != Diagnostic.Kind.ERROR) continue;
      errorCount++;
      String file = d.getSource() == null ? "" : relative(root, d.getSource());
      if (firstErrors.size() < QUOTED_ERRORS) firstErrors.add(file + ":" + d.getLineNumber() + ": " + d.getMessage(Locale.ROOT).lines().findFirst().orElse(""));
      if (d.getSource() == null) continue;
      // An error with no place in the file is taken to be at every place of it.
      long start = d.getStartPosition() == Diagnostic.NOPOS ? 0 : d.getStartPosition();
      long end = d.getEndPosition() == Diagnostic.NOPOS ? Long.MAX_VALUE : Math.max(d.getEndPosition(), start + 1);
      errors.computeIfAbsent(file, k -> new ArrayList<>()).add(new long[] {start, end});
    }

    // The classes two files declare (JLS 7.6), and the files that declare them.
    Map<String, Integer> declared = new HashMap<>();
    Map<CompilationUnitTree, List<String>> topLevel = new IdentityHashMap<>();
    for (CompilationUnitTree cu : units) {
      String pkg = cu.getPackageName() == null ? "" : cu.getPackageName().toString();
      List<String> names = new ArrayList<>();
      for (Tree t : cu.getTypeDecls()) if (t instanceof ClassTree) names.add((pkg.isEmpty() ? "" : pkg + ".") + ((ClassTree) t).getSimpleName());
      topLevel.put(cu, names);
      for (String n : names) declared.merge(n, 1, Integer::sum);
    }
    Set<String> twice = new HashSet<>();
    declared.forEach((n, count) -> {
      if (count > 1) twice.add(n);
    });

    Answerer answerer = new Answerer(root, trees, types, task.getElements(), sp, twice);
    for (CompilationUnitTree cu : units) answerer.collectOverriders(cu);
    StringBuilder out = new StringBuilder();
    out.append("{\"java\":").append(quote(Runtime.version().toString())).append(",\"errors\":").append(errorCount).append(",\"firstErrors\":[");
    for (int i = 0; i < firstErrors.size(); i++) out.append(i == 0 ? "" : ",").append(quote(firstErrors.get(i)));
    out.append("],\"calls\":[");
    boolean first = true;
    for (CompilationUnitTree cu : units) {
      String file = relative(root, cu.getSourceFile());
      List<long[]> fileErrors = errors.getOrDefault(file, List.of());
      String wholeFile = topLevel.get(cu).stream().anyMatch(twice::contains) ? "two files declare a class this file declares" : answerer.taintedBy(cu, fileErrors);
      boolean staticImportFailed = cu.getImports().stream().anyMatch(i -> i.isStatic() && overlaps(sp, cu, i, fileErrors));
      for (String call : answerer.calls(cu, file, fileErrors, wholeFile, staticImportFailed)) {
        out.append(first ? "" : ",").append(call);
        first = false;
      }
    }
    System.out.println(out.append("]}"));
    fm.close();
  }

  static final class Answerer {
    final Path root;
    final Trees trees;
    final Types types;
    final Elements elements;
    final SourcePositions sp;
    final Set<String> twice;
    final Map<Element, Boolean> supertypeError = new HashMap<>();
    /** By name, each method a type of the repo declares that may override another: an instance method with a body, not private. */
    final Map<String, List<ExecutableElement>> overriders = new HashMap<>();

    Answerer(Path root, Trees trees, Types types, Elements elements, SourcePositions sp, Set<String> twice) {
      this.root = root;
      this.trees = trees;
      this.types = types;
      this.elements = elements;
      this.sp = sp;
      this.twice = twice;
    }

    /** Adds the file's methods that may override another, of every type it declares, at any depth, to the candidates. */
    void collectOverriders(CompilationUnitTree cu) {
      new TreePathScanner<Void, Void>() {
        @Override
        public Void visitClass(ClassTree t, Void v) {
          Element type = trees.getElement(getCurrentPath());
          if (type instanceof TypeElement) {
            for (Element member : type.getEnclosedElements()) {
              if (member.getKind() != ElementKind.METHOD) continue;
              Set<Modifier> mods = member.getModifiers();
              if (mods.contains(Modifier.STATIC) || mods.contains(Modifier.PRIVATE) || mods.contains(Modifier.ABSTRACT)) continue;
              // An interface's method with no body is abstract without saying so.
              if (type.getKind() == ElementKind.INTERFACE && !mods.contains(Modifier.DEFAULT)) continue;
              overriders.computeIfAbsent(member.getSimpleName().toString(), k -> new ArrayList<>()).add((ExecutableElement) member);
            }
          }
          return super.visitClass(t, v);
        }
      }.scan(cu, null);
    }

    /**
     * The "may" list of a call javac answers with `method`, or "" when it has none: each repo
     * method that overrides it in a type below the value's static type.
     */
    String mayList(TreePath path, MethodInvocationTree t, String callee) {
      Element el = trees.getElement(path);
      if (!(el instanceof ExecutableElement) || el.getKind() != ElementKind.METHOD) return "";
      ExecutableElement method = (ExecutableElement) el;
      Set<Modifier> mods = method.getModifiers();
      if (mods.contains(Modifier.STATIC) || mods.contains(Modifier.PRIVATE) || mods.contains(Modifier.FINAL)) return "";
      Element owner = method.getEnclosingElement();
      if (!(owner instanceof TypeElement) || owner.getModifiers().contains(Modifier.FINAL)) return "";
      List<ExecutableElement> named = overriders.get(method.getSimpleName().toString());
      if (named == null) return "";
      TypeMirror receiver = receiverType(path, t, callee, owner);
      if (receiver == null) return "";
      TypeMirror erased = types.erasure(receiver);
      List<String> out = new ArrayList<>();
      for (ExecutableElement candidate : named) {
        if (candidate.equals(method)) continue;
        TypeElement type = (TypeElement) candidate.getEnclosingElement();
        if (!types.isSubtype(types.erasure(type.asType()), erased)) continue;
        if (!elements.overrides(candidate, method, type)) continue;
        String decl = repoDeclaration(candidate);
        if (decl != null) out.add(decl);
      }
      return out.isEmpty() ? "" : "[" + String.join(",", out) + "]";
    }

    /**
     * The static type of the value a call dispatches on, or null when it dispatches on none: for
     * `m()`, the innermost class around the call that m is a member of (an implicit `this`); for
     * `x.m()`, x's type; `super.m()` and `T.super.m()` name their method by rule, and `T.m()` names a
     * type, not a value.
     */
    TypeMirror receiverType(TreePath path, MethodInvocationTree t, String callee, Element owner) {
      if (callee.equals("name")) {
        for (TreePath p = path; p != null; p = p.getParentPath()) {
          if (!(p.getLeaf() instanceof ClassTree)) continue;
          Element c = trees.getElement(p);
          if (isMemberOf(c, owner)) return c.asType();
        }
        return null;
      }
      if (!callee.equals("qualified")) return null;
      MemberSelectTree select = (MemberSelectTree) t.getMethodSelect();
      ExpressionTree qualifier = select.getExpression();
      if (qualifier instanceof IdentifierTree && ((IdentifierTree) qualifier).getName().contentEquals("super")) return null;
      if (qualifier instanceof MemberSelectTree && ((MemberSelectTree) qualifier).getIdentifier().contentEquals("super")) return null;
      TreePath at = new TreePath(new TreePath(path, select), qualifier);
      Element named = trees.getElement(at);
      if (named instanceof TypeElement || named instanceof PackageElement) return null;
      TypeMirror type = trees.getTypeMirror(at);
      return type == null || hasError(type) ? null : type;
    }

    /**
     * Why every call of the file is unresolved, or null: an import javac cannot find whose simple
     * name javac finds as another top-level type in the file (JLS 6.4.1).
     */
    String taintedBy(CompilationUnitTree cu, List<long[]> fileErrors) {
      Set<String> failed = new HashSet<>();
      for (ImportTree i : cu.getImports()) {
        if (i.isStatic() || !overlaps(sp, cu, i, fileErrors) || !(i.getQualifiedIdentifier() instanceof MemberSelectTree)) continue;
        String name = ((MemberSelectTree) i.getQualifiedIdentifier()).getIdentifier().toString();
        if (!name.equals("*")) failed.add(name);
      }
      if (failed.isEmpty()) return null;
      boolean[] found = {false};
      for (Tree decl : cu.getTypeDecls()) {
        new TreePathScanner<Void, Void>() {
          @Override
          public Void visitIdentifier(IdentifierTree t, Void v) {
            if (failed.contains(t.getName().toString())) {
              Element e = trees.getElement(getCurrentPath());
              // JDK 27's javac names the missing type itself, an error type in the missing
              // package, where earlier JDKs named nothing that passes here: that is the type the
              // import names, not another one javac finds.
              if (e instanceof TypeElement && e.getEnclosingElement() instanceof PackageElement && !hasError(e.asType())) found[0] = true;
            }
            return null;
          }
        }.scan(new TreePath(new TreePath(cu), decl), null);
      }
      return found[0] ? "an import javac cannot find names a type that javac finds elsewhere" : null;
    }

    List<String> calls(CompilationUnitTree cu, String file, List<long[]> fileErrors, String wholeFile, boolean staticImportFailed) throws java.io.IOException {
      List<String> out = new ArrayList<>();
      String text = cu.getSourceFile().getCharContent(true).toString();
      new TreePathScanner<Void, Void>() {
        void emit(Tree call, Tree name, String callee, String answer) {
          String called = name instanceof IdentifierTree ? ((IdentifierTree) name).getName().toString() : name instanceof MemberSelectTree ? ((MemberSelectTree) name).getIdentifier().toString() : name instanceof MemberReferenceTree ? ((MemberReferenceTree) name).getName().toString() : "";
          if (called.isEmpty()) return;
          long at = name instanceof MemberSelectTree || name instanceof MemberReferenceTree ? sp.getEndPosition(cu, name) - called.length() : sp.getStartPosition(cu, name);
          // A call javac makes up, such as a default constructor's `super()`, is written nowhere.
          if (!writtenAt(text, at, called)) return;
          // An answer may end with the call's "may" field, which belongs to the call.
          out.add("{\"file\":" + quote(file) + ",\"pos\":" + at + ",\"line\":" + cu.getLineMap().getLineNumber(at) + ",\"name\":" + quote(called) + ",\"callee\":" + quote(callee) + ",\"answer\":" + answer + "}");
        }

        boolean errorAt(Tree call) {
          long s = sp.getStartPosition(cu, call), e = sp.getEndPosition(cu, call);
          return fileErrors.stream().anyMatch(r -> r[0] < e && r[1] > s);
        }

        @Override
        public Void visitMethodInvocation(MethodInvocationTree t, Void v) {
          ExpressionTree select = t.getMethodSelect();
          String simple = select instanceof IdentifierTree ? ((IdentifierTree) select).getName().toString() : "";
          String callee = simple.equals("this") || simple.equals("super") ? simple : select instanceof IdentifierTree ? "name" : "qualified";
          String answer = wholeFile != null ? unresolved(wholeFile) : errorAt(t) ? unresolved("javac reports an error at the call") : invocation(getCurrentPath(), t, callee, staticImportFailed);
          emit(t, select, callee, answer.startsWith("{\"unresolved\"") ? answer : answer + mayField(mayList(getCurrentPath(), t, callee)));
          return super.visitMethodInvocation(t, v);
        }

        @Override
        public Void visitNewClass(NewClassTree t, Void v) {
          Tree type = t.getIdentifier();
          while (type instanceof ParameterizedTypeTree || type instanceof AnnotatedTypeTree)
            type = type instanceof ParameterizedTypeTree ? ((ParameterizedTypeTree) type).getType() : ((AnnotatedTypeTree) type).getUnderlyingType();
          emit(t, type, "creation", wholeFile != null ? unresolved(wholeFile) : errorAt(t) ? unresolved("javac reports an error at the call") : creation(getCurrentPath(), t, type));
          return super.visitNewClass(t, v);
        }

        @Override
        public Void visitMemberReference(MemberReferenceTree t, Void v) {
          if (t.getMode() == MemberReferenceTree.ReferenceMode.INVOKE)
            emit(t, t, "reference", wholeFile != null ? unresolved(wholeFile) : errorAt(t) ? unresolved("javac reports an error at the reference") : reference(getCurrentPath(), t));
          return super.visitMemberReference(t, v);
        }
      }.scan(cu, null);
      return out;
    }

    String invocation(TreePath path, MethodInvocationTree t, String callee, boolean staticImportFailed) {
      Element el = trees.getElement(path);
      if (!(el instanceof ExecutableElement)) return unresolved("javac names no method");
      ExecutableElement method = (ExecutableElement) el;
      for (ExpressionTree arg : t.getArguments()) {
        TypeMirror type = trees.getTypeMirror(new TreePath(path, arg));
        if (type == null || hasError(type)) return unresolved("an argument's type is one javac cannot find");
      }
      for (VariableElement p : method.getParameters()) if (hasError(p.asType())) return unresolved("a parameter's type is one javac cannot find");
      ExpressionTree select = t.getMethodSelect();
      if (callee.equals("qualified")) {
        ExpressionTree qualifier = ((MemberSelectTree) select).getExpression();
        TypeMirror type = trees.getTypeMirror(new TreePath(new TreePath(path, select), qualifier));
        if (type == null || restsOnError(type)) return unresolved("the type the method is looked up in has a type javac cannot find");
      } else if (callee.equals("name")) {
        String why = scopeError(path, method.getEnclosingElement());
        if (why != null) return why;
        if (!memberOfEnclosing(path, method.getEnclosingElement()) && staticImportFailed) return unresolved("a static import javac cannot find may name an overload");
      }
      return target(method.getKind() == ElementKind.CONSTRUCTOR ? method.getEnclosingElement() : method);
    }

    /** The answer for a method reference, `x::m`: the method javac finds for it (JLS 15.13.1). */
    String reference(TreePath path, MemberReferenceTree t) {
      Element el = trees.getElement(path);
      if (!(el instanceof ExecutableElement) || el.getKind() != ElementKind.METHOD) return unresolved("javac names no method");
      for (VariableElement p : ((ExecutableElement) el).getParameters()) if (hasError(p.asType())) return unresolved("a parameter's type is one javac cannot find");
      TypeMirror type = trees.getTypeMirror(new TreePath(path, t.getQualifierExpression()));
      if (type == null || restsOnError(type)) return unresolved("the type the method is looked up in has a type javac cannot find");
      return target(el);
    }

    String creation(TreePath path, NewClassTree t, Tree type) {
      Element el = trees.getElement(path);
      if (!(el instanceof ExecutableElement)) return unresolved("javac names no constructor");
      Element cls = el.getEnclosingElement();
      if (!(cls instanceof TypeElement)) return unresolved("javac names no class");
      // An anonymous class has no name: its creation constructs the class it extends, or the one interface it implements (JLS 15.9.5).
      if (((TypeElement) cls).getNestingKind() == NestingKind.ANONYMOUS) {
        cls = anonymousSupertype((TypeElement) cls);
        if (cls == null) return unresolved("javac names no type the anonymous class extends");
      }
      if (t.getEnclosingExpression() != null) {
        TypeMirror outer = trees.getTypeMirror(new TreePath(path, t.getEnclosingExpression()));
        if (outer == null || restsOnError(outer)) return unresolved("the type the class is looked up in has a type javac cannot find");
      } else if (type instanceof IdentifierTree) {
        String why = scopeError(path, cls.getEnclosingElement());
        if (why != null) return why;
      } else if (type instanceof MemberSelectTree) {
        Element qualifier = trees.getElement(new TreePath(new TreePath(path, type), ((MemberSelectTree) type).getExpression()));
        if (qualifier instanceof TypeElement && restsOnError(qualifier.asType())) return unresolved("the type the class is looked up in has a type javac cannot find");
      }
      return target(cls);
    }

    /** The class an anonymous class extends, or for one of an interface, that interface; null when javac names neither. */
    Element anonymousSupertype(TypeElement anonymous) {
      List<? extends TypeMirror> interfaces = anonymous.getInterfaces();
      TypeMirror sup = interfaces.size() == 1 ? interfaces.get(0) : interfaces.isEmpty() ? anonymous.getSuperclass() : null;
      if (sup == null || sup.getKind() != TypeKind.DECLARED || hasError(sup)) return null;
      return types.asElement(sup);
    }

    /**
     * For a simple name: each class around the call, from the innermost out to the one the name is
     * a member of, must have no supertype javac cannot find (JLS 15.12.1, 6.5.5.1).
     */
    String scopeError(TreePath path, Element owner) {
      for (TreePath p = path; p != null; p = p.getParentPath()) {
        if (!(p.getLeaf() instanceof ClassTree)) continue;
        Element c = trees.getElement(p);
        if (!(c instanceof TypeElement)) return unresolved("javac names no class around the call");
        if (restsOnError(c.asType())) return unresolved("a class around the call has a supertype javac cannot find");
        if (isMemberOf(c, owner)) return null;
      }
      return null;
    }

    boolean memberOfEnclosing(TreePath path, Element owner) {
      for (TreePath p = path; p != null; p = p.getParentPath()) {
        if (p.getLeaf() instanceof ClassTree && isMemberOf(trees.getElement(p), owner)) return true;
      }
      return false;
    }

    boolean isMemberOf(Element c, Element owner) {
      if (!(c instanceof TypeElement) || !(owner instanceof TypeElement)) return false;
      return c.equals(owner) || types.isSubtype(types.erasure(c.asType()), types.erasure(owner.asType()));
    }

    /** The answer for a declaration javac names. */
    String target(Element target) {
      Element outermost = target;
      while (!(outermost.getEnclosingElement() instanceof PackageElement) && outermost.getEnclosingElement() != null) outermost = outermost.getEnclosingElement();
      if (!(outermost instanceof TypeElement)) return unresolved("javac names no class");
      if (trees.getPath(outermost) == null) return "{\"external\":" + quote(qualified(target)) + "}";
      if (twice.contains(((TypeElement) outermost).getQualifiedName().toString())) return unresolved("two files declare its class");
      String decl = place(target);
      return decl == null ? unresolved("the language declares it: no file writes it") : "{\"repo\":" + decl + "}";
    }

    /** A declaration of the repo as {"file", "name", "start", "end"}, or null when none fits: see target. */
    String repoDeclaration(Element target) {
      Element outermost = target;
      while (!(outermost.getEnclosingElement() instanceof PackageElement) && outermost.getEnclosingElement() != null) outermost = outermost.getEnclosingElement();
      if (!(outermost instanceof TypeElement) || trees.getPath(outermost) == null) return null;
      if (twice.contains(((TypeElement) outermost).getQualifiedName().toString())) return null;
      return place(target);
    }

    /** Where a file writes the declaration, as {"file", "name", "start", "end"}; null when no file writes it. */
    String place(Element target) {
      TreePath at = trees.getPath(target);
      if (at == null || at.getLeaf() == null) return null;
      CompilationUnitTree cu = at.getCompilationUnit();
      long start = sp.getStartPosition(cu, at.getLeaf()), end = sp.getEndPosition(cu, at.getLeaf());
      if (start < 0 || end < 0) return null;
      String name = target.getSimpleName().toString();
      return "{\"file\":" + quote(relative(root, cu.getSourceFile())) + ",\"name\":" + quote(name) + ",\"start\":" + cu.getLineMap().getLineNumber(start) + ",\"end\":" + cu.getLineMap().getLineNumber(Math.max(start, end - 1)) + "}";
    }

    /** Whether the type, or any of its supertypes, is or holds a type javac cannot find. */
    boolean restsOnError(TypeMirror type) {
      if (hasError(type)) return true;
      if (type.getKind() == TypeKind.DECLARED) {
        Element e = ((DeclaredType) type).asElement();
        Boolean known = supertypeError.get(e);
        if (known != null) return known;
        supertypeError.put(e, false);
        boolean found = false;
        for (TypeMirror s : types.directSupertypes(e.asType())) if (restsOnError(s)) found = true;
        supertypeError.put(e, found);
        return found;
      }
      if (type.getKind() == TypeKind.TYPEVAR || type.getKind() == TypeKind.ARRAY || type.getKind() == TypeKind.INTERSECTION) {
        for (TypeMirror s : types.directSupertypes(type)) if (restsOnError(s)) return true;
      }
      return false;
    }
  }

  /** Whether the type is, or holds, a type javac cannot find. */
  static boolean hasError(TypeMirror type) {
    return hasError(type, Collections.newSetFromMap(new IdentityHashMap<>()));
  }

  static boolean hasError(TypeMirror type, Set<Element> seen) {
    if (type == null) return false;
    switch (type.getKind()) {
      case ERROR:
        return true;
      case DECLARED: {
        DeclaredType d = (DeclaredType) type;
        for (TypeMirror a : d.getTypeArguments()) if (hasError(a, seen)) return true;
        return hasError(d.getEnclosingType(), seen);
      }
      case ARRAY:
        return hasError(((ArrayType) type).getComponentType(), seen);
      case TYPEVAR: {
        TypeVariable v = (TypeVariable) type;
        if (!seen.add(v.asElement())) return false;
        return hasError(v.getUpperBound(), seen) || hasError(v.getLowerBound(), seen);
      }
      case WILDCARD: {
        WildcardType w = (WildcardType) type;
        return hasError(w.getExtendsBound(), seen) || hasError(w.getSuperBound(), seen);
      }
      case INTERSECTION:
        for (TypeMirror b : ((IntersectionType) type).getBounds()) if (hasError(b, seen)) return true;
        return false;
      case UNION:
        for (TypeMirror b : ((UnionType) type).getAlternatives()) if (hasError(b, seen)) return true;
        return false;
      default:
        return false;
    }
  }

  /** Whether `name` is the whole identifier written at `at`. */
  static boolean writtenAt(String text, long at, String name) {
    long end = at + name.length();
    return at >= 0 && end <= text.length() && text.startsWith(name, (int) at) && (end == text.length() || !Character.isJavaIdentifierPart(text.charAt((int) end)));
  }

  static boolean overlaps(SourcePositions sp, CompilationUnitTree cu, Tree t, List<long[]> fileErrors) {
    long s = sp.getStartPosition(cu, t), e = sp.getEndPosition(cu, t);
    return fileErrors.stream().anyMatch(r -> r[0] < e && r[1] > s);
  }

  static String qualified(Element e) {
    String own = e.getSimpleName().toString();
    Element owner = e.getEnclosingElement();
    if (e instanceof QualifiedNameable) return ((QualifiedNameable) e).getQualifiedName().toString();
    return owner instanceof QualifiedNameable ? ((QualifiedNameable) owner).getQualifiedName() + "." + own : own;
  }

  /** The call's "may" field, after its answer, or "" for an empty list. */
  static String mayField(String list) {
    return list.isEmpty() ? "" : ",\"may\":" + list;
  }

  static String unresolved(String why) {
    return "{\"unresolved\":" + quote(why) + "}";
  }

  static String[] reversed(String[] parts) {
    String[] out = new String[parts.length];
    for (int i = 0; i < parts.length; i++) out[i] = parts[parts.length - 1 - i];
    return out;
  }

  static String relative(Path root, JavaFileObject file) {
    return root.relativize(Paths.get(file.toUri()).normalize()).toString().replace(File.separatorChar, '/');
  }

  static String quote(String s) {
    StringBuilder b = new StringBuilder("\"");
    for (char c : s.toCharArray()) {
      if (c == '"' || c == '\\') b.append('\\').append(c);
      else if (c < 0x20 || c > 0x7e) b.append(String.format("\\u%04x", (int) c));
      else b.append(c);
    }
    return b.append('"').toString();
  }
}
