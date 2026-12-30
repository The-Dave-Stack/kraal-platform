import { detectHcError, parseMachineList } from '../hc/protocol.js';
import type { HcMachine } from '../hc/protocol.js';
import type { HcExecResult, HcRunner } from '../hc/runner.js';
import { loadNodeRegistry, validateNodeRegistry } from './registry.js';
import type { NodeRegistry, NodeRegistryEntry } from './registry.js';
import { sanitizeToken } from './sanitize.js';
import { NODE_STATUS_ERROR_CODES } from './status-types.js';
import type { NodeStatusErrorCode } from './status-types.js';

export const DEFAULT_PER_NODE_TIMEOUT_MS = 5_000;
export const DEFAULT_TOTAL_TIMEOUT_MS = 10_000;

export const OFFLINE_HC_STATES = new Set([
  'disconnected',
  'offline',
  'down',
  'stopped',
  'unreachable',
  'error',
  'failed',
]);

export const NEEDS_LOGIN_HC_STATES = new Set(['needs_login', 'needs-login']);

export const OFFLINE_HC_ERROR_KINDS = new Set([
  'disconnected',
  'not_connected',
  'unreachable',
  'machine_offline',
  'machine_disconnected',
  'connection_refused',
  'connection_closed',
  'not_found',
  'machine_not_found',
]);

export function resolveTimeoutMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(1, Math.round(value));
}

export function isMissingHcBinary(res: HcExecResult): boolean {
  return res.exitCode === 127 || /\bENOENT\b/.test(res.stderr);
}

export function isAbortLikeError(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) {
    return true;
  }
  if (err instanceof Error) {
    return err.name === 'AbortError' || (err as NodeJS.ErrnoException).code === 'ABORT_ERR';
  }
  return false;
}

export interface FleetPreflightOptions {
  registry?: NodeRegistry;
  nodesFile?: string;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface FleetPreflightSuccess {
  ok: true;
  registeredNodes: readonly NodeRegistryEntry[];
  hcMachinesByName: Map<string, HcMachine>;
}

export interface FleetPreflightError {
  ok: false;
  error: {
    code: NodeStatusErrorCode;
    message: string;
  };
}

export type FleetPreflightResult = FleetPreflightSuccess | FleetPreflightError;

export async function preflightFleet(
  hc: HcRunner,
  options: FleetPreflightOptions,
): Promise<FleetPreflightResult> {
  const registryResult =
    options.registry !== undefined
      ? validateNodeRegistry(options.registry)
      : await loadNodeRegistry(
          options.nodesFile !== undefined ? { nodesFile: options.nodesFile } : {},
        );
  if (!registryResult.ok) {
    return {
      ok: false,
      error: registryResult.error,
    };
  }

  let lsRes: HcExecResult;
  try {
    lsRes = await hc.machineLs({
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  } catch (err) {
    if (isAbortLikeError(err, options.signal)) {
      return {
        ok: false,
        error: {
          code: NODE_STATUS_ERROR_CODES.STATUS_TIMEOUT,
          message: 'Timed out while listing nodes via hc.',
        },
      };
    }
    return {
      ok: false,
      error: {
        code: NODE_STATUS_ERROR_CODES.HC_EXEC_FAILED,
        message: 'Failed to invoke hc machine ls.',
      },
    };
  }

  if (lsRes.timedOut || lsRes.aborted || options.signal.aborted) {
    return {
      ok: false,
      error: {
        code: NODE_STATUS_ERROR_CODES.STATUS_TIMEOUT,
        message: 'Timed out while listing nodes via hc.',
      },
    };
  }

  if (isMissingHcBinary(lsRes)) {
    return {
      ok: false,
      error: {
        code: NODE_STATUS_ERROR_CODES.HC_MISSING,
        message: 'The hc binary is not installed or not found on PATH.',
      },
    };
  }

  const hcErr = detectHcError(lsRes);
  if (hcErr) {
    const safeKind = sanitizeToken(hcErr.kind) ?? 'unknown_error';
    return {
      ok: false,
      error: {
        code: NODE_STATUS_ERROR_CODES.HC_ERROR_PAYLOAD,
        message: `hc returned an error payload (${safeKind}).`,
      },
    };
  }

  if (lsRes.exitCode !== 0) {
    return {
      ok: false,
      error: {
        code: NODE_STATUS_ERROR_CODES.HC_EXEC_FAILED,
        message: `hc machine ls failed with exit code ${lsRes.exitCode}.`,
      },
    };
  }

  const parsed = parseMachineList(lsRes.stdout);
  if (!parsed.ok) {
    return {
      ok: false,
      error: {
        code: NODE_STATUS_ERROR_CODES.HC_INVALID_OUTPUT,
        message: 'Failed to parse JSON output from hc machine ls.',
      },
    };
  }

  const hcMachinesByName = new Map<string, HcMachine>();
  for (const machine of parsed.machines) {
    if (typeof machine.name === 'string' && machine.name.length > 0) {
      hcMachinesByName.set(machine.name, machine);
    }
  }

  return {
    ok: true,
    registeredNodes: registryResult.registry.nodes,
    hcMachinesByName,
  };
}
