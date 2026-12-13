// The entry point to the code graph's MCP server. Other folders import this folder only through this file,
// and a host imports it as "@trustmybot/code-graph/mcp" (package.json's exports) to serve the tools in its own process.
// The session, server and tools are the Rust core's (src/native/mcp.ts); the constants are the data Rust uses too.
export { createServer, GraphSession, serveTools, TOOLS } from "../native/mcp.ts";
export { SERVER_NAME, SERVER_VERSION, TOOL_GROUP_KEY, TOOL_GROUPS } from "../native/constants.ts";
export type { ToolGroup, ToolName } from "./tools.ts";
export type { GraphSource } from "../read/index.ts";
// The MCP types GraphSession's listTools() and call() return, so a host types its handlers without its own SDK import.
export type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
