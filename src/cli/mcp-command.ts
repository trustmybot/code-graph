// `code-graph mcp`: serves the repo's code graph to an agent host as read-only MCP tools over
// stdio, until the host closes stdin. stdout carries the protocol alone.
import { serveTools, type ToolGroup, type ToolName, TOOLS } from "../mcp/index.ts";
import { repoTop } from "../read/index.ts";
import { COMMON_USAGE, type Io, parseCommand, PROGRAM, UsageError } from "./io.ts";

/** A tool's group, for the read command that answers as that tool: the only file of cli/ that imports mcp/ hands it on. */
export const toolGroupOf = (tool: ToolName): ToolGroup => TOOLS[tool].group;
export type { ToolGroup, ToolName };

export const MCP_USAGE = `Usage: ${PROGRAM} mcp [--repo <dir>]
  Serve the repo's code graph as MCP tools over stdio, for an agent host such as an MCP client.
  The tools read <repo>/.code-graph/ afresh on each call; they never build or write it: run \`${PROGRAM} index\` for that.
${COMMON_USAGE}`;

export async function mcpCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, {});
  if (values.help) {
    io.out(MCP_USAGE);
    return 0;
  }
  if (positionals.length > 0) throw new UsageError(`mcp takes no arguments, got ${positionals.join(" ")}`);
  if (values.json) throw new UsageError("mcp speaks MCP on stdout and takes no --json");
  await serveTools(repoTop(io.cwd, values.repo));
  return 0;
}
