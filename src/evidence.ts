import type { SecurityIssue, SecurityReport } from 'kritisi';
import type { AuditCoverage, SourceFile, UnresolvedImport } from './types';

export type SeverityKey = 'high' | 'medium' | 'low';

export interface FindingEvidence {
  method: 'exact' | 'line' | 'none';
  file: string | null;
  line: number | null;
  snippet: string | null;
}

export interface AnnotatedIssue extends SecurityIssue {
  origin: 'ai';
  evidence: FindingEvidence;
}

export interface AnnotatedReport {
  high: AnnotatedIssue[];
  medium: AnnotatedIssue[];
  low: AnnotatedIssue[];
}

export interface AnnotatedResult {
  findings: AnnotatedReport;
  matched: number;
  unmatched: number;
}

const DEFAULT_LIMITATIONS = [
  'AI-assisted source review; findings are signals, not proof.',
  'No on-chain state, transaction simulation, or bytecode analysis was performed.',
  'Dependencies outside the analyzed source may be unverified.'
];

function lineAt(content: string, index: number): number {
  return content.slice(0, index).split('\n').length;
}

function snippetOf(code: string): string {
  return code.trim().slice(0, 240);
}

function locate(code: string, files: SourceFile[]): FindingEvidence {
  const needle = code.trim();
  if (!needle) return { method: 'none', file: null, line: null, snippet: null };

  for (const file of files) {
    const index = file.content.indexOf(needle);
    if (index !== -1) {
      return { method: 'exact', file: file.path, line: lineAt(file.content, index), snippet: snippetOf(needle) };
    }
  }

  const firstLine = needle
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return { method: 'none', file: null, line: null, snippet: null };

  for (const file of files) {
    const lines = file.content.split('\n');
    const index = lines.findIndex((line) => line.trim() === firstLine || (firstLine.length >= 12 && line.includes(firstLine)));
    if (index !== -1) {
      return { method: 'line', file: file.path, line: index + 1, snippet: lines[index].trim().slice(0, 240) };
    }
  }

  return { method: 'none', file: null, line: null, snippet: null };
}

export function annotateReport(report: SecurityReport, files: SourceFile[]): AnnotatedResult {
  const findings: AnnotatedReport = { high: [], medium: [], low: [] };
  let matched = 0;
  let unmatched = 0;

  for (const severity of ['high', 'medium', 'low'] as SeverityKey[]) {
    findings[severity] = report[severity].map((issue) => {
      const evidence = locate(issue.code_highlight, files);
      if (evidence.method === 'none') unmatched += 1;
      else matched += 1;
      return { ...issue, origin: 'ai' as const, evidence };
    });
  }

  return { findings, matched, unmatched };
}

export function toSecurityReport(findings: AnnotatedReport): SecurityReport {
  const strip = (issues: AnnotatedIssue[]): SecurityIssue[] =>
    issues.map((issue) => ({ issue: issue.issue, suggestion: issue.suggestion, code_highlight: issue.code_highlight }));
  return { high: strip(findings.high), medium: strip(findings.medium), low: strip(findings.low) };
}

export function buildCoverage(
  source: string,
  files: SourceFile[],
  unresolvedImports: UnresolvedImport[] = [],
  extraLimitations: string[] = []
): AuditCoverage {
  return {
    method: 'ai-source-review',
    sourceFiles: files.length,
    sourceCharacters: source.length,
    unresolvedImports,
    limitations: [...DEFAULT_LIMITATIONS, ...extraLimitations]
  };
}
