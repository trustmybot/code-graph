# Settings files

The code graph's rules for settings files: each key is a `setting` node, named by its path in the file, with its line and no value ([CODE_GRAPH.md, "Settings keys"](../../../docs/CODE_GRAPH.md#settings-keys)).

## Layout

The settings formats are read in Rust, one module per format in [rust/extract/src/settings](../../../rust/extract/src/settings/).

- [keys.rs](../../../rust/extract/src/settings/keys.rs) is the part every format shares. A format lists a file's keys, each as its path (outermost part first) and its line, and it turns them into nodes:
  - the name is the path's parts joined by a dot, and a part holding a dot or a quote is written as a JSON string;
  - the parent is the nearest key above it, else the file;
  - a key written twice is one node at its first line;
  - signature and doc are empty, the body hash comes from the name, and the file's own doc is emptied so its summary holds no value.
- [keys.ts](keys.ts) is the one TypeScript part left: the TypeScript compiler's process names a settings key the same way (`settingName`), when a TypeScript read of a key links to it.
- [ini_reader.rs](../../../rust/extract/src/settings/ini_reader.rs) is the one INI reader.
- [quoted.rs](../../../rust/extract/src/settings/quoted.rs) reads a quoted key of JSON, YAML or TOML:
  - its quotes are taken off;
  - a double-quoted key's escapes are read by YAML's set, of which JSON's and TOML's are subsets;
  - a single-quoted key's `''` is read as one quote.

## What it reads

- **`.env`** ([dotenv.rs](../../../rust/extract/src/settings/dotenv.rs)), Linguist's Dotenv: tree-sitter's bash grammar, which code-graph carries for bash. Each assignment at the file's top is a key, alone, several on one line, or after `export`. A line bash does not read as an assignment is none: `KEY = value`, `DOTTED.KEY=value`, `KEY: value`, `KEY=value command`, and an assignment inside an `if` or a function. Bun's own loader reads the first four as keys, and `A=1 B=2` as the one key `A`; the graph follows bash. A known gap of the grammar: a line of several assignments followed by the file's last line when that line starts with a word such as `export` is read as one command, and neither line gives a key.
- **INI** ([ini.rs](../../../rust/extract/src/settings/ini.rs)), Linguist's INI, and a `.cfg` file Linguist leaves both HAProxy and INI: each section is a key, each key in it `section.key`, and a key before any section is at the file's top. A head that does not close, or `[]`, is no section, and the keys under it are none. An indented line continues the key above, as pytest's iniconfig reads it, so an indented `key = value` is never a key. `[DEFAULT]` is a section like any other.

- **JSON and JSON with Comments** ([json.rs](../../../rust/extract/src/settings/json.rs)), Linguist's JSON and JSON with Comments: tree-sitter's JSON grammar (the `tree-sitter-json` crate), which takes comments as extras, for both. A trailing comma, which JSON with Comments allows and JSON does not, is a syntax error to the grammar; the keys around it are kept. Bun's `JSON.parse` keeps the last of a key written twice, the graph its first line; the names agree.
- **YAML** ([yaml.rs](../../../rust/extract/src/settings/yaml.rs)), Linguist's YAML: tree-sitter's YAML grammar (the `tree-sitter-yaml` crate), not its two schema grammars. Bun's `Bun.YAML.parse` parts from the graph on:
  - a merge key, whose mapping Bun copies into the key that holds it: the graph keeps the keys where they are written;
  - a key Bun resolves as a value: `1.0` is `1`, `0x10` is `16` and `~` is `null` to Bun, and keep their text in the graph;
  - a key that is a sequence, `[1, 2]: x`, which Bun names `1,2`, an alias as a key, which Bun expands, and an empty key, which Bun names `null`: the graph skips them;
  - an explicit key `? k` inside a flow mapping, which Bun reads and the grammar takes for a syntax error, so a file that holds one may give no keys at all.
- **TOML** ([toml.rs](../../../rust/extract/src/settings/toml.rs)), Linguist's TOML: tree-sitter's TOML grammar (the `tree-sitter-toml-ng` crate). `Bun.TOML.parse` throws on a key defined twice, which TOML forbids; the grammar reads the file and the graph keeps the first.

Each format has a coverage test against a second parser (tests/unit/settings-coverage.test.ts): Bun's `.env` loader, Python's configparser, and Bun's own `JSON.parse`, JSONC, YAML and TOML readers, whose results are walked by the list rule. None of Bun's readers gives lines, so the lines are pinned in separate tests, and where a reader and the graph part, the case is pinned in settings-keys.test.ts. Where the grammar reports a syntax error Bun's readers throw, and the graph keeps the keys of the parts that parse.
