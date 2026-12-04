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
      'Tools: security_audit, audit_project, audit_contract, inspect_target, natspec_document, merge_imports,\n' +
      '       list_audits, get_audit, export_audit, delete_audit, compare_audits, decode_approval, show_config\n\n' +
      'Audits are stored locally and return an auditId. Contract source comes from Etherscan, Blockscout, or Sourcify;\n' +
      'audit_contract needs ETHERSCAN_API_KEY unless another source provider is configured. Provider keys are read\n' +
      'from environment variables or the kritisi user config, never from tool arguments.\n'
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
  const server = new McpServer(
    { name: 'mcp-kritisi', version },
    {
      instructions:
        'Use security_audit for one local .sol file, audit_project for a folder of Solidity files, and audit_contract for a deployed verified contract given chainId + address or an explorerUrl. Use inspect_target first to confirm scope, coverage, and cost without calling the AI. Every audit is stored locally and returns an auditId; use list_audits, get_audit, export_audit, delete_audit, and compare_audits to work with stored results without re-running the model. Use decode_approval to explain token approval calldata or EIP-712 permit payloads. Audits are AI-assisted source reviews, not on-chain proof; present findings as signals and verify independently. Provider keys and ETHERSCAN_API_KEY are read from the environment, never from tool arguments.'
    }
  );
  registerKritisiTools(server);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`mcp-kritisi ${version} listening on stdio\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`mcp-kritisi failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
