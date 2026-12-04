import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CONFIG_PATH,
  KRITISI_VERSION,
  NATSPEC_PROMPT,
  configExists,
  createProvider,
  formatForReportPath,
  getProviderConfig,
  looksLikeSolidity,
  mergeSources,
  normalizeProvider,
  saveFileAtomic,
  stripCodeFence
} from 'kritisi';
import type { MarkdownReportMetadata, ProviderName } from 'kritisi';
import { runAudit, sha256, writeReportFile, type AuditResult, type ReportTarget } from './audit';
import { compareAudits } from './compare';
import { decodeApproval } from './decoder';
import type { AnnotatedReport, SeverityKey } from './evidence';
import { fetchContractSource, parseExplorerLink } from './explorer';
import { buildProjectAuditSource, extractContracts, extractImports, scanProject } from './project';
import { providerStatus } from './source-providers';
import { deleteAudit, getAudit, listAudits, storeDirectory, storeLimits, type StoredAudit } from './store';
import type { UnresolvedImport } from './types';

interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const providerSchema = z
  .enum(['openrouter', 'openai', 'claude', 'anthropic', 'deepseek'])
  .default('openrouter')
  .describe('AI provider (default: openrouter)');

const addressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'Expected a 0x-prefixed 20-byte hex address')
  .describe('Verified contract address');

const explorerUrlSchema = z.string().optional().describe('Explorer or Sourcify link instead of chainId + address');

const severitySchema = z.enum(['all', 'high', 'medium', 'low']).default('all');

const MAX_PROJECT_CONTRACTS = 50;
const MAX_PROJECT_ENTRYPOINTS = 20;
const MAX_PROJECT_WARNINGS = 10;
const MAX_UNRESOLVED_IMPORTS = 20;
const MAX_FINDINGS_PER_PAGE = 50;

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

function resolveContractTarget(
  chainId: number | undefined,
  address: string | undefined,
  explorerUrl: string | undefined
): { chainId: number; address: string; providerHint: string | undefined } {
  if (explorerUrl && (chainId !== undefined || address !== undefined)) {
    throw new Error('Use either explorerUrl or chainId + address, not both.');
  }
  if (explorerUrl) {
    const parsed = parseExplorerLink(explorerUrl);
    return { chainId: parsed.chainId, address: parsed.address, providerHint: parsed.providerHint };
  }
  if (chainId === undefined || address === undefined) throw new Error('Provide chainId and address, or explorerUrl.');
  return { chainId, address, providerHint: undefined };
}

function fileUnresolvedImports(filePath: string, content: string): UnresolvedImport[] {
  const directory = path.dirname(filePath);
  const name = path.basename(filePath);
  const unresolved: UnresolvedImport[] = [];
  for (const importPath of extractImports(content)) {
    if (importPath.startsWith('.')) {
      if (!existsSync(path.resolve(directory, importPath))) unresolved.push({ file: name, importPath, reason: 'missing-relative' });
      continue;
    }
    unresolved.push({ file: name, importPath, reason: 'external-package' });
  }
  return unresolved;
}

function auditPayload(result: AuditResult, includeReport: boolean, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...extra,
    provider: result.provider,
    model: result.model,
    usage: result.usage,
    summary: { high: result.report.high.length, medium: result.report.medium.length, low: result.report.low.length },
    auditId: result.auditId,
    storageWarning: result.storageWarning,
    coverage: result.coverage,
    evidence: result.evidence,
    reportFile: result.reportFile,
    pdf: result.reportFile?.format === 'pdf' ? result.reportFile.path : null,
    ...(includeReport ? { report: result.report, findings: result.findings } : {})
  };
}

function flattenFindings(findings: AnnotatedReport, severity: 'all' | SeverityKey): Array<Record<string, unknown>> {
  const keys: SeverityKey[] = severity === 'all' ? ['high', 'medium', 'low'] : [severity];
  return keys.flatMap((key) => findings[key].map((issue) => ({ severity: key, ...issue })));
}

function storedPdfSource(stored: StoredAudit): string {
  if (stored.kind === 'file') return typeof stored.target.path === 'string' ? stored.target.path : 'contract.sol';
  if (stored.kind === 'project') return typeof stored.target.root === 'string' ? stored.target.root : 'project';
  const name = typeof stored.target.contractName === 'string' ? stored.target.contractName : 'Contract';
  return `${name}.sol`;
}

function storedMetadata(stored: StoredAudit): MarkdownReportMetadata {
  return {
    ...stored.reportMetadata,
    generatedAt: stored.reportMetadata.generatedAt ? new Date(stored.reportMetadata.generatedAt) : new Date()
  };
}

export function registerKritisiTools(server: McpServer): void {
  server.registerTool(
    'security_audit',
    {
      title: 'Solidity security audit',
      description:
        'Audit a Solidity contract with kritisi and return high/medium/low findings with source evidence and coverage limits. Optionally writes a report; reportPath ending in .md/.markdown writes Markdown, .pdf writes PDF. The audit is stored locally and returns an auditId for later retrieval. API keys are read from the environment or the kritisi user config, never from tool arguments.',
      annotations: { readOnlyHint: false, openWorldHint: true },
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
        const unresolvedImports = fileUnresolvedImports(filePath, source);
        const extraLimitations = extractImports(source).some((importPath) => importPath.startsWith('.'))
          ? ['Relative imports were not merged into the audit source; run merge_imports or audit_project for full coverage.']
          : [];
        const result = await runAudit({
          kind: 'file',
          target: { path: filePath, file: path.basename(filePath) },
          source,
          sourceFiles: [{ path: path.basename(filePath), content: source }],
          provider: selected,
          reportTarget: target,
          markdown: { target: filePath, details: [['File', path.basename(filePath)]] },
          pdfSource: filePath,
          unresolvedImports,
          extraLimitations
        });
        return auditPayload(result, includeReport, { target: { path: filePath } });
      })
  );

  server.registerTool(
    'audit_contract',
    {
      title: 'Audit a deployed contract',
      description:
        'Fetch a verified contract from Etherscan, Blockscout, or Sourcify, audit it with kritisi, and return findings with an optional report. Accepts chainId + address or an explorerUrl. Proxies are audited together with their implementation. reportPath ending in .md/.markdown writes Markdown, .pdf writes PDF. Verified source only; API keys are never tool arguments.',
      annotations: { readOnlyHint: false, openWorldHint: true },
      inputSchema: {
        chainId: z.coerce.number().int().positive().optional().describe('EVM chain ID, for example 1 for Ethereum or 42161 for Arbitrum'),
        address: addressSchema.optional(),
        explorerUrl: explorerUrlSchema,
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
    async ({ chainId, address, explorerUrl, provider, outputPdf, reportPath, overwrite, includeReport }) =>
      handled(async () => {
        const selected = resolveProvider(provider);
        requireApiKey(selected);
        const target = resolveReportTarget(outputPdf, reportPath);
        if (target) assertReportTarget(target, overwrite);
        const contractTarget = resolveContractTarget(chainId, address, explorerUrl);
        const source = await fetchContractSource(contractTarget.chainId, contractTarget.address, contractTarget.providerHint);
        const result = await runAudit({
          kind: 'contract',
          target: {
            chainId: source.chainId,
            address: source.address,
            contractName: source.contractName,
            proxy: source.proxy,
            implementation: source.implementation,
            sourceProvider: source.provider
          },
          source: source.mergedSource,
          sourceFiles: source.files,
          provider: selected,
          reportTarget: target,
          markdown: {
            target: `${source.chainId}:${source.address}`,
            details: [
              ['Chain ID', String(source.chainId)],
              ['Address', source.address],
              ['Contract', source.contractName],
              ['Source provider', source.provider],
              ['Proxy', source.proxy ? 'yes' : 'no'],
              ['Implementation', source.implementation ?? 'n/a'],
              ['Source files', String(source.files.length)]
            ]
          },
          pdfSource: `${source.contractName || source.address}.sol`,
          extraLimitations: source.warnings
        });
        return auditPayload(result, includeReport, {
          target: {
            chainId: source.chainId,
            address: source.address,
            contractName: source.contractName,
            proxyContractName: source.proxyContractName,
            compilerVersion: source.compilerVersion,
            optimization: source.optimization,
            evmVersion: source.evmVersion,
            proxy: source.proxy,
            implementation: source.implementation,
            files: source.files.length,
            sourceProvider: source.provider,
            attempts: source.attempts,
            components: source.components,
            warnings: source.warnings
          }
        });
      })
  );

  server.registerTool(
    'audit_project',
    {
      title: 'Audit a Solidity project folder',
      description:
        'Scan a local folder of Solidity files, resolve entrypoints and imports, and audit the project with kritisi. Uses the single entrypoint when there is one; otherwise audits a bundle of project files. Unresolved imports are reported and mark coverage incomplete. reportPath ending in .md/.markdown writes Markdown, .pdf writes PDF. Read-only unless a report path is provided.',
      annotations: { readOnlyHint: false },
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
        const result = await runAudit({
          kind: 'project',
          target: {
            root: scan.root,
            files: scan.files.length,
            contracts: scan.contracts.length,
            auditMode: auditSource.mode,
            entry: auditSource.entry,
            coverage: auditSource.coverage
          },
          source: auditSource.source,
          sourceFiles: scan.files,
          provider: selected,
          reportTarget: target,
          markdown: {
            target: scan.root,
            details: [
              ['Project files', String(scan.files.length)],
              ['Contracts', String(scan.contracts.length)],
              ['Audit mode', auditSource.mode],
              ['Entry', auditSource.entry ?? 'bundle']
            ]
          },
          pdfSource: scan.root,
          unresolvedImports: scan.unresolvedImports,
          extraLimitations: auditSource.warning ? [auditSource.warning] : []
        });
        const contracts = take(scan.contracts, MAX_PROJECT_CONTRACTS);
        const entrypoints = take(scan.entrypoints, MAX_PROJECT_ENTRYPOINTS);
        const warnings = take(scan.warnings, MAX_PROJECT_WARNINGS);
        const unresolved = take(scan.unresolvedImports, MAX_UNRESOLVED_IMPORTS);
        return auditPayload(result, includeReport, {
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
            unresolvedImports: unresolved.items,
            unresolvedImportsTruncated: unresolved.truncated,
            auditMode: auditSource.mode,
            entry: auditSource.entry,
            sourceCharacters: auditSource.source.length,
            sourceCoverage: auditSource.coverage,
            auditWarning: auditSource.warning
          }
        });
      })
  );

  server.registerTool(
    'inspect_target',
    {
      title: 'Inspect an audit target without calling the AI',
      description:
        'Resolve and describe what would be audited: a local .sol file, a project folder, or a deployed contract (chainId + address or explorerUrl). Returns files, contracts, imports, unresolved dependencies, source hash, and coverage. No AI call and no report are produced; use it before auditing to confirm scope and cost.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        path: z.string().optional().describe('Local .sol file or folder to inspect'),
        chainId: z.coerce.number().int().positive().optional().describe('EVM chain ID for a deployed contract'),
        address: addressSchema.optional(),
        explorerUrl: explorerUrlSchema,
        entry: z.string().optional().describe('Optional entry .sol path relative to the project folder')
      }
    },
    async ({ path: inputPath, chainId, address, explorerUrl, entry }) =>
      handled(async () => {
        const hasContractInput = chainId !== undefined || address !== undefined || explorerUrl !== undefined;
        if (inputPath && hasContractInput) throw new Error('Use either path or a contract target, not both.');
        if (!inputPath && !hasContractInput) throw new Error('Provide path, or chainId + address, or explorerUrl.');

        if (inputPath) {
          const resolved = path.resolve(inputPath);
          const stat = await fs.stat(resolved);
          if (!stat.isDirectory()) {
            const filePath = resolveSolidityPath(inputPath);
            const content = await fs.readFile(filePath, 'utf8');
            const imports = extractImports(content);
            const unresolvedImports = fileUnresolvedImports(filePath, content);
            return {
              kind: 'file',
              target: { path: filePath },
              files: 1,
              sourceCharacters: content.length,
              sourceHash: sha256(content),
              contracts: extractContracts(content),
              imports,
              unresolvedImports,
              coverage: unresolvedImports.length > 0 ? 'incomplete' : 'complete',
              warnings: imports.some((importPath) => importPath.startsWith('.'))
                ? ['Relative imports are not merged into a single-file audit; use merge_imports or audit_project.']
                : [],
              llmCallPerformed: false
            };
          }

          const scan = await scanProject(inputPath);
          const auditSource = await buildProjectAuditSource(scan, entry);
          const unresolved = take(scan.unresolvedImports, MAX_UNRESOLVED_IMPORTS);
          return {
            kind: 'project',
            target: { root: scan.root },
            files: scan.files.length,
            totalBytes: scan.totalBytes,
            contracts: scan.contracts,
            entrypoints: scan.entrypoints,
            unresolvedImports: unresolved.items,
            unresolvedImportsTruncated: unresolved.truncated,
            auditMode: auditSource.mode,
            entry: auditSource.entry,
            sourceCharacters: auditSource.source.length,
            sourceHash: sha256(auditSource.source),
            coverage: auditSource.coverage,
            warnings: [...scan.warnings, ...(auditSource.warning ? [auditSource.warning] : [])],
            llmCallPerformed: false
          };
        }

        const contractTarget = resolveContractTarget(chainId, address, explorerUrl);
        const source = await fetchContractSource(contractTarget.chainId, contractTarget.address, contractTarget.providerHint);
        const hasImplementation = source.components.some((component) => component.role === 'implementation');
        return {
          kind: 'contract',
          target: {
            chainId: source.chainId,
            address: source.address,
            contractName: source.contractName,
            proxyContractName: source.proxyContractName,
            compilerVersion: source.compilerVersion,
            optimization: source.optimization,
            evmVersion: source.evmVersion,
            proxy: source.proxy,
            implementation: source.implementation,
            sourceProvider: source.provider,
            components: source.components,
            attempts: source.attempts
          },
          files: source.files.length,
          sourceCharacters: source.mergedSource.length,
          sourceHash: sha256(source.mergedSource),
          unresolvedImports: [],
          coverage: source.proxy && !hasImplementation ? 'incomplete' : 'complete',
          warnings: source.warnings,
          llmCallPerformed: false
        };
      })
  );

  server.registerTool(
    'natspec_document',
    {
      title: 'Add NatSpec documentation',
      description:
        'Generate NatSpec documentation for a Solidity file with kritisi. By default the documented source is returned without touching any file. Set write=true for an in-place update with a .sol.bak backup, or set output to write to a separate file.',
      annotations: { readOnlyHint: false },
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
      annotations: { readOnlyHint: false },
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
    'list_audits',
    {
      title: 'List stored audits',
      description: 'List locally stored audits, newest first, with severity counts and hashes. Use get_audit for findings.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        offset: z.coerce.number().int().min(0).default(0).describe('Number of audits to skip'),
        limit: z.coerce.number().int().min(1).max(MAX_FINDINGS_PER_PAGE).default(10).describe('Maximum audits to return')
      }
    },
    async ({ offset, limit }) =>
      handled(async () => {
        const listed = listAudits(offset, limit);
        return {
          store: storeDirectory(),
          total: listed.total,
          offset,
          limit,
          nextOffset: offset + listed.audits.length < listed.total ? offset + listed.audits.length : null,
          audits: listed.audits,
          warnings: listed.warnings
        };
      })
  );

  server.registerTool(
    'get_audit',
    {
      title: 'Get a stored audit',
      description:
        'Read a stored audit by auditId with paginated findings, optionally filtered by severity. Findings include evidence (file and line) and the coverage limits recorded at audit time.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        auditId: z.string().describe('Audit id returned by an audit tool, for example aud-...'),
        severity: severitySchema.describe('Filter findings by severity (default: all)'),
        offset: z.coerce.number().int().min(0).default(0).describe('Number of findings to skip'),
        limit: z.coerce.number().int().min(1).max(MAX_FINDINGS_PER_PAGE).default(10).describe('Maximum findings to return')
      }
    },
    async ({ auditId, severity, offset, limit }) =>
      handled(async () => {
        const stored = getAudit(auditId);
        const all = flattenFindings(stored.findings, severity);
        const page = all.slice(offset, offset + limit);
        return {
          auditId: stored.id,
          createdAt: stored.createdAt,
          kind: stored.kind,
          target: stored.target,
          provider: stored.provider,
          model: stored.model,
          usage: stored.usage,
          sourceHash: stored.sourceHash,
          analysisHash: stored.analysisHash,
          summary: { high: stored.report.high.length, medium: stored.report.medium.length, low: stored.report.low.length },
          coverage: stored.coverage,
          severity,
          total: all.length,
          offset,
          limit,
          nextOffset: offset + page.length < all.length ? offset + page.length : null,
          findings: page
        };
      })
  );

  server.registerTool(
    'export_audit',
    {
      title: 'Export a stored audit',
      description:
        'Write a report for a stored audit without calling the AI again. reportPath ending in .md/.markdown writes Markdown, .pdf writes PDF.',
      annotations: { readOnlyHint: false },
      inputSchema: {
        auditId: z.string().describe('Audit id returned by an audit tool, for example aud-...'),
        reportPath: z.string().describe('Report output path; .pdf, .md, or .markdown selects the format'),
        overwrite: z.boolean().default(false).describe('Allow replacing an existing report')
      }
    },
    async ({ auditId, reportPath, overwrite }) =>
      handled(async () => {
        const stored = getAudit(auditId);
        const target = resolveReportTarget(undefined, reportPath);
        if (!target) throw new Error('reportPath is required.');
        assertReportTarget(target, overwrite);
        await writeReportFile(target, stored.report, storedPdfSource(stored), storedMetadata(stored));
        return {
          auditId: stored.id,
          provider: stored.provider,
          model: stored.model,
          summary: { high: stored.report.high.length, medium: stored.report.medium.length, low: stored.report.low.length },
          reportFile: { format: target.format, path: target.path },
          pdf: target.format === 'pdf' ? target.path : null
        };
      })
  );

  server.registerTool(
    'delete_audit',
    {
      title: 'Delete a stored audit',
      description: 'Delete a stored audit record from the local store.',
      annotations: { readOnlyHint: false },
      inputSchema: {
        auditId: z.string().describe('Audit id returned by an audit tool, for example aud-...')
      }
    },
    async ({ auditId }) => handled(async () => ({ auditId, deleted: deleteAudit(auditId) }))
  );

  server.registerTool(
    'compare_audits',
    {
      title: 'Compare two stored audits',
      description:
        'Compare two stored audits by finding fingerprint and report added, resolved, changed, and unchanged findings. Also reports whether the source or the analysis changed; differences without a source change are flagged as AI variance.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        baseAuditId: z.string().describe('Earlier audit id'),
        headAuditId: z.string().describe('Later audit id')
      }
    },
    async ({ baseAuditId, headAuditId }) => handled(async () => compareAudits(getAudit(baseAuditId), getAudit(headAuditId)))
  );

  server.registerTool(
    'decode_approval',
    {
      title: 'Decode an approval or permit payload',
      description:
        'Decode token approval calldata (approve, increaseAllowance, decreaseAllowance, setApprovalForAll, permit) or EIP-712 typed data (Permit, PermitSingle, PermitBatch, PermitTransferFrom) and return plain-language fields with risk signals. Decoding only: no simulation, signature verification, or on-chain check.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        kind: z.enum(['calldata', 'typedData']).describe('Payload type: calldata hex or EIP-712 typed data JSON'),
        data: z.string().describe('0x-prefixed calldata, or the typed data JSON object as a string'),
        abi: z.string().optional().describe('Optional JSON ABI array used first when decoding calldata')
      }
    },
    async ({ kind, data, abi }) => handled(async () => decodeApproval(kind, data, abi))
  );

  server.registerTool(
    'show_config',
    {
      title: 'Show kritisi configuration',
      description:
        'Show the effective kritisi provider configuration, the configured contract source providers, the local audit store, and whether ETHERSCAN_API_KEY is set. API keys are reported as set or unset, never printed.',
      annotations: { readOnlyHint: true },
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
        const limits = storeLimits();
        return {
          configPath: CONFIG_PATH,
          exists: configExists(),
          libraryVersion: KRITISI_VERSION,
          libraryPath: require.resolve('kritisi/package.json'),
          etherscan: {
            apiKey: process.env.ETHERSCAN_API_KEY?.trim() ? 'set' : 'unset',
            baseUrl: process.env.ETHERSCAN_BASE_URL?.trim() || 'https://api.etherscan.io/v2/api'
          },
          sourceProviders: providerStatus(),
          store: { directory: storeDirectory(), maxAudits: limits.maxAudits, maxAuditBytes: limits.maxAuditBytes },
          providers
        };
      })
  );
}
