// Type-based resolution for Java (trustmybot/tmb#353): the adapter code-graph carries, run by the user's own `java` in its
// source-file mode. It asks javac, through the JDK's compiler API (javax.tools and com.sun.source),
// which declaration each call of the repo names; it does not imitate javac. It uses only the JDK.
//
// Usage: java javac_links.java <folder> <empty folder> <mark>. It reads every .java file under the
// folder, a copy made for the run, which it may write to, and writes one JSON value a line, each line
// starting with <mark>, so that nothing else printed there, as by a JVM option such as -Xlog:gc, is
// taken for an answer:
//
//   {"file": file, "calls": [{"file", "pos", "line", "name", "callee", "answer"}]}
//                                                 every call of one file, once the file is answered,
//                                                 with "names" beside it (below)
//   {"file": file, "lost": error}                 a file it failed at: no call of it has an answer
//   {"may": what, "error": error}                 a question for may edges it failed at
//   {"failed": error}                             it gives up, and no answer stands
//   {"end": {"java": "21.0.1", "errors": n, "firstErrors": ["file:line: message", ...]}}
//                                                 the last line: every file has its line
//
// An error javac throws costs a place or a file, never the repo ("When javac fails", README.md):
// - one thrown while a call is answered leaves that call unresolved, with "error" set on it;
// - one thrown while javac analyses a file, such as an expression nested so deep that it runs out of
//   stack, has every file read anew, since javac restores no state when it throws, with the bodies of
//   that file's methods and the values of its fields left out, but for its constants, whose
//   values can decide the type of an expression in another file (JLS 15.25, 15.29). Its
//   declarations keep their lines, so they still answer the calls of other files;
// - a file javac throws at when it parses it, or again without its bodies, has the adapter give up,
//   and so does one whose text without its bodies has a syntax error of its own: without that
//   file's declarations and constants, a call of another file could get a wrong target;
// - one thrown while javac reads the declarations of every file at once has it give up too, and that
//   error names no file.
//
// "callee" is how the call is written: "name" (`m()`), "qualified" (`x.m()`, `T.m()`), "creation"
// (`new C()`), "this" or "super" (`this(…)`, `super(…)`), or "reference" (`x::m`). "answer" is one of:
//   {"repo": {"file", "name", "start", "end"}}  a declaration in the repo: its file, its simple name,
//                                               and its first and last lines; a construction's is
//                                               the class
//   {"external": "java.lang.Math.max"}           a declaration javac reads from outside the repo
//   {"unresolved": "why"}                         no answer; "reason": "tool-error" beside it when
//                                               the adapter failed at the call
// and a call answered "repo" or "external" may add "may": [{"file", "name", "start", "end"}, ...],
// the repo's methods that may run instead of the one javac names (below).
//
// "names" are the names in the file that mean a type or a constant of the repo, a static final field
// or an enum constant, each by where its last part is written:
//   {"pos", "type": {"file", "name", "start", "end"}}   a type, by its declaration
//   {"pos", "constant": {"file", "holder", "name"}}     a constant, by its type as the graph names it
// A name that is not listed has no answer: it means anything else, javac reports an error at it, or
// what it means rests on a type or an import javac cannot find, which may give a nearer meaning (JLS
// 6.4.1, 6.4.2): the supertype of a class around it, a static import, or a supertype of the type
// before the dot.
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
import com.sun.source.tree.BlockTree;
import com.sun.source.tree.ClassTree;
import com.sun.source.tree.CompilationUnitTree;
import com.sun.source.tree.ExpressionTree;
import com.sun.source.tree.IdentifierTree;
import com.sun.source.tree.ImportTree;
import com.sun.source.tree.LiteralTree;
import com.sun.source.tree.MemberReferenceTree;
import com.sun.source.tree.MemberSelectTree;
import com.sun.source.tree.MethodInvocationTree;
import com.sun.source.tree.MethodTree;
import com.sun.source.tree.NewClassTree;
import com.sun.source.tree.ParameterizedTypeTree;
import com.sun.source.tree.PrimitiveTypeTree;
import com.sun.source.tree.Tree;
import com.sun.source.tree.VariableTree;
import com.sun.source.util.JavacTask;
import com.sun.source.util.SourcePositions;
import com.sun.source.util.TaskEvent;
import com.sun.source.util.TaskListener;
import com.sun.source.util.TreePath;
import com.sun.source.util.TreePathScanner;
import com.sun.source.util.TreeScanner;
import com.sun.source.util.Trees;
import java.io.File;
import java.io.IOException;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Supplier;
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
import javax.tools.SimpleJavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;

public final class javac_links {
  static final String SOURCE = ".java";
  static final String MODULE_DECLARATION = "module-info.java";
  /** How many of javac's errors the output quotes. */
  static final int QUOTED_ERRORS = 3;
  /** How many times the files are read anew without what javac threw at, before the adapter gives up. */
  static final int MAX_ROUNDS = 8;

  /** What each line of the output starts with. */
  static String mark;
  static final PrintStream OUT = System.out;

  public static void main(String[] args) throws Exception {
    mark = args[2];
    try {
      run(args);
    } catch (Throwable t) {
      giveUp(errorText(t));
    }
  }

  static void giveUp(String why) {
    write("{\"failed\":" + quote(why) + "}");
    System.exit(1);
  }

  /** Gives up at a file javac cannot read, not even for its declarations. */
  static void giveUpAt(Path root, Path file, String error) {
    giveUp("javac cannot read " + relative(root, file) + ": " + error);
  }

  /** Writes one line of the output, on a line of its own whatever was printed before it. */
  static void write(String json) {
    byte[] text = ("\n" + mark + " " + json + "\n").getBytes(StandardCharsets.UTF_8);
    OUT.write(text, 0, text.length);
    OUT.flush();
  }

  /** An error as a note gives it: its kind and its message, on one line; the one javac's API wrapped, when it did. */
  static String errorText(Throwable t) {
    Throwable cause = t instanceof IllegalStateException && t.getCause() != null ? t.getCause() : t;
    String message = cause.getMessage();
    return cause.getClass().getSimpleName() + (message == null ? "" : ": " + message.lines().findFirst().orElse(""));
  }

  /** Throws an error on that leaves no work to go on with, such as no memory; any other costs what it was thrown at. */
  static void rethrowFatal(Throwable t) {
    if (t instanceof VirtualMachineError && !(t instanceof StackOverflowError)) throw (VirtualMachineError) t;
  }

  /**
   * What javac was reading, by the events it tells a listener. They say where it threw, and whether
   * it did: an earlier JDK's javac may end its work and give back nothing in place of the error.
   */
  static final class Progress implements TaskListener {
    final Map<TaskEvent.Kind, Integer> open = new HashMap<>();
    JavaFileObject started;
    JavaFileObject finished;
    int analyses;
    /** The task that is no longer listened to once its files' declarations are read; null when it is to the end. */
    JavacTask untilEntered;

    @Override
    public void started(TaskEvent e) {
      open.merge(e.getKind(), 1, Integer::sum);
      started = e.getSourceFile();
      if (e.getKind() == TaskEvent.Kind.ANALYZE) analyses++;
    }

    @Override
    public void finished(TaskEvent e) {
      open.merge(e.getKind(), -1, Integer::sum);
      if (e.getKind() == TaskEvent.Kind.ANALYZE) finished = e.getSourceFile();
      if (e.getKind() == TaskEvent.Kind.ENTER && untilEntered != null) {
        // javac tells of the files' declarations once it has read those of every file, one event a
        // file: the first says that none failed, and the others are not heard.
        open.remove(TaskEvent.Kind.ENTER);
        untilEntered.removeTaskListener(this);
      }
    }

    boolean threwAt(TaskEvent.Kind kind) {
      return open.getOrDefault(kind, 0) > 0;
    }

    /** Forgets what was read, before javac is asked to go on. */
    void clear() {
      open.clear();
      started = null;
      finished = null;
      analyses = 0;
    }
  }

  /**
   * Analyses every file, and says whether javac read them all. No listener is told of the analysis:
   * javac throws when it has to tell one of a module declared in a file of another name. Work left
   * by a call that threw nothing says that javac stopped in silence.
   */
  static boolean analysedWhole(JavacTask task, Progress progress) {
    progress.untilEntered = task;
    try {
      task.analyze();
      if (progress.threwAt(TaskEvent.Kind.ENTER)) return false;
      progress.untilEntered = null;
      progress.clear();
      task.addTaskListener(progress);
      task.analyze();
      return progress.analyses == 0;
    } catch (Throwable t) {
      rethrowFatal(t);
      return false;
    }
  }

  /** Whether an error is javac's as it told the listener of its work, and none of the work itself. */
  static boolean fromTelling(Throwable t) {
    StackTraceElement[] at = t.getStackTrace();
    return at.length > 0 && at[0].getMethodName().equals("newAnalyzeTaskEvent");
  }

  /**
   * Analyses every file, and gives the files javac threw at, each with the error; none when it threw
   * at none. Asked again, javac goes on with the file after the one it threw at, so one call finds
   * them all; what it answers then is not used. Work left by a call that threw nothing says that
   * javac stopped in silence.
   */
  static Map<Path, String> analyse(JavacTask task, Progress progress) {
    Map<Path, String> failed = new LinkedHashMap<>();
    Path silent = null;
    for (boolean first = true; ; first = false) {
      progress.clear();
      Throwable thrown = null;
      try {
        task.analyze();
      } catch (Throwable t) {
        rethrowFatal(t);
        if (fromTelling(t)) continue;
        thrown = t;
      }
      if (progress.analyses == 0) {
        // Every type of the repo is entered at once, before any is analysed: no file can be named.
        if (first && (thrown != null || progress.threwAt(TaskEvent.Kind.ENTER)))
          throw new IllegalStateException("javac failed as it read the declarations of every file", thrown);
        return failed;
      }
      if (silent != null) failed.putIfAbsent(silent, "javac gave no error");
      // Every class is attributed first, then each has its data flow checked, which finishes it even
      // when it throws.
      Path at = Paths.get((progress.finished != null ? progress.finished : progress.started).toUri()).normalize();
      if (thrown != null) failed.putIfAbsent(at, errorText(thrown));
      silent = thrown == null ? at : null;
    }
  }

  /**
   * The text of a file without its methods' and initializers' bodies, and with 0 for the value of
   * each field that is no literal. A field that can be a constant variable (JLS 4.12.4) keeps its
   * value as written: it can decide which method a call in another file names (JLS 15.25, 15.29).
   * Every declaration stays at its place, found by javac's own positions: what is taken out is
   * written over with spaces. javac's errors on it, such as a missing return, are in this file only,
   * whose calls have no answer anyway.
   */
  static String withoutBodies(CompilationUnitTree cu, SourcePositions sp) throws IOException {
    StringBuilder text = new StringBuilder(cu.getSourceFile().getCharContent(true));
    new TreeScanner<Void, Void>() {
      /** Whether the type around is an interface, whose fields are final with no modifier written (JLS 9.3). */
      boolean inInterface;

      void blank(long from, long to) {
        for (int i = (int) from; i < to; i++) if (text.charAt(i) != '\n' && text.charAt(i) != '\r') text.setCharAt(i, ' ');
      }

      @Override
      public Void visitClass(ClassTree t, Void v) {
        boolean around = inInterface;
        inInterface = t.getKind() == Tree.Kind.INTERFACE || t.getKind() == Tree.Kind.ANNOTATION_TYPE;
        super.visitClass(t, v);
        inInterface = around;
        return null;
      }

      @Override
      public Void visitMethod(MethodTree t, Void v) {
        return t.getBody() == null ? null : visitBlock(t.getBody(), v);
      }

      @Override
      public Void visitBlock(BlockTree t, Void v) {
        long start = sp.getStartPosition(cu, t), end = sp.getEndPosition(cu, t);
        // The body of a constructor the compiler makes is written nowhere.
        if (start < 0 || end <= start) return null;
        blank(start, end);
        // A static initializer starts at its `static`, and javac does not say where its brace is: the
        // whole of it, which declares nothing, becomes an empty declaration.
        if (t.isStatic()) {
          text.setCharAt((int) start, ';');
        } else {
          text.setCharAt((int) start, '{');
          text.setCharAt((int) end - 1, '}');
        }
        return null;
      }

      @Override
      public Void visitVariable(VariableTree t, Void v) {
        ExpressionTree value = t.getInitializer();
        if (value == null || value instanceof LiteralTree) return null;
        boolean isFinal = inInterface || t.getModifiers().getFlags().contains(Modifier.FINAL);
        if (isFinal && canBeConstant(t.getType())) return null;
        long start = sp.getStartPosition(cu, value), end = sp.getEndPosition(cu, value);
        if (start < 0 || end <= start) return null;
        // An enum constant is a field whose value is a creation with no `new` written; its body holds methods.
        if (value instanceof NewClassTree && !writtenAt(text.toString(), start, "new")) return scan(((NewClassTree) value).getClassBody(), v);
        blank(start, end);
        text.setCharAt((int) start, '0');
        return null;
      }
    }.scan(cu.getTypeDecls(), null);
    return text.toString();
  }

  /** Whether a type as written can be a constant variable's (JLS 4.12.4): a primitive one, or one named String. */
  static boolean canBeConstant(Tree type) {
    if (type instanceof AnnotatedTypeTree) return canBeConstant(((AnnotatedTypeTree) type).getUnderlyingType());
    if (type instanceof MemberSelectTree) return ((MemberSelectTree) type).getIdentifier().contentEquals("String");
    return type instanceof PrimitiveTypeTree || type instanceof IdentifierTree && ((IdentifierTree) type).getName().contentEquals("String");
  }

  /** The syntax errors of a file's text, each as its place and what is wrong there. */
  static Set<String> syntaxErrors(JavaCompiler compiler, List<String> options, JavaFileObject file, String text) throws IOException {
    DiagnosticCollector<JavaFileObject> diags = new DiagnosticCollector<>();
    JavaFileObject source = new SimpleJavaFileObject(file.toUri(), JavaFileObject.Kind.SOURCE) {
      @Override
      public CharSequence getCharContent(boolean ignoreEncodingErrors) {
        return text;
      }
    };
    ((JavacTask) compiler.getTask(null, null, diags, options, null, List.of(source))).parse();
    Set<String> errors = new LinkedHashSet<>();
    for (Diagnostic<? extends JavaFileObject> d : diags.getDiagnostics()) {
      if (d.getKind() == Diagnostic.Kind.ERROR) errors.add(d.getLineNumber() + ":" + d.getColumnNumber() + ": " + d.getMessage(Locale.ROOT).lines().findFirst().orElse(""));
    }
    return errors;
  }

  static void run(String[] args) throws Exception {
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

    // The files with no answer, each with the error.
    Map<Path, String> lost = new LinkedHashMap<>();

    // The source roots, from a parse of every file.
    Set<String> roots = new LinkedHashSet<>();
    DiagnosticCollector<JavaFileObject> parseDiags = new DiagnosticCollector<>();
    try (StandardJavaFileManager parseFm = compiler.getStandardFileManager(parseDiags, Locale.ROOT, StandardCharsets.UTF_8)) {
      JavacTask parsing = (JavacTask) compiler.getTask(null, parseFm, parseDiags, base, null, parseFm.getJavaFileObjectsFromPaths(paths));
      Progress progress = new Progress();
      parsing.addTaskListener(progress);
      Iterable<? extends CompilationUnitTree> units = List.of();
      String error = "javac gave no error";
      try {
        units = parsing.parse();
      } catch (Throwable t) {
        rethrowFatal(t);
        if (!progress.threwAt(TaskEvent.Kind.PARSE)) throw t;
        error = errorText(t);
      }
      if (progress.threwAt(TaskEvent.Kind.PARSE)) giveUpAt(root, Paths.get(progress.started.toUri()).normalize(), error);
      for (CompilationUnitTree cu : units) {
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
    }

    List<String> options = new ArrayList<>(base);
    options.addAll(List.of("-Xmaxerrs", String.valueOf(Integer.MAX_VALUE)));
    if (!roots.isEmpty()) options.addAll(List.of("-sourcepath", String.join(File.pathSeparator, roots)));
    DiagnosticCollector<JavaFileObject> diags;
    StandardJavaFileManager fm;
    JavacTask task;
    List<CompilationUnitTree> units;
    // Each reading that fails is made once more with a listener, which names the files.
    int round = 0;
    for (boolean naming = false; ; naming = !naming) {
      diags = new DiagnosticCollector<>();
      fm = compiler.getStandardFileManager(diags, Locale.ROOT, StandardCharsets.UTF_8);
      task = (JavacTask) compiler.getTask(null, fm, diags, options, null, fm.getJavaFileObjectsFromPaths(paths));
      Progress progress = new Progress();
      task.addTaskListener(progress);
      units = new ArrayList<>();
      for (CompilationUnitTree cu : task.parse()) units.add(cu);
      if (!naming) {
        if (analysedWhole(task, progress)) break;
        fm.close();
        continue;
      }
      Map<Path, String> failed = analyse(task, progress);
      if (failed.isEmpty()) break;
      if (++round == MAX_ROUNDS) throw new IllegalStateException("javac still failed after " + MAX_ROUNDS + " readings, last at " + relative(root, failed.keySet().iterator().next()) + ": " + failed.values().iterator().next());
      SourcePositions at = Trees.instance(task).getSourcePositions();
      for (CompilationUnitTree cu : units) {
        Path file = Paths.get(cu.getSourceFile().toUri()).normalize();
        String error = failed.get(file);
        if (error == null) continue;
        if (lost.putIfAbsent(file, error) != null) giveUpAt(root, file, error);
        try {
          JavaFileObject source = cu.getSourceFile();
          String text = withoutBodies(cu, at);
          Set<String> made = syntaxErrors(compiler, options, source, text);
          if (!made.isEmpty()) made.removeAll(syntaxErrors(compiler, options, source, source.getCharContent(true).toString()));
          if (!made.isEmpty()) giveUpAt(root, file, "a syntax error without its bodies, at " + made.iterator().next());
          Files.write(file, text.getBytes(StandardCharsets.UTF_8));
        } catch (Throwable t) {
          rethrowFatal(t);
          giveUpAt(root, file, errorText(t));
        }
      }
      fm.close();
    }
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
    for (CompilationUnitTree cu : units) {
      try {
        answerer.collectOverriders(cu);
      } catch (Throwable t) {
        rethrowFatal(t);
        write("{\"may\":" + quote(relative(root, cu.getSourceFile())) + ",\"error\":" + quote(errorText(t)) + "}");
      }
    }
    for (Map.Entry<Path, String> file : lost.entrySet()) write("{\"file\":" + quote(relative(root, file.getKey())) + ",\"lost\":" + quote(file.getValue()) + "}");
    for (CompilationUnitTree cu : units) {
      if (lost.containsKey(Paths.get(cu.getSourceFile().toUri()).normalize())) continue;
      String file = relative(root, cu.getSourceFile());
      String line;
      try {
        List<long[]> fileErrors = errors.getOrDefault(file, List.of());
        String wholeFile = topLevel.get(cu).stream().anyMatch(twice::contains) ? "two files declare a class this file declares" : answerer.taintedBy(cu, fileErrors);
        boolean staticImportFailed = cu.getImports().stream().anyMatch(i -> i.isStatic() && overlaps(sp, cu, i, fileErrors));
        line = "\"calls\":[" + String.join(",", answerer.calls(cu, file, fileErrors, wholeFile, staticImportFailed)) + "]";
        // Names add to a file's calls, which stand when javac fails here.
        try {
          line += wholeFile == null ? answerer.names(cu, fileErrors) : "";
        } catch (Throwable t) {
          rethrowFatal(t);
        }
        line += "}";
      } catch (Throwable t) {
        rethrowFatal(t);
        line = "\"lost\":" + quote(errorText(t)) + "}";
      }
      write("{\"file\":" + quote(file) + "," + line);
    }
    StringBuilder out = new StringBuilder();
    out.append("{\"end\":{\"java\":").append(quote(Runtime.version().toString())).append(",\"errors\":").append(errorCount).append(",\"firstErrors\":[");
    for (int i = 0; i < firstErrors.size(); i++) out.append(i == 0 ? "" : ",").append(quote(firstErrors.get(i)));
    write(out.append("]}}").toString());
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
        void emit(Tree call, Tree name, String callee, Supplier<String> asked) {
          String called = name instanceof IdentifierTree ? ((IdentifierTree) name).getName().toString() : name instanceof MemberSelectTree ? ((MemberSelectTree) name).getIdentifier().toString() : name instanceof MemberReferenceTree ? ((MemberReferenceTree) name).getName().toString() : "";
          if (called.isEmpty()) return;
          long at = name instanceof MemberSelectTree || name instanceof MemberReferenceTree ? sp.getEndPosition(cu, name) - called.length() : sp.getStartPosition(cu, name);
          // A call javac makes up, such as a default constructor's `super()`, is written nowhere.
          if (!writtenAt(text, at, called)) return;
          String answer;
          String failed = "";
          try {
            answer = asked.get();
          } catch (Throwable t) {
            rethrowFatal(t);
            answer = "{\"unresolved\":\"the adapter failed at the call\",\"reason\":\"tool-error\"}";
            failed = ",\"error\":" + quote(errorText(t));
          }
          // An answer may end with the call's "may" field, which belongs to the call.
          out.add("{\"file\":" + quote(file) + ",\"pos\":" + at + ",\"line\":" + cu.getLineMap().getLineNumber(at) + ",\"name\":" + quote(called) + ",\"callee\":" + quote(callee) + ",\"answer\":" + answer + failed + "}");
        }

        /** The call's "may" field, or "" when it has none or javac threw: it only adds to the answer, which stands. */
        String may(MethodInvocationTree t, TreePath path, String callee) {
          try {
            return mayField(mayList(path, t, callee));
          } catch (Throwable e) {
            rethrowFatal(e);
            write("{\"may\":" + quote(file + ":" + cu.getLineMap().getLineNumber(sp.getStartPosition(cu, t))) + ",\"error\":" + quote(errorText(e)) + "}");
            return "";
          }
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
          TreePath path = getCurrentPath();
          emit(t, select, callee, () -> {
            String answer = wholeFile != null ? unresolved(wholeFile) : errorAt(t) ? unresolved("javac reports an error at the call") : invocation(path, t, callee, staticImportFailed);
            return answer.startsWith("{\"unresolved\"") ? answer : answer + may(t, path, callee);
          });
          return super.visitMethodInvocation(t, v);
        }

        @Override
        public Void visitNewClass(NewClassTree t, Void v) {
          Tree type = t.getIdentifier();
          while (type instanceof ParameterizedTypeTree || type instanceof AnnotatedTypeTree)
            type = type instanceof ParameterizedTypeTree ? ((ParameterizedTypeTree) type).getType() : ((AnnotatedTypeTree) type).getUnderlyingType();
          TreePath path = getCurrentPath();
          Tree created = type;
          emit(t, type, "creation", () -> wholeFile != null ? unresolved(wholeFile) : errorAt(t) ? unresolved("javac reports an error at the call") : creation(path, t, created));
          return super.visitNewClass(t, v);
        }

        @Override
        public Void visitMemberReference(MemberReferenceTree t, Void v) {
          TreePath path = getCurrentPath();
          if (t.getMode() == MemberReferenceTree.ReferenceMode.INVOKE)
            emit(t, t, "reference", () -> wholeFile != null ? unresolved(wholeFile) : errorAt(t) ? unresolved("javac reports an error at the reference") : reference(path, t));
          return super.visitMemberReference(t, v);
        }
      }.scan(cu, null);
      return out;
    }

    /** The file's "names" field: the names in it that javac proves to mean a type or a constant of the repo. */
    String names(CompilationUnitTree cu, List<long[]> fileErrors) throws IOException {
      List<String> names = new ArrayList<>();
      String text = cu.getSourceFile().getCharContent(true).toString();
      Set<String> failedStatics = new HashSet<>();
      Set<String> foundStatics = new HashSet<>();
      for (ImportTree i : cu.getImports()) {
        if (i.isStatic() && i.getQualifiedIdentifier() instanceof MemberSelectTree) (overlaps(sp, cu, i, fileErrors) ? failedStatics : foundStatics).add(((MemberSelectTree) i.getQualifiedIdentifier()).getIdentifier().toString());
      }
      new TreePathScanner<Void, Void>() {
        void answer(String name, long at) {
          // A name javac makes up, such as the type of a `var`, is written nowhere.
          if (!writtenAt(text, at, name) || fileErrors.stream().anyMatch(r -> r[0] < at + name.length() && r[1] > at)) return;
          Element e = trees.getElement(getCurrentPath());
          if (e == null || hasError(e.asType()) && e instanceof TypeElement || !provenName(getCurrentPath(), e, failedStatics, foundStatics)) return;
          boolean constant = e.getKind() == ElementKind.ENUM_CONSTANT || e.getKind() == ElementKind.FIELD && e.getModifiers().contains(Modifier.STATIC) && e.getModifiers().contains(Modifier.FINAL);
          String decl = constant || e instanceof TypeElement ? repoDeclaration(e) : null;
          if (decl == null) return;
          if (constant) names.add("{\"pos\":" + at + ",\"constant\":{\"file\":" + quote(fileOf(e)) + ",\"holder\":" + quote(holderOf(e)) + ",\"name\":" + quote(name) + "}}");
          else names.add("{\"pos\":" + at + ",\"type\":" + decl + "}");
        }

        @Override
        public Void visitImport(ImportTree t, Void v) {
          return null;
        }

        @Override
        public Void visitIdentifier(IdentifierTree t, Void v) {
          answer(t.getName().toString(), sp.getStartPosition(cu, t));
          return super.visitIdentifier(t, v);
        }

        @Override
        public Void visitMemberSelect(MemberSelectTree t, Void v) {
          String name = t.getIdentifier().toString();
          answer(name, sp.getEndPosition(cu, t) - name.length());
          return super.visitMemberSelect(t, v);
        }
      }.scan(cu, null);
      return ",\"names\":[" + String.join(",", names) + "]";
    }

    /**
     * Whether nothing javac cannot find may give the name at `path`, which it takes for `e`, another
     * meaning. The first name of `a.b.C` is looked up as a variable, a type and a package (JLS 6.5.2),
     * and each name after it as a member of what is before it.
     */
    boolean provenName(TreePath path, Element e, Set<String> failedStatics, Set<String> foundStatics) {
      Tree t = path.getLeaf();
      if (t instanceof MemberSelectTree) {
        ExpressionTree before = ((MemberSelectTree) t).getExpression();
        TreePath at = new TreePath(path, before);
        Element holder = trees.getElement(at);
        if (holder instanceof PackageElement) return before instanceof MemberSelectTree || provenName(at, holder, failedStatics, foundStatics);
        TypeMirror type = holder instanceof TypeElement ? holder.asType() : trees.getTypeMirror(at);
        if (type == null || restsOnError(type)) return false;
        return !(before instanceof IdentifierTree || before instanceof MemberSelectTree) || holder != null && provenName(at, holder, failedStatics, foundStatics);
      }
      if (!(t instanceof IdentifierTree)) return false;
      Tree user = path.getParentPath().getLeaf();
      // The selector's type alone gives a `case` label's enum constant its meaning (14.11.1).
      if (e.getKind() == ElementKind.ENUM_CONSTANT && user.getKind().name().contains("CASE")) return true;
      boolean qualifies = user instanceof MemberSelectTree || user instanceof MemberReferenceTree && ((MemberReferenceTree) user).getQualifierExpression() == t;
      String name = ((IdentifierTree) t).getName().toString();
      boolean member = false;
      Tree inner = t;
      for (TreePath p = path; p != null; inner = p.getLeaf(), p = p.getParentPath()) {
        // What a class writes before its members is in the scope around it (6.3).
        if (!(p.getLeaf() instanceof ClassTree) || !((ClassTree) p.getLeaf()).getMembers().contains(inner)) continue;
        Element c = trees.getElement(p);
        if (!(c instanceof TypeElement)) return false;
        // A type or a variable declared in the class is nearer than what the class inherits, but a
        // variable of a type's name comes before the type wherever it is declared (6.4.2).
        boolean variable = e instanceof VariableElement || !qualifies;
        if (variable && declaredIn(e, c)) {
          member = true;
          break;
        }
        if (restsOnError(c.asType())) return false;
        if (variable && isMemberOf(c, e.getEnclosingElement())) {
          member = true;
          break;
        }
      }
      if (member || failedStatics.contains(name)) return member;
      // A variable an import of it alone gives is nearer than one an on-demand import may (6.4.1).
      return !failedStatics.contains("*") || (e instanceof VariableElement ? foundStatics.contains(name) : !qualifies);
    }

    /** Whether a declaration is written in the class `c`, at any depth. */
    static boolean declaredIn(Element e, Element c) {
      for (Element at = e.getEnclosingElement(); at != null; at = at.getEnclosingElement()) if (at.equals(c)) return true;
      return false;
    }

    String fileOf(Element e) {
      return relative(root, trees.getPath(e).getCompilationUnit().getSourceFile());
    }

    /** The type that declares a field, as the graph names it: through the types it is a member of, less its package. */
    static String holderOf(Element field) {
      Element holder = field.getEnclosingElement();
      String name = holder.getSimpleName().toString();
      for (Element at = holder.getEnclosingElement(); at instanceof TypeElement && !at.getSimpleName().toString().isEmpty(); at = at.getEnclosingElement()) name = at.getSimpleName() + "." + name;
      return name;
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
        boolean read = false;
        try {
          for (TypeMirror s : types.directSupertypes(e.asType())) if (restsOnError(s)) found = true;
          read = true;
        } finally {
          // An error on the way leaves nothing known of the type.
          if (read) supertypeError.put(e, found);
          else supertypeError.remove(e);
        }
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
    return relative(root, Paths.get(file.toUri()).normalize());
  }

  static String relative(Path root, Path file) {
    return root.relativize(file).toString().replace(File.separatorChar, '/');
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
