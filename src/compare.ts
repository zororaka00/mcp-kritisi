import { sha256 } from './audit';
import type { AnnotatedIssue, AnnotatedReport, SeverityKey } from './evidence';
import type { StoredAudit } from './store';

export interface ComparedFinding {
  severity: SeverityKey;
  issue: string;
  suggestion: string;
  code_highlight: string;
}

export interface AuditComparison {
  base: { id: string; createdAt: string; sourceHash: string; analysisHash: string };
  head: { id: string; createdAt: string; sourceHash: string; analysisHash: string };
  sourceChanged: boolean;
  analysisChanged: boolean;
  aiVariance: boolean;
  counts: { added: number; resolved: number; changed: number; unchanged: number };
  added: ComparedFinding[];
  resolved: ComparedFinding[];
  changed: Array<{ before: ComparedFinding; after: ComparedFinding }>;
  unchanged: ComparedFinding[];
  truncated: boolean;
}

const MAX_ITEMS = 50;

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function fingerprint(severity: SeverityKey, issue: AnnotatedIssue): string {
  return sha256(`${severity}|${normalize(issue.issue)}`).slice(0, 16);
}

function toCompared(severity: SeverityKey, issue: AnnotatedIssue): ComparedFinding {
  return { severity, issue: issue.issue, suggestion: issue.suggestion, code_highlight: issue.code_highlight };
}

function indexFindings(findings: AnnotatedReport): Map<string, { severity: SeverityKey; issue: AnnotatedIssue }> {
  const index = new Map<string, { severity: SeverityKey; issue: AnnotatedIssue }>();
  for (const severity of ['high', 'medium', 'low'] as SeverityKey[]) {
    for (const issue of findings[severity]) index.set(fingerprint(severity, issue), { severity, issue });
  }
  return index;
}

export function compareAudits(base: StoredAudit, head: StoredAudit): AuditComparison {
  const baseIndex = indexFindings(base.findings);
  const headIndex = indexFindings(head.findings);
  const added: ComparedFinding[] = [];
  const resolved: ComparedFinding[] = [];
  const changed: Array<{ before: ComparedFinding; after: ComparedFinding }> = [];
  const unchanged: ComparedFinding[] = [];

  for (const [key, headEntry] of headIndex) {
    const baseEntry = baseIndex.get(key);
    if (!baseEntry) {
      added.push(toCompared(headEntry.severity, headEntry.issue));
      continue;
    }
    const before = toCompared(baseEntry.severity, baseEntry.issue);
    const after = toCompared(headEntry.severity, headEntry.issue);
    if (before.suggestion !== after.suggestion || before.code_highlight !== after.code_highlight) changed.push({ before, after });
    else unchanged.push(after);
  }
  for (const [key, baseEntry] of baseIndex) {
    if (!headIndex.has(key)) resolved.push(toCompared(baseEntry.severity, baseEntry.issue));
  }

  const sourceChanged = base.sourceHash !== head.sourceHash;
  const analysisChanged = base.analysisHash !== head.analysisHash;
  const limit = (items: unknown[]): boolean => items.length > MAX_ITEMS;
  const truncated = [added, resolved, changed, unchanged].some(limit);

  return {
    base: { id: base.id, createdAt: base.createdAt, sourceHash: base.sourceHash, analysisHash: base.analysisHash },
    head: { id: head.id, createdAt: head.createdAt, sourceHash: head.sourceHash, analysisHash: head.analysisHash },
    sourceChanged,
    analysisChanged,
    aiVariance: !sourceChanged && added.length + resolved.length + changed.length > 0,
    counts: { added: added.length, resolved: resolved.length, changed: changed.length, unchanged: unchanged.length },
    added: added.slice(0, MAX_ITEMS),
    resolved: resolved.slice(0, MAX_ITEMS),
    changed: changed.slice(0, MAX_ITEMS),
    unchanged: unchanged.slice(0, MAX_ITEMS),
    truncated
  };
}
