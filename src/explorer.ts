import { configuredProviders } from './source-providers';
import type { SourceFile } from './types';

export interface ContractComponent {
  role: 'primary' | 'proxy' | 'implementation';
  address: string;
  contractName: string;
  files: number;
}

export interface ContractSource {
  chainId: number;
  address: string;
  contractName: string;
  proxyContractName: string | null;
  compilerVersion: string;
  optimization: string;
  evmVersion: string;
  proxy: boolean;
  implementation: string | null;
  files: SourceFile[];
  mergedSource: string;
  warnings: string[];
  provider: string;
  attempts: string[];
  components: ContractComponent[];
}

export interface ExplorerTarget {
  chainId: number;
  address: string;
  providerHint: string;
  host: string;
}

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const EXPLORER_HOSTS: Record<string, { chainId: number; provider: string }> = {
  'etherscan.io': { chainId: 1, provider: 'etherscan' },
  'sepolia.etherscan.io': { chainId: 11155111, provider: 'etherscan' },
  'arbiscan.io': { chainId: 42161, provider: 'etherscan' },
  'arbiscan-sepolia.io': { chainId: 421614, provider: 'etherscan' },
  'optimistic.etherscan.io': { chainId: 10, provider: 'etherscan' },
  'polygonscan.com': { chainId: 137, provider: 'etherscan' },
  'amoy.polygonscan.com': { chainId: 80002, provider: 'etherscan' },
  'basescan.org': { chainId: 8453, provider: 'etherscan' },
  'bscscan.com': { chainId: 56, provider: 'etherscan' },
  'ftmscan.com': { chainId: 250, provider: 'etherscan' },
  'snowtrace.io': { chainId: 43114, provider: 'etherscan' },
  'moonscan.io': { chainId: 1284, provider: 'etherscan' },
  'gnosisscan.io': { chainId: 100, provider: 'etherscan' },
  'lineascan.build': { chainId: 59144, provider: 'etherscan' },
  'scrollscan.com': { chainId: 534352, provider: 'etherscan' },
  'sonicscan.org': { chainId: 146, provider: 'etherscan' },
  'eth.blockscout.com': { chainId: 1, provider: 'blockscout' },
  'optimism.blockscout.com': { chainId: 10, provider: 'blockscout' },
  'base.blockscout.com': { chainId: 8453, provider: 'blockscout' },
  'arbitrum.blockscout.com': { chainId: 42161, provider: 'blockscout' },
  'gnosis.blockscout.com': { chainId: 100, provider: 'blockscout' },
  'polygon.blockscout.com': { chainId: 137, provider: 'blockscout' }
};

function maxSourceChars(): number {
  const raw = process.env.KRITISI_MAX_SOURCE_CHARS?.trim();
  if (!raw) return 400_000;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1000) throw new Error('Invalid KRITISI_MAX_SOURCE_CHARS: expected an integer >= 1000.');
  return value;
}

function mergeFiles(files: SourceFile[]): string {
  return files
    .map((file) => {
      const origin = file.origin && file.address ? ` (${file.origin} ${file.address})` : '';
      return `// File: ${file.path}${origin}\n${file.content}`;
    })
    .join('\n\n');
}

export function parseExplorerLink(input: string): ExplorerTarget {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('explorerUrl must be a valid HTTPS URL.');
  }
  if (url.protocol !== 'https:') throw new Error('explorerUrl must use HTTPS.');
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const segments = url.pathname.split('/').filter(Boolean);

  if (host === 'repo.sourcify.dev') {
    const [chainSegment, address] = segments;
    const chainId = Number(chainSegment);
    if (!Number.isInteger(chainId) || chainId <= 0 || !address || !ADDRESS_PATTERN.test(address)) {
      throw new Error('Sourcify links must use /<chainId>/<address>.');
    }
    return { chainId, address, providerHint: 'sourcify', host };
  }

  const known = EXPLORER_HOSTS[host];
  if (!known) throw new Error(`Unsupported explorer host '${host}'. Provide chainId and address instead.`);
  const addressIndex = segments.indexOf('address');
  const address = addressIndex === -1 ? '' : segments[addressIndex + 1] || '';
  if (!ADDRESS_PATTERN.test(address)) throw new Error(`Explorer link must contain /address/<0x-address>: ${input}`);
  return { chainId: known.chainId, address, providerHint: known.provider, host };
}

export async function fetchContractSource(chainIdInput: number, addressInput: string, providerHint?: string): Promise<ContractSource> {
  if (!Number.isInteger(chainIdInput) || chainIdInput <= 0) throw new Error('chainId must be a positive integer.');
  const address = addressInput.trim();
  if (!ADDRESS_PATTERN.test(address)) throw new Error('Contract address must be a 0x-prefixed 20-byte hex address.');
  const chainId = chainIdInput;

  const providers = configuredProviders();
  if (providerHint) {
    const index = providers.findIndex((provider) => provider.name === providerHint);
    if (index > 0) providers.unshift(providers.splice(index, 1)[0]);
  }

  const attempts: string[] = [];
  for (const provider of providers) {
    const availability = provider.available();
    if (!availability.ok) {
      attempts.push(`${provider.name}: skipped (${availability.reason})`);
      continue;
    }
    try {
      const primary = await provider.fetch(chainId, address);
      if (!primary) {
        attempts.push(`${provider.name}: unverified`);
        continue;
      }

      const warnings: string[] = [];
      const components: ContractComponent[] = [];
      let contractName = primary.contractName;
      let proxyContractName: string | null = null;
      let compilerVersion = primary.compilerVersion;
      let optimization = primary.optimization;
      let evmVersion = primary.evmVersion;
      let implementation: string | null = null;
      let files: SourceFile[];

      if (primary.proxy) {
        proxyContractName = primary.contractName;
        implementation = primary.implementation;
        const proxyFiles = primary.files.map((file) => ({ ...file, origin: 'proxy' as const, address }));
        files = proxyFiles;
        components.push({ role: 'proxy', address, contractName: primary.contractName, files: proxyFiles.length });

        if (!implementation) {
          warnings.push('Proxy detected but the implementation address was not reported; only the proxy source is analyzed.');
        } else {
          const implementationSource = await provider.fetch(chainId, implementation);
          if (!implementationSource) {
            attempts.push(`${provider.name}: implementation ${implementation} unverified`);
            warnings.push(`Proxy implementation ${implementation} is not verified; only the proxy source is analyzed.`);
          } else {
            const implementationFiles = implementationSource.files.map((file) => ({
              ...file,
              origin: 'implementation' as const,
              address: implementation as string
            }));
            files = [...proxyFiles, ...implementationFiles];
            components.push({
              role: 'implementation',
              address: implementation,
              contractName: implementationSource.contractName,
              files: implementationFiles.length
            });
            contractName = implementationSource.contractName;
            compilerVersion = implementationSource.compilerVersion || compilerVersion;
            optimization = implementationSource.optimization || optimization;
            evmVersion = implementationSource.evmVersion || evmVersion;
            warnings.push(`Proxy ${address} and implementation ${implementation} are both included in the audit source.`);
          }
        }
      } else {
        files = primary.files;
        components.push({ role: 'primary', address, contractName: primary.contractName, files: primary.files.length });
      }

      if (files.length === 0) throw new Error(`${provider.name} reported a verified contract but returned no source files.`);
      const mergedSource = mergeFiles(files);
      const limit = maxSourceChars();
      if (mergedSource.length > limit) {
        throw new Error(
          `Contract source is too large to audit in one request (${mergedSource.length} characters, limit ${limit}). Analyze a smaller contract or raise KRITISI_MAX_SOURCE_CHARS.`
        );
      }

      return {
        chainId,
        address,
        contractName,
        proxyContractName,
        compilerVersion,
        optimization,
        evmVersion,
        proxy: primary.proxy,
        implementation,
        files,
        mergedSource,
        warnings,
        provider: provider.name,
        attempts,
        components
      };
    } catch (error) {
      attempts.push(`${provider.name}: ${error instanceof Error ? error.message : 'request failed'}`);
    }
  }

  throw new Error(`Contract ${address} on chain ${chainId} is not available as verified source. Tried: ${attempts.join('; ')}`);
}
