#!/usr/bin/env node
/**
 * Moment MCP Server — stdio bootstrap.
 *
 * This file is the bin (`dist/index.js`) and nothing else: it parses the
 * environment, builds the server from `createMomentMcpServer` (src/server.ts),
 * and connects it to stdio. Tools, renderers, and the dispatcher live in
 * src/server.ts so the hosted /api/mcp endpoint can reuse them verbatim. That
 * file must import nothing relative: Next compiles it from source and cannot
 * resolve the `./x.js` form Node needs here.
 *
 * Configuration:
 *   --api-key / MOMENT_MCP_API_KEY / MOMENT_API_KEY - Your Moment agent API key
 *   --api-url / MOMENT_MCP_API_URL / MOMENT_API_URL - Base URL for Moment API (default: DEFAULT_API_URL from config.ts)
 *   --config / MOMENT_MCP_CONFIG - Optional path to JSON file with { "apiKey", "apiUrl" }
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { createMomentMcpServer } from './server.js';
import { describeWorkspace, readWorkspace } from './workspace.js';

export { createMomentMcpServer } from './server.js';
export type { MomentServerOptions } from './server.js';

async function main() {
  const config = loadConfig();
  const server = createMomentMcpServer({
    ...config,
    folder: describeWorkspace(readWorkspace(process.cwd()), config.apiUrl),
    runtime: { model: process.env.MOMENT_MODEL, harness: process.env.MOMENT_HARNESS },
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Moment MCP server running on stdio');
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
