import type { SourceFile } from './types';

export interface ProviderContract {
  provider: string;
  contractName: string;
  files: SourceFile[];
  abi: string;
  compilerVersion: string;
  optimization: string;
  evmVersion: string;
  proxy: boolean;
  implementation: string | null;
}

export interface SourceProvider {
  name: string;
  available(): { ok: boolean; reason?: string };
  fetch(chainId: number, address: string): Promise<ProviderContract | null>;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_BLOCKSCOUT_BASE_URL = 'https://api.blockscout.com/v2/api';
const DEFAULT_SOURCIFY_BASE_URL = 'https://sourcify.dev/server';
const DEFAULT_PROVIDERS = 'etherscan,blockscout,sourcify';

function intEnv(names: string[], fallback: number, minimum: number): number {
  for (const name of names) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < minimum) throw new Error(`Invalid ${name}: expected an integer >= ${minimum}.`);
    return value;
  }
  return fallback;
}

function redact(message: string, secret?: string): string {
  const safe = secret ? message.split(secret).join('[redacted]') : message;
  return safe.slice(0, 300);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function requestJson(url: URL, provider: string, secret?: string): Promise<{ status: number; payload: unknown }> {
  const timeoutMs = intEnv(['MCP_KRITISI_SOURCE_TIMEOUT_MS', 'ETHERSCAN_TIMEOUT_MS'], DEFAULT_TIMEOUT_MS, 1);
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json' }
      });
      const text = await response.text();
      if ((response.status === 429 || response.status >= 500) && attempt === 0) {
        await delay(1000);
        continue;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error(`${provider} returned a non-JSON response (HTTP ${response.status}).`);
      }
      return { status: response.status, payload };
    } catch (error) {
      lastError = error;
      if (attempt === 0 && (error as { name?: string }).name === 'TimeoutError') {
        await delay(500);
        continue;
      }
    }
  }
  throw new Error(redact(lastError instanceof Error ? lastError.message : `${provider} request failed.`, secret));
}

function decodeExplorerSource(sourceCode: string | undefined, contractName: string): SourceFile[] {
  const raw = (sourceCode || '').trim();
  if (!raw) return [];
  const candidates = [raw];
  if (raw.startsWith('{{') && raw.endsWith('}}')) candidates.push(raw.slice(1, -1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as { sources?: Record<string, unknown> };
      if (!parsed || typeof parsed !== 'object' || !parsed.sources || typeof parsed.sources !== 'object') continue;
      const files: SourceFile[] = [];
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

interface ExplorerRawResult {
  SourceCode?: string;
  ABI?: string;
  ContractName?: string;
  CompilerVersion?: string;
  OptimizationUsed?: string;
  EVMVersion?: string;
  Proxy?: string;
  Implementation?: string;
}

function explorerResult(payload: unknown, provider: string, secret?: string): ExplorerRawResult | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error(`${provider} returned an invalid response.`);
  const record = payload as Record<string, unknown>;
  if (record.status !== '1') {
    const message =
      typeof record.result === 'string' ? record.result : typeof record.message === 'string' ? record.message : 'Unknown error';
    throw new Error(`${provider} API error: ${redact(message, secret)}`);
  }
  if (!Array.isArray(record.result) || record.result.length === 0 || typeof record.result[0] !== 'object') {
    throw new Error(`${provider} returned no contract source result.`);
  }
  const raw = record.result[0] as ExplorerRawResult;
  if (!(raw.SourceCode || '').trim() || raw.ABI === 'Contract source code not verified') return null;
  return raw;
}

function explorerContract(raw: ExplorerRawResult, provider: string): ProviderContract {
  const contractName = raw.ContractName || 'Contract';
  return {
    provider,
    contractName,
    files: decodeExplorerSource(raw.SourceCode, contractName),
    abi: raw.ABI || '[]',
    compilerVersion: raw.CompilerVersion || '',
    optimization: raw.OptimizationUsed || '',
    evmVersion: raw.EVMVersion || '',
    proxy: raw.Proxy === '1' || raw.Proxy === '2',
    implementation: raw.Implementation?.trim() || null
  };
}

const etherscan: SourceProvider = {
  name: 'etherscan',
  available() {
    return process.env.ETHERSCAN_API_KEY?.trim() ? { ok: true } : { ok: false, reason: 'ETHERSCAN_API_KEY is not set.' };
  },
  async fetch(chainId, address) {
    const apiKey = process.env.ETHERSCAN_API_KEY?.trim();
    if (!apiKey) throw new Error('No Etherscan API key found. Set ETHERSCAN_API_KEY in the MCP client environment.');
    const url = new URL((process.env.ETHERSCAN_BASE_URL?.trim() || 'https://api.etherscan.io/v2/api').replace(/\/+$/, ''));
    url.searchParams.set('chainid', String(chainId));
    url.searchParams.set('module', 'contract');
    url.searchParams.set('action', 'getsourcecode');
    url.searchParams.set('address', address);
    url.searchParams.set('apikey', apiKey);
    const { payload } = await requestJson(url, 'Etherscan', apiKey);
    const raw = explorerResult(payload, 'Etherscan', apiKey);
    return raw ? explorerContract(raw, 'etherscan') : null;
  }
};

const blockscout: SourceProvider = {
  name: 'blockscout',
  available() {
    const base = process.env.BLOCKSCOUT_BASE_URL?.trim() || DEFAULT_BLOCKSCOUT_BASE_URL;
    if (!process.env.BLOCKSCOUT_API_KEY?.trim() && base === DEFAULT_BLOCKSCOUT_BASE_URL) {
      return { ok: false, reason: 'BLOCKSCOUT_API_KEY is required for the public Blockscout API.' };
    }
    return { ok: true };
  },
  async fetch(chainId, address) {
    const apiKey = process.env.BLOCKSCOUT_API_KEY?.trim();
    const url = new URL((process.env.BLOCKSCOUT_BASE_URL?.trim() || DEFAULT_BLOCKSCOUT_BASE_URL).replace(/\/+$/, ''));
    url.searchParams.set('chain_id', String(chainId));
    url.searchParams.set('module', 'contract');
    url.searchParams.set('action', 'getsourcecode');
    url.searchParams.set('address', address);
    if (apiKey) url.searchParams.set('apikey', apiKey);
    const { status, payload } = await requestJson(url, 'Blockscout', apiKey);
    if (status === 402) throw new Error('Blockscout API key or payment is required.');
    const raw = explorerResult(payload, 'Blockscout', apiKey);
    return raw ? explorerContract(raw, 'blockscout') : null;
  }
};

const sourcify: SourceProvider = {
  name: 'sourcify',
  available() {
    return { ok: true };
  },
  async fetch(chainId, address) {
    const base = (process.env.SOURCIFY_BASE_URL?.trim() || DEFAULT_SOURCIFY_BASE_URL).replace(/\/+$/, '');
    const url = new URL(`${base}/v2/contract/${chainId}/${address}`);
    url.searchParams.set('fields', 'all');
    const { status, payload } = await requestJson(url, 'Sourcify');
    if (status === 404) return null;
    if (status < 200 || status >= 300) {
      const message =
        payload && typeof payload === 'object' && typeof (payload as { message?: unknown }).message === 'string'
          ? (payload as { message: string }).message
          : `HTTP ${status}`;
      throw new Error(`Sourcify API error: ${message}`);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Sourcify returned an invalid response.');
    const record = payload as Record<string, unknown>;
    if (!record.match) return null;
    const sources = record.sources;
    if (!sources || typeof sources !== 'object' || Array.isArray(sources)) throw new Error('Sourcify returned no source files.');
    const files: SourceFile[] = [];
    for (const [filePath, value] of Object.entries(sources as Record<string, unknown>)) {
      const content = value && typeof value === 'object' ? (value as { content?: unknown }).content : undefined;
      if (typeof content === 'string' && content.trim()) files.push({ path: filePath, content });
    }
    if (files.length === 0) throw new Error('Sourcify returned no source files.');
    const compilation = (record.compilation || {}) as {
      name?: string;
      compilerVersion?: string;
      compilerSettings?: { optimizer?: unknown; evmVersion?: string };
    };
    const proxyResolution = (record.proxyResolution || {}) as {
      isProxy?: boolean;
      implementations?: Array<{ address?: string }>;
    };
    return {
      provider: 'sourcify',
      contractName: compilation.name || 'Contract',
      files,
      abi: JSON.stringify(record.abi ?? []),
      compilerVersion: compilation.compilerVersion || '',
      optimization: compilation.compilerSettings?.optimizer ? JSON.stringify(compilation.compilerSettings.optimizer) : '',
      evmVersion: compilation.compilerSettings?.evmVersion || '',
      proxy: proxyResolution.isProxy === true,
      implementation: proxyResolution.implementations?.[0]?.address?.trim() || null
    };
  }
};

const PROVIDERS: Record<string, SourceProvider> = { etherscan, blockscout, sourcify };

export function configuredProviders(): SourceProvider[] {
  const configured = (process.env.MCP_KRITISI_SOURCE_PROVIDERS?.trim() || DEFAULT_PROVIDERS)
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  if (configured.length === 0) throw new Error('MCP_KRITISI_SOURCE_PROVIDERS must list at least one provider.');
  return configured.map((name) => {
    const provider = PROVIDERS[name];
    if (!provider) throw new Error(`Unknown source provider '${name}'. Choose etherscan, blockscout, or sourcify.`);
    return provider;
  });
}

export function providerStatus(): Array<{ name: string; available: boolean; reason: string | null }> {
  return configuredProviders().map((provider) => {
    const status = provider.available();
    return { name: provider.name, available: status.ok, reason: status.reason ?? null };
  });
}
