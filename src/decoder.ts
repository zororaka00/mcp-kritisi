import type { Abi } from 'viem' with { 'resolution-mode': 'import' };

const MAX_INPUT_LENGTH = 200_000;
const MAX_UINT256 = (1n << 256n) - 1n;
const APPROVAL_SIGNATURES = [
  'function approve(address spender, uint256 amount) returns (bool)',
  'function increaseAllowance(address spender, uint256 addedValue) returns (bool)',
  'function decreaseAllowance(address spender, uint256 subtractedValue) returns (bool)',
  'function setApprovalForAll(address operator, bool approved)',
  'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)'
];

export interface DecodedApproval {
  kind: 'calldata' | 'typedData';
  recognized: boolean;
  functionName: string | null;
  primaryType: string | null;
  selector: string | null;
  fields: Record<string, unknown>;
  riskSignals: string[];
  plainSummary: string;
  signatureVerified: false;
  disclaimer: string;
}

const DISCLAIMER = 'Decoded payload only. No transaction simulation, signature verification, or on-chain state check was performed.';

type ViemModule = typeof import('viem', { with: { 'resolution-mode': 'import' } });
type ChecksumAddress = (value: string) => string;

let viemModule: Promise<ViemModule> | null = null;
let cachedApprovalAbi: Abi | null = null;

function loadViem(): Promise<ViemModule> {
  if (!viemModule) viemModule = import('viem');
  return viemModule;
}

async function approvalAbi(): Promise<Abi> {
  if (!cachedApprovalAbi) {
    const { parseAbi } = await loadViem();
    cachedApprovalAbi = parseAbi(APPROVAL_SIGNATURES);
  }
  return cachedApprovalAbi;
}

function asAddress(value: unknown, getAddress: ChecksumAddress): string {
  if (typeof value !== 'string') return String(value);
  try {
    return getAddress(value);
  } catch {
    return value;
  }
}

function asString(value: unknown): string {
  return typeof value === 'bigint' ? value.toString() : String(value);
}

function isUnlimited(value: unknown): boolean {
  return typeof value === 'bigint' ? value === MAX_UINT256 : asString(value) === MAX_UINT256.toString();
}

function parseAbiInput(abiText: string | undefined): Abi | null {
  if (!abiText) return null;
  if (abiText.length > MAX_INPUT_LENGTH) throw new Error('abi exceeds the maximum supported length.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(abiText);
  } catch {
    throw new Error('abi must be a JSON array of ABI entries.');
  }
  if (!Array.isArray(parsed)) throw new Error('abi must be a JSON array of ABI entries.');
  return parsed as Abi;
}

function namedArguments(abi: Abi, functionName: string, args: readonly unknown[], getAddress: ChecksumAddress): Record<string, unknown> {
  const entry = (abi as Array<{ type?: string; name?: string; inputs?: Array<{ name?: string; type?: string }> }>).find(
    (item) => item.type === 'function' && item.name === functionName
  );
  const fields: Record<string, unknown> = {};
  args.forEach((value, index) => {
    const input = entry?.inputs?.[index];
    const key = input?.name || `arg${index}`;
    fields[key] = typeof value === 'bigint' ? value.toString() : typeof value === 'string' ? asAddress(value, getAddress) : value;
  });
  return fields;
}

export async function decodeCalldata(data: string, abiText?: string): Promise<DecodedApproval> {
  const trimmed = data.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_INPUT_LENGTH)
    throw new Error('data must be a non-empty hex string within the supported length.');
  if (!/^0x[0-9a-fA-F]*$/.test(trimmed)) throw new Error('data must be 0x-prefixed hex calldata.');
  if (trimmed.length < 10) throw new Error('data must contain at least a 4-byte function selector.');

  const { decodeFunctionData, getAddress } = await loadViem();
  const providedAbi = parseAbiInput(abiText);
  const base = await approvalAbi();
  const attempts: Abi[] = providedAbi ? [providedAbi, base] : [base];
  for (const abi of attempts) {
    try {
      const decoded = decodeFunctionData({ abi, data: trimmed as `0x${string}` });
      if (!decoded.functionName) continue;
      const fields = namedArguments(abi, decoded.functionName, decoded.args ?? [], getAddress);
      const riskSignals: string[] = [];
      let plainSummary = `Calls ${decoded.functionName}.`;

      if (
        decoded.functionName === 'approve' ||
        decoded.functionName === 'increaseAllowance' ||
        decoded.functionName === 'decreaseAllowance'
      ) {
        const amount = fields.amount ?? fields.addedValue ?? fields.subtractedValue;
        const spender = asAddress(fields.spender, getAddress);
        if (isUnlimited(amount)) riskSignals.push('UNLIMITED_AMOUNT');
        if (asString(amount) === '0') riskSignals.push('ZERO_ALLOWANCE');
        plainSummary = `Grants ${spender} an allowance of ${asString(amount)} units from the token contract.`;
      } else if (decoded.functionName === 'setApprovalForAll') {
        const approved = fields.approved === true || fields.approved === 'true';
        if (approved) riskSignals.push('OPERATOR_FULL_ACCESS');
        else riskSignals.push('REVOKES_OPERATOR_ACCESS');
        plainSummary = approved
          ? `Grants ${asAddress(fields.operator, getAddress)} full access to every token held by the caller in this collection.`
          : `Revokes ${asAddress(fields.operator, getAddress)} access to the caller's tokens in this collection.`;
      } else if (decoded.functionName === 'permit') {
        const deadline = Number(asString(fields.deadline));
        if (isUnlimited(fields.value)) riskSignals.push('UNLIMITED_AMOUNT');
        if (Number.isFinite(deadline) && deadline * 1000 < Date.now()) riskSignals.push('EXPIRED');
        plainSummary = `Authorizes ${asAddress(fields.spender, getAddress)} to spend ${asString(fields.value)} units on behalf of ${asAddress(fields.owner, getAddress)}.`;
      }

      return {
        kind: 'calldata',
        recognized: true,
        functionName: decoded.functionName,
        primaryType: null,
        selector: trimmed.slice(0, 10),
        fields,
        riskSignals,
        plainSummary,
        signatureVerified: false,
        disclaimer: DISCLAIMER
      };
    } catch {
      // Try the next ABI.
    }
  }

  return {
    kind: 'calldata',
    recognized: false,
    functionName: null,
    primaryType: null,
    selector: trimmed.slice(0, 10),
    fields: {},
    riskSignals: ['UNKNOWN_SELECTOR'],
    plainSummary: 'The function selector is not recognized as an approval or permit call.',
    signatureVerified: false,
    disclaimer: DISCLAIMER
  };
}

function typedField(value: unknown, getAddress: ChecksumAddress): unknown {
  if (typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value)) return asAddress(value, getAddress);
  return value;
}

export async function decodeTypedData(input: string): Promise<DecodedApproval> {
  if (input.length === 0 || input.length > MAX_INPUT_LENGTH)
    throw new Error('data must be a non-empty JSON string within the supported length.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    throw new Error('data must be valid JSON typed data.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('data must be a JSON object.');
  const typed = parsed as { primaryType?: unknown; message?: unknown; domain?: unknown };
  if (typeof typed.primaryType !== 'string' || !typed.message || typeof typed.message !== 'object' || Array.isArray(typed.message)) {
    throw new Error('typed data must include a primaryType string and a message object.');
  }
  const { getAddress } = await loadViem();
  const message = typed.message as Record<string, unknown>;
  const domain = (typed.domain && typeof typed.domain === 'object' ? typed.domain : {}) as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(message)) fields[key] = typedField(value, getAddress);
  const riskSignals: string[] = [];
  let recognized = false;
  let plainSummary = `Typed data with primaryType ${typed.primaryType} is not recognized as a known approval or permit.`;

  if (typed.primaryType === 'Permit') {
    recognized = true;
    if (isUnlimited(fields.value)) riskSignals.push('UNLIMITED_AMOUNT');
    const deadline = Number(asString(fields.deadline));
    if (Number.isFinite(deadline) && deadline * 1000 < Date.now()) riskSignals.push('EXPIRED');
    plainSummary = `Permits ${asAddress(fields.spender, getAddress)} to spend ${asString(fields.value)} units of ${asAddress(domain.verifyingContract, getAddress)} on behalf of ${asAddress(fields.owner, getAddress)}.`;
  } else if (typed.primaryType === 'PermitSingle') {
    recognized = true;
    const details = (fields.details && typeof fields.details === 'object' ? fields.details : {}) as Record<string, unknown>;
    fields.details = details;
    if (isUnlimited(details.amount)) riskSignals.push('UNLIMITED_AMOUNT');
    plainSummary = `Permits ${asAddress(fields.spender, getAddress)} to transfer ${asString(details.amount)} units of ${asAddress(details.token, getAddress)} through Permit2.`;
  } else if (typed.primaryType === 'PermitBatch') {
    recognized = true;
    const details = Array.isArray(fields.details) ? (fields.details as Array<Record<string, unknown>>) : [];
    fields.details = details;
    if (details.some((item) => isUnlimited(item.amount))) riskSignals.push('UNLIMITED_AMOUNT');
    plainSummary = `Permits ${asAddress(fields.spender, getAddress)} to transfer ${details.length} token approvals through Permit2.`;
  } else if (typed.primaryType === 'PermitTransferFrom') {
    recognized = true;
    if (isUnlimited(fields.value)) riskSignals.push('UNLIMITED_AMOUNT');
    plainSummary = `Authorizes ${asAddress(fields.to, getAddress)} to receive ${asString(fields.value)} units of ${asAddress(domain.verifyingContract, getAddress)} from the signer.`;
  }

  if (!recognized) riskSignals.push('UNRECOGNIZED_TYPED_DATA');

  return {
    kind: 'typedData',
    recognized,
    functionName: null,
    primaryType: typed.primaryType,
    selector: null,
    fields: { domain, ...fields },
    riskSignals,
    plainSummary,
    signatureVerified: false,
    disclaimer: DISCLAIMER
  };
}

export async function decodeApproval(kind: 'calldata' | 'typedData', data: string, abi?: string): Promise<DecodedApproval> {
  return kind === 'calldata' ? decodeCalldata(data, abi) : decodeTypedData(data);
}
