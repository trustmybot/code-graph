// The code graph's MCP server: one repo's graph, read fresh on each call, served over stdio as
// read-only tools. A fixable failure is an isError answer that names the fix; no call builds or
// writes the graph, and none reaches the network.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import packageJson from "../../package.json" with { type: "json" };
import { answerRead, freshnessLines, type GraphSource, openRead, type ReadAsked } from "../read/index.ts";
import { capAnswer } from "./answer-cap.ts";
import { validateInput } from "./input.ts";
import { isToolName, type ReadTool, TOOL_GROUP_KEY, TOOL_GROUPS, toolDescription, type ToolName, TOOLS } from "./tools.ts";

export const SERVER_NAME = "code-graph";
export const SERVER_VERSION: string = packageJson.version;

/** Every tool only reads the local graph: the same call gives the same answer until the graph is built again. */
const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

function textResult(texts: string[], isError = false): CallToolResult {
  const content = texts.map((text) => ({ type: "text" as const, text }));
  return isError ? { content, isError } : { content };
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The server was started on one repo, and its host may run elsewhere: the index command a message suggests names that repo. */
const SERVED: ReadAsked = { nameRepo: true };

/**
 * Answers the tools of one repo; each call opens the graph afresh, so an index run between calls is seen.
 * A host serving the tools in its own process passes MCP `tools/list` to listTools() and `tools/call` to
 * call(). By default it reads the repo's .code-graph/graph.db at its base layer; `source` names another
 * graph database, open or by path (an open one is never closed here), and the layer to answer from.
 */
export class GraphSession {
  constructor(
    readonly repo: string,
    readonly source: GraphSource = {},
  ) {}

  /**
   * The tools to list: those for every graph, and those whose part the repo's graph holds now, such as its concepts;
   * ordered by group, each tool's group in `_meta` under TOOL_GROUP_KEY.
   */
  listTools(): Tool[] {
    const listed = this.listedNow();
    return (Object.keys(TOOLS) as ToolName[])
      .filter((name) => listed.has(name))
      .map((name) => [name, TOOLS[name] as ReadTool] as const)
      .sort(([, a], [, b]) => TOOL_GROUPS.indexOf(a.group) - TOOL_GROUPS.indexOf(b.group))
      .map(([name, tool]) => ({
        name,
        description: toolDescription(name),
        annotations: { ...READ_ONLY_ANNOTATIONS },
        _meta: { [TOOL_GROUP_KEY]: tool.group },
        inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties }, required: [...tool.inputSchema.required] },
      }));
  }

  /** The names of the tools listed now; with no graph to read, those for every graph. */
  private listedNow(): Set<string> {
    const always = Object.entries(TOOLS as Record<string, ReadTool>).filter(([, tool]) => tool.listedWhen === undefined).map(([name]) => name);
    let read;
    try {
      read = openRead(this.repo, undefined, { readOnly: true, ...SERVED, ...this.source });
    } catch {
      return new Set(always);
    }
    const held = answerRead(read, (db) => ({
      names: Object.entries(TOOLS as Record<string, ReadTool>).filter(([, tool]) => tool.listedWhen?.(db) ?? true).map(([name]) => name),
    }));
    return new Set(held.names);
  }

  async call(name: string, args: Record<string, unknown> | undefined): Promise<CallToolResult> {
    if (!isToolName(name)) return textResult([`unknown tool ${name}; the tools are ${Object.keys(TOOLS).join(", ")}`], true);
    const tool: ReadTool = TOOLS[name];
    const input = args ?? {};
    try {
      // Bad input is named before the graph is opened, so it is said whatever state the graph is in.
      validateInput(name, tool.inputSchema, input);
      const read = openRead(this.repo, undefined, { readOnly: true, ...SERVED, ...this.source });
      const { freshness, untrusted, ...answer } = answerRead(read, () => tool.answer(read, input));
      const lines = freshnessLines(freshness, SERVED);
      const fields = Object.keys(tool.inputSchema.properties);
      if ("text" in answer) return textResult([capAnswer([...lines, ...answer.text].join("\n"), fields, undefined, input)]);
      const json = capAnswer(JSON.stringify({ ...answer.json, freshness, untrusted }), fields, undefined, input);
      // A graph behind HEAD, or built by another reader, still answers, with the lines the command line prints and the index that fixes it.
      const stale = lines.slice(1);
      return textResult(stale.length === 0 ? [json] : [json, stale.join("\n")]);
    } catch (error) {
      return textResult([describe(error)], true);
    }
  }
}

/** The server for one repo, not yet connected to a transport. */
export function createServer(repo: string): Server {
  const session = new GraphSession(repo);
  const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: { listChanged: false } } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: session.listTools() }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => session.call(request.params.name, request.params.arguments));
  return server;
}

/** Serves the repo's tools on `transport`, stdio unless given, until it closes. */
export async function serveTools(repo: string, transport: Transport = new StdioServerTransport()): Promise<void> {
  const server = createServer(repo);
  const closed = new Promise<void>((resolve) => {
    server.onclose = resolve;
  });
  // The stdio transport stops reading at stdin's end but does not report it; close here.
  if (transport instanceof StdioServerTransport) process.stdin.once("end", () => void server.close());
  await server.connect(transport);
  await closed;
}
