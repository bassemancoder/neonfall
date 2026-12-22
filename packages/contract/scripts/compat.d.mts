export interface CompatibilityDiagnostic {
  severity: 'breaking' | 'warning';
  direction: 'inbound' | 'outbound';
  path: string;
  message: string;
}

export interface ContractDocument {
  schema: { $defs: Record<string, unknown> };
  operations?: Array<{
    operationId?: string;
    method: string;
    path: string;
    parameters?: Array<{ name: string; in: string; required: boolean; schema: unknown }>;
    request?: string | null;
    responses?: Record<string, string | null>;
  }>;
  clientMessages?: string[];
  serverMessages?: string[];
  protocolVersion?: number;
  minProtocolVersion?: number;
  apiVersion?: string;
}

export interface CompatibilityAllowEntry {
  path: string;
  direction: 'inbound' | 'outbound';
  reason: string;
}

export function readCurrentContract(baseDir?: string): ContractDocument;
export function findLatestBaseline(baseDir?: string): (ContractDocument & { dir: string }) | null;
export function contractsEqual(left: ContractDocument, right: ContractDocument): boolean;
export function selectCompatibilityBaseline(
  current: ContractDocument,
  newest: ContractDocument,
  minimum?: ContractDocument | null,
): ContractDocument;
export function findCompatibilityBaseline(baseDir?: string): (ContractDocument & { dir: string }) | null;
export function compareContracts(
  baseline: ContractDocument,
  current: ContractDocument,
  allowlist?: CompatibilityAllowEntry[],
): { compatible: boolean; diagnostics: CompatibilityDiagnostic[] };
export function readAllowlist(file?: string): CompatibilityAllowEntry[];