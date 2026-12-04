export interface SourceFile {
  path: string;
  content: string;
  origin?: 'proxy' | 'implementation';
  address?: string;
}

export interface UnresolvedImport {
  file: string;
  importPath: string;
  reason: 'missing-relative' | 'external-package';
}

export interface AuditCoverage {
  method: 'ai-source-review';
  sourceFiles: number;
  sourceCharacters: number;
  unresolvedImports: UnresolvedImport[];
  limitations: string[];
}
