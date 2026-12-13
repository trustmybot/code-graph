// The graph database handle openGraphDb answers (docs/RUST_MIGRATION.md, "One SQLite library per
// process"): bun:sqlite's `Database` API over the addon's own rusqlite connection, so a host's SQL and
// every package function given the handle run on that one connection, in one SQLite library. A host
// that opened graph.db with bun:sqlite or node:sqlite beside the addon would hold two libraries'
// POSIX locks on one file, which neither library knows of: one library's close drops the locks the
// other holds. The binding matches bun:sqlite's strict mode: values by position, or an object whose
// keys name the `$name`, `:name` or `@name` parameters with or without their prefix.
import type { Changes, Database, SQLQueryBindings, Statement } from "bun:sqlite";
import type { NativeCell, NativeGraphConnection, NativeParam } from "./index.ts";

type Row = Record<string, NativeCell>;
type Shape = ReturnType<NativeGraphConnection["shape"]>;

function unsupported(what: string): never {
  throw new Error(`a code graph database does not support ${what}`);
}

/** A bound value as the addon takes it: a boolean as 1 or 0, any typed array or buffer as bytes, undefined as null. */
function paramOf(value: unknown, at: string): NativeParam {
  if (value === null || value === undefined) return null;
  switch (typeof value) {
    case "number":
    case "string":
    case "bigint":
      return value;
    case "boolean":
      return value ? 1 : 0;
  }
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)) return new Uint8Array(value);
  throw new TypeError(`the value bound to ${at} is not a number, bigint, string, boolean, typed array, buffer or null`);
}

function isNamed(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer);
}

/** The values of a statement's parameters, in order, from what a call bound: values by position, an array of them, or one object by name. */
function paramsOf(shape: Shape, bound: unknown[]): NativeParam[] {
  const first = bound[0];
  if (bound.length === 1 && isNamed(first)) {
    return shape.parameters.map((name, index) => {
      if (name === null || name.startsWith("?")) throw new TypeError(`parameter ${index + 1} has no name, so it is bound by position, not by an object`);
      const bare = name.slice(1);
      if (Object.hasOwn(first, bare)) return paramOf(first[bare], name);
      if (Object.hasOwn(first, name)) return paramOf(first[name], name);
      throw new TypeError(`no value is bound to the parameter ${name}`);
    });
  }
  const values = bound.length === 1 && Array.isArray(first) ? first : bound;
  if (values.length !== shape.parameters.length) {
    throw new RangeError(`the statement takes ${shape.parameters.length} values, but ${values.length} were given`);
  }
  return values.map((value, index) => paramOf(value, `parameter ${index + 1}`));
}

/** One compiled statement of a `GraphDatabase`, with bun:sqlite's `Statement` API. */
export class GraphStatement<ReturnType = unknown, ParamsType extends SQLQueryBindings[] = any[]> implements Statement<ReturnType, ParamsType> {
  #finalized = false;
  readonly #shape: Shape;

  constructor(
    private readonly db: GraphDatabase,
    private readonly sql: string,
  ) {
    this.#shape = db.native.shape(sql);
  }

  #connection(): NativeGraphConnection {
    if (this.#finalized) throw new Error("the statement is finalized");
    return this.db.open();
  }

  #rows(params: unknown[], first: boolean): { columns: string[]; rows: NativeCell[][] } {
    return this.#connection().query(this.sql, paramsOf(this.#shape, params), first);
  }

  all(...params: ParamsType): ReturnType[] {
    const { columns, rows } = this.#rows(params, false);
    return rows.map((cells) => rowOf(columns, cells) as ReturnType);
  }

  get(...params: ParamsType): ReturnType | null {
    const { columns, rows } = this.#rows(params, true);
    const cells = rows[0];
    return cells === undefined ? null : (rowOf(columns, cells) as ReturnType);
  }

  *iterate(...params: ParamsType): IterableIterator<ReturnType> {
    yield* this.all(...params);
  }

  [Symbol.iterator](): IterableIterator<ReturnType> {
    return this.iterate(...([] as unknown as ParamsType));
  }

  run(...params: ParamsType): Changes {
    return this.#connection().run(this.sql, paramsOf(this.#shape, params));
  }

  values(...params: ParamsType): Array<Array<string | bigint | number | Uint8Array | null>> {
    return this.#rows(params, false).rows;
  }

  raw(..._params: ParamsType): Array<Array<Uint8Array | null>> {
    return unsupported("raw()");
  }

  get columnNames(): string[] {
    return [...this.#shape.columns];
  }

  get paramsCount(): number {
    return this.#shape.parameters.length;
  }

  get reader(): boolean {
    return this.#shape.columns.length > 0;
  }

  get readonly(): boolean {
    return this.#shape.readonly;
  }

  get isFinalized(): boolean {
    return this.#finalized;
  }

  get columnTypes(): Array<"INTEGER" | "FLOAT" | "TEXT" | "BLOB" | "NULL" | null> {
    return unsupported("columnTypes");
  }

  get declaredTypes(): Array<string | null> {
    return unsupported("declaredTypes");
  }

  safeIntegers(enabled: boolean): this;
  safeIntegers(): boolean;
  safeIntegers(enabled?: boolean): this | boolean {
    if (enabled === undefined) return false;
    if (enabled) unsupported("safeIntegers(true)");
    return this;
  }

  finalize(): void {
    this.#finalized = true;
  }

  [Symbol.dispose](): void {
    this.finalize();
  }

  toString(): string {
    return this.sql;
  }

  toJSON(): { sql: string; isFinalized: boolean; paramsCount: number; columnNames: string[] } {
    return { sql: this.sql, isFinalized: this.#finalized, paramsCount: this.paramsCount, columnNames: this.columnNames };
  }

  as<T = unknown>(_Class: new (...args: any[]) => T): Statement<T, ParamsType> {
    return unsupported("as()");
  }

  get native(): NativeGraphConnection {
    return this.db.native;
  }
}

function rowOf(columns: string[], cells: NativeCell[]): Row {
  const row: Row = {};
  columns.forEach((column, index) => {
    row[column] = cells[index] ?? null;
  });
  return row;
}

/** How a transaction begins: bun:sqlite's `transaction(fn)` and its `deferred`, `immediate` and `exclusive` forms. */
type Begin = "BEGIN" | "BEGIN DEFERRED" | "BEGIN IMMEDIATE" | "BEGIN EXCLUSIVE";

const SAVEPOINT = '"code_graph_transaction"';

/**
 * A code graph database open on the addon's own connection, with bun:sqlite's `Database` API: SQL
 * with `exec`, `run`, `query` and `prepare`, transactions with `transaction(fn)` (a savepoint inside
 * an open one, as bun:sqlite nests them), and `close`. What a code graph database never needs, such
 * as user functions, extensions and serialization, throws.
 */
export class GraphDatabase implements Database {
  constructor(readonly native: NativeGraphConnection) {}

  /** The addon's connection, refused once the database is closed. */
  open(): NativeGraphConnection {
    if (!this.native.isOpen) throw new Error(`the code graph at ${this.native.filename} is closed`);
    return this.native;
  }

  get filename(): string {
    return this.native.filename;
  }

  get handle(): number {
    return unsupported("handle");
  }

  get inTransaction(): boolean {
    return this.native.inTransaction;
  }

  clearQueryCache(): void {}

  run<ParamsType extends SQLQueryBindings[]>(sql: string, ...bindings: ParamsType[]): Changes {
    if (bindings.length === 0) return this.open().exec(sql);
    return this.prepare(sql).run(...(bindings as unknown[] as SQLQueryBindings[]));
  }

  exec<ParamsType extends SQLQueryBindings[]>(sql: string, ...bindings: ParamsType[]): Changes {
    return this.run(sql, ...bindings);
  }

  query<ReturnType, ParamsType extends SQLQueryBindings | SQLQueryBindings[]>(sql: string): Statement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]> {
    return this.prepare(sql);
  }

  prepare<ReturnType, ParamsType extends SQLQueryBindings | SQLQueryBindings[]>(sql: string, params?: ParamsType): Statement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]> {
    if (params !== undefined) unsupported("prepare() with bound values");
    this.open();
    return new GraphStatement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]>(this, sql);
  }

  transaction<A extends any[], T>(
    insideTransaction: (...args: A) => T,
  ): { (...args: A): T; deferred: (...args: A) => T; immediate: (...args: A) => T; exclusive: (...args: A) => T } {
    const wrap = (begin: Begin) =>
      (...args: A): T => {
        const nested = this.inTransaction;
        const [start, end, undo] = nested ? [`SAVEPOINT ${SAVEPOINT}`, `RELEASE ${SAVEPOINT}`, `ROLLBACK TO ${SAVEPOINT}`] : [begin, "COMMIT", "ROLLBACK"];
        this.open().exec(start);
        try {
          const result = insideTransaction(...args);
          this.native.exec(end);
          return result;
        } catch (error) {
          if (this.native.isOpen && this.native.inTransaction) {
            this.native.exec(undo);
            if (nested) this.native.exec(end);
          }
          throw error;
        }
      };
    return Object.assign(wrap("BEGIN"), { deferred: wrap("BEGIN DEFERRED"), immediate: wrap("BEGIN IMMEDIATE"), exclusive: wrap("BEGIN EXCLUSIVE") });
  }

  close(throwOnError?: boolean): void {
    try {
      this.native.close();
    } catch (error) {
      if (throwOnError) throw error;
    }
  }

  [Symbol.dispose](): void {
    this.close(true);
  }

  loadExtension(_extension: string, _entryPoint?: string): void {
    unsupported("loadExtension()");
  }

  function(name: string, fn: (...args: any[]) => unknown): this;
  function(name: string, options: object, fn: (...args: any[]) => unknown): this;
  function(): this {
    return unsupported("function()");
  }

  aggregate(): this {
    return unsupported("aggregate()");
  }

  get onInsert(): null {
    return null;
  }
  set onInsert(_hook: unknown) {
    unsupported("onInsert");
  }

  get onUpdate(): null {
    return null;
  }
  set onUpdate(_hook: unknown) {
    unsupported("onUpdate");
  }

  get onDelete(): null {
    return null;
  }
  set onDelete(_hook: unknown) {
    unsupported("onDelete");
  }

  serialize(_name?: string): Buffer {
    return unsupported("serialize()");
  }

  fileControl(..._args: unknown[]): number {
    return unsupported("fileControl()");
  }
}

/** The addon's connection of a graph database the package opened; anything else is refused. */
export function connectionOf(db: unknown): NativeGraphConnection {
  if (db instanceof GraphDatabase) return db.open();
  throw new TypeError("the code graph functions take a graph database openGraphDb or openGraphDbReadOnly opened, not one another SQLite library opened");
}
