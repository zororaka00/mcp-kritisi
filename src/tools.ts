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
  generatePDF,
  getProviderConfig,
  looksLikeSolidity,
  mergeSources,
  normalizeProvider,
  parseSecurityReport,
  saveFileAtomic,
  stripCodeFence
} from 'kritisi';
import type { ProviderName } from 'kritisi';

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

export function registerKritisiTools(server: McpServer): void {
  server.registerTool(
    'security_audit',
    {
      title: 'Solidity security audit',
      description:
        'Audit a Solidity contract with kritisi and return high/medium/low findings. Optionally writes a PDF report. API keys are read from the environment or the kritisi user config, never from tool arguments.',
      inputSchema: {
        path: z.string().describe('Path to a .sol file'),
        provider: providerSchema,
        outputPdf: z.string().optional().describe('Optional PDF output path; no file is written when omitted'),
        overwrite: z.boolean().default(false).describe('Allow replacing an existing PDF report'),
        includeReport: z.boolean().default(true).describe('Include the full findings JSON in the response')
      }
    },
    async ({ path: inputPath, provider, outputPdf, overwrite, includeReport }) =>
      handled(async () => {
        const filePath = resolveSolidityPath(inputPath);
        const selected = resolveProvider(provider);
        requireApiKey(selected);
        const pdfPath = outputPdf ? path.resolve(outputPdf) : null;
        if (pdfPath) assertOutputTarget(pdfPath, filePath, overwrite);
        const source = await fs.readFile(filePath, 'utf8');
        const response = await createProvider(selected).run(SECURITY_PROMPT, source);
        const report = parseSecurityReport(response.content);
        if (pdfPath)
          await generatePDF(report, pdfPath, { provider: selected, model: response.model, version: KRITISI_VERSION, source: filePath });
        return {
          provider: selected,
          model: response.model,
          usage: response.usage,
          summary: { high: report.high.length, medium: report.medium.length, low: report.low.length },
          pdf: pdfPath,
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
      description: 'Show the effective kritisi provider configuration. API keys are reported as set or unset, never printed.',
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
          providers
        };
      })
  );
}
