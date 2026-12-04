import fs from 'node:fs/promises';
import path from 'node:path';
import { mergeSources } from 'kritisi';
import type { SourceFile, UnresolvedImport } from './types';

const DEFAULT_MAX_FILES = 200;
const DEFAULT_MAX_FILE_BYTES = 1_000_000;
const DEFAULT_MAX_TOTAL_BYTES = 5_000_000;
const DEFAULT_MAX_SOURCE_CHARS = 400_000;
const IGNORED_DIRECTORIES = new Set([
  '.git',
  '.github',
  '.qoder',
  'artifacts',
  'build',
  'cache',
  'coverage',
  'dist',
  'lib',
  'node_modules',
  'out',
  'script',
  'scripts',
  'test',
  'tests'
]);
const CONTRACT_PATTERN = /\b(?:abstract\s+)?contract\s+([A-Za-z_]\w*)|\b(?:library|interface)\s+([A-Za-z_]\w*)/g;
const IMPORT_PATTERN = /(?:import\s+(?:[^'"]*?\s+from\s+)?)["']([^"']+)["']/g;

export interface ProjectFile extends SourceFile {
  relativePath: string;
  absolutePath: string;
  bytes: number;
  contracts: string[];
  imports: string[];
}

export interface ProjectScan {
  root: string;
  files: ProjectFile[];
  entrypoints: string[];
  contracts: string[];
  totalBytes: number;
  warnings: string[];
  unresolvedImports: UnresolvedImport[];
}

export interface ProjectAuditSource {
  scan: ProjectScan;
  mode: 'flattened' | 'bundle';
  entry: string | null;
  source: string;
  warning: string | null;
  coverage: 'complete' | 'incomplete';
}

function intEnv(name: string, fallback: number, minimum: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) throw new Error(`Invalid ${name}: expected an integer >= ${minimum}.`);
  return value;
}

function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function canonicalPath(inputPath: string, label: string): Promise<string> {
  try {
    return await fs.realpath(path.resolve(inputPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${label} not found: ${path.resolve(inputPath)}`);
    throw error;
  }
}

async function assertAllowedRoot(root: string): Promise<void> {
  const configured = process.env.KRITISI_ALLOWED_ROOTS?.trim();
  if (!configured) return;
  const allowed: string[] = [];
  for (const entry of configured
    .split(path.delimiter)
    .map((value) => value.trim())
    .filter(Boolean)) {
    allowed.push(await canonicalPath(entry, 'KRITISI_ALLOWED_ROOTS entry'));
  }
  if (!allowed.some((base) => isInside(base, root))) throw new Error('Project path is outside KRITISI_ALLOWED_ROOTS.');
}

export function extractContracts(content: string): string[] {
  const names = new Set<string>();
  for (const match of content.matchAll(CONTRACT_PATTERN)) {
    const name = match[1] || match[2];
    if (name) names.add(name);
  }
  return [...names];
}

export function extractImports(content: string): string[] {
  const imports = new Set<string>();
  for (const match of content.matchAll(IMPORT_PATTERN)) {
    if (match[1]) imports.add(match[1]);
  }
  return [...imports];
}

interface WalkState {
  files: ProjectFile[];
  totalBytes: number;
  warnings: string[];
  maxFiles: number;
  maxTotalBytes: number;
  maxFileBytes: number;
}

async function walk(root: string, directory: string, state: WalkState): Promise<void> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORIES.has(entry.name) || entry.name.startsWith('.')) continue;
      const realDirectory = await fs.realpath(absolutePath);
      if (!isInside(root, realDirectory)) {
        state.warnings.push(`Skipped ${toPosix(path.relative(root, absolutePath))}: resolves outside the project root.`);
        continue;
      }
      await walk(root, realDirectory, state);
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.sol')) continue;
    const realFile = await fs.realpath(absolutePath);
    if (!isInside(root, realFile)) {
      state.warnings.push(`Skipped ${toPosix(path.relative(root, absolutePath))}: resolves outside the project root.`);
      continue;
    }
    const stat = await fs.stat(realFile);
    if (stat.size > state.maxFileBytes) {
      state.warnings.push(`Skipped ${toPosix(path.relative(root, absolutePath))}: file exceeds ${state.maxFileBytes} bytes.`);
      continue;
    }
    if (state.files.length >= state.maxFiles)
      throw new Error(
        `Project contains more than ${state.maxFiles} Solidity files. Analyze a smaller folder or raise KRITISI_MAX_PROJECT_FILES.`
      );
    if (state.totalBytes + stat.size > state.maxTotalBytes)
      throw new Error(
        `Project exceeds ${state.maxTotalBytes} bytes of Solidity source. Analyze a smaller folder or raise KRITISI_MAX_PROJECT_BYTES.`
      );
    const content = await fs.readFile(realFile, 'utf8');
    state.files.push({
      path: toPosix(path.relative(root, realFile)),
      relativePath: toPosix(path.relative(root, realFile)),
      absolutePath: realFile,
      bytes: stat.size,
      content,
      contracts: extractContracts(content),
      imports: extractImports(content)
    });
    state.totalBytes += stat.size;
  }
}

export async function scanProject(inputPath: string): Promise<ProjectScan> {
  const root = await canonicalPath(inputPath, 'Project path');
  const stat = await fs.stat(root);
  if (!stat.isDirectory()) throw new Error(`Project path must be a directory: ${root}`);
  await assertAllowedRoot(root);

  const state: WalkState = {
    files: [],
    totalBytes: 0,
    warnings: [],
    maxFiles: intEnv('KRITISI_MAX_PROJECT_FILES', DEFAULT_MAX_FILES, 1),
    maxTotalBytes: intEnv('KRITISI_MAX_PROJECT_BYTES', DEFAULT_MAX_TOTAL_BYTES, 1000),
    maxFileBytes: intEnv('KRITISI_MAX_FILE_BYTES', DEFAULT_MAX_FILE_BYTES, 1000)
  };
  await walk(root, root, state);

  if (state.files.length === 0) throw new Error(`No Solidity files found in ${root}.`);
  const scannedFiles = new Set(state.files.map((file) => path.resolve(file.absolutePath)));
  const importedLocalFiles = new Set<string>();
  const unresolvedImports: UnresolvedImport[] = [];
  for (const file of state.files) {
    for (const importPath of file.imports) {
      if (importPath.startsWith('.')) {
        const resolved = path.resolve(path.dirname(file.absolutePath), importPath);
        importedLocalFiles.add(resolved);
        if (!scannedFiles.has(resolved)) {
          unresolvedImports.push({ file: file.relativePath, importPath, reason: 'missing-relative' });
        }
      } else {
        unresolvedImports.push({ file: file.relativePath, importPath, reason: 'external-package' });
      }
    }
  }
  const entrypoints = state.files
    .filter((file) => !importedLocalFiles.has(path.resolve(file.absolutePath)))
    .map((file) => file.relativePath);
  const contracts = [...new Set(state.files.flatMap((file) => file.contracts))].sort();

  return {
    root,
    files: state.files,
    entrypoints: entrypoints.length > 0 ? entrypoints : state.files.map((file) => file.relativePath),
    contracts,
    totalBytes: state.totalBytes,
    warnings: state.warnings,
    unresolvedImports
  };
}

export async function buildProjectAuditSource(scan: ProjectScan, entryInput?: string): Promise<ProjectAuditSource> {
  const maxChars = intEnv('KRITISI_MAX_SOURCE_CHARS', DEFAULT_MAX_SOURCE_CHARS, 1000);
  let entry: string | null = null;
  let warning: string | null = null;

  if (entryInput) {
    const resolvedEntry = path.resolve(scan.root, entryInput);
    const match = scan.files.find((file) => path.resolve(file.absolutePath) === resolvedEntry);
    if (!match) throw new Error(`Entry file is not part of the project scan: ${entryInput}`);
    entry = match.relativePath;
  } else if (scan.entrypoints.length === 1) {
    entry = scan.entrypoints[0];
  } else {
    warning = `Multiple entrypoints detected (${scan.entrypoints.length}); auditing a bundle of all scanned project files.`;
  }

  if (entry) {
    const match = scan.files.find((file) => file.relativePath === entry);
    if (match) {
      try {
        const merged = await mergeSources(match.absolutePath);
        if (merged.length > 0 && merged.length <= maxChars) {
          return { scan, mode: 'flattened', entry, source: merged, warning, coverage: 'complete' };
        }
        warning = `Flattened source exceeded ${maxChars} characters; falling back to a project bundle.`;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        warning = `Import flattening failed (${message}); falling back to a project bundle.`;
      }
    }
  }

  const bundleSource = scan.files
    .slice()
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath))
    .map((file) => `// File: ${file.relativePath}\n${file.content}`)
    .join('\n\n');
  if (bundleSource.length > maxChars) {
    throw new Error(
      `Project source is too large to audit in one request (${bundleSource.length} characters, limit ${maxChars}). Analyze a smaller folder or set an entry file.`
    );
  }
  const coverage = scan.unresolvedImports.length > 0 ? 'incomplete' : 'complete';
  if (coverage === 'incomplete') {
    warning = `${warning ? `${warning} ` : ''}${scan.unresolvedImports.length} imported dependencies are outside the scanned source; coverage is incomplete.`;
  }
  return { scan, mode: 'bundle', entry, source: bundleSource, warning, coverage };
}
