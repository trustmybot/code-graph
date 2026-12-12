// The `code-graph` command line: picks the command, runs it, and turns its failures into exit codes:
// 0 on success, 1 on a failure it explains, 2 on a usage error.
import { indexCommand, INDEX_USAGE } from "./index-command.ts";
import { type Io, PROGRAM, UsageError } from "./io.ts";
import { type ToolGroup, type ToolName, TOOLS } from "../mcp/index.ts";
import { mcpCommand, MCP_USAGE } from "./mcp-command.ts";
import { DUPLICATES_USAGE, duplicatesCommand } from "./read-commands.ts";
import { EDGES_USAGE, edgesCommand, FIND_USAGE, findCommand, MAP_USAGE, mapCommand, SCOPE_USAGE, scopeCommand, STATS_USAGE, statsCommand, SYMBOL_USAGE, symbolCommand } from "./read-commands.ts";
import { UNRESOLVED_USAGE, unresolvedCommand } from "./read-commands.ts";
import { DEAD_USAGE, deadCommand } from "./read-commands.ts";
import { IMPACT_USAGE, impactCommand, PATH_USAGE, pathCommand, TESTS_FOR_USAGE, testsForCommand } from "./read-commands.ts";
import { toolsCommand, TOOLS_USAGE } from "./tools-command.ts";

export type { Io } from "./io.ts";

/** A read command answers as one MCP tool and takes its group from that tool, so the two cannot drift; the rest set up the graph. */
type Command = { run: (args: readonly string[], io: Io) => Promise<number>; usage: string; summary: string; tool: ToolName | "setup" };

const COMMANDS: Record<string, Command> = {
  map: { run: mapCommand, usage: MAP_USAGE, summary: "show the repo's directories and files", tool: "code_graph_map" },
  find: { run: findCommand, usage: FIND_USAGE, summary: "find where a symbol, file or topic lives", tool: "code_graph_find" },
  scope: { run: scopeCommand, usage: SCOPE_USAGE, summary: "draft a change's files and tests", tool: "code_graph_scope" },
  stats: { run: statsCommand, usage: STATS_USAGE, summary: "show what the graph holds", tool: "code_graph_stats" },
  impact: { run: impactCommand, usage: IMPACT_USAGE, summary: "list a symbol's callers at every depth and the tests that cover them", tool: "code_graph_impact" },
  "tests-for": { run: testsForCommand, usage: TESTS_FOR_USAGE, summary: "list the tests to run for a change to the named symbols", tool: "code_graph_tests_for" },
  symbol: { run: symbolCommand, usage: SYMBOL_USAGE, summary: "show a symbol's or a file's callers, callees and tests", tool: "code_graph_symbol" },
  edges: { run: edgesCommand, usage: EDGES_USAGE, summary: "list the calls and imports from one area into another", tool: "code_graph_edges" },
  duplicates: { run: duplicatesCommand, usage: DUPLICATES_USAGE, summary: "list symbols that look like copies, by name or signature", tool: "code_graph_duplicates" },
  path: { run: pathCommand, usage: PATH_USAGE, summary: "list the call paths from one symbol to another, shortest first", tool: "code_graph_path" },
  unresolved: { run: unresolvedCommand, usage: UNRESOLVED_USAGE, summary: "list the calls the graph could not resolve, by reason or name", tool: "code_graph_unresolved" },
  dead: { run: deadCommand, usage: DEAD_USAGE, summary: "list unused, test-only and file-local code, and unwritten tables", tool: "code_graph_dead" },
  index: { run: indexCommand, usage: INDEX_USAGE, summary: "build the repo's code graph from HEAD or --ref", tool: "setup" },
  tools: { run: toolsCommand, usage: TOOLS_USAGE, summary: "list or install the language tools", tool: "setup" },
  mcp: { run: mcpCommand, usage: MCP_USAGE, summary: "serve the graph as read-only MCP tools over stdio", tool: "setup" },
};

const SECTIONS: { heading: string; section: ToolGroup | "setup" }[] = [
  { heading: "Planning", section: "planning" },
  { heading: "Coding", section: "coding" },
  { heading: "Debugging and review", section: "debugging-review" },
  { heading: "Setup", section: "setup" },
];

const sectionOf = (command: Command): ToolGroup | "setup" => (command.tool === "setup" ? "setup" : TOOLS[command.tool].group);

const NAME_WIDTH = Math.max(...Object.keys(COMMANDS).map((name) => name.length));

export const USAGE = `Usage: ${PROGRAM} <command> [options]
  Build a git repo's code graph and look things up in it. The graph lives in <repo>/.code-graph/.

${SECTIONS.map(
  ({ heading, section }) =>
    `${heading}:\n${Object.entries(COMMANDS)
      .filter(([, command]) => sectionOf(command) === section)
      .map(([name, command]) => `  ${name.padEnd(NAME_WIDTH)}  ${command.summary}`)
      .join("\n")}`,
).join("\n\n")}

Every command takes --repo <dir> and --help, and every one but mcp --json. Run \`${PROGRAM} <command> --help\` for its options.`;

/** Runs the command line `args` and resolves to its exit code. */
export async function runCli(args: readonly string[], io: Io): Promise<number> {
  const [name, ...rest] = args;
  if (name === undefined || name === "--help" || name === "-h" || name === "help") {
    if (name === undefined) {
      io.err(USAGE);
      return 2;
    }
    io.out(USAGE);
    return 0;
  }
  const command = COMMANDS[name];
  if (command === undefined) {
    io.err(`${PROGRAM}: no command ${name}\n${USAGE}`);
    return 2;
  }
  try {
    return await command.run(rest, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${PROGRAM} ${name}: ${error.message}\n${command.usage}`);
      return 2;
    }
    if (error instanceof Error) {
      // A CliError, or a failure the package explains, such as a graph a newer code-graph made, is said as it is.
      io.err(`${PROGRAM} ${name}: ${error.message}`);
      return 1;
    }
    throw error;
  }
}
