// A database's entity-relationship diagram (CODE_GRAPH.md, "A database's entity-relationship
// diagram"): the tables of a layer with their columns, and the links their foreign keys state, read
// from the shapes the build stored apart from nodes and edges. It holds only what the repo states and
// marks what it lacks: nothing is guessed from a column's name, and no database is asked.
import type { Database } from "bun:sqlite";
import { databaseOfPath, listDatabases, type NamedDatabase, UnknownDatabaseError } from "./knowledge/index.ts";
import { CREATING_WRITE, NODE_LABELS, SQL_DATA } from "./languages/index.ts";

/**
 * The marks a diagram's table can carry, a closed set:
 * - notDefined: no statement of the repo creates it; the code only reads or writes it, or a foreign
 *   key names it. It is in the diagram by name alone, with no columns and no links of its own.
 * - reshaped: an ALTER TABLE drops, renames or retypes something of it, so its columns as stated may
 *   not be its columns when the statements have run.
 * - statedDifferently: two creating statements state it with different columns; its columns are
 *   those of the first by path and line.
 */
export const DIAGRAM_MARKS = { notDefined: "not_defined_in_repo", reshaped: "reshaped", statedDifferently: "stated_differently" } as const;

export type DiagramMark = (typeof DIAGRAM_MARKS)[keyof typeof DIAGRAM_MARKS];

/** One column of a diagram's table, in the order its statements state it. */
export type DiagramColumn = { name: string; type: string; notNull: boolean; primaryKey: boolean };

/** A table of the diagram: its name, whether a statement of the repo creates it, its columns and its marks, in DIAGRAM_MARKS order. */
export type DiagramTable = { name: string; defined: boolean; columns: DiagramColumn[]; marks: DiagramMark[] };

/** A link from a foreign key: the table that holds it and its columns, the table it references and the columns there ([] when none are written). */
export type DiagramLink = { from: string; columns: string[]; to: string; referred: string[] };

/**
 * The diagram of a layer: its tables by name, and its links by the table that holds them, then those
 * of its creating statement before those of its alterations, each in the order they are written.
 */
export type DatabaseDiagram = { tables: DiagramTable[]; links: DiagramLink[] };

type ShapeRow = { id: number; path: string; op: "create" | "alter"; table_name: string; reshapes: number };
type ColumnRow = { shape_id: number; name: string; type: string; not_null: number; primary_key: number };
type ForeignRow = { shape_id: number; columns: string; referred_table: string; referred: string };

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** What a layer states, read once: its table nodes, its creating statements by file, and its shapes. */
type LayerStatements = {
  nodes: string[];
  /** Each creating write: the table and the file of the statement. */
  creating: { table: string; path: string }[];
  shapes: ShapeRow[];
  columnsOf: Map<number, ColumnRow[]>;
  foreignOf: Map<number, ForeignRow[]>;
};

function readLayer(db: Database, layer: string): LayerStatements {
  const nodes = (
    db
      .query(`SELECT DISTINCT name FROM symbols WHERE layer = ? AND kind = '${NODE_LABELS.dataSource}' AND signature = ? AND name <> ''`)
      .all(layer, SQL_DATA.table) as { name: string }[]
  ).map((r) => r.name);
  const creating = (
    db
      .query(
        `SELECT DISTINCT d.name AS table_name, s.path FROM edges e JOIN symbols d ON d.id = e.dst_id JOIN symbols s ON s.id = e.src_id
          WHERE e.layer = ? AND e.kind = 'writes_data' AND e.hint = ? AND d.kind = '${NODE_LABELS.dataSource}' AND d.signature = ?`,
      )
      .all(layer, CREATING_WRITE, SQL_DATA.table) as { table_name: string; path: string }[]
  ).map((r) => ({ table: r.table_name, path: r.path }));
  const shapes = db.query("SELECT id, path, op, table_name, reshapes FROM table_shapes WHERE layer = ? ORDER BY path, line, id").all(layer) as ShapeRow[];
  const columnsOf = groupBy(
    db.query("SELECT shape_id, name, type, not_null, primary_key FROM shape_columns WHERE layer = ? ORDER BY shape_id, ordinal").all(layer) as ColumnRow[],
  );
  const foreignOf = groupBy(
    db.query("SELECT shape_id, columns, referred_table, referred FROM shape_foreign_keys WHERE layer = ? ORDER BY shape_id, ordinal").all(layer) as ForeignRow[],
  );
  return { nodes, creating, shapes, columnsOf, foreignOf };
}

/**
 * The diagram of `layer`'s tables in one named database, or with none named, of the tables in no
 * named database: with no database written, that is every table. A table is in a database when a
 * statement that creates it is written in a file the database's patterns hold, and only that
 * database's statements shape its entity, so two databases that each create a table give two
 * entities, one in each diagram. A table the code only uses, with no creating statement anywhere,
 * is in no database. A table with a creating write is defined, with the columns of its first
 * creating statement with a column list, by path and line, and each column an ALTER TABLE adds; a
 * foreign key of a defined table is a link, to a table marked not defined when no statement of the
 * diagram's files creates it, even when another database's do. Throws UnknownDatabaseError for a
 * name no database has. The answer is the same for the same layer and databases.
 */
export function databaseDiagram(db: Database, layer: string, database?: string): DatabaseDiagram {
  const databases = listDatabases(db);
  let scope: string | null = null;
  if (database !== undefined) {
    const named = databases.find((d) => d.name === database);
    if (named === undefined) throw new UnknownDatabaseError(database, databases.map((d) => d.name));
    scope = named.name;
  }
  return diagramOf(readLayer(db, layer), databaseOfPath(databases), scope);
}

/** The diagram of the statements whose file `ownerOf` gives to `scope` (null: no named database). */
function diagramOf(statements: LayerStatements, ownerOf: (path: string) => string | null, scope: string | null): DatabaseDiagram {
  const { columnsOf, foreignOf } = statements;
  const inScope = (path: string): boolean => ownerOf(path) === scope;
  const defined = new Set(statements.creating.filter((c) => inScope(c.path)).map((c) => c.table));
  const shapes = statements.shapes.filter((s) => inScope(s.path));

  const tables = new Map<string, DiagramTable>();
  const tableNamed = (name: string): DiagramTable => {
    let table = tables.get(name);
    if (table === undefined) {
      table = { name, defined: defined.has(name), columns: [], marks: [] };
      tables.set(name, table);
    }
    return table;
  };
  // The tables no statement creates anywhere are in no named database.
  if (scope === null) {
    const createdAnywhere = new Set(statements.creating.map((c) => c.table));
    for (const name of statements.nodes) if (!createdAnywhere.has(name)) tableNamed(name);
  }
  for (const name of defined) tableNamed(name);

  const marks = new Map<string, Set<DiagramMark>>();
  const mark = (name: string, m: DiagramMark): void => {
    marks.set(name, (marks.get(name) ?? new Set()).add(m));
  };
  const firstCreate = new Map<string, string>();
  const links: DiagramLink[] = [];
  const linkKeys = new Set<string>();
  const addLinks = (from: string, shapeId: number): void => {
    for (const f of foreignOf.get(shapeId) ?? []) {
      const link: DiagramLink = { from, columns: JSON.parse(f.columns) as string[], to: f.referred_table, referred: JSON.parse(f.referred) as string[] };
      const key = JSON.stringify(link);
      if (linkKeys.has(key)) continue;
      linkKeys.add(key);
      links.push(link);
    }
  };
  const columnOf = (c: ColumnRow): DiagramColumn => ({ name: c.name, type: c.type, notNull: c.not_null === 1, primaryKey: c.primary_key === 1 });

  // The creating statements first, by path and line: the first states the table's columns.
  for (const shape of shapes) {
    if (shape.op !== "create") continue;
    const table = tableNamed(shape.table_name);
    if (!table.defined) continue;
    const columns = (columnsOf.get(shape.id) ?? []).map(columnOf);
    const stated = JSON.stringify(columns);
    const first = firstCreate.get(table.name);
    if (first === undefined) {
      firstCreate.set(table.name, stated);
      table.columns = columns;
      addLinks(table.name, shape.id);
    } else if (first !== stated) mark(table.name, DIAGRAM_MARKS.statedDifferently);
  }
  // Then each alteration, by path and line: its added columns and foreign keys, and a mark when it reshapes.
  for (const shape of shapes) {
    if (shape.op !== "alter") continue;
    const table = tableNamed(shape.table_name);
    if (shape.reshapes === 1) mark(table.name, DIAGRAM_MARKS.reshaped);
    if (!table.defined) continue;
    const known = new Set(table.columns.map((c) => c.name));
    for (const c of columnsOf.get(shape.id) ?? []) {
      if (known.has(c.name)) continue;
      known.add(c.name);
      table.columns.push(columnOf(c));
    }
    addLinks(table.name, shape.id);
  }
  // A foreign key to a table the diagram's statements do not create still links, to a table so marked.
  for (const link of links) tableNamed(link.to);

  for (const table of tables.values()) {
    const own = marks.get(table.name) ?? new Set<DiagramMark>();
    if (!table.defined) own.add(DIAGRAM_MARKS.notDefined);
    table.marks = Object.values(DIAGRAM_MARKS).filter((m) => own.has(m));
  }
  return { tables: [...tables.values()].sort((a, b) => byName(a.name, b.name)), links: links.sort((a, b) => byName(a.from, b.from)) };
}

/** A named database as the planner's list shows it: how many tables its statements create, and whether its patterns hold no creating statement at the layer. */
export type DatabaseSummary = NamedDatabase & { tables: number; noCreatingStatement: boolean };

/** The planner's list of databases at a layer, and how many tables are in no named database: created only in files no database holds, or created nowhere. */
export type DatabaseOverview = { databases: DatabaseSummary[]; tablesInNoDatabase: number };

export function databaseOverview(db: Database, layer: string): DatabaseOverview {
  const databases = listDatabases(db);
  const statements = readLayer(db, layer);
  const ownerOf = databaseOfPath(databases);
  const summaries = databases.map((database) => {
    const tables = new Set(statements.creating.filter((c) => ownerOf(c.path) === database.name).map((c) => c.table)).size;
    return { ...database, tables, noCreatingStatement: tables === 0 };
  });
  const createdAnywhere = new Set(statements.creating.map((c) => c.table));
  const rest = diagramOf(statements, ownerOf, null).tables.filter((t) => t.defined || !createdAnywhere.has(t.name));
  return { databases: summaries, tablesInNoDatabase: rest.length };
}

/**
 * A diagram as Mermaid `erDiagram` text (CODE_GRAPH.md, "A database's entity-relationship diagram",
 * Mermaid text). Each table is an entity under its name in double quotes, which Mermaid lets hold any
 * character but a double quote; a table with no known columns is an entity with no body. Each column
 * is `type name keys "comment"`: Mermaid's type must start with a letter and hold only letters,
 * digits, `-`, `_`, parentheses and square brackets, and its name the same, so other characters
 * become `_`; when that changes the type or the name, the comment holds it as written. Keys are PK
 * and FK, a column of a link from its table. Each link is one many-to-one relationship, labelled
 * with its columns. Each table's marks are a `%%` comment line before its entity. Pure: the same
 * diagram gives the same text.
 */
export function diagramMermaid(diagram: DatabaseDiagram): string {
  const lines = ["erDiagram"];
  for (const table of diagram.tables) {
    const entity = mermaidName(table.name);
    if (table.marks.length > 0) lines.push(`    %% ${entity} is marked ${table.marks.join(", ")}`);
    if (table.columns.length === 0) {
      lines.push(`    ${entity}`);
      continue;
    }
    const foreign = new Set(diagram.links.filter((l) => l.from === table.name).flatMap((l) => l.columns));
    lines.push(`    ${entity} {`);
    for (const column of table.columns) {
      const type = mermaidWord(column.type, MERMAID_UNTYPED);
      const name = mermaidWord(column.name, MERMAID_UNNAMED);
      const keys = [...(column.primaryKey ? ["PK"] : []), ...(foreign.has(column.name) ? ["FK"] : [])];
      const notes = [
        ...(column.notNull ? ["NOT NULL"] : []),
        ...(type !== column.type && column.type !== "" ? [`type ${column.type}`] : []),
        ...(name !== column.name ? [`name ${column.name}`] : []),
      ];
      const comment = notes.length === 0 ? "" : ` "${mermaidText(notes.join("; "))}"`;
      lines.push(`        ${type} ${name}${keys.length === 0 ? "" : ` ${keys.join(", ")}`}${comment}`);
    }
    lines.push("    }");
  }
  for (const link of diagram.links) {
    lines.push(`    ${mermaidName(link.from)} }o--|| ${mermaidName(link.to)} : "${mermaidText(link.columns.join(", "))}"`);
  }
  return `${lines.join("\n")}\n`;
}

/** The type of a column whose statement states none, and the name of one whose name has no letter Mermaid can hold. */
const MERMAID_UNTYPED = "untyped";
const MERMAID_UNNAMED = "unnamed";

/** Text inside Mermaid's double quotes: no double quote, which ends it, and no line break or control character, which ends the statement. */
function mermaidText(text: string): string {
  return text.replace(/"/g, "'").replace(/[\u0000-\u001f\u007f]+/g, " ");
}

/** An entity's name, in double quotes, so a name with spaces, dots or a word Mermaid reserves stays one name. */
function mermaidName(name: string): string {
  return `"${mermaidText(name)}"`;
}

/** A type or an attribute name as Mermaid's grammar holds it: from its first letter on, each run of other characters as `_`. */
function mermaidWord(text: string, fallback: string): string {
  const word = text
    .replace(/[^A-Za-z0-9_()[\]-]+/g, "_")
    .replace(/^[^A-Za-z]+/, "");
  return word === "" ? fallback : word;
}

/** Rows by their shape, each list in the order the query gave. */
function groupBy<T extends { shape_id: number }>(rows: readonly T[]): Map<number, T[]> {
  const out = new Map<number, T[]>();
  for (const row of rows) {
    const list = out.get(row.shape_id);
    if (list === undefined) out.set(row.shape_id, [row]);
    else list.push(row);
  }
  return out;
}
