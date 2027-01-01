// Uses of a type in Java (docs/CODE_GRAPH.md, "A use of a type is a `uses_type` edge"): a type named
// in a parameter, a return type, a field, a variable, a type argument, a bound, a cast, a type test, a
// `throws`, a `catch` or before a dot has an edge from the symbol that writes it, to the type its canonical name
// proves (JLS 6.4.1, 6.5.5). The edges expected are written by hand from the language's rules, and
// are the same by name and by type, but where only javac knows what a type outside the repo has.
import { expect, setDefaultTimeout, test } from "bun:test";
import { deadCode, impact, lookupSymbol } from "../../src/index.ts";
import { javaFound, jdkRequired } from "../lib/jdk.ts";
import { describeTypeUses } from "../lib/type-uses.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

const at = (type: string): string => `app/rows/${type.split(".")[0]}.java#${type}`;
const uses = (user: string, ...types: string[]): string[] => types.map((type) => `${user} -> ${at(type)}`);

/** Each way to use a type, where `p` is what the file writes before its name. */
const written = (p: string): string => `
public class Use<B extends ${p}Store> {
  ${p}Row field;
  static java.util.List<${p}Row> listed;
  int parameter(${p}Row r) { return 1; }
  int variadic(${p}Row... rs) { return 1; }
  ${p}Row[] returned() { return null; }
  int local() { ${p}Row r = null; return 1; }
  int argument(java.util.Map<String, ? extends ${p}Row> m) { return 1; }
  Object explicit() { return this.<${p}Row>plain(null); }
  <T> Object plain(T t) { return t; }
  <T extends ${p}Store> int bound(T t) { return 1; }
  Object cast(Object x) { return (${p}Row) x; }
  boolean tested(Object x) { return x instanceof ${p}Row; }
  boolean pattern(Object x) { return x instanceof ${p}Row r && r != null; }
  void thrown() throws ${p}Fault { }
  void caught() { try { thrown(); } catch (${p}Fault e) { } }
  void looped(java.util.List<${p}Row> rs) { for (${p}Row r : rs) { } }
  Object literal() { return ${p}Row.class; }
  Object array() { return new ${p}Row[3]; }
  Object lambda() { java.util.function.Function<${p}Row, String> f = (${p}Row r) -> ""; return f; }
  Object nested(${p}Row.Part p) { return p; }
  Object made() { return new ${p}Row(); }
}
class Sub extends ${p}Box<${p}Row> implements ${p}Store { }
record Point(${p}Row at) { }
interface Member { ${p}Row save(${p}Row r); }
`;

/** The users those ways make. */
const USERS = [
  ...["parameter", "variadic", "returned", "local", "argument", "explicit", "cast", "tested", "pattern", "looped", "literal", "array", "lambda"].flatMap((user) => uses(`Use.${user}`, "Row")),
  ...["Sub", "Point", "Member.save", "function"].flatMap((user) => uses(user, "Row")),
  ...["Use", "Use.bound"].flatMap((user) => uses(user, "Store")),
  ...["Use.thrown", "Use.caught"].flatMap((user) => uses(user, "Fault")),
  ...uses("Use.nested", "Row", "Row.Part"),
].sort();
/** Those of the class's fields: the symbol that writes them is the class. */
const OF_FIELDS = uses("Use", "Row");

const FILES: Record<string, string> = {
  "app/rows/Row.java": "package app.rows;\npublic class Row { public static class Part { } Row next; Row copy() { return null; } public static int help() { return 1; } }\n",
  "app/rows/Store.java": "package app.rows;\npublic interface Store { }\n",
  "app/rows/Box.java": "package app.rows;\npublic class Box<T> { }\n",
  "app/rows/Fault.java": "package app.rows;\npublic class Fault extends RuntimeException { }\n",
  "app/rows/Use.java": `package app.rows;\n${written("")}`,
  "app/one/Use.java": `package app.one;\nimport app.rows.Row;\nimport app.rows.Store;\nimport app.rows.Box;\nimport app.rows.Fault;\n${written("")}`,
  "app/all/Use.java": `package app.all;\nimport app.rows.*;\n${written("")}`,
  "app/full/Use.java": `package app.full;\n${written("app.rows.")}`,
  "app/none/None.java": `package app.none;
import app.rows.Row;
import java.util.List;
class None {
  <Row> Row generic(Row r) { return r; }
  List<String> outside(Integer n, StringBuilder b) { var v = n; return null; }
}
`,
  "app/none/Nearer.java": `package app.none;
import app.rows.Row;
class Nearer {
  static class Row { }
  Row own(Row r) { return r; }
}
class Inherits extends Holds {
  Row above(Row r) { return r; }
}
class Library extends Thread {
  State held(State s) { return s; }
}
class State { }
enum Phase { OPEN { Row held(Row r) { return r; } } }
`,
  "app/none/Holds.java": "package app.none;\nclass Holds { static class Row { } }\n",
  // What a type around the use is below, whose member types may be nearer than an import's.
  "app/above/Base.java": "package app.above;\npublic class Base { protected static class Row { } static class Fault { } private static class Store { } }\n",
  "app/above/Mid.java": "package app.above;\npublic class Mid extends Base implements Cloneable { }\n",
  "app/below/Sub.java": `package app.below;
import app.above.Mid;
import app.rows.*;
class Sub extends Mid {
  Row own(Fault f, Store s) { return null; }
  Mid.Row through(Mid m) { return null; }
  class In extends Row { }
}
class Known implements Cloneable, java.io.Serializable {
  Row known(Row r) { return r; }
  class Held extends Box<Row> { }
}
class Made {
  Object object() { return new Object() { Row inObject(Row r) { return r; } }; }
  Object ofRepo() { return new Mid() { Row inMid(Row r) { return r; } }; }
}
`,
  "app/below/Outside.java": `package app.below;
import app.rows.*;
class Closes implements AutoCloseable {
  public void close() { }
  Row closes(Row r) { return r; }
  Object anonymous() { return new Thread() { Row inThread(Row r) { return r; } }; }
  static class Shelf<T> { }
  static class Low extends Closes.Shelf<String> { }
}
class Lost extends lib.Missing {
  Row lost(Row r) { return r; }
}
`,
  // A type named before a dot, one method for each form.
  "app/dots/Kit.java": `package app.dots;
public class Kit {
  public static final int SIZE = 1;
  public static int open() { return 1; }
  public static int open(int n) { return n; }
  public static int shut() { return 1; }
  public @interface Mark { int value() default 0; }
  public static class Part { public static int bolt() { return 1; } }
}
`,
  "app/dots/Step.java": "package app.dots;\npublic interface Step { default int go() { return 1; } }\n",
  "app/dots/Forms.java": `package app.dots;
import java.util.function.Supplier;
class Forms implements Step {
  int method() { return Kit.shut(); }
  int overload() { return Kit.open(1); }
  int missing() { return Kit.lost(); }
  int constant() { return Kit.SIZE; }
  int inner() { return Kit.Part.bolt(); }
  int whole() { return app.dots.Kit.shut(); }
  Object creation() { return new Kit.Part(); }
  Supplier<Integer> reference() { return Kit::shut; }
  Supplier<?> constructor() { return Kit::new; }
  @Kit.Mark int mark() { return 1; }
  @Kit.Mark(Kit.SIZE) int marked() { return 1; }
  public int go() { return Step.super.go(); }
  static class Own extends Kit.Part { }
  class Deep { class Deeper { Object self() { return Forms.this; } } }
}
`,
  // A variable of the name comes first, wherever it is declared (JLS 6.4.2).
  "app/dots/Variables.java": `package app.dots;
import static app.dots.Names.*;
class Variables {
  int parameter(Other Kit) { return Kit.shut(); }
  int local() { Other Kit = null; return Kit.shut(); }
  int type() { return Kit.shut(); }
}
class WithField { Other Kit; int field() { return Kit.shut(); } }
class Above { Other Kit; }
class Inherits extends Above { int inherited() { return Kit.shut(); } }
class Imports { int imported() { return Step.shut(); } }
class Other { int shut() { return 1; } }
`,
  "app/dots/Names.java": "package app.dots;\nclass Names { static Other Step; }\n",
  "app/dots/Around.java": `package app.dots;
import app.far.Holds;
class Around extends Holds {
  static class Tag { static int id() { return 1; } }
  static class Mine { static int id() { return 1; } }
  int hidden() { return Tag.id(); }
  int shown() { return Mine.id(); }
}
class Library extends lib.Missing {
  static class Mine { static int id() { return 1; } }
  int shown() { return Mine.id(); }
  int unknown() { return Kit.shut(); }
}
`,
  "app/far/Holds.java": "package app.far;\npublic class Holds { protected String Tag; }\n",
  "app/dead/Called.java": "package app.dead;\nclass Called { static void run() { } }\n",
  "app/dead/Read.java": "package app.dead;\nclass Read { static final int ONE = 1; }\n",
  "app/dead/Built.java": "package app.dead;\nclass Built { }\n",
  "app/dead/Within.java": "package app.dead;\nclass Within { static int id() { return 1; } static class In { int own() { return Within.id(); } Object self() { return new Object() { int deep() { return Within.id(); } }; } } }\n",
  "app/dead/Shadowed.java": "package app.dead;\nclass Shadowed { int id() { return 1; } }\n",
  "app/dead/Signature.java": "package app.dead;\nclass Signature { }\n",
  "app/dead/Field.java": "package app.dead;\nclass Field { }\n",
  "app/dead/Alone.java": "package app.dead;\nclass Alone { Alone next; Alone copy() { return null; } }\n",
  "app/dead/Idle.java": "package app.dead;\nclass Idle { }\n",
  "app/dead/Main.java": "package app.dead;\npublic class Main { private Field kept; public static void main(String[] args) { take(null); Called.run(); java.util.function.Supplier<Object> s = Built::new; } static void take(Signature s) { int n = Read.ONE; } static int hides(Main Shadowed) { return Shadowed.id(); } int id() { return 1; } }\n",
};

describeTypeUses("Java", FILES, { runs: javaFound, required: jdkRequired, name: "JDK" }, ({ from, edges, db, layer }) => {
  test("means the member type a type around it inherits, else what an import gives, once all above that type is known", () => {
    const base = (user: string): string => `${user} -> app/above/Base.java#Base.Row`;
    const mid = "app/above/Mid.java#Mid";
    // `Base` passes `Row` on, and neither `Fault`, which its package alone sees, nor `Store`.
    const above = [base("Sub.own"), ...uses("Sub.own", "Fault", "Store"), base("Sub.through"), `Sub.through -> ${mid}`, base("Sub.In"), `Sub -> ${mid}`];
    const known = [...uses("Known.known", "Row"), ...uses("Known.Held", "Box", "Row"), ...uses("inObject", "Row"), base("inMid")];
    expect(from("app/below/Sub.java")).toEqual([...above, ...known].sort());
  });

  test("has an edge below a type outside the repo when javac alone knows what that type has", () => {
    expect(from("app/below/Outside.java")).toEqual(layer === "type-based" ? [...uses("Closes.closes", "Row"), "Closes.Low -> app/below/Outside.java#Closes", "Closes.Low -> app/below/Outside.java#Closes.Shelf", ...uses("inThread", "Row")].sort() : []);
  });

  test("has an edge for each way to write it, in the package, through each import and by its whole name", () => {
    const expected = [...new Set([...USERS, ...OF_FIELDS])].sort();
    for (const file of ["app/rows/Use.java", "app/one/Use.java", "app/all/Use.java", "app/full/Use.java"]) expect(from(file).filter((edge) => !edge.startsWith("Sub ->") || edge.endsWith("#Row"))).toEqual(expected);
  });

  test("a creation and a heritage clause keep their own edge alone", () => {
    expect(edges("app/one/Use.java", "calls")).toContain(`Use.made -> ${at("Row")}`);
    expect(from("app/one/Use.java")).not.toContain(`Use.made -> ${at("Row")}`);
    const clauses = db().query("SELECT count(*) AS n FROM edges e JOIN symbols s ON s.id = e.src_id WHERE s.path = 'app/one/Use.java' AND s.name = 'Sub' AND e.kind = 'uses_type' AND e.hint = '<heritage>'").get();
    expect(clauses).toEqual({ n: 2 });
  });

  test("has none for a type parameter, a nearer type and a name nothing proves", () => {
    expect(from("app/none/None.java")).toEqual([]);
    // `Library` may have the JDK's `State`, and does.
    expect(from("app/none/Nearer.java").filter((edge) => edge.includes(".own"))).toEqual(["Nearer.own -> app/none/Nearer.java#Nearer.Row"]);
    expect(from("app/none/Nearer.java").filter((edge) => edge.startsWith("Inherits.") || edge.startsWith("Library."))).toEqual(["Inherits.above -> app/none/Holds.java#Holds.Row"]);
    expect(from("app/none/Nearer.java").filter((edge) => edge.startsWith("held "))).toEqual([`held -> ${at("Row")}`]);
    expect(db().query("SELECT count(*) AS n FROM edges WHERE kind = 'uses_type' AND dst_id IS NULL").get()).toEqual({ n: 0 });
  });

  test("has an edge from what names it before a dot, also when its member is not resolved", () => {
    const at = (user: string, ...types: string[]): string[] => types.map((type) => `${user} -> app/dots/${type.split(".")[0]}.java#${type}`);
    const kit = ["method", "overload", "missing", "constant", "whole", "reference", "creation", "mark", "marked"].flatMap((user) => at(`Forms.${user}`, "Kit"));
    // The reference to a constructor has the edge to its class where javac answers it, and there is one.
    const constructor = at("Forms.constructor", "Kit");
    expect(edges("app/dots/Forms.java", "references").filter((edge) => edge === constructor[0])).toEqual(layer === "type-based" ? constructor : []);
    const expected = [...kit, ...(layer === "type-based" ? [] : constructor), ...at("Forms.inner", "Kit", "Kit.Part"), ...at("Forms.go", "Step"), ...at("Forms.Own", "Kit", "Kit.Part"), ...at("Forms", "Step"), ...at("Forms.Deep.Deeper.self", "Forms")];
    expect(from("app/dots/Forms.java")).toEqual(expected.sort());
  });

  test("has none where a variable of the name is in scope", () => {
    expect(from("app/dots/Variables.java").filter((edge) => edge.endsWith("#Kit") || edge.endsWith("#Step"))).toEqual(["Variables.type -> app/dots/Kit.java#Kit"]);
    // `Holds` has a field `Tag`; what `lib.Missing` has, nothing tells.
    const shown = (holder: string): string => `${holder}.shown -> app/dots/Around.java#${holder}.Mine`;
    expect(from("app/dots/Around.java").filter((edge) => !edge.startsWith("Around -> "))).toEqual([shown("Around"), shown("Library")]);
  });

  test("is read by a card and by impact, one step", () => {
    const card = lookupSymbol(db(), layer, "Fault", "app/rows/Fault.java").cards[0]!;
    const files = ["app/all/Use.java", "app/full/Use.java", "app/one/Use.java", "app/rows/Use.java"];
    const users = files.flatMap((file) => [`${file} Use.caught`, `${file} Use.thrown`]);
    expect(card.typeUsers?.map((user) => `${user.path} ${user.qualifiedName}`).sort()).toEqual([...users, "app/below/Sub.java Sub.own"].sort());
    const answer = impact(db(), layer, "Row.Part", { path: "app/rows/Row.java" });
    if (answer.symbol === null) throw new Error("no Part");
    expect(answer.callers.map((c) => [c.qualifiedName, c.depth, c.typeUse])).toEqual(Array(4).fill(["Use.nested", 1, "Use.nested uses Row.Part as a type"]));
  });

  test("a class named only in a signature, a field or before a dot is not unused; one only code inside it names is", () => {
    const unused = deadCode(db(), layer, { category: "unused", kind: "type", limit: 200 }).rows.filter((row) => row.path.startsWith("app/dead/")).map((row) => row.qualifiedName);
    for (const name of ["Alone", "Idle", "Within", "Shadowed"]) expect(unused).toContain(name);
    for (const name of ["Signature", "Field", "Called", "Read", "Built"]) expect(unused).not.toContain(name);
  });
});
