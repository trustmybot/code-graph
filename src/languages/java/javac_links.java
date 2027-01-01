// Type-based resolution for Java (trustmybot/tmb#353): the adapter code-graph carries, run by the user's own `java` in its
// source-file mode. It asks javac, through the JDK's compiler API (javax.tools and com.sun.source),
// which declaration each call of the repo names; it does not imitate javac. It uses only the JDK.
//
// Usage: java javac_links.java <folder> <empty folder> [<left out>] <mark>. It reads every .java file
// under the folder, a copy made for the run, which it may write to, and those under <left out>, which
// javac is not given ("A file left out", below), and writes one JSON value a line, each line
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
// (`new C()`), "this" or "super" (`this(…)`, `super(…)`), "reference" (`x::m`, `C::new`) or
// "implicit" (below). "answer" is one of:
//   {"repo": {"file", "name", "start", "end"}}  a declaration in the repo: its file, its simple name,
//                                               and its first and last lines; a construction's is
//                                               the class, with "constructor" beside it, in the
//                                               same form, when a file writes the one it runs
//   {"external": "java.lang.Math.max"}           a declaration javac reads from outside the repo
//   {"unresolved": "why"}                         no answer; "reason": "tool-error" beside it when
//                                               the adapter failed at the call
// A constructor's run that no call is written for has an answer too, "implicit", the constructor
// itself: the super() a constructor leaves out (JLS 8.8.7) or that a class with no constructor has
// (8.8.9), at the start of that constructor or class, and an enum constant's (8.9.1), at the start of
// the constant. Its "name" is the constructor's class.
// A call answered "repo" or "external" may add "may": [{"file", "name", "start", "end"}, ...],
// the repo's methods that may run instead of the one javac names (below).
//
// "names" are the names in the file that mean a type or a field of the repo, an enum constant among
// them, read or written, each by where its last part is written:
//   {"pos", "type": {"file", "name", "start", "end"}}   a type, by its declaration
//   {"pos", "field": {"file", "holder", "name"}}        a field, by its type as the graph names it
// A name that is not listed has no answer: it means anything else, javac reports an error at it, or
// what it means rests on a type or an import javac cannot find, which may give a nearer meaning (JLS
// 6.4.1, 6.4.2): the supertype of a class around it, a static import, or a supertype of the type
// before the dot, unless that type itself declares the field.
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
// A file left out: javac is not given a file code-graph does not parse, one nested too deeply or too
// large, and answers a name that means a type of it with another type of that name, or a call with
// another overload. So what such a file declares is read from its words (LeftOut), and after javac's
// answer a call or a name is unresolved too when that answer may rest on what the file declares:
// - a simple name of a type or a variable whose nearest declaration may be the file's (6.4.1), and
//   every type javac took for one of the file's, wherever it is an expression's type;
// - another method of the name, with as many parameters, that takes a type of the file and may take
//   the arguments (15.12.2), and what is chosen by the type of such a call, or of a lambda's
//   parameter or a `var` that has its type from one;
// - a type the file declares too (7.6), but for a call from the source root of the one javac reads.
// With no file left out, none of this is asked.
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
import com.sun.source.tree.ConditionalExpressionTree;
import com.sun.source.tree.EnhancedForLoopTree;
import com.sun.source.tree.ExpressionStatementTree;
import com.sun.source.tree.ExpressionTree;
import com.sun.source.tree.IdentifierTree;
import com.sun.source.tree.ImportTree;
import com.sun.source.tree.InstanceOfTree;
import com.sun.source.tree.LambdaExpressionTree;
import com.sun.source.tree.LiteralTree;
import com.sun.source.tree.MemberReferenceTree;
import com.sun.source.tree.MemberSelectTree;
import com.sun.source.tree.MethodInvocationTree;
import com.sun.source.tree.MethodTree;
import com.sun.source.tree.NewClassTree;
import com.sun.source.tree.ParameterizedTypeTree;
import com.sun.source.tree.ParenthesizedTree;
import com.sun.source.tree.PrimitiveTypeTree;
import com.sun.source.tree.StatementTree;
import com.sun.source.tree.Tree;
import com.sun.source.tree.TypeCastTree;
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
import java.util.function.Function;
import java.util.function.Supplier;
import java.util.regex.Pattern;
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
    mark = args[args.length - 1];
    try {
      run(args);
    } catch (Throwable t) {
      giveUp(errorText(t));
    }
  }

  /**
   * What the files javac is not given declare, by their words: no tree is made of a text that may be
   * nested without end. A name more than they declare costs an answer, never makes a wrong one.
   */
  static final class LeftOut {
    /** The simple name of every type they declare, at any depth. */
    final Set<String> types = new HashSet<>();
    /** The canonical name of each of their top-level types. */
    final Set<String> topLevel = new HashSet<>();
    /** Every name written right in a type's body, outside parentheses: its members' names are among them. */
    final Set<String> members = new HashSet<>();
    /** Every name written between a type's name and its body: those of the types above it are among them. */
    final Set<String> above = new HashSet<>();

    void read(String text) {
      List<String> words = words(text);
      String pkg = "";
      // For each open brace, whether it opens a type's body.
      List<Boolean> open = new ArrayList<>();
      boolean typeNamed = false;
      int parentheses = 0;
      for (int i = 0; i < words.size(); i++) {
        String word = words.get(i);
        String before = i == 0 ? "" : words.get(i - 1);
        String after = i + 1 == words.size() ? "" : words.get(i + 1);
        if (typeNamed) above.add(word);
        if (word.equals("(")) parentheses++;
        else if (word.equals(")")) parentheses--;
        else if (word.equals("{")) {
          open.add(typeNamed);
          typeNamed = false;
        } else if (word.equals("}")) {
          if (!open.isEmpty()) open.remove(open.size() - 1);
        } else if (word.equals("package") && open.isEmpty() && pkg.isEmpty()) {
          StringBuilder name = new StringBuilder();
          while (++i < words.size() && !words.get(i).equals(";")) name.append(words.get(i));
          pkg = name.append('.').toString();
        } else if (Character.isJavaIdentifierStart(word.charAt(0))) {
          boolean isType = !before.equals(".") && (word.equals("class") || word.equals("interface") || word.equals("enum"));
          boolean isRecord = word.equals("record") && i + 2 < words.size() && (words.get(i + 2).equals("(") || words.get(i + 2).equals("<"));
          if ((isType || isRecord) && !after.isEmpty() && Character.isJavaIdentifierStart(after.charAt(0))) {
            typeNamed = true;
            types.add(after);
            if (open.isEmpty()) topLevel.add(pkg + after);
          }
          if (!open.isEmpty() && open.get(open.size() - 1) && parentheses == 0) members.add(word);
        }
      }
    }

    /** The names, keywords and punctuation of a text, without its comments, strings and characters (JLS 3.5). */
    static List<String> words(String text) {
      List<String> out = new ArrayList<>();
      int length = text.length();
      for (int i = 0; i < length; ) {
        char c = text.charAt(i);
        if (text.startsWith("//", i)) {
          while (i < length && text.charAt(i) != '\n' && text.charAt(i) != '\r') i++;
        } else if (text.startsWith("/*", i)) {
          int end = text.indexOf("*/", i + 2);
          i = end < 0 ? length : end + 2;
        } else if (c == '"' || c == '\'') {
          String quote = text.startsWith("\"\"\"", i) ? "\"\"\"" : String.valueOf(c);
          i += quote.length();
          while (i < length && !text.startsWith(quote, i)) i += text.charAt(i) == '\\' ? 2 : 1;
          i += quote.length();
        } else if (Character.isJavaIdentifierPart(c)) {
          int start = i;
          while (i < length && Character.isJavaIdentifierPart(text.charAt(i))) i++;
          out.add(text.substring(start, i));
        } else {
          if (!Character.isWhitespace(c)) out.add(String.valueOf(c));
          i++;
        }
      }
      return out;
    }

    /** Whether a type javac cannot find may be one of theirs, by the names it is written with. */
    boolean mayDeclare(TypeMirror missing) {
      for (String part : missing.toString().split("[^\\p{javaJavaIdentifierPart}]+")) if (types.contains(part)) return true;
      return false;
    }
  }

  /** What the files left out declare; null when none is. */
  static LeftOut leftOut;
  /** The types javac took a name for that may mean one of a file left out. */
  static final Set<Element> mistaken = new HashSet<>();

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

  /** Whether a type as written can be a constant variable's (JLS 4.12.4): a primitive one, or one named String, or `var`, which javac reports and types all the same. */
  static boolean canBeConstant(Tree type) {
    // How a JDK's javac gives `var` as a tree varies.
    if (type == null || type.toString().equals("var")) return true;
    if (type instanceof AnnotatedTypeTree) return canBeConstant(((AnnotatedTypeTree) type).getUnderlyingType());
    if (type instanceof MemberSelectTree) return ((MemberSelectTree) type).getIdentifier().contentEquals("String");
    return type instanceof PrimitiveTypeTree || type instanceof IdentifierTree && ((IdentifierTree) type).getName().contentEquals("String");
  }

  /** The syntax errors of a file's text: what is wrong, and each place where it is. */
  static Map<String, List<String>> syntaxErrors(JavaCompiler compiler, List<String> options, JavaFileObject file, String text) throws IOException {
    DiagnosticCollector<JavaFileObject> diags = new DiagnosticCollector<>();
    JavaFileObject source = new SimpleJavaFileObject(file.toUri(), JavaFileObject.Kind.SOURCE) {
      @Override
      public CharSequence getCharContent(boolean ignoreEncodingErrors) {
        return text;
      }
    };
    ((JavacTask) compiler.getTask(null, null, diags, options, null, List.of(source))).parse();
    Map<String, List<String>> errors = new LinkedHashMap<>();
    for (Diagnostic<? extends JavaFileObject> d : diags.getDiagnostics()) {
      if (d.getKind() != Diagnostic.Kind.ERROR) continue;
      String what = d.getMessage(Locale.ROOT).lines().findFirst().orElse("");
      errors.computeIfAbsent(what, k -> new ArrayList<>()).add(d.getLineNumber() + ":" + d.getColumnNumber() + ": " + what);
    }
    return errors;
  }

  static void run(String[] args) throws Exception {
    Path root = Paths.get(args[0]).toAbsolutePath().normalize();
    String classPath = Paths.get(args[1]).toAbsolutePath().normalize().toString();
    if (args.length > 3) {
      leftOut = new LeftOut();
      try (Stream<Path> walk = Files.walk(Paths.get(args[2]))) {
        for (Path file : walk.filter(Files::isRegularFile).collect(Collectors.toList())) leftOut.read(new String(Files.readAllBytes(file), StandardCharsets.UTF_8));
      }
    }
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
      try {
        for (CompilationUnitTree cu : task.parse()) units.add(cu);
      } catch (Throwable t) {
        rethrowFatal(t);
        // A file parsed before may be too deep now: how much stack javac takes varies as it runs.
        if (progress.threwAt(TaskEvent.Kind.PARSE)) giveUpAt(root, Paths.get(progress.started.toUri()).normalize(), errorText(t));
        throw t;
      }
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
          Map<String, List<String>> made = syntaxErrors(compiler, options, source, text);
          // An error of the file's own may be at another place beside text taken out: only more of one kind is new.
          if (!made.isEmpty()) syntaxErrors(compiler, options, source, source.getCharContent(true).toString()).forEach((what, places) -> made.computeIfPresent(what, (k, now) -> now.size() <= places.size() ? null : now));
          if (!made.isEmpty()) giveUpAt(root, file, "a syntax error without its bodies, at " + made.values().iterator().next().get(0));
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
    if (leftOut != null) answerer.findMistaken(units, cu -> errors.getOrDefault(relative(root, cu.getSourceFile()), List.of()));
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
        answerer.asked = Answerer.sourceRoot(cu);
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
    /** Why a call is unresolved when javac's answer may rest on what a file left out declares. */
    static final String LEFT_OUT = "a file javac is not given may declare what it names";
    final Path root;
    final Trees trees;
    final Types types;
    final Elements elements;
    final SourcePositions sp;
    final Set<String> twice;
    /** The source root of the file answered for. */
    Path asked;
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

    /** The names in the files that may mean what a file left out declares, where javac found something else. */
    final Set<Tree> mistakenNames = Collections.newSetFromMap(new IdentityHashMap<>());
    /** Each variable whose type no text writes, a `var` or a lambda's parameter, by where it is declared. */
    final Map<Element, TreePath> untyped = new HashMap<>();
    final Map<Element, Boolean> belowLeftOut = new HashMap<>();
    final Map<Tree, Boolean> doubtfulChoices = new IdentityHashMap<>();
    final Map<Element, Map<String, List<ExecutableElement>>> methodsOf = new HashMap<>();

    /** Finds the names javac took for something else than what a file left out may declare, and the types it took them for. */
    void findMistaken(List<CompilationUnitTree> units, Function<CompilationUnitTree, List<long[]>> errorsOf) throws IOException {
      for (CompilationUnitTree cu : units) {
        String text = cu.getSourceFile().getCharContent(true).toString();
        new TreePathScanner<Void, Void>() {
          @Override
          public Void visitClass(ClassTree t, Void v) {
            // A type left out also has what it inherits from a type of the repo above it.
            Element e = leftOut.above.contains(t.getSimpleName().toString()) ? trees.getElement(getCurrentPath()) : null;
            if (e instanceof TypeElement) for (Element member : elements.getAllMembers((TypeElement) e)) (member instanceof TypeElement ? leftOut.types : leftOut.members).add(member.getSimpleName().toString());
            return super.visitClass(t, v);
          }

          @Override
          public Void visitVariable(VariableTree t, Void v) {
            long start = sp.getStartPosition(cu, t), end = sp.getEndPosition(cu, t);
            String written = start < 0 || end < start ? "" : text.substring((int) start, (int) end);
            String name = t.getName().toString();
            boolean isBare = getCurrentPath().getParentPath().getLeaf() instanceof LambdaExpressionTree && written.equals(name);
            Element e = isBare || Pattern.compile("\\bvar\\s+" + Pattern.quote(name) + "\\b").matcher(written).find() ? trees.getElement(getCurrentPath()) : null;
            if (e != null) untyped.put(e, getCurrentPath());
            return super.visitVariable(t, v);
          }
        }.scan(cu, null);
      }
      // A type below a mistaken one may inherit what hides a name in it: read again until no more is found.
      for (int found = -1; found != mistakenNames.size(); ) {
        found = mistakenNames.size();
        belowLeftOut.clear();
        for (CompilationUnitTree cu : units) {
          List<long[]> fileErrors = errorsOf.apply(cu);
          new TreePathScanner<Void, Void>() {
            @Override
            public Void visitImport(ImportTree t, Void v) {
              return null;
            }

            @Override
            public Void visitIdentifier(IdentifierTree t, Void v) {
              Element e = trees.getElement(getCurrentPath());
              if (!mistakenNames.contains(t) && mayMeanLeftOut(getCurrentPath(), t.getName().toString(), e, fileErrors)) {
                mistakenNames.add(t);
                if (e instanceof TypeElement) mistaken.add(e);
              }
              return null;
            }
          }.scan(cu, null);
        }
      }
      supertypeError.clear();
    }

    /**
     * Whether a simple name javac takes for `e` may mean a type or a variable a file left out declares
     * instead, whose declaration is nearer (JLS 6.4.1): one a class around the name inherits from it, a
     * type of the name's own package, which comes before an on-demand import's, or a variable a single
     * static import javac cannot find names.
     */
    boolean mayMeanLeftOut(TreePath path, String name, Element e, List<long[]> fileErrors) {
      boolean isType = e instanceof TypeElement;
      if (!isType && !(e instanceof VariableElement)) return false;
      if (!(isType ? leftOut.types.contains(name) : leftOut.members.contains(name))) return false;
      Element owner = e.getEnclosingElement();
      Tree inner = path.getLeaf();
      for (TreePath p = path; p != null; inner = p.getLeaf(), p = p.getParentPath()) {
        if (!(p.getLeaf() instanceof ClassTree) || !((ClassTree) p.getLeaf()).getMembers().contains(inner)) continue;
        Element c = trees.getElement(p);
        if (!(c instanceof TypeElement) || e.equals(c) && owner instanceof ExecutableElement) return false;
        // What is declared in the class, or in a block of it, is nearer than what it inherits.
        if (isType ? c.equals(owner) || declaredInBlockOf(e, c) : declaredIn(e, c)) return false;
        if (isBelowLeftOut(c)) return true;
        if (isMemberOf(c, owner)) return false;
      }
      CompilationUnitTree cu = path.getCompilationUnit();
      boolean failed = false;
      for (ImportTree i : cu.getImports()) {
        if (!(i.getQualifiedIdentifier() instanceof MemberSelectTree) || !((MemberSelectTree) i.getQualifiedIdentifier()).getIdentifier().contentEquals(name)) continue;
        if (!overlaps(sp, cu, i, fileErrors)) return false;
        failed |= i.isStatic();
      }
      if (!isType) return failed;
      TreePath declared = trees.getPath(e);
      if (declared != null && declared.getCompilationUnit() == cu) return false;
      String pkg = cu.getPackageName() == null ? "" : cu.getPackageName() + ".";
      // One of the same canonical name is declared twice.
      return leftOut.topLevel.contains(pkg + name) && !((TypeElement) e).getQualifiedName().contentEquals(pkg + name);
    }

    /** Whether a local class is declared in a block of the class `c`. */
    static boolean declaredInBlockOf(Element e, Element c) {
      return ((TypeElement) e).getNestingKind() == NestingKind.LOCAL && declaredIn(e, c);
    }

    /** Whether a type is one a file left out may declare, or holds one: javac cannot find it, or took another for it. */
    static boolean holdsLeftOut(TypeMirror type) {
      return hasError(type, Collections.newSetFromMap(new IdentityHashMap<>()), true);
    }

    /** Whether a type above the type is one a file left out may declare. */
    boolean isBelowLeftOut(Element type) {
      Boolean known = belowLeftOut.get(type);
      if (known != null) return known;
      belowLeftOut.put(type, false);
      if (trees.getPath(type) == null) return false;
      boolean found = false;
      for (TypeMirror above : types.directSupertypes(type.asType())) {
        Element e = above.getKind() == TypeKind.DECLARED ? types.asElement(above) : null;
        found |= holdsLeftOut(above) || e != null && isBelowLeftOut(e);
      }
      belowLeftOut.put(type, found);
      return found;
    }

    /** Whether the first name of a type as written may mean a type of a file left out. */
    boolean isMistaken(Tree type) {
      while (type instanceof MemberSelectTree) type = ((MemberSelectTree) type).getExpression();
      return mistakenNames.contains(type);
    }

    /** Whether the class around a `super(…)` extends what may be a type of a file left out. */
    boolean extendsMistaken(TreePath path) {
      while (!(path.getLeaf() instanceof ClassTree)) path = path.getParentPath();
      Tree extended = ((ClassTree) path.getLeaf()).getExtendsClause();
      return isMistaken(extended instanceof ParameterizedTypeTree ? ((ParameterizedTypeTree) extended).getType() : extended);
    }

    /**
     * Whether the type of an expression may be another with the files left out: a name in it that gives
     * it its type may mean what they declare, or a call in it may choose another method. A cast and a
     * creation have the type they write.
     */
    boolean isDoubtful(TreePath expression) {
      boolean[] found = {false};
      new TreePathScanner<Void, Void>() {
        @Override
        public Void visitIdentifier(IdentifierTree t, Void v) {
          found[0] |= mistakenNames.contains(t) || isDoubtfulVariable(trees.getElement(getCurrentPath()));
          return null;
        }

        @Override
        public Void visitMethodInvocation(MethodInvocationTree t, Void v) {
          found[0] |= hasDoubtfulType(getCurrentPath(), t);
          return null;
        }

        @Override
        public Void visitMemberReference(MemberReferenceTree t, Void v) {
          found[0] |= mayChooseLeftOut(getCurrentPath(), t);
          return super.visitMemberReference(t, v);
        }

        @Override
        public Void visitConditionalExpression(ConditionalExpressionTree t, Void v) {
          scan(t.getTrueExpression(), v);
          return scan(t.getFalseExpression(), v);
        }

        // Of a lambda's block, only what it returns has a part in its type.
        @Override
        public Void visitVariable(VariableTree t, Void v) {
          return null;
        }

        @Override
        public Void visitExpressionStatement(ExpressionStatementTree t, Void v) {
          return null;
        }

        @Override
        public Void visitClass(ClassTree t, Void v) {
          return null;
        }

        @Override
        public Void visitNewClass(NewClassTree t, Void v) {
          return null;
        }

        @Override
        public Void visitTypeCast(TypeCastTree t, Void v) {
          return null;
        }

        @Override
        public Void visitInstanceOf(InstanceOfTree t, Void v) {
          return null;
        }
      }.scan(expression, null);
      return found[0];
    }

    /** Whether a variable has a doubtful type: a `var` by its value, a lambda's parameter by the call the lambda is given to. */
    boolean isDoubtfulVariable(Element variable) {
      TreePath at = untyped.get(variable);
      if (at == null) return false;
      Tree tree = at.getLeaf();
      Boolean known = doubtfulChoices.putIfAbsent(tree, false);
      if (known != null) return known;
      boolean doubtful;
      Tree around = at.getParentPath().getLeaf();
      if (around instanceof LambdaExpressionTree) {
        TreePath p = at.getParentPath().getParentPath();
        while (p.getLeaf() instanceof ParenthesizedTree || p.getLeaf() instanceof ConditionalExpressionTree) p = p.getParentPath();
        doubtful = mayChooseLeftOut(p, p.getLeaf());
        // The parameter of a method called on a doubtful value has its type from that value.
        if (p.getLeaf() instanceof MethodInvocationTree) doubtful |= hasDoubtfulType(p, (MethodInvocationTree) p.getLeaf());
      } else if (around instanceof EnhancedForLoopTree && ((EnhancedForLoopTree) around).getVariable() == tree) {
        doubtful = isDoubtful(new TreePath(at.getParentPath(), ((EnhancedForLoopTree) around).getExpression()));
      } else {
        ExpressionTree value = ((VariableTree) tree).getInitializer();
        doubtful = value != null && isDoubtful(new TreePath(at, value));
      }
      doubtfulChoices.put(tree, doubtful);
      return doubtful;
    }

    /** Whether a call's own type is doubtful: its method is, or its type rests on an argument's that is. */
    boolean hasDoubtfulType(TreePath path, MethodInvocationTree t) {
      if (mayChooseLeftOut(path, t)) return true;
      Element method = trees.getElement(path);
      if (!(method instanceof ExecutableElement) || ((ExecutableElement) method).getTypeParameters().isEmpty()) return false;
      return t.getArguments().stream().anyMatch(arg -> isDoubtful(new TreePath(path, arg)));
    }

    /**
     * Whether a call, a creation or a method reference may choose another method than javac's with the
     * files left out (JLS 15.12.2): the value it is called on has a doubtful type, or another method of
     * the name may take the arguments, and takes a type of such a file or is given a doubtful one.
     */
    boolean mayChooseLeftOut(TreePath path, Tree call) {
      if (leftOut == null) return false;
      Boolean known = doubtfulChoices.putIfAbsent(call, false);
      if (known != null) return known;
      boolean doubtful = findDoubtfulChoice(path, call);
      doubtfulChoices.put(call, doubtful);
      return doubtful;
    }

    boolean findDoubtfulChoice(TreePath path, Tree call) {
      Element el = trees.getElement(path);
      if (!(el instanceof ExecutableElement)) return false;
      List<TypeMirror> searched = new ArrayList<>();
      List<? extends ExpressionTree> args = null;
      if (call instanceof MethodInvocationTree) {
        MethodInvocationTree t = (MethodInvocationTree) call;
        args = t.getArguments();
        if (t.getMethodSelect() instanceof MemberSelectTree) {
          TreePath value = new TreePath(new TreePath(path, t.getMethodSelect()), ((MemberSelectTree) t.getMethodSelect()).getExpression());
          if (isDoubtful(value)) return true;
          searched.add(trees.getTypeMirror(value));
        } else if (!searchedByName(path, el, searched)) {
          return true;
        }
      } else if (call instanceof MemberReferenceTree) {
        TreePath value = new TreePath(path, ((MemberReferenceTree) call).getQualifierExpression());
        if (isDoubtful(value)) return true;
        searched.add(trees.getTypeMirror(value));
      } else if (call instanceof NewClassTree) {
        args = ((NewClassTree) call).getArguments();
        searched.add(el.getEnclosingElement().asType());
      } else {
        return false;
      }
      List<TreePath> given = null;
      if (args != null) {
        given = new ArrayList<>();
        for (ExpressionTree arg : args) given.add(new TreePath(path, arg));
      }
      List<ExecutableElement> others = new ArrayList<>();
      for (TypeMirror type : searched) methodsNamed(type, el.getSimpleName().toString(), others);
      others.removeIf(m -> m.equals(el));
      for (ExecutableElement other : others) {
        boolean takesLeftOut = other.getParameters().stream().anyMatch(p -> holdsLeftOut(p.asType()));
        if (given == null ? takesLeftOut : takesLeftOut && mayTake(other, given)) return true;
        if (given != null && takesAsMany(other, given.size()) && given.stream().anyMatch(this::isDoubtful)) return true;
      }
      return false;
    }

    /** Adds the types a method of a simple name is searched in, and says whether they are known: a static import may name one a file left out gives it. */
    boolean searchedByName(TreePath path, Element method, List<TypeMirror> searched) {
      for (TreePath p = path; p != null; p = p.getParentPath()) {
        if (!(p.getLeaf() instanceof ClassTree) || !isMemberOf(trees.getElement(p), method.getEnclosingElement())) continue;
        searched.add(trees.getElement(p).asType());
        return true;
      }
      String name = method.getSimpleName().toString();
      for (ImportTree i : path.getCompilationUnit().getImports()) {
        if (!i.isStatic() || !(i.getQualifiedIdentifier() instanceof MemberSelectTree)) continue;
        MemberSelectTree imported = (MemberSelectTree) i.getQualifiedIdentifier();
        if (!imported.getIdentifier().contentEquals("*") && !imported.getIdentifier().contentEquals(name)) continue;
        TypeElement holder = elements.getTypeElement(imported.getExpression().toString());
        if (holder == null) continue;
        if (leftOut.members.contains(name) && isBelowLeftOut(holder)) return false;
        searched.add(holder.asType());
      }
      return true;
    }

    /** Adds the methods of a name that a type has, declared or inherited, or its constructors. */
    void methodsNamed(TypeMirror type, String name, List<ExecutableElement> out) {
      if (type == null) return;
      if (type.getKind() == TypeKind.TYPEVAR) methodsNamed(((TypeVariable) type).getUpperBound(), name, out);
      if (type.getKind() == TypeKind.INTERSECTION) for (TypeMirror bound : ((IntersectionType) type).getBounds()) methodsNamed(bound, name, out);
      if (type.getKind() != TypeKind.DECLARED) return;
      TypeElement of = (TypeElement) ((DeclaredType) type).asElement();
      Map<String, List<ExecutableElement>> methods = methodsOf.get(of);
      if (methods == null) {
        methods = new HashMap<>();
        for (Element member : elements.getAllMembers(of)) {
          if (member instanceof ExecutableElement) methods.computeIfAbsent(member.getSimpleName().toString(), k -> new ArrayList<>()).add((ExecutableElement) member);
        }
        methodsOf.put(of, methods);
      }
      out.addAll(methods.getOrDefault(name, List.of()));
    }

    static boolean takesAsMany(ExecutableElement method, int given) {
      int params = method.getParameters().size();
      return given == params || method.isVarArgs() && given >= params - 1;
    }

    /** Whether a method may take the arguments, with nothing known of the types files left out declare. */
    boolean mayTake(ExecutableElement method, List<TreePath> args) {
      if (!takesAsMany(method, args.size())) return false;
      List<? extends VariableElement> params = method.getParameters();
      for (int i = 0; i < args.size(); i++) {
        boolean inVarArgs = method.isVarArgs() && i >= params.size() - 1;
        TypeMirror param = params.get(Math.min(i, params.size() - 1)).asType();
        if (!mayTake(param, args.get(i)) && !(inVarArgs && mayTake(((ArrayType) param).getComponentType(), args.get(i)))) return false;
      }
      return true;
    }

    /** Whether a parameter may take an argument. A type javac knows whole is below none a file left out declares. */
    boolean mayTake(TypeMirror param, TreePath arg) {
      TypeMirror type = trees.getTypeMirror(arg);
      if (type == null || takesItsTypeFromItsPlace(arg) || isDoubtful(arg) || restsOnError(type)) return true;
      TypeMirror erased = types.erasure(param);
      if (type.getKind() == TypeKind.EXECUTABLE || type.getKind() == TypeKind.VOID) return true;
      return !hasError(erased) && types.isAssignable(types.erasure(type), erased);
    }

    /** Whether an expression's type is the one its place asks for (JLS 15.2): a lambda, a method reference, null, or a generic call's result. */
    boolean takesItsTypeFromItsPlace(TreePath path) {
      Tree t = path.getLeaf();
      if (t instanceof ParenthesizedTree) return takesItsTypeFromItsPlace(new TreePath(path, ((ParenthesizedTree) t).getExpression()));
      if (t instanceof ConditionalExpressionTree)
        return takesItsTypeFromItsPlace(new TreePath(path, ((ConditionalExpressionTree) t).getTrueExpression())) || takesItsTypeFromItsPlace(new TreePath(path, ((ConditionalExpressionTree) t).getFalseExpression()));
      if (t instanceof LambdaExpressionTree || t instanceof MemberReferenceTree || t.getKind() == Tree.Kind.NULL_LITERAL || t.getKind().name().equals("SWITCH_EXPRESSION")) return true;
      if (!(t instanceof MethodInvocationTree)) return false;
      Element method = trees.getElement(path);
      return method instanceof ExecutableElement && ((ExecutableElement) method).getReturnType().getKind() == TypeKind.TYPEVAR && ((ExecutableElement) method).getTypeParameters().stream().anyMatch(p -> types.isSameType(p.asType(), ((ExecutableElement) method).getReturnType()));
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
        /** Emits the constructor that `run`, which javac makes of the declaration `decl`, runs: no call is written for it. */
        void emitImplicit(Tree decl, TreePath run) {
          ExecutableElement constructor = constructorOf(run);
          long at = sp.getStartPosition(cu, decl);
          if (constructor == null || at < 0) return;
          emitAt(at, constructor.getEnclosingElement().getSimpleName().toString(), "implicit", () -> wholeFile != null ? unresolved(wholeFile) : implicitRun(run, constructor));
        }

        void emit(Tree call, Tree name, String callee, Supplier<String> asked) {
          String called = name instanceof IdentifierTree ? ((IdentifierTree) name).getName().toString() : name instanceof MemberSelectTree ? ((MemberSelectTree) name).getIdentifier().toString() : name instanceof MemberReferenceTree ? ((MemberReferenceTree) name).getName().toString() : "";
          if (called.isEmpty()) return;
          long at = name instanceof MemberSelectTree || name instanceof MemberReferenceTree ? sp.getEndPosition(cu, name) - called.length() : sp.getStartPosition(cu, name);
          // A call javac makes up, such as a default constructor's `super()`, is written nowhere.
          if (writtenAt(text, at, called)) emitAt(at, called, callee, asked);
        }

        void emitAt(long at, String called, String callee, Supplier<String> asked) {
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
          TreePath leavesOut = simple.equals("super") && !writtenAt(text, sp.getStartPosition(cu, select), simple) ? leavesOutSuper(path) : null;
          if (leavesOut != null) emitImplicit(leavesOut.getLeaf(), path);
          emit(t, select, callee, () -> {
            String answer = wholeFile != null ? unresolved(wholeFile) : errorAt(t) ? unresolved("javac reports an error at the call") : invocation(path, t, callee, staticImportFailed);
            return answer.startsWith("{\"unresolved\"") ? answer : answer + may(t, path, callee);
          });
          return super.visitMethodInvocation(t, v);
        }

        @Override
        public Void visitNewClass(NewClassTree t, Void v) {
          Tree type = typeName(t.getIdentifier());
          TreePath path = getCurrentPath();
          Tree created = type;
          emit(t, type, "creation", () -> wholeFile != null ? unresolved(wholeFile) : errorAt(t) ? unresolved("javac reports an error at the call") : creation(path, t, created));
          return super.visitNewClass(t, v);
        }

        @Override
        public Void visitVariable(VariableTree t, Void v) {
          Element e = trees.getElement(getCurrentPath());
          if (e != null && e.getKind() == ElementKind.ENUM_CONSTANT && t.getInitializer() instanceof NewClassTree) emitImplicit(t, new TreePath(getCurrentPath(), t.getInitializer()));
          return super.visitVariable(t, v);
        }

        @Override
        public Void visitMemberReference(MemberReferenceTree t, Void v) {
          TreePath path = getCurrentPath();
          if (t.getMode() == MemberReferenceTree.ReferenceMode.NEW)
            emit(t, typeName(t.getQualifierExpression()), "reference", () -> wholeFile != null ? unresolved(wholeFile) : errorAt(t) ? unresolved("javac reports an error at the reference") : constructorReference(path, t));
          else
            emit(t, t, "reference", () -> wholeFile != null ? unresolved(wholeFile) : errorAt(t) ? unresolved("javac reports an error at the reference") : reference(path, t));
          return super.visitMemberReference(t, v);
        }
      }.scan(cu, null);
      return out;
    }

    /** The file's "names" field: the names in it that javac proves to mean a type or a field of the repo. */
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
          if (e == null || mistakenNames.contains(getCurrentPath().getLeaf()) || hasError(e.asType()) && e instanceof TypeElement || !provenName(getCurrentPath(), e, failedStatics, foundStatics)) return;
          boolean field = e.getKind().isField();
          String decl = field || e instanceof TypeElement ? repoDeclaration(e) : null;
          if (decl == null) return;
          if (field) names.add("{\"pos\":" + at + ",\"field\":{\"file\":" + quote(fileOf(e)) + ",\"holder\":" + quote(holderOf(e)) + ",\"name\":" + quote(name) + "}}");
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
        if (type == null || hasError(type) || restsOnError(type) && !declares(type, e)) return false;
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

    /** Whether the type itself declares the field, which hides what it inherits by the name (8.3). */
    static boolean declares(TypeMirror type, Element e) {
      return e.getKind().isField() && type.getKind() == TypeKind.DECLARED && ((DeclaredType) type).asElement().equals(e.getEnclosingElement());
    }

    /** Whether a declaration is written in the class `c`, at any depth. */
    static boolean declaredIn(Element e, Element c) {
      for (Element at = e.getEnclosingElement(); at != null; at = at.getEnclosingElement()) if (at.equals(c)) return true;
      return false;
    }

    /** Whether a file left out declares the top-level type too, and the one javac reads is not of the source root of the file answered for. */
    boolean mayBeLeftOut(TypeElement type) {
      return leftOut != null && leftOut.topLevel.contains(type.getQualifiedName().toString()) && !sourceRoot(trees.getPath(type).getCompilationUnit()).equals(asked);
    }

    /** The folder a file's package starts at (JLS 7.4.1), or the file's own when its path does not end in its package. */
    static Path sourceRoot(CompilationUnitTree cu) {
      Path folder = Paths.get(cu.getSourceFile().toUri()).normalize().getParent();
      Path pkg = Paths.get(cu.getPackageName() == null ? "" : cu.getPackageName().toString().replace('.', '/'));
      if (cu.getPackageName() == null || !folder.endsWith(pkg)) return folder;
      return folder.getRoot().resolve(folder.subpath(0, folder.getNameCount() - pkg.getNameCount()));
    }

    String fileOf(Element e) {
      return relative(root, trees.getPath(e).getCompilationUnit().getSourceFile());
    }

    /** The type that declares a field, as the graph names it: through the types it is a member of, less its package. */
    static String holderOf(Element field) {
      Element holder = field.getEnclosingElement();
      String name = holder.getSimpleName().toString();
      // A field of a class with no name is named by its own.
      if (name.isEmpty()) return name;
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
      if (method.getKind() == ElementKind.CONSTRUCTOR) return callee.equals("super") && extendsMistaken(path) ? unresolved(LEFT_OUT) : withConstructor(target(method.getEnclosingElement()), path);
      return mayChooseLeftOut(path, t) ? unresolved(LEFT_OUT) : target(method);
    }

    /** The answer for a method reference, `x::m`: the method javac finds for it (JLS 15.13.1). */
    String reference(TreePath path, MemberReferenceTree t) {
      Element el = trees.getElement(path);
      if (!(el instanceof ExecutableElement) || el.getKind() != ElementKind.METHOD) return unresolved("javac names no method");
      for (VariableElement p : ((ExecutableElement) el).getParameters()) if (hasError(p.asType())) return unresolved("a parameter's type is one javac cannot find");
      TypeMirror type = trees.getTypeMirror(new TreePath(path, t.getQualifierExpression()));
      if (type == null || restsOnError(type)) return unresolved("the type the method is looked up in has a type javac cannot find");
      return mayChooseLeftOut(path, t) ? unresolved(LEFT_OUT) : target(el);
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
        if (leftOut != null && isDoubtful(new TreePath(path, t.getEnclosingExpression()))) return unresolved(LEFT_OUT);
      } else if (type instanceof IdentifierTree) {
        String why = scopeError(path, cls.getEnclosingElement());
        if (why != null) return why;
      } else if (type instanceof MemberSelectTree) {
        Element qualifier = trees.getElement(new TreePath(new TreePath(path, type), ((MemberSelectTree) type).getExpression()));
        if (qualifier instanceof TypeElement && restsOnError(qualifier.asType())) return unresolved("the type the class is looked up in has a type javac cannot find");
      }
      return isMistaken(type) ? unresolved(LEFT_OUT) : withConstructor(target(cls), path);
    }

    /**
     * The declaration that leaves out the `super()` javac makes at `path`: the constructor it is in
     * (JLS 8.8.7), or the class, when that has no constructor (8.8.9); null for an anonymous class, and for one that names no superclass.
     */
    TreePath leavesOutSuper(TreePath path) {
      TreePath constructor = path;
      while (!(constructor.getLeaf() instanceof MethodTree)) constructor = constructor.getParentPath();
      Element e = trees.getElement(constructor);
      TreePath type = constructor.getParentPath();
      if (e == null || e.getEnclosingElement().getSimpleName().length() == 0 || ((ClassTree) type.getLeaf()).getExtendsClause() == null) return null;
      return elements.getOrigin(e) == Elements.Origin.EXPLICIT ? constructor : type;
    }

    /** The answer for a reference to a constructor, `C::new` (JLS 15.13.1): the class, with the constructor javac finds for it. */
    String constructorReference(TreePath path, MemberReferenceTree t) {
      ExecutableElement constructor = constructorOf(path);
      if (constructor == null) return unresolved("javac names no constructor");
      Element cls = constructor.getEnclosingElement();
      Tree type = typeName(t.getQualifierExpression());
      if (type instanceof IdentifierTree) {
        String why = scopeError(path, cls.getEnclosingElement());
        if (why != null) return why;
      }
      return isMistaken(type) ? unresolved(LEFT_OUT) : withConstructor(target(cls), path);
    }

    /** The answer for a run of a constructor that no call is written for: the constructor, when a file writes it. */
    String implicitRun(TreePath run, ExecutableElement constructor) {
      if (elements.getOrigin(constructor) != Elements.Origin.EXPLICIT) return "{\"external\":" + quote(qualified(constructor)) + "}";
      if (run.getLeaf() instanceof MethodInvocationTree && extendsMistaken(run)) return unresolved(LEFT_OUT);
      return provenConstructor(run, constructor) ? target(constructor) : unresolved("a type javac cannot find may choose another constructor");
    }

    /** A construction's answer, a class, with the constructor it runs beside it, when javac proves it and a file writes it. */
    String withConstructor(String answer, TreePath run) {
      if (!answer.startsWith("{\"repo\"")) return answer;
      ExecutableElement constructor = constructorOf(run);
      if (constructor == null || elements.getOrigin(constructor) != Elements.Origin.EXPLICIT || !provenConstructor(run, constructor)) return answer;
      String decl = repoDeclaration(constructor);
      return decl == null ? answer : answer.substring(0, answer.length() - 1) + ",\"constructor\":" + decl + "}";
    }

    /**
     * The constructor that a creation, a `this(…)`, a `super(…)` or a reference to one runs; for an
     * anonymous class, which has a constructor nobody writes, the one of the class above that it
     * passes its arguments to (JLS 15.9.5.1). Null when javac names none.
     */
    ExecutableElement constructorOf(TreePath run) {
      Element el = trees.getElement(run);
      if (!(el instanceof ExecutableElement) || el.getKind() != ElementKind.CONSTRUCTOR) return null;
      if (!(run.getLeaf() instanceof NewClassTree) || ((NewClassTree) run.getLeaf()).getClassBody() == null) return (ExecutableElement) el;
      TreePath body = new TreePath(run, ((NewClassTree) run.getLeaf()).getClassBody());
      for (Tree member : ((ClassTree) body.getLeaf()).getMembers()) {
        if (!(member instanceof MethodTree) || !((MethodTree) member).getName().contentEquals("<init>")) continue;
        TreePath block = new TreePath(new TreePath(body, member), ((MethodTree) member).getBody());
        for (StatementTree s : ((MethodTree) member).getBody().getStatements())
          if (s instanceof ExpressionStatementTree && ((ExpressionStatementTree) s).getExpression() instanceof MethodInvocationTree)
            return constructorOf(new TreePath(new TreePath(block, s), ((ExpressionStatementTree) s).getExpression()));
      }
      return null;
    }

    /** Whether nothing javac cannot find, and no file left out, may choose another constructor (JLS 15.12.2). */
    boolean provenConstructor(TreePath run, ExecutableElement constructor) {
      Tree t = run.getLeaf();
      List<? extends ExpressionTree> args = t instanceof NewClassTree ? ((NewClassTree) t).getArguments() : t instanceof MethodInvocationTree ? ((MethodInvocationTree) t).getArguments() : List.of();
      for (ExpressionTree arg : args) {
        TypeMirror type = trees.getTypeMirror(new TreePath(run, arg));
        if (type == null || hasError(type)) return false;
      }
      for (VariableElement p : constructor.getParameters()) if (hasError(p.asType())) return false;
      // With a file left out, only a class with no other constructor is sure to run this one.
      return leftOut == null || constructor.getEnclosingElement().getEnclosedElements().stream().filter(e -> e.getKind() == ElementKind.CONSTRUCTOR).count() == 1;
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
      if (mayBeLeftOut((TypeElement) outermost)) return unresolved(LEFT_OUT);
      String decl = place(target);
      return decl == null ? unresolved("the language declares it: no file writes it") : "{\"repo\":" + decl + "}";
    }

    /** A declaration of the repo as {"file", "name", "start", "end"}, or null when none fits: see target. */
    String repoDeclaration(Element target) {
      Element outermost = target;
      while (!(outermost.getEnclosingElement() instanceof PackageElement) && outermost.getEnclosingElement() != null) outermost = outermost.getEnclosingElement();
      if (!(outermost instanceof TypeElement) || trees.getPath(outermost) == null) return null;
      if (twice.contains(((TypeElement) outermost).getQualifiedName().toString()) || mayBeLeftOut((TypeElement) outermost)) return null;
      return place(target);
    }

    /** Where a file writes the declaration, as {"file", "name", "start", "end"}; null when no file writes it. */
    String place(Element target) {
      TreePath at = trees.getPath(target);
      if (at == null || at.getLeaf() == null) return null;
      CompilationUnitTree cu = at.getCompilationUnit();
      long start = sp.getStartPosition(cu, at.getLeaf()), end = sp.getEndPosition(cu, at.getLeaf());
      if (start < 0 || end < 0) return null;
      // A constructor has its class's name in the graph, as in the code.
      String name = (target.getKind() == ElementKind.CONSTRUCTOR ? target.getEnclosingElement() : target).getSimpleName().toString();
      return "{\"file\":" + quote(relative(root, cu.getSourceFile())) + ",\"name\":" + quote(name) + ",\"start\":" + cu.getLineMap().getLineNumber(start) + ",\"end\":" + cu.getLineMap().getLineNumber(Math.max(start, end - 1)) + "}";
    }

    /** Whether the type, or any of its supertypes, is or holds a type javac cannot find. */
    boolean restsOnError(TypeMirror type) {
      if (hasError(type)) return true;
      if (type.getKind() == TypeKind.DECLARED) {
        Element e = ((DeclaredType) type).asElement();
        // What is above a type outside the repo is none a file left out declares.
        if (leftOut != null && trees.getPath(e) == null) return false;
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

  /** Whether the type is, or holds, a type javac cannot find, or one it took for a type of a file left out. */
  static boolean hasError(TypeMirror type) {
    return hasError(type, Collections.newSetFromMap(new IdentityHashMap<>()), false);
  }

  /** As above; with `ofLeftOut`, only a type a file left out may declare counts. */
  static boolean hasError(TypeMirror type, Set<Element> seen, boolean ofLeftOut) {
    if (type == null) return false;
    switch (type.getKind()) {
      case ERROR:
        return !ofLeftOut || leftOut.mayDeclare(type);
      case DECLARED: {
        DeclaredType d = (DeclaredType) type;
        if (mistaken.contains(d.asElement())) return true;
        for (TypeMirror a : d.getTypeArguments()) if (hasError(a, seen, ofLeftOut)) return true;
        return hasError(d.getEnclosingType(), seen, ofLeftOut);
      }
      case ARRAY:
        return hasError(((ArrayType) type).getComponentType(), seen, ofLeftOut);
      case TYPEVAR: {
        TypeVariable v = (TypeVariable) type;
        if (!seen.add(v.asElement())) return false;
        return hasError(v.getUpperBound(), seen, ofLeftOut) || hasError(v.getLowerBound(), seen, ofLeftOut);
      }
      case WILDCARD: {
        WildcardType w = (WildcardType) type;
        return hasError(w.getExtendsBound(), seen, ofLeftOut) || hasError(w.getSuperBound(), seen, ofLeftOut);
      }
      case INTERSECTION:
        for (TypeMirror b : ((IntersectionType) type).getBounds()) if (hasError(b, seen, ofLeftOut)) return true;
        return false;
      case UNION:
        for (TypeMirror b : ((UnionType) type).getAlternatives()) if (hasError(b, seen, ofLeftOut)) return true;
        return false;
      default:
        return false;
    }
  }

  /** The name a type is written with, less its annotations and type arguments. */
  static Tree typeName(Tree type) {
    while (type instanceof ParameterizedTypeTree || type instanceof AnnotatedTypeTree)
      type = type instanceof ParameterizedTypeTree ? ((ParameterizedTypeTree) type).getType() : ((AnnotatedTypeTree) type).getUnderlyingType();
    return type;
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
