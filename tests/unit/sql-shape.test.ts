// The table shape an SQL statement states (CODE_GRAPH.md, "A database's entity-relationship
// diagram"): a CREATE TABLE with a column list gives its columns with types, NOT NULL and primary-key
// marks, and its foreign keys; an ALTER TABLE gives what it adds and flags what else reshapes the
// table. Every other statement gives no shape, and the refs, routines and completeness stay as they were.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readSql, type SqlShape, type SqlStatement } from "../../src/languages/sql/parser.ts";

setDefaultTimeout(30_000);

const HOLE = "sql_hole";

function only(text: string): SqlStatement {
  const statements = readSql(text, HOLE);
  expect(statements).toHaveLength(1);
  return statements[0]!;
}

const shapeOf = (text: string): SqlShape | undefined => only(text).shape;

const column = (name: string, type: string, notnull = false, primary = false) => ({ name, type, notnull, primary });

describe("a CREATE TABLE with a column list", () => {
  test("gives its columns in order with type, NOT NULL and primary key from column options, and a column-level REFERENCES", () => {
    expect(shapeOf("CREATE TABLE Orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), note VARCHAR(20))")).toEqual({
      op: "create",
      table: "orders",
      columns: [column("id", "INTEGER", false, true), column("customer_id", "INTEGER", true), column("note", "VARCHAR(20)")],
      foreign: [{ columns: ["customer_id"], table: "customers", referred: ["id"] }],
    });
  });

  test("takes the primary key and foreign keys from table-level constraints alike, naming tables by their last part", () => {
    const text = [
      "CREATE TABLE IF NOT EXISTS shop.lines (",
      "  order_id INTEGER, n INT, sku TEXT,",
      "  PRIMARY KEY (order_id, n),",
      "  FOREIGN KEY (order_id) REFERENCES shop.orders (id),",
      "  CONSTRAINT by_sku FOREIGN KEY (sku) REFERENCES products",
      ")",
    ].join("\n");
    expect(shapeOf(text)).toEqual({
      op: "create",
      table: "lines",
      columns: [column("order_id", "INTEGER", false, true), column("n", "INT", false, true), column("sku", "TEXT")],
      foreign: [
        { columns: ["order_id"], table: "orders", referred: ["id"] },
        { columns: ["sku"], table: "products", referred: [] },
      ],
    });
  });

  test("a foreign key over several columns keeps them in order", () => {
    const shape = shapeOf("CREATE TABLE t (a INT, b INT, FOREIGN KEY (b, a) REFERENCES u (y, x))");
    expect(shape?.foreign).toEqual([{ columns: ["b", "a"], table: "u", referred: ["y", "x"] }]);
  });

  test("a column with no type has an empty type", () => {
    expect(shapeOf("CREATE TABLE t (a, b)")?.columns).toEqual([column("a", ""), column("b", "")]);
  });

  test("a table, column or referenced table holding the hole gives no shape, and the statement keeps its refs", () => {
    for (const text of ["CREATE TABLE SQL_HOLE (a INT)", "CREATE TABLE t (SQL_HOLE INT)", "CREATE TABLE t (a INT REFERENCES SQL_HOLE(id))"]) {
      const statement = only(text);
      expect(statement.read).toBe(true);
      expect(statement.shape).toBeUndefined();
    }
  });

  test("a shape the dialects disagree on is dropped, and the statement is still read with its tables", () => {
    // ClickHouse reads Nullable(String) as its own type; the other dialects read a custom one.
    const statement = only("CREATE TABLE t (a Nullable(String))");
    expect(statement.read).toBe(true);
    expect(statement.refs).toEqual([{ op: "write", creates: true, at: { to: "table", name: "t" } }]);
    expect(statement.shape).toBeUndefined();
  });
});

describe("an ALTER TABLE", () => {
  test("gives the column it adds, with no reshape", () => {
    expect(shapeOf("ALTER TABLE orders ADD COLUMN shipped_at TEXT NOT NULL")).toEqual({
      op: "alter",
      table: "orders",
      columns: [column("shipped_at", "TEXT", true)],
      foreign: [],
      reshapes: false,
    });
  });

  test("gives the foreign keys it adds, from a column's REFERENCES and from an added constraint", () => {
    expect(shapeOf("ALTER TABLE orders ADD COLUMN customer_id INT REFERENCES customers(id)")?.foreign).toEqual([
      { columns: ["customer_id"], table: "customers", referred: ["id"] },
    ]);
    expect(shapeOf("ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (customer_id) REFERENCES customers (id)")).toEqual({
      op: "alter",
      table: "orders",
      columns: [],
      foreign: [{ columns: ["customer_id"], table: "customers", referred: ["id"] }],
      reshapes: false,
    });
  });

  test("flags a statement that drops or renames a column, drops a constraint or renames the table", () => {
    for (const text of [
      "ALTER TABLE orders DROP COLUMN note",
      "ALTER TABLE orders RENAME COLUMN note TO memo",
      "ALTER TABLE orders DROP CONSTRAINT fk",
      "ALTER TABLE orders RENAME TO purchases",
    ]) {
      expect(shapeOf(text)).toEqual({ op: "alter", table: "orders", columns: [], foreign: [], reshapes: true });
    }
  });

  test("flags a drop beside an addition and keeps the addition", () => {
    expect(shapeOf("ALTER TABLE orders ADD COLUMN z INT, DROP COLUMN note")).toEqual({
      op: "alter",
      table: "orders",
      columns: [column("z", "INT")],
      foreign: [],
      reshapes: true,
    });
  });

  test("flags a primary key added over columns the statement does not add", () => {
    expect(shapeOf("ALTER TABLE orders ADD PRIMARY KEY (id)")).toMatchObject({ op: "alter", columns: [], reshapes: true });
  });

  test("one that neither adds nor reshapes gives no shape", () => {
    expect(shapeOf("ALTER TABLE orders OWNER TO someone")).toBeUndefined();
  });
});

describe("statements that state no shape", () => {
  test("a CREATE TABLE with no column list, a view, a query, an insert and an unread statement give none", () => {
    for (const text of [
      "CREATE TABLE copy AS SELECT * FROM orders",
      "CREATE TABLE copy LIKE orders",
      "CREATE TABLE copy CLONE orders",
      "CREATE VIEW v AS SELECT id FROM orders",
      "SELECT id FROM orders",
      "INSERT INTO orders (id) VALUES (1)",
      "CREATE INDEX i ON orders (id)",
      "this is not sql at all",
    ]) {
      expect(only(text).shape).toBeUndefined();
    }
  });

  test("a trigger creating a table in its body gives no shape for the trigger statement", () => {
    const statement = only("CREATE TRIGGER t AFTER INSERT ON orders BEGIN INSERT INTO log (id) VALUES (1); END");
    expect(statement.shape).toBeUndefined();
    expect(statement.routines).toHaveLength(1);
  });

  test("a statement with a shape keeps its refs, routines and completeness as before", () => {
    const create = only("CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id))");
    expect(create.refs).toEqual([{ op: "write", creates: true, at: { to: "table", name: "orders" } }]);
    expect(create.routines).toEqual([]);
    expect(create.complete).toBe(true);
    const alter = only("ALTER TABLE orders ADD COLUMN note TEXT");
    expect(alter.refs).toEqual([{ op: "write", at: { to: "table", name: "orders" } }]);
    expect(alter.routines).toEqual([]);
    expect(alter.complete).toBe(true);
  });

  test("each statement of a text carries its own shape", () => {
    const shapes = readSql("CREATE TABLE a (x INT); SELECT * FROM a; ALTER TABLE a ADD COLUMN y INT;", HOLE).map((s) => s.shape?.op);
    expect(shapes).toEqual(["create", undefined, "alter"]);
  });
});
