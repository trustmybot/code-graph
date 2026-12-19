// SQL (CODE_GRAPH.md, "Data sources"): the tables a statement reads and writes, from the SQL parser
// code-graph carries (parser.ts), in an .sql file and in a string in code, which the other languages hand
// to sqlInCode. Whatever a statement names as a table is a table, by the last part of its name; a
// name the code does not state resolves to the store alone. Code that runs in the store (a trigger,
// a function, a procedure) is a function node where it is written. A statement of an .sql file the
// parser cannot read gives no edge and is counted; when its head creates such code, the node is
// made from the head alone, with no edge. The write of a statement that creates its table is marked
// on the edge (CREATING_WRITE), so the graph says where a table is defined. The table shape a read
// statement states (its columns and foreign keys) goes to the Collector's shapes, under the same rules
// that decide whether the statement's tables count, for a database's entity-relationship diagram.
import { type Collector, CREATING_WRITE, type LanguageModule, NODE_LABELS } from '../contract.ts';
import { md5 } from '../kit.ts';
import { readSql, type SqlRef, type SqlRoutine, type SqlStatement } from './parser.ts';

/**
 * The word a language puts in a string where code interpolates a value, so the statement still
 * parses: as a value it is a name like any other, and as a table's name it says the name is not
 * stated.
 */
export const SQL_HOLE = 'code_graph_hole_';

/**
 * The first words of the statements that read or write a table, as SQL writes them. A string in
 * code is given to the parser only when it starts with one, in any letter case.
 */
const STATEMENT_STARTS: ReadonlySet<string> = new Set([
  'SELECT',
  'WITH',
  'VALUES',
  'INSERT',
  'REPLACE',
  'UPDATE',
  'DELETE',
  'MERGE',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'COPY',
]);

/**
 * Whether a statement of a string of code counts: read, and complete. An incomplete statement
 * ("Delete row", "Create table manually", "Copy name to clipboard") may be a label, so a string of
 * code drops it; an .sql file does not ask.
 */
const readInCode = (statement: SqlStatement): boolean => statement.read && statement.complete !== false;

/**
 * Whether a statement's text is written as a sentence, as a UI label is: it holds only letters and
 * whitespace, with no punctuation, operator, quote, digit, `*` or hole, and its first word is in
 * sentence case, an uppercase letter then only lowercase ones, and every other word is lowercase.
 * `Select one from the list` is one; `delete from cart`, `DELETE FROM cart` and `Select * from
 * users` are not. A string of code drops such a statement.
 */
function writtenAsSentence(text: string): boolean {
  if (!/^[\p{Alphabetic}\s]*$/u.test(text)) return false;
  const [first, ...rest] = text.split(/\s+/u).filter((word) => word !== '');
  if (first === undefined) return false;
  return /^\p{Uppercase}\p{Lowercase}*$/u.test(first) && rest.every((word) => /^\p{Lowercase}+$/u.test(word));
}

/** Whether a statement of a string of code is written as a sentence, judged on its text in `text` as written. */
const statementIsSentence = (text: string, statement: SqlStatement): boolean => writtenAsSentence(text.slice(statement.from, statement.to));

/** SQL's name as a language, which a node names as its own when SQL is written inside another language's string. */
const SQL_LANGUAGE = 'sql';

/** The kinds of data source SQL reaches: a table by its name, and the store alone when the code states no table's name. */
export const SQL_DATA = { table: 'table', store: 'database' } as const;

/** Whether a string starts like a statement that reads or writes a table. */
export function startsLikeStatement(text: string): boolean {
  const first = /^\s*([A-Za-z]+)\b/.exec(text)?.[1];
  return first !== undefined && STATEMENT_STARTS.has(first.toUpperCase());
}

/** A ref's edge; a creating write stores CREATING_WRITE as the edge's hint. */
function addEdge(out: Collector, src: number, ref: SqlRef, line: number): void {
  const kind = ref.op === 'read' ? 'reads_data' : 'writes_data';
  const hint = ref.op === 'write' && ref.creates === true ? CREATING_WRITE : null;
  if (ref.at.to === 'table') out.dataLink(src, kind, SQL_DATA.table, ref.at.name, line, hint);
  else out.dataLink(src, kind, SQL_DATA.store, '', line, hint);
}

/**
 * Code that runs in the store, written in the statement at `line` to `end`: a function node in
 * `owner`, whose signature says what it is (`trigger name`, `function name`, `procedure name`), keyed
 * by its kind, name and line so overloads of one name are apart. Its body's edges start at it, and a
 * trigger's edge to the table it fires on. No call of another language resolves to it: the store
 * runs a trigger on its table's event, and calls between SQL routines are not read.
 */
function addRoutine(out: Collector, owner: number, routine: SqlRoutine, line: number, end: number, lang?: string): void {
  const id = out.symbol(
    {
      kind: NODE_LABELS.function,
      qualified_name: routine.name,
      signature: `${routine.kind} ${routine.name}`,
      doc: '',
      start_line: line,
      end_line: end,
      body_hash: md5(JSON.stringify(routine)),
      exported: 0,
      parent: owner,
      reach: 'none',
      ...(lang === undefined ? {} : { lang }),
    },
    `${routine.kind}\u0000${routine.name}\u0000${line}`,
  );
  if (routine.on?.to === 'table') out.dataLink(id, 'triggers_on', SQL_DATA.table, routine.on.name, line);
  for (const ref of routine.refs) addEdge(out, id, ref, line);
}

/**
 * One read statement's edges, from `owner`; `lineOf` turns its lines into the file's. `lang` is the
 * language its nodes name as their own: SQL in another language's string, none in an .sql file.
 */
function addStatement(out: Collector, owner: number, statement: SqlStatement, lineOf: (line: number) => number, lang?: string): void {
  const line = lineOf(statement.line);
  const end = lineOf(statement.end);
  for (const ref of statement.refs ?? []) addEdge(out, owner, ref, line);
  for (const routine of statement.routines ?? []) addRoutine(out, owner, routine, line, end, lang);
  // The table's shape it states, kept apart from nodes and edges for a database's diagram.
  if (statement.shape !== undefined) out.shape({ line, ...statement.shape });
}

/**
 * The tables of the SQL in a string of code, with edges from `owner`. `text` is the string's value,
 * each interpolated value replaced by SQL_HOLE; `first` and `last` are the lines the string spans
 * in the file. The string does not say its dialect: every dialect is tried, and a statement counts
 * when every dialect that parses it names the same tables. One that does not gives nothing and is
 * not counted, since a string that starts like a statement may be a label. So is an incomplete
 * statement (readInCode), and one written as a sentence (writtenAsSentence).
 */
export function sqlInCode(text: string, owner: number, first: number, last: number, out: Collector): void {
  if (!startsLikeStatement(text)) return;
  const lineOf = (line: number) => Math.min(last, first + line - 1);
  for (const statement of readSql(text, SQL_HOLE)) if (readInCode(statement) && !statementIsSentence(text, statement)) addStatement(out, owner, statement, lineOf, SQL_LANGUAGE);
}

/**
 * A piece of a string of code: its text as written, SQL_HOLE for an interpolation, the text a
 * language fills in for it (the same for a literal, a constant's value for a hole it proves one),
 * and the line of the file, counted from 0, its first character is on. A literal piece is at most
 * one line of the string.
 */
export interface StringPiece {
  written: string;
  filled: string;
  row: number;
}

/** A string's text from one side of its pieces, and the line of the file each of its lines starts on. */
function codeString(pieces: readonly StringPiece[], side: 'written' | 'filled'): { text: string; lineOf: (line: number) => number } {
  const starts: number[] = [];
  let lineStarts = true;
  for (const piece of pieces) {
    const text = piece[side];
    if (text === '') continue;
    if (lineStarts) starts.push(piece.row);
    lineStarts = text.endsWith('\n');
    const inside = text.split('\n').length - 1 - (lineStarts ? 1 : 0);
    for (let k = 0; k < inside; k++) starts.push(piece.row);
  }
  return { text: pieces.map((p) => p[side]).join(''), lineOf: (line) => (starts[Math.min(line, starts.length) - 1] ?? 0) + 1 };
}

/**
 * The pieces of one statement of the written text, `from` to `to`: a piece wholly inside it as it
 * is, with what fills it, and the part inside it of a piece it cuts. The parser cuts only between
 * tokens, and a hole is one, so a piece it cuts is a literal.
 */
function statementPieces(pieces: readonly StringPiece[], from: number, to: number): StringPiece[] {
  const own: StringPiece[] = [];
  let end = 0;
  for (const piece of pieces) {
    const start = end;
    end += piece.written.length;
    if (end <= from || start >= to) continue;
    if (start >= from && end <= to) own.push(piece);
    else {
      const part = piece.written.slice(Math.max(0, from - start), to - start);
      own.push({ written: part, filled: part, row: piece.row });
    }
  }
  return own;
}

/** Whether a statement of a string of code counts and gives an edge or a node. */
const gives = (statement: SqlStatement): boolean => readInCode(statement) && (statement.refs?.length ?? 0) + (statement.routines?.length ?? 0) > 0;

/** A ref's kind and target: the same for a table read from a string with its holes and filled in. */
const refKey = (ref: SqlRef): string => `${ref.op}\u0000${ref.at.to === 'table' ? ref.at.name : ''}`;

/** The refs of `holed` that name their table, not the store alone, and that `refs` lacks. */
function lacking(refs: readonly SqlRef[], holed: readonly SqlRef[]): SqlRef[] {
  const keys = new Set(refs.map(refKey));
  return holed.filter((ref) => ref.at.to === 'table' && !keys.has(refKey(ref)));
}

/**
 * The tables of a string of code whose constants a language filled in, with edges from `owner`, as
 * sqlInCode reads one. The string as written is cut into its statements where the parser says each
 * starts and ends, and each is filled in with its constants and read on its own, the way the whole
 * string reads (separated by GO or `/` lines or not): the statements its filled-in text gives,
 * however many a hole's value holds, belong to it. To them it adds every edge and node its reading
 * with holes names that they lack, by source, kind and table, on the lines of that reading, so a
 * constant costs no statement an edge it gave before its constants were read. An edge to the store
 * alone stands for a hole where a table's name would be, and is kept only when the filled-in text
 * gives nothing. Each side is read only when its whole text starts like a statement. A statement
 * written as a sentence, judged as written, gives nothing.
 */
export function sqlInFilledCode(pieces: readonly StringPiece[], owner: number, out: Collector): void {
  const written = codeString(pieces, 'written');
  const writtenReadable = startsLikeStatement(written.text);
  const filledReadable = startsLikeStatement(pieces.map((p) => p.filled).join(''));
  for (const statement of readSql(written.text, SQL_HOLE)) {
    if (statementIsSentence(written.text, statement)) continue;
    const own = statementPieces(pieces, statement.from, statement.to);
    const filled = codeString(own, 'filled');
    const unchanged = filled.text === codeString(own, 'written').text;
    const read = !filledReadable ? [] : unchanged ? [statement] : readSql(filled.text, SQL_HOLE, statement.separated);
    const given = read.filter(gives);
    const holed = writtenReadable && readInCode(statement) ? statement : undefined;
    if (given.length === 0) {
      if (holed !== undefined) addStatement(out, owner, holed, written.lineOf, SQL_LANGUAGE);
      continue;
    }
    const unmatched = [...(holed?.routines ?? [])];
    for (const s of given) {
      const routines = (s.routines ?? []).map((routine) => {
        const at = unmatched.findIndex((h) => h.kind === routine.kind && h.name === routine.name);
        const h = at < 0 ? undefined : unmatched.splice(at, 1)[0];
        if (h === undefined) return routine;
        return { ...routine, on: routine.on?.to === 'table' ? routine.on : h.on, refs: [...routine.refs, ...lacking(routine.refs, h.refs)] };
      });
      addStatement(out, owner, { ...s, routines }, unchanged ? written.lineOf : filled.lineOf, SQL_LANGUAGE);
    }
    if (holed === undefined) continue;
    const refs = lacking(given.flatMap((s) => s.refs ?? []), holed.refs ?? []);
    // A routine whose name holds a hole names none: the filled-in reading gives it by its name.
    const routines = unmatched.filter((h) => !h.name.toLowerCase().includes(SQL_HOLE)).map((h) => ({ ...h, refs: lacking([], h.refs) }));
    // Only the edges and nodes it lacks: the filled-in reading has given the statement's shape.
    const { shape: _given, ...unshaped } = holed;
    addStatement(out, owner, { ...unshaped, refs, routines }, written.lineOf, SQL_LANGUAGE);
  }
}

export const sql: LanguageModule = {
  name: SQL_LANGUAGE,
  linguist: ['SQL'],
  endings: ['.sql'],
  // Linguist's names for the dialects of Postgres, SQL Server, Oracle and DB2, which its rules tell apart in an `.sql` file.
  dialects: ['PLpgSQL', 'TSQL', 'PLSQL', 'SQLPL'],
  comment: 'hash',
  extract: (file, out) => {
    for (const statement of readSql(file.src, '')) {
      if (statement.read) addStatement(out, file.module, statement, (line) => line);
      else {
        out.statementsNotRead++;
        // Only in an .sql file: a string of code that merely starts with CREATE may be a label.
        if (statement.head !== undefined) addRoutine(out, file.module, statement.head, statement.line, statement.end);
      }
    }
  },
};
