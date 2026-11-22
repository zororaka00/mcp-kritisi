#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerKritisiTools } from './tools';
import { version } from './version';

function printHelp(): void {
  process.stdout.write(
    `mcp-kritisi ${version}\n\n` +
      'MCP stdio server for the kritisi Solidity audit library.\n\n' +
      'Usage:\n' +
      '  mcp-kritisi            Start the MCP server on stdio (configure this command in your MCP client)\n' +
      '  mcp-kritisi --version  Print the version\n' +
      '  mcp-kritisi --help     Show this help\n\n' +
      'Tools: security_audit, natspec_document, merge_imports, show_config\n' +
      'API keys are read from provider environment variables or the kritisi user config.\n'
  );
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  printHelp();
  process.exit(0);
}

if (process.argv.includes('--version') || process.argv.includes('-V')) {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

async function main(): Promise<void> {
  const server = new McpServer({ name: 'mcp-kritisi', version });
  registerKritisiTools(server);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`mcp-kritisi ${version} listening on stdio\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`mcp-kritisi failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
