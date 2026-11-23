const DEFAULT_BASE_URL = 'https://api.etherscan.io/v2/api';
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_SOURCE_CHARS = 400_000;

export interface ContractSourceFile {
  path: string;
  content: string;
}

export interface ContractSource {
  chainId: number;
  address: string;
  contractName: string;
  compilerVersion: string;
  optimization: string;
  evmVersion: string;
  proxy: boolean;
  implementation: string | null;
  files: ContractSourceFile[];
  mergedSource: string;
  warnings: string[];
}

interface EtherscanRawResult {
  SourceCode?: string;
  ABI?: string;
  ContractName?: string;
  CompilerVersion?: string;
  OptimizationUsed?: string;
  EVMVersion?: string;
  Proxy?: string;
  Implementation?: string;
}

function intEnv(name: string, fallback: number, minimum: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) throw new Error(`Invalid ${name}: expected an integer >= ${minimum}.`);
  return value;
}

function requireApiKey(): string {
  const key = process.env.ETHERSCAN_API_KEY?.trim();
  if (!key) throw new Error('No Etherscan API key found. Set ETHERSCAN_API_KEY in the MCP client environment.');
  return key;
}

function baseUrl(): string {
  return (process.env.ETHERSCAN_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function redactSecrets(message: string, secret: string): string {
  return message.split(secret).join('[redacted]').slice(0, 300);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function etherscanRequest(chainId: number, address: string): Promise<EtherscanRawResult> {
  const apiKey = requireApiKey();
  const timeoutMs = intEnv('ETHERSCAN_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 1);
  const url = new URL(baseUrl());
  url.searchParams.set('chainid', String(chainId));
  url.searchParams.set('module', 'contract');
  url.searchParams.set('action', 'getsourcecode');
  url.searchParams.set('address', address);
  url.searchParams.set('apikey', apiKey);

  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json' }
      });
      const text = await response.text();
      if (response.status === 429 || response.status >= 500) {
        if (attempt === 0) {
          await delay(1000);
          continue;
        }
        throw new Error(`Etherscan HTTP ${response.status}`);
      }
      if (!response.ok) throw new Error(`Etherscan HTTP ${response.status}`);
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error('Etherscan returned a non-JSON response.');
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Etherscan returned an invalid response.');
      const record = payload as Record<string, unknown>;
      if (record.status !== '1') {
        const message =
          typeof record.result === 'string' ? record.result : typeof record.message === 'string' ? record.message : 'Unknown error';
        throw new Error(`Etherscan API error: ${redactSecrets(message, apiKey)}`);
      }
      if (!Array.isArray(record.result) || record.result.length === 0 || typeof record.result[0] !== 'object') {
        throw new Error('Etherscan returned no contract source result.');
      }
      return record.result[0] as EtherscanRawResult;
    } catch (error) {
      lastError = error;
      if (attempt === 0 && (error as { name?: string }).name === 'TimeoutError') {
        await delay(500);
        continue;
      }
    }
  }
  if (lastError instanceof Error) throw new Error(redactSecrets(lastError.message, apiKey));
  throw new Error('Etherscan request failed.');
}

function decodeSource(sourceCode: string | undefined, contractName: string): ContractSourceFile[] {
  const raw = (sourceCode || '').trim();
  if (!raw) return [];
  const candidates = [raw];
  if (raw.startsWith('{{') && raw.endsWith('}}')) candidates.push(raw.slice(1, -1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as { sources?: Record<string, unknown> };
      if (!parsed || typeof parsed !== 'object' || !parsed.sources || typeof parsed.sources !== 'object') continue;
      const files: ContractSourceFile[] = [];
      for (const [filePath, value] of Object.entries(parsed.sources)) {
        const content =
          typeof value === 'string'
            ? value
            : value && typeof value === 'object' && typeof (value as { content?: unknown }).content === 'string'
              ? (value as { content: string }).content
              : '';
        if (content.trim()) files.push({ path: filePath, content });
      }
      if (files.length > 0) return files;
    } catch {
      // Not JSON; treat it as a plain single-file source.
    }
  }
  return [{ path: `${contractName || 'Contract'}.sol`, content: raw }];
}

function mergeFiles(files: ContractSourceFile[]): string {
  return files.map((file) => `// File: ${file.path}\n${file.content}`).join('\n\n');
}

export async function fetchContractSource(chainIdInput: number, addressInput: string): Promise<ContractSource> {
  if (!Number.isInteger(chainIdInput) || chainIdInput <= 0) throw new Error('chainId must be a positive integer.');
  const address = addressInput.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error('Contract address must be a 0x-prefixed 20-byte hex address.');
  const chainId = chainIdInput;

  const primary = await etherscanRequest(chainId, address);
  const primarySource = (primary.SourceCode || '').trim();
  if (!primarySource || primary.ABI === 'Contract source code not verified') {
    throw new Error(`Contract ${address} on chain ${chainId} is not verified on Etherscan; source-based analysis is not possible.`);
  }

  const warnings: string[] = [];
  let contractName = primary.ContractName || address;
  let compilerVersion = primary.CompilerVersion || '';
  let optimization = primary.OptimizationUsed || '';
  let evmVersion = primary.EVMVersion || '';
  let files = decodeSource(primary.SourceCode, contractName);
  let implementation: string | null = null;
  const proxy = primary.Proxy === '1' || primary.Proxy === '2';

  if (proxy) {
    implementation = primary.Implementation?.trim() || null;
    if (!implementation) {
      warnings.push('Proxy detected but the implementation address was not reported; only the proxy source is analyzed.');
    } else {
      const implementationSource = await etherscanRequest(chainId, implementation);
      const implementationCode = (implementationSource.SourceCode || '').trim();
      if (!implementationCode || implementationSource.ABI === 'Contract source code not verified') {
        throw new Error(`Proxy implementation ${implementation} on chain ${chainId} is not verified on Etherscan.`);
      }
      contractName = implementationSource.ContractName || contractName;
      compilerVersion = implementationSource.CompilerVersion || compilerVersion;
      optimization = implementationSource.OptimizationUsed || optimization;
      evmVersion = implementationSource.EVMVersion || evmVersion;
      files = decodeSource(implementationSource.SourceCode, contractName);
      warnings.push(`Proxy contract detected; analyzed implementation ${implementation}.`);
    }
  }

  if (files.length === 0) throw new Error('Etherscan reported a verified contract but returned no source files.');
  const mergedSource = mergeFiles(files);
  const maxChars = intEnv('KRITISI_MAX_SOURCE_CHARS', DEFAULT_MAX_SOURCE_CHARS, 1000);
  if (mergedSource.length > maxChars) {
    throw new Error(
      `Contract source is too large to audit in one request (${mergedSource.length} characters, limit ${maxChars}). Analyze a smaller contract or raise KRITISI_MAX_SOURCE_CHARS.`
    );
  }

  return {
    chainId,
    address,
    contractName,
    compilerVersion,
    optimization,
    evmVersion,
    proxy,
    implementation,
    files,
    mergedSource,
    warnings
  };
}
