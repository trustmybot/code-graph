// The part of pyright code-graph's Python tool calls, typed. pyright is loaded at run time from code-graph's
// pinned copy (load.ts, tool.ts's PYRIGHT_PIN, 1.1.414), not from package.json, and its package
// ships no type declarations: so each type here is written by hand, from pyright's own source at
// that version, and names only the members load.ts, tool.ts and facts.ts read. Where pyright's real
// type is a large union, only the members read are declared. A pyright upgrade that renames one of
// these members is then a type error in the code that reads it, not a failure at run time.
//
// PyrightParts maps each name code-graph asks the bundle for (load.ts, Exporting) to what the module that
// exports it gives: the module's exports code-graph reads, that name among them.
import type { Dirent, Stats } from "node:fs";
import type { ParseNode } from "./syntax.ts";

/** A value of pyright's code-graph hands back to pyright and never reads: one type per name, so two are not mixed up. */
declare const OPAQUE: unique symbol;
type Opaque<Name extends string> = { readonly [OPAQUE]: Name };

/** A place in a file as pyright gives one: a line and a character, both from 0. */
export type Position = { line: number; character: number };
export type Range = { start: Position; end: Position };

/** A file as pyright names one (pyright's `Uri`). */
export interface Uri {
  getFilePath(): string;
  isEmpty(): boolean;
  /** The Uri of these path segments under this one. */
  resolvePaths(...paths: string[]): Uri;
}

/** A declaration as pyright gives one (its `DocumentRange`, and every `Declaration`): its file and its name's range. */
export type Declaration = { uri: Uri; range: Range };

/** The services pyright's parts are made with (`ServiceProvider`); a Uri is made with them. */
export type ServiceProvider = Opaque<"ServiceProvider">;
/** pyright's console (`ConsoleInterface`). */
export type Console = Opaque<"Console">;
/** pyright's temporary files (`TempFile`). */
export type TempFile = Opaque<"TempFile">;
/** A token pyright's providers check for a cancelled request (`CancellationToken`). */
export type CancellationToken = Opaque<"CancellationToken">;
/** The start of each line of a file (`TextRangeCollection<TextRange>`), which positions and offsets convert through. */
export type Lines = Opaque<"Lines">;
/** pyright's options for parsing a file (`ParseOptions`). */
export type ParseOptions = Opaque<"ParseOptions">;
/** Where pyright's parser puts what it reports (`DiagnosticSink`). */
export type DiagnosticSink = Opaque<"DiagnosticSink">;
/** pyright's `DefinitionFilter`, a string enum. */
export type DefinitionFilter = "all" | "preferSource" | "preferStubs";

/** A file pyright parsed (`ParseFileResults`): its text, its syntax tree and its lines. */
export type ParseFileResults = { text: string; parserOutput: { parseTree: ParseNode }; tokenizerOutput: { lines: Lines } };

/** A type pyright gives an expression (`Type`): its category alone is common to every kind. */
export interface Type {
  readonly category: number;
}
/** A class, or an instance of one (`ClassType`); `isClass`, `isClassInstance` and `isInstantiableClass` tell them. */
export interface ClassType extends Type {
  shared: {
    /** Undefined for a class pyright makes with no declaration. */
    declaration?: Declaration;
    effectiveMetaclass?: Type;
    mro: Type[];
    moduleName: string;
    fullName: string;
  };
}
/** A function or a bound method (`FunctionType`). */
export interface FunctionType extends Type {
  shared: {
    /** Undefined for a function pyright writes with no def, such as a lambda's. */
    declaration?: Declaration;
    fullName: string;
  };
}
/** An overloaded function (`OverloadedType`): its members are read through the `OverloadedType` namespace. */
export type OverloadedType = Type & Opaque<"OverloadedType">;

/** A symbol a lookup finds (`Symbol`). */
export interface PySymbol {
  getDeclarations(): Declaration[];
}
/** What a lookup of a member on a class finds (`ClassMember`): the symbol and the class that gives it. */
export type ClassMember = { symbol: PySymbol; classType: Type };

/** pyright's type evaluator (`TypeEvaluator`). */
export interface TypeEvaluator {
  getType(node: ParseNode): Type | undefined;
  makeTopLevelTypeVarsConcrete(type: Type): Type;
  getBuiltInType(node: ParseNode, name: string): Type;
}

/** The program pyright opened over the files (`Program`). */
export interface Program {
  readonly evaluator: TypeEvaluator | undefined;
  getParseResults(uri: Uri): ParseFileResults | undefined;
  /** The file bound, its imports' resolutions recorded; undefined when it is not in the program. */
  getBoundSourceFile(uri: Uri): object | undefined;
  setFileOpened(uri: Uri, version: number | null, contents: string): void;
  markFilesDirty(uris: Uri[], evenIfContentsAreSame: boolean): void;
}

/** What a file pyright resolves an import to is (`ImportResult`), as far as code-graph reads it. */
export type ImportResult = { resolvedUris: Uri[] };
/** pyright's reader of the facts its binder records on a node (`AnalyzerNodeInfoReader`). */
export type NodeInfoReader = Opaque<"NodeInfoReader">;

/**
 * pyright's file system (`FileSystem`), the members code-graph serves itself from the commit (tool.ts).
 * `readFileSync` is two overloads in pyright, a Buffer with no encoding and a string with one,
 * written here as one.
 */
export interface FileSystem {
  existsSync(uri: Uri): boolean;
  statSync(uri: Uri): Stats;
  readdirEntriesSync(uri: Uri): Dirent[];
  readdirSync(uri: Uri): string[];
  readFileSync(uri: Uri, encoding?: BufferEncoding | null): Buffer | string;
  readFile(uri: Uri): Promise<Buffer>;
  readFileText(uri: Uri, encoding?: BufferEncoding): Promise<string>;
  realpathSync(uri: Uri): Uri;
  realCasePath(uri: Uri): Uri;
}

/** pyright's command-line options (`CommandLineOptions`), the settings code-graph sets. */
export interface CommandLineOptions {
  configSettings: { autoSearchPaths?: boolean };
  languageServerSettings: { venvPath?: string };
}
/** pyright's settings (`ConfigOptions`): the environment they name. */
export interface ConfigOptions {
  venvPath?: Uri;
  venv?: string;
}
/** Where pyright's host says an interpreter's packages are (`PythonPathResult`). */
export type PythonPathResult = { paths: Uri[]; prefix: Uri | undefined };
/** pyright's host (`Host`), which it asks for an interpreter's paths. */
export interface Host {
  getPythonSearchPaths(pythonPath?: Uri, logInfo?: string[]): PythonPathResult;
}
/** What pyright's analyzer service is made with (`AnalyzerServiceOptions`), as code-graph gives it. */
export type AnalyzerServiceOptions = {
  console: Console;
  hostFactory: () => Host;
  configOptions: ConfigOptions;
  skipScanningUserFiles: boolean;
  shouldRunAnalysis: () => boolean;
};
/** pyright's analyzer service (`AnalyzerService`). */
export interface AnalyzerService {
  setOptions(options: CommandLineOptions): void;
  getConfigOptions(): ConfigOptions;
  readonly backgroundAnalysisProgram: { readonly program: Program };
  dispose(): void;
}

/** Each name code-graph asks pyright's bundle for, and what the module that exports it gives. */
export type PyrightParts = {
  ensureTomlModuleLoaded: { ensureTomlModuleLoaded(): Promise<void> };
  AnalyzerService: { AnalyzerService: new (instanceName: string, serviceProvider: ServiceProvider, options: AnalyzerServiceOptions) => AnalyzerService };
  CommandLineOptions: { CommandLineOptions: new (executionRoot: string, fromLanguageServer: boolean) => CommandLineOptions };
  ConfigOptions: { ConfigOptions: new (projectRoot: Uri) => ConfigOptions };
  createServiceProvider: { createServiceProvider(...services: object[]): ServiceProvider };
  PyrightFileSystem: { PyrightFileSystem: new (realFS: FileSystem) => FileSystem };
  createFromRealFileSystem: { createFromRealFileSystem(tempFile: TempFile, console?: Console): FileSystem; RealTempFile: new () => TempFile };
  NoAccessHost: { NoAccessHost: new () => Host };
  NullConsole: { NullConsole: new () => Console };
  Uri: { Uri: { file(path: string, serviceProvider: ServiceProvider): Uri } };
  CacheManager: { CacheManager: new () => { pauseTracking(): { dispose(): void } } };
  DefinitionProvider: {
    DefinitionProvider: new (program: Program, uri: Uri, position: Position, filter: DefinitionFilter, token: CancellationToken) => { getDefinitions(): Declaration[] | undefined };
    DefinitionFilter: { readonly All: "all"; readonly PreferSource: "preferSource"; readonly PreferStubs: "preferStubs" };
    TypeDefinitionProvider: new (program: Program, uri: Uri, position: Position, token: CancellationToken) => { getDefinitions(): Declaration[] | undefined };
  };
  CancellationToken: { CancellationToken: { readonly None: CancellationToken } };
  convertOffsetToPosition: {
    convertOffsetToPosition(offset: number, lines: Lines): Position;
    convertPositionToOffset(position: Position, lines: Lines): number | undefined;
  };
  findNodeByOffset: { findNodeByOffset(node: ParseNode, offset: number): ParseNode | undefined };
  isClass: {
    isClass(type: Type): type is ClassType;
    isFunction(type: Type): type is FunctionType;
    isOverloaded(type: Type): type is OverloadedType;
    isClassInstance(type: Type): type is ClassType;
    isInstantiableClass(type: Type): type is ClassType;
    isAnyOrUnknown(type: Type): boolean;
    isModule(type: Type): boolean;
    OverloadedType: { getOverloads(type: OverloadedType): FunctionType[]; getImplementation(type: OverloadedType): Type | undefined };
    ClassType: {
      isBuiltIn(classType: ClassType, className?: string | string[]): boolean;
      isSameGenericClass(classType: ClassType, other: ClassType): boolean;
      isProtocolClass(classType: ClassType): boolean;
    };
  };
  lookUpObjectMember: {
    lookUpObjectMember(objectType: Type, memberName: string, flags?: number): ClassMember | undefined;
    lookUpClassMember(classType: ClassType, memberName: string, flags?: number): ClassMember | undefined;
  };
  doForEachSubtype: { doForEachSubtype(type: Type, callback: (subtype: Type, index: number, allSubtypes: Type[]) => void, sortSubtypes?: boolean): void };
  getImportInfo: {
    getImportInfo(node: ParseNode, reader: NodeInfoReader): ImportResult | undefined;
    getInfoReader(program: Program): NodeInfoReader;
  };
  Parser: {
    Parser: new () => { parseSourceFile(text: string, options: ParseOptions, diagSink: DiagnosticSink): { parserOutput: { parseTree: ParseNode } } };
    ParseOptions: new () => ParseOptions;
  };
  DiagnosticSink: { DiagnosticSink: new () => DiagnosticSink };
};
