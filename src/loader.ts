// The tree-sitter runtime and the grammars the code graph parses with. Each grammar's `.wasm`
// is imported by its language module `with { type: "file" }`, so the compiled code-graph embeds it
// and needs no download. A grammar loads the first time a file in its language is parsed
// (trustmybot/tmb#157); later parses reuse its compiled parser.
import { Language, Parser } from "web-tree-sitter";
import runtimeWasm from "web-tree-sitter/web-tree-sitter.wasm" with { type: "file" };
import { LANGUAGES, languageNamed, type Parsers } from "./languages/index.ts";

export type { Parsers };

function retried<T>(promise: Promise<T>, forget: () => void): Promise<T> {
  promise.catch(forget);
  return promise;
}

/** The tree-sitter runtime and each language's compiled parser, loaded once per process. */
class GrammarLoader {
  private runtime: Promise<void> | null = null;
  private readonly parsers = new Map<string, Promise<Parser>>();

  private async compile(grammar: string): Promise<Parser> {
    if (!this.runtime) {
      this.runtime = retried(Parser.init({ locateFile: () => runtimeWasm }), () => (this.runtime = null));
    }
    await this.runtime;
    const parser = new Parser();
    parser.setLanguage(await Language.load(new Uint8Array(await Bun.file(grammar).arrayBuffer())));
    return parser;
  }

  async load(names?: Iterable<string>): Promise<Parsers> {
    const wanted = names ? [...new Set(names)].map(languageNamed) : LANGUAGES;
    const out = new Map<string, Parser>();
    for (const lang of wanted) {
      if (!lang?.grammar) continue;
      let pending = this.parsers.get(lang.name);
      if (!pending) {
        pending = retried(this.compile(lang.grammar), () => this.parsers.delete(lang.name));
        this.parsers.set(lang.name, pending);
      }
      out.set(lang.name, await pending);
    }
    return out;
  }

  loaded(): string[] {
    return [...this.parsers.keys()].sort();
  }
}

const grammars = new GrammarLoader();

/**
 * The parsers of the named languages, every language with a grammar when none is named, each
 * compiled once per process; a failed load is tried again on the next call.
 */
export async function loadParsers(names?: Iterable<string>): Promise<Parsers> {
  return grammars.load(names);
}

/** The languages whose grammar this process has loaded, or is loading. */
export function loadedGrammars(): string[] {
  return grammars.loaded();
}
