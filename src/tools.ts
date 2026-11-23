import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CONFIG_PATH,
  KRITISI_VERSION,
  NATSPEC_PROMPT,
  SECURITY_PROMPT,
  configExists,
  createProvider,
  formatForReportPath,
  generatePDF,
  getProviderConfig,
  looksLikeSolidity,
  mergeSources,
  normalizeProvider,
  parseSecurityReport,
  saveFileAtomic,
  stripCodeFence,
  writeMarkdownReport
} from 'kritisi';
import type { MarkdownReportMetadata, ProviderName, ReportFormat, SecurityReport } from 'kritisi';
import { fetchContractSource } from './explorer';
import { buildProjectAuditSource, scanProject } from './project';

interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const providerSchema = z
  .enum(['openrouter', 'openai', 'claude', 'anthropic', 'deepseek'])
  .default('openrouter')
  .describe('AI provider (default: openrouter)');

function success(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function failure(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

async function handled(run: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return success(await run());
  } catch (error) {
    return failure(error);
  }
}

function resolveProvider(value: string): ProviderName {
  return normalizeProvider(value);
}

function requireApiKey(provider: ProviderName): void {
  if (!getProviderConfig(provider).apiKey) {
    throw new Error(`No ${provider} API key found. Set the provider environment variable or use the kritisi CLI setkey command.`);
  }
}

function resolveSolidityPath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  if (path.extname(resolved).toLowerCase() !== '.sol') {
    throw new Error(`Input must be a Solidity file (*.sol): ${resolved}`);
  }
  return resolved;
}

function assertOutputTarget(outputPath: string, inputPath: string, overwrite: boolean): void {
  if (outputPath === inputPath) {
    throw new Error('Output path must be different from the input Solidity file.');
  }
  if (!overwrite && existsSync(outputPath)) {
    throw new Error(`Output file already exists: ${outputPath}. Set overwrite=true to replace it.`);
  }
}

function take<T>(items: T[], limit: number): { items: T[]; truncated: boolean } {
  return { items: items.slice(0, limit), truncated: items.length > limit };
}

const MAX_PROJECT_CONTRACTS = 50;
const MAX_PROJECT_ENTRYPOINTS = 20;
const MAX_PROJECT_WARNINGS = 10;

interface ReportTarget {
  path: string;
  format: ReportFormat;
}

function resolveReportTarget(outputPdf: string | undefined, reportPath: string | undefined): ReportTarget | null {
  if (outputPdf && reportPath) throw new Error('Use either outputPdf or reportPath, not both.');
  if (!outputPdf && !reportPath) return null;
  const resolved = path.resolve((reportPath ?? outputPdf) as string);
  const format = reportPath ? formatForReportPath(resolved) : 'pdf';
  return { path: resolved, format };
}

function assertReportTarget(target: ReportTarget, overwrite: boolean, inputPath?: string): void {
  if (inputPath && target.path === inputPath) {
    throw new Error('Report path must be different from the input Solidity file.');
  }
  if (!overwrite && existsSync(target.path)) {
    throw new Error(`Output file already exists: ${target.path}. Set overwrite=true to replace it.`);
  }
}

async function writeReportFile(
  target: ReportTarget,
  report: SecurityReport,
  pdfSource: string,
  markdown: MarkdownReportMetadata
): Promise<void> {
  if (target.format === 'markdown') {
    writeMarkdownReport(target.path, report, markdown);
    return;
  }
  await generatePDF(report, target.path, {
    provider: markdown.provider,
    model: markdown.model,
    version: markdown.version,
    source: pdfSource
  });
}

export function registerKritisiTools(server: McpServer): void {
  server.registerTool(
    'security_audit',
    {
      title: 'Solidity security audit',
      description:
        'Audit a Solidity contract with kritisi and return high/medium/low findings. Optionally writes a report; reportPath ending in .md/.markdown writes Markdown, .pdf writes PDF. API keys are read from the environment or the kritisi user config, never from tool arguments.',
      inputSchema: {
        path: z.string().describe('Path to a .sol file'),
        provider: providerSchema,
        outputPdf: z.string().optional().describe('Legacy PDF output path; prefer reportPath'),
        reportPath: z.string().optional().describe('Write a report to this path; .pdf, .md, or .markdown selects the format'),
        overwrite: z.boolean().default(false).describe('Allow replacing an existing report'),
        includeReport: z.boolean().default(true).describe('Include the full findings JSON in the response')
      }
    },
    async ({ path: inputPath, provider, outputPdf, reportPath, overwrite, includeReport }) =>
      handled(async () => {
        const filePath = resolveSolidityPath(inputPath);
        const selected = resolveProvider(provider);
        requireApiKey(selected);
        const target = resolveReportTarget(outputPdf, reportPath);
        if (target) assertReportTarget(target, overwrite, filePath);
        const source = await fs.readFile(filePath, 'utf8');
        const response = await createProvider(selected).run(SECURITY_PROMPT, source);
        const report = parseSecurityReport(response.content);
        if (target) {
          await writeReportFile(target, report, filePath, {
            target: filePath,
            provider: selected,
            model: response.model,
            version: KRITISI_VERSION,
            usage: response.usage,
            details: [['File', path.basename(filePath)]]
          });
        }
        return {
          provider: selected,
          model: response.model,
          usage: response.usage,
          summary: { high: report.high.length, medium: report.medium.length, low: report.low.length },
          reportFile: target ? { format: target.format, path: target.path } : null,
          pdf: target?.format === 'pdf' ? target.path : null,
          ...(includeReport ? { report } : {})
        };
      })
  );

  server.registerTool(
    'audit_contract',
    {
      title: 'Audit a deployed contract',
      description:
        'Fetch a verified contract from Etherscan (V2, one key for supported chains), audit it with kritisi, and return findings with an optional report. reportPath ending in .md/.markdown writes Markdown, .pdf writes PDF. Requires ETHERSCAN_API_KEY in the server environment; API keys are never tool arguments. Verified source only; proxies are resolved to their implementation.',
      inputSchema: {
        chainId: z.coerce.number().int().positive().describe('EVM chain ID, for example 1 for Ethereum or 42161 for Arbitrum'),
        address: z
          .string()
          .regex(/^0x[0-9a-fA-F]{40}$/, 'Expected a 0x-prefixed 20-byte hex address')
          .describe('Verified contract address'),
        provider: providerSchema,
        outputPdf: z.string().optional().describe('Legacy PDF output path; prefer reportPath'),
        reportPath: z.string().optional().describe('Write a report to this path; .pdf, .md, or .markdown selects the format'),
        overwrite: z.boolean().default(false).describe('Allow replacing an existing report'),
        includeReport: z
          .boolean()
          .default(false)
          .describe('Include the full findings JSON in the response (omitted by default to keep context small)')
      }
    },
    async ({ chainId, address, provider, outputPdf, reportPath, overwrite, includeReport }) =>
      handled(async () => {
        const selected = resolveProvider(provider);
        requireApiKey(selected);
        const target = resolveReportTarget(outputPdf, reportPath);
        if (target) assertReportTarget(target, overwrite);
        const source = await fetchContractSource(chainId, address);
        const response = await createProvider(selected).run(SECURITY_PROMPT, source.mergedSource);
        const report = parseSecurityReport(response.content);
        if (target) {
          await writeReportFile(target, report, `${source.contractName || source.address}.sol`, {
            target: `${source.chainId}:${source.address}`,
            provider: selected,
            model: response.model,
            version: KRITISI_VERSION,
            usage: response.usage,
            details: [
              ['Chain ID', String(source.chainId)],
              ['Address', source.address],
              ['Contract', source.contractName],
              ['Proxy', source.proxy ? 'yes' : 'no'],
              ['Implementation', source.implementation ?? 'n/a'],
              ['Source files', String(source.files.length)]
            ]
          });
        }
        return {
          target: {
            chainId: source.chainId,
            address: source.address,
            contractName: source.contractName,
            compilerVersion: source.compilerVersion,
            optimization: source.optimization,
            evmVersion: source.evmVersion,
            proxy: source.proxy,
            implementation: source.implementation,
            files: source.files.length,
            warnings: source.warnings
          },
          provider: selected,
          model: response.model,
          usage: response.usage,
          summary: { high: report.high.length, medium: report.medium.length, low: report.low.length },
          reportFile: target ? { format: target.format, path: target.path } : null,
          pdf: target?.format === 'pdf' ? target.path : null,
          ...(includeReport ? { report } : {})
        };
      })
  );

  server.registerTool(
    'audit_project',
    {
      title: 'Audit a Solidity project folder',
      description:
        'Scan a local folder of Solidity files, resolve entrypoints and imports, and audit the project with kritisi. Uses the single entrypoint when there is one; otherwise audits a bundle of project files. reportPath ending in .md/.markdown writes Markdown, .pdf writes PDF. Read-only unless a report path is provided.',
      inputSchema: {
        path: z.string().describe('Path to a directory containing .sol files'),
        provider: providerSchema,
        entry: z.string().optional().describe('Optional entry .sol path relative to the project folder'),
        outputPdf: z.string().optional().describe('Legacy PDF output path; prefer reportPath'),
        reportPath: z.string().optional().describe('Write a report to this path; .pdf, .md, or .markdown selects the format'),
        overwrite: z.boolean().default(false).describe('Allow replacing an existing report'),
        includeReport: z
          .boolean()
          .default(false)
          .describe('Include the full findings JSON in the response (omitted by default to keep context small)')
      }
    },
    async ({ path: inputPath, provider, entry, outputPdf, reportPath, overwrite, includeReport }) =>
      handled(async () => {
        const selected = resolveProvider(provider);
        requireApiKey(selected);
        const target = resolveReportTarget(outputPdf, reportPath);
        if (target) assertReportTarget(target, overwrite);
        const scan = await scanProject(inputPath);
        const auditSource = await buildProjectAuditSource(scan, entry);
        const response = await createProvider(selected).run(SECURITY_PROMPT, auditSource.source);
        const report = parseSecurityReport(response.content);
        if (target) {
          await writeReportFile(target, report, scan.root, {
            target: scan.root,
            provider: selected,
            model: response.model,
            version: KRITISI_VERSION,
            usage: response.usage,
            details: [
              ['Project files', String(scan.files.length)],
              ['Contracts', String(scan.contracts.length)],
              ['Audit mode', auditSource.mode],
              ['Entry', auditSource.entry ?? 'bundle']
            ]
          });
        }
        const contracts = take(scan.contracts, MAX_PROJECT_CONTRACTS);
        const entrypoints = take(scan.entrypoints, MAX_PROJECT_ENTRYPOINTS);
        const warnings = take(scan.warnings, MAX_PROJECT_WARNINGS);
        return {
          project: {
            root: scan.root,
            files: scan.files.length,
            totalBytes: scan.totalBytes,
            contractCount: scan.contracts.length,
            contracts: contracts.items,
            contractsTruncated: contracts.truncated,
            entrypointCount: scan.entrypoints.length,
            entrypoints: entrypoints.items,
            entrypointsTruncated: entrypoints.truncated,
            warnings: warnings.items,
            warningsTruncated: warnings.truncated,
            auditMode: auditSource.mode,
            entry: auditSource.entry,
            sourceCharacters: auditSource.source.length,
            auditWarning: auditSource.warning
          },
          provider: selected,
          model: response.model,
          usage: response.usage,
          summary: { high: report.high.length, medium: report.medium.length, low: report.low.length },
          reportFile: target ? { format: target.format, path: target.path } : null,
          pdf: target?.format === 'pdf' ? target.path : null,
          ...(includeReport ? { report } : {})
        };
      })
  );

  server.registerTool(
    'natspec_document',
    {
      title: 'Add NatSpec documentation',
      description:
        'Generate NatSpec documentation for a Solidity file with kritisi. By default the documented source is returned without touching any file. Set write=true for an in-place update with a .sol.bak backup, or set output to write to a separate file.',
      inputSchema: {
        path: z.string().describe('Path to a .sol file'),
        provider: providerSchema,
        write: z.boolean().default(false).describe('Update the source file in place and keep a .sol.bak backup'),
        output: z.string().optional().describe('Write the documented source to this path (implies writing)'),
        overwrite: z.boolean().default(false).describe('Allow replacing an existing output file')
      }
    },
    async ({ path: inputPath, provider, write, output, overwrite }) =>
      handled(async () => {
        const filePath = resolveSolidityPath(inputPath);
        const selected = resolveProvider(provider);
        requireApiKey(selected);
        const outputPath = output ? path.resolve(output) : write ? filePath : null;
        if (outputPath && outputPath !== filePath) assertOutputTarget(outputPath, filePath, overwrite);
        const original = await fs.readFile(filePath, 'utf8');
        const response = await createProvider(selected).run(NATSPEC_PROMPT, original);
        const documented = stripCodeFence(response.content);
        if (!looksLikeSolidity(documented)) {
          throw new Error('The AI response does not look like Solidity; no files were written.');
        }
        let backup: string | null = null;
        if (outputPath) {
          if (outputPath === filePath) {
            backup = `${filePath}.bak`;
            await fs.writeFile(backup, original, 'utf8');
          }
          saveFileAtomic(outputPath, documented);
        }
        return { provider: selected, model: response.model, usage: response.usage, written: outputPath, backup, code: documented };
      })
  );

  server.registerTool(
    'merge_imports',
    {
      title: 'Merge Solidity imports',
      description:
        'Merge a Solidity file and its imports with kritisi (sol-merger). By default the merged source is returned without touching any file; set output to write it.',
      inputSchema: {
        path: z.string().describe('Path to a .sol file'),
        output: z.string().optional().describe('Optional path for the merged source; no file is written when omitted'),
        overwrite: z.boolean().default(false).describe('Allow replacing an existing output file')
      }
    },
    async ({ path: inputPath, output, overwrite }) =>
      handled(async () => {
        const filePath = resolveSolidityPath(inputPath);
        const outputPath = output ? path.resolve(output) : null;
        if (outputPath) assertOutputTarget(outputPath, filePath, overwrite);
        const merged = await mergeSources(filePath);
        if (outputPath) saveFileAtomic(outputPath, merged);
        return { source: filePath, written: outputPath, merged };
      })
  );

  server.registerTool(
    'show_config',
    {
      title: 'Show kritisi configuration',
      description:
        'Show the effective kritisi provider configuration and whether ETHERSCAN_API_KEY is set. API keys are reported as set or unset, never printed.',
      inputSchema: {}
    },
    async () =>
      handled(async () => {
        const providers = Object.fromEntries(
          (['openrouter', 'openai', 'claude', 'deepseek'] as ProviderName[]).map((name) => {
            const config = getProviderConfig(name);
            return [name, { apiKey: config.apiKey ? 'set' : 'unset', model: config.model, baseUrl: config.baseUrl }];
          })
        );
        return {
          configPath: CONFIG_PATH,
          exists: configExists(),
          libraryVersion: KRITISI_VERSION,
          libraryPath: require.resolve('kritisi/package.json'),
          etherscan: {
            apiKey: process.env.ETHERSCAN_API_KEY?.trim() ? 'set' : 'unset',
            baseUrl: process.env.ETHERSCAN_BASE_URL?.trim() || 'https://api.etherscan.io/v2/api'
          },
          providers
        };
      })
  );
}
