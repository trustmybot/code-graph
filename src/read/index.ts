// The entry point to the read path the command line and the MCP server share: opening a repo's graph
// for reading, its freshness with the behind and no-graph lines, and its stats. It imports neither of
// them; other folders import this folder only through this file.
export { answerRead, commitOf, type Freshness, freshnessLines, type GraphRead, type GraphSource, indexCommandText, openRead, PROGRAM, type ReadAsked, ReadError, repoTop } from "./repo.ts";
export { callCountsText, languageCountsLine, statsLines, statsOf, unresolvedCallsText } from "./stats.ts";
