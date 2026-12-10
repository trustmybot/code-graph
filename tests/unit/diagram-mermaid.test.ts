// A database's diagram as Mermaid erDiagram text (CODE_GRAPH.md, "A database's entity-relationship
// diagram"): entities with their columns and keys, an entity with no body for a table with no known
// columns, one many-to-one relationship per link labelled with its columns, and each table's marks
// as a comment line. Every line keeps to the grammar Mermaid's erDiagram documentation states, for
// any type the parser prints and any table name.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { type DatabaseDiagram, DIAGRAM_MARKS, diagramMermaid } from "../../src/index.ts";

setDefaultTimeout(30_000);

const col = (name: string, type: string, notNull = false, primaryKey = false) => ({ name, type, notNull, primaryKey });

const DIAGRAM: DatabaseDiagram = {
  tables: [
    { name: "ledger", defined: false, columns: [], marks: [DIAGRAM_MARKS.notDefined] },
    {
      name: "order items",
      defined: true,
      columns: [
        col("id", "INTEGER", false, true),
        col("kind", "ENUM('a', 'b')", true),
        col("price", "DOUBLE PRECISION"),
        col("code", "VARCHAR(20)"),
        col("note", ""),
        col("order_id", "INT"),
        col('weird "col"', "TEXT"),
      ],
      marks: [DIAGRAM_MARKS.reshaped, DIAGRAM_MARKS.statedDifferently],
    },
    { name: "orders", defined: true, columns: [col("id", "INTEGER", true, true)], marks: [] },
  ],
  links: [
    { from: "order items", columns: ["order_id"], to: "orders", referred: ["id"] },
    { from: "orders", columns: ["id"], to: "ledger", referred: [] },
  ],
};

// The grammar as Mermaid's erDiagram documentation states it: an entity name in double quotes holds
// anything but a double quote; a type and an attribute name start with a letter and hold letters,
// digits, hyphens, underscores, parentheses and square brackets; keys are PK, FK or UK, separated by
// commas; a comment is in double quotes and holds no double quote.
const WORD = "[A-Za-z][A-Za-z0-9_()\\[\\]-]*";
const NAME = '"[^"\\n]*"';
const LINE_SHAPES = [
  /^erDiagram$/,
  /^ {4}%% .*$/,
  new RegExp(`^ {4}${NAME}( \\{)?$`),
  new RegExp(`^ {8}${WORD} ${WORD}( (PK|FK|UK)(, (PK|FK|UK))*)?( "[^"]*")?$`),
  /^ {4}\}$/,
  new RegExp(`^ {4}${NAME} \\}o--\\|\\| ${NAME} : "[^"]*"$`),
];

function invalidLines(text: string): string[] {
  return text
    .trimEnd()
    .split("\n")
    .filter((line) => !LINE_SHAPES.some((shape) => shape.test(line)));
}

describe("diagramMermaid", () => {
  test("renders entities with typed, keyed columns, empty entities, links and marks", () => {
    expect(diagramMermaid(DIAGRAM)).toBe(
      [
        "erDiagram",
        '    %% "ledger" is marked not_defined_in_repo',
        '    "ledger"',
        '    %% "order items" is marked reshaped, stated_differently',
        '    "order items" {',
        "        INTEGER id PK",
        `        ENUM(_a_b_) kind "NOT NULL; type ENUM('a', 'b')"`,
        '        DOUBLE_PRECISION price "type DOUBLE PRECISION"',
        "        VARCHAR(20) code",
        "        untyped note",
        "        INT order_id FK",
        `        TEXT weird_col_ "name weird 'col'"`,
        "    }",
        '    "orders" {',
        '        INTEGER id PK, FK "NOT NULL"',
        "    }",
        '    "order items" }o--|| "orders" : "order_id"',
        '    "orders" }o--|| "ledger" : "id"',
        "",
      ].join("\n"),
    );
  });

  test("every line keeps to the erDiagram grammar, for types with spaces, brackets and quotes", () => {
    expect(invalidLines(diagramMermaid(DIAGRAM))).toEqual([]);
  });

  test("any table or column name and any type gives valid text", () => {
    const odd: DatabaseDiagram = {
      tables: [
        {
          name: 'a "quoted"\nname',
          defined: true,
          columns: [col("1st", "123"), col("", "(x)"), col("ünï", "NUMERIC(10, 2)[]"), col("x", 'CHAR(1) DEFAULT "y"'), col("*id", "TEXT[]")],
          marks: [DIAGRAM_MARKS.reshaped],
        },
        { name: "end", defined: false, columns: [], marks: [DIAGRAM_MARKS.notDefined] },
      ],
      links: [{ from: 'a "quoted"\nname', columns: ["1st", '"x"'], to: "end", referred: [] }],
    };
    const text = diagramMermaid(odd);
    expect(invalidLines(text)).toEqual([]);
    expect(text).toContain("NUMERIC(10_2)[] n_");
    expect(text).toContain(`"a 'quoted' name" }o--|| "end" : "1st, 'x'"`);
  });

  test("an empty diagram is the header alone", () => {
    expect(diagramMermaid({ tables: [], links: [] })).toBe("erDiagram\n");
  });
});
