import { performance } from 'node:perf_hooks';

import { detectHcError } from '../hc/protocol.js';
import type { HcMachine } from '../hc/protocol.js';
import { isValidNodeName } from '../hc/runner.js';
import type { HcExecResult, HcRunner } from '../hc/runner.js';
import {
  DEFAULT_PER_NODE_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  NEEDS_LOGIN_HC_STATES,
  OFFLINE_HC_ERROR_KINDS,
  OFFLINE_HC_STATES,
  isAbortLikeError,
  preflightFleet,
  resolveTimeoutMs,
} from './fleet.js';
import { NODE_STATUS_REASON_CODES } from './reason-codes.js';
import { sanitizeToken } from './sanitize.js';
import { NODE_STATUS_ERROR_CODES, NODE_STATUS_SCHEMA_VERSION } from './status-types.js';
import type {
  GetNodesStatusOptions,
  NodeStatusEntry,
  NodeStatusErrorCode,
  NodesStatusError,
  NodesStatusResult,
} from './status-types.js';

function buildErrorResult(
  code: NodeStatusErrorCode,
  message: string,
  checkedAt: string,
  startedAt: number,
): NodesStatusError {
  return {
    ok: false,
    schemaVersion: NODE_STATUS_SCHEMA_VERSION,
    checkedAt,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    error: { code, message },
  };
}

function buildEntryBase(
  machine: HcMachine,
  name: string,
): {
  name: string;
  hcState?: string;
  keepsRunningAfterLogout?: boolean;
} {
  const hcState = sanitizeToken(machine.state);
  return {
    name,
    ...(hcState !== undefined ? { hcState } : {}),
    ...(typeof machine.keeps_running_after_logout === 'boolean'
      ? { keepsRunningAfterLogout: machine.keeps_running_after_logout }
      : {}),
  };
}

async function probeMachine(
  machine: HcMachine,
  hc: HcRunner,
  perNodeTimeoutMs: number,
  totalDeadlineMs: number,
  totalSignal: AbortSignal,
): Promise<NodeStatusEntry> {
  const rawName = typeof machine.name === 'string' ? machine.name : '';
  if (rawName.length === 0) {
    return {
      ...buildEntryBase(machine, '<unnamed>'),
      status: 'unknown',
      reasonCode: NODE_STATUS_REASON_CODES.UNKNOWN,
    };
  }

  const base = buildEntryBase(machine, rawName);

  if (base.hcState !== undefined && NEEDS_LOGIN_HC_STATES.has(base.hcState)) {
    return {
      ...base,
      status: 'degraded',
      reasonCode: NODE_STATUS_REASON_CODES.NEEDS_LOGIN,
    };
  }

  if (base.hcState !== undefined && OFFLINE_HC_STATES.has(base.hcState)) {
    return {
      ...base,
      status: 'offline',
      reasonCode: NODE_STATUS_REASON_CODES.OFFLINE,
    };
  }

  if (!isValidNodeName(rawName)) {
    return {
      ...base,
      status: 'unknown',
      reasonCode: NODE_STATUS_REASON_CODES.PROBE_ERROR,
    };
  }

  const remainingTotalMs = totalDeadlineMs - performance.now();
  if (totalSignal.aborted || remainingTotalMs <= 0) {
    return {
      ...base,
      status: 'timeout',
      reasonCode: NODE_STATUS_REASON_CODES.TIMEOUT,
    };
  }

  const nodeBudgetMs = Math.max(1, Math.min(perNodeTimeoutMs, Math.ceil(remainingTotalMs)));
  const nodeController = new AbortController();

  const onTotalAbort = () => {
    nodeController.abort(totalSignal.reason);
  };
  totalSignal.addEventListener('abort', onTotalAbort, { once: true });

  const nodeTimer = setTimeout(() => {
    nodeController.abort(new Error('Per-node probe timeout'));
  }, nodeBudgetMs);
  nodeTimer.unref();

  let probeRes: HcExecResult;
  try {
    probeRes = await hc.execOnNode(rawName, ['true'], {
      timeoutMs: nodeBudgetMs,
      signal: nodeController.signal,
    });
  } catch (err) {
    if (isAbortLikeError(err, nodeController.signal)) {
      return {
        ...base,
        status: 'timeout',
        reasonCode: NODE_STATUS_REASON_CODES.TIMEOUT,
      };
    }
    return {
      ...base,
      status: 'degraded',
      reasonCode: NODE_STATUS_REASON_CODES.PROBE_ERROR,
    };
  } finally {
    clearTimeout(nodeTimer);
    totalSignal.removeEventListener('abort', onTotalAbort);
  }

  if (probeRes.timedOut || probeRes.aborted || nodeController.signal.aborted) {
    return {
      ...base,
      status: 'timeout',
      reasonCode: NODE_STATUS_REASON_CODES.TIMEOUT,
    };
  }

  const hcErr = detectHcError(probeRes);
  if (hcErr) {
    const safeKind = sanitizeToken(hcErr.kind);
    if (safeKind !== undefined && OFFLINE_HC_ERROR_KINDS.has(safeKind)) {
      return {
        ...base,
        status: 'offline',
        reasonCode: NODE_STATUS_REASON_CODES.OFFLINE,
      };
    }
    return {
      ...base,
      status: 'degraded',
      reasonCode: NODE_STATUS_REASON_CODES.PROBE_ERROR,
    };
  }

  if (probeRes.exitCode !== 0) {
    if (base.hcState !== 'connected') {
      return {
        ...base,
        status: 'offline',
        reasonCode: NODE_STATUS_REASON_CODES.OFFLINE,
      };
    }
    return {
      ...base,
      status: 'degraded',
      reasonCode: NODE_STATUS_REASON_CODES.PROBE_ERROR,
    };
  }

  return {
    ...base,
    status: 'online',
    reasonCode: NODE_STATUS_REASON_CODES.ONLINE,
    latencyMs: Math.max(0, Math.round(probeRes.durationMs)),
  };
}

export async function getNodesStatus(
  hc: HcRunner,
  options: GetNodesStatusOptions = {},
): Promise<NodesStatusResult> {
  const now = options.now ?? (() => new Date());
  const checkedAt = now().toISOString();
  const startedAt = performance.now();

  const totalTimeoutMs = resolveTimeoutMs(options.totalTimeoutMs, DEFAULT_TOTAL_TIMEOUT_MS);
  const perNodeTimeoutMs = Math.min(
    resolveTimeoutMs(options.perNodeTimeoutMs, DEFAULT_PER_NODE_TIMEOUT_MS),
    totalTimeoutMs,
  );
  const totalDeadlineMs = startedAt + totalTimeoutMs;

  if (options.signal?.aborted) {
    return buildErrorResult(
      NODE_STATUS_ERROR_CODES.STATUS_TIMEOUT,
      'Node status request was aborted.',
      checkedAt,
      startedAt,
    );
  }

  const totalController = new AbortController();
  const onCallerAbort = () => {
    totalController.abort(options.signal?.reason);
  };
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const totalTimer = setTimeout(() => {
    totalController.abort(new Error('Total status timeout budget exceeded'));
  }, totalTimeoutMs);
  totalTimer.unref();

  try {
    const preflight = await preflightFleet(hc, {
      ...(options.registry !== undefined ? { registry: options.registry } : {}),
      ...(options.nodesFile !== undefined ? { nodesFile: options.nodesFile } : {}),
      timeoutMs: totalTimeoutMs,
      signal: totalController.signal,
    });
    if (!preflight.ok) {
      return buildErrorResult(preflight.error.code, preflight.error.message, checkedAt, startedAt);
    }

    const { registeredNodes, hcMachinesByName } = preflight;

    if (registeredNodes.length === 0) {
      return {
        ok: true,
        schemaVersion: NODE_STATUS_SCHEMA_VERSION,
        checkedAt,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        nodes: [],
      };
    }

    const nodes = await Promise.all(
      registeredNodes.map((registered): Promise<NodeStatusEntry> => {
        const machine = hcMachinesByName.get(registered.name);
        if (!machine) {
          return Promise.resolve({
            name: registered.name,
            status: 'offline',
            reasonCode: NODE_STATUS_REASON_CODES.NOT_IN_HC,
          });
        }
        return probeMachine(machine, hc, perNodeTimeoutMs, totalDeadlineMs, totalController.signal);
      }),
    );

    return {
      ok: true,
      schemaVersion: NODE_STATUS_SCHEMA_VERSION,
      checkedAt,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      nodes,
    };
  } finally {
    clearTimeout(totalTimer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}
