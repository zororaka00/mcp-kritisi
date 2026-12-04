import crypto from 'node:crypto';
import { KRITISI_VERSION, SECURITY_PROMPT, createProvider, generatePDF, parseSecurityReport, writeMarkdownReport } from 'kritisi';
import type { MarkdownReportMetadata, ProviderName, ReportFormat, SecurityReport } from 'kritisi';
import { annotateReport, buildCoverage, type AnnotatedReport } from './evidence';
import { saveAudit, type StoredReportMetadata } from './store';
import type { AuditCoverage, SourceFile, UnresolvedImport } from './types';

export interface ReportTarget {
  path: string;
  format: ReportFormat;
}

export interface AuditRequest {
  kind: 'file' | 'contract' | 'project';
  target: Record<string, unknown>;
  source: string;
  sourceFiles: SourceFile[];
  provider: ProviderName;
  reportTarget: ReportTarget | null;
  markdown: { target: string; details?: Array<[string, string]> };
  pdfSource: string;
  unresolvedImports?: UnresolvedImport[];
  extraLimitations?: string[];
}

export interface AuditResult {
  provider: string;
  model: string;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  report: SecurityReport;
  findings: AnnotatedReport;
  coverage: AuditCoverage;
  evidence: { matched: number; unmatched: number };
  auditId: string | null;
  storageWarning: string | null;
  reportFile: { format: ReportFormat; path: string } | null;
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export async function writeReportFile(
  target: ReportTarget,
  report: SecurityReport,
  pdfSource: string,
  metadata: MarkdownReportMetadata
): Promise<void> {
  if (target.format === 'markdown') {
    writeMarkdownReport(target.path, report, metadata);
    return;
  }
  await generatePDF(report, target.path, {
    provider: metadata.provider,
    model: metadata.model,
    version: metadata.version,
    source: pdfSource
  });
}

export async function runAudit(request: AuditRequest): Promise<AuditResult> {
  const response = await createProvider(request.provider).run(SECURITY_PROMPT, request.source);
  const report = parseSecurityReport(response.content);
  const annotated = annotateReport(report, request.sourceFiles);
  const coverage = buildCoverage(request.source, request.sourceFiles, request.unresolvedImports, request.extraLimitations);
  const sourceHash = sha256(request.source);
  const analysisHash = sha256(
    JSON.stringify({
      sourceHash,
      provider: request.provider,
      model: response.model,
      prompt: SECURITY_PROMPT,
      version: KRITISI_VERSION,
      report
    })
  );
  const reportMetadata: MarkdownReportMetadata = {
    target: request.markdown.target,
    provider: request.provider,
    model: response.model,
    version: KRITISI_VERSION,
    usage: response.usage,
    details: request.markdown.details,
    generatedAt: new Date()
  };
  const storedMetadata: StoredReportMetadata = {
    ...reportMetadata,
    generatedAt: reportMetadata.generatedAt?.toISOString()
  };

  let auditId: string | null = null;
  let storageWarning: string | null = null;
  try {
    auditId = saveAudit({
      kind: request.kind,
      target: request.target,
      provider: request.provider,
      model: response.model,
      usage: response.usage,
      sourceHash,
      analysisHash,
      report,
      findings: annotated.findings,
      coverage,
      reportMetadata: storedMetadata
    });
  } catch (error) {
    storageWarning = error instanceof Error ? error.message : 'Unable to store the audit record.';
  }

  if (request.reportTarget) await writeReportFile(request.reportTarget, report, request.pdfSource, reportMetadata);

  return {
    provider: request.provider,
    model: response.model,
    usage: response.usage,
    report,
    findings: annotated.findings,
    coverage,
    evidence: { matched: annotated.matched, unmatched: annotated.unmatched },
    auditId,
    storageWarning,
    reportFile: request.reportTarget ? { format: request.reportTarget.format, path: request.reportTarget.path } : null
  };
}
