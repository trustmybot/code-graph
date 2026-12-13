// The MCP library's exports answered by the Rust core (docs/RUST_MIGRATION.md, "Step 4: the rest, and
// the switch"): the MCP server of rust/cli, the one the standalone binary serves, under the TypeScript
// names and types src/mcp/index.ts gives. The session, server and tools are Rust's: the server is a
// connection of one transport to the Rust session rather than the SDK's Server, and each tool of TOOLS
// holds its group, description and input schema, answered by the session rather than an `answer` of its own.
import { createServerNative, GraphSessionNative, serveToolsNative, toolsNative } from "./index.ts";

type Server = typeof import("../mcp/server.ts");

export const GraphSession = GraphSessionNative as unknown as Server["GraphSession"];
export type GraphSession = import("../mcp/server.ts").GraphSession;
export const createServer = createServerNative as unknown as Server["createServer"];
export const serveTools: Server["serveTools"] = (repo, transport) => serveToolsNative(repo, transport);
export const TOOLS = toolsNative() as unknown as typeof import("../mcp/tools.ts").TOOLS;
