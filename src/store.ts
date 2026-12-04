import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveFileAtomic } from 'kritisi';
import type { MarkdownReportMetadata, SecurityReport } from 'kritisi';
import type { AnnotatedReport } from './evidence';
import type { AuditCoverage } from './types';

export interface StoredReportMetadata extends Omit<MarkdownReportMetadata, 'generatedAt'> {
  generatedAt?: string;
}

export interface StoredAudit {
  id: string;
  createdAt: string;
  kind: 'file' | 'contract' | 'project';
  target: Record<string, unknown>;
  provider: string;
  model: string;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  sourceHash: string;
  analysisHash: string;
  report: SecurityReport;
  findings: AnnotatedReport;
  coverage: AuditCoverage;
  reportMetadata: StoredReportMetadata;
}

export interface AuditSummary {
  id: string;
  createdAt: string;
  kind: StoredAudit['kind'];
  target: Record<string, unknown>;
  provider: string;
  model: string;
  summary: { high: number; medium: number; low: number };
  sourceHash: string;
  analysisHash: string;
}

const AUDIT_ID_PATTERN = /^aud-[a-z0-9-]+$/;
const DEFAULT_MAX_AUDITS = 50;
const DEFAULT_MAX_AUDIT_BYTES = 5_000_000;

function intEnv(name: string, fallback: number, minimum: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) throw new Error(`Invalid ${name}: expected an integer >= ${minimum}.`);
  return value;
}

export function storeDirectory(): string {
  const configured = process.env.MCP_KRITISI_STORE_DIR?.trim();
  if (configured) return path.resolve(configured);
  const root = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(root, 'mcp-kritisi', 'audits');
}

export function storeLimits(): { maxAudits: number; maxAuditBytes: number } {
  return {
    maxAudits: intEnv('MCP_KRITISI_MAX_AUDITS', DEFAULT_MAX_AUDITS, 1),
    maxAuditBytes: intEnv('MCP_KRITISI_MAX_AUDIT_BYTES', DEFAULT_MAX_AUDIT_BYTES, 1000)
  };
}

function auditPath(id: string): string {
  if (!AUDIT_ID_PATTERN.test(id)) throw new Error('Invalid auditId.');
  return path.join(storeDirectory(), `${id}.json`);
}

function parseAudit(filePath: string): StoredAudit {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    throw new Error(`Corrupted audit record: ${filePath}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Corrupted audit record: ${filePath}`);
  return parsed as StoredAudit;
}

function auditFiles(): string[] {
  const directory = storeDirectory();
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .map((name) => path.join(directory, name));
}

function prune(): void {
  const max = intEnv('MCP_KRITISI_MAX_AUDITS', DEFAULT_MAX_AUDITS, 1);
  const files = auditFiles()
    .map((filePath) => ({ filePath, modified: fs.statSync(filePath).mtimeMs }))
    .sort((left, right) => right.modified - left.modified);
  for (const stale of files.slice(max)) fs.rmSync(stale.filePath, { force: true });
}

export function createAuditId(): string {
  return `aud-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
}

export function saveAudit(audit: Omit<StoredAudit, 'id' | 'createdAt'>): string {
  const record: StoredAudit = { ...audit, id: createAuditId(), createdAt: new Date().toISOString() };
  const payload = JSON.stringify(record, null, 2) + '\n';
  const maxBytes = intEnv('MCP_KRITISI_MAX_AUDIT_BYTES', DEFAULT_MAX_AUDIT_BYTES, 1000);
  if (Buffer.byteLength(payload, 'utf8') > maxBytes) {
    throw new Error(`Audit record exceeds MCP_KRITISI_MAX_AUDIT_BYTES (${maxBytes}).`);
  }
  const directory = storeDirectory();
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  saveFileAtomic(path.join(directory, `${record.id}.json`), payload);
  prune();
  return record.id;
}

export function getAudit(id: string): StoredAudit {
  const filePath = auditPath(id);
  if (!fs.existsSync(filePath)) throw new Error(`Audit not found: ${id}`);
  return parseAudit(filePath);
}

export function deleteAudit(id: string): boolean {
  const filePath = auditPath(id);
  if (!fs.existsSync(filePath)) return false;
  fs.rmSync(filePath);
  return true;
}

export function listAudits(offset: number, limit: number): { audits: AuditSummary[]; total: number; warnings: string[] } {
  const warnings: string[] = [];
  const records: StoredAudit[] = [];
  for (const filePath of auditFiles()) {
    try {
      records.push(parseAudit(filePath));
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : `Corrupted audit record: ${filePath}`);
    }
  }
  records.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const audits = records.slice(offset, offset + limit).map((record) => ({
    id: record.id,
    createdAt: record.createdAt,
    kind: record.kind,
    target: record.target,
    provider: record.provider,
    model: record.model,
    summary: {
      high: record.report.high.length,
      medium: record.report.medium.length,
      low: record.report.low.length
    },
    sourceHash: record.sourceHash,
    analysisHash: record.analysisHash
  }));
  return { audits, total: records.length, warnings };
}
