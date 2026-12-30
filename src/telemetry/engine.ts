import { performance } from 'node:perf_hooks';

import type { HcRunner } from '../hc/runner.js';
import {
  OFFLINE_HC_STATES,
  isAbortLikeError,
  preflightFleet,
  resolveTimeoutMs,
} from '../node/fleet.js';
import { sanitizeToken } from '../node/sanitize.js';
import {
  TELEMETRY_DEFAULT_PER_NODE_TIMEOUT_MS,
  TELEMETRY_DEFAULT_TOTAL_TIMEOUT_MS,
  TELEMETRY_ERROR_CODES,
  TELEMETRY_REASON_CODES,
  TELEMETRY_SCHEMA_VERSION,
} from './types.js';
import type {
  CollectFleetTelemetryOptions,
  TelemetryEngine,
  TelemetryError,
  TelemetryErrorCode,
  TelemetryNodeEntry,
  TelemetryNodeOutcome,
  TelemetryResult,
  TelemetrySource,
} from './types.js';

function buildErrorResult(
  sourceId: string,
  code: TelemetryErrorCode,
  message: string,
  checkedAt: string,
  startedAt: number,
): TelemetryError {
  return {
    ok: false,
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    checkedAt,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    source: sourceId,
    error: { code, message },
  };
}

function toAllowListedEntry<TData>(
  node: string,
  outcome: TelemetryNodeOutcome<TData>,
  latencyMs?: number,
): TelemetryNodeEntry<TData> {
  return {
    node,
    status: outcome.status,
    reasonCode: outcome.reasonCode,
    data: outcome.data,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
  };
}

async function runWithNodeBudget<TData>(
  nodeLabel: string,
  perNodeTimeoutMs: number,
  totalDeadlineMs: number,
  totalSignal: AbortSignal,
  fn: (signal: AbortSignal, budgetMs: number) => Promise<TelemetryNodeOutcome<TData>>,
  allowOutcomeNodeOverride: boolean,
): Promise<TelemetryNodeEntry<TData>> {
  const remainingTotalMs = totalDeadlineMs - performance.now();
  if (totalSignal.aborted || remainingTotalMs <= 0) {
    return {
      node: nodeLabel,
      status: 'timeout',
      reasonCode: TELEMETRY_REASON_CODES.TIMEOUT,
      data: null,
    };
  }

  const budgetMs = Math.max(1, Math.min(perNodeTimeoutMs, Math.ceil(remainingTotalMs)));
  const nodeController = new AbortController();

  const onTotalAbort = () => {
    nodeController.abort(totalSignal.reason);
  };
  totalSignal.addEventListener('abort', onTotalAbort, { once: true });

  const nodeTimer = setTimeout(() => {
    nodeController.abort(new Error('Per-node telemetry timeout'));
  }, budgetMs);
  nodeTimer.unref();

  const nodeStartedAt = performance.now();
  try {
    const outcome = await fn(nodeController.signal, budgetMs);
    const latencyMs = Math.max(0, Math.round(performance.now() - nodeStartedAt));
    if (nodeController.signal.aborted && outcome.status !== 'timeout') {
      return {
        node: nodeLabel,
        status: 'timeout',
        reasonCode: TELEMETRY_REASON_CODES.TIMEOUT,
        data: null,
      };
    }
    const resolvedNode =
      allowOutcomeNodeOverride && typeof outcome.node === 'string' && outcome.node.trim().length > 0
        ? outcome.node.trim()
        : nodeLabel;
    return toAllowListedEntry(
      resolvedNode,
      outcome,
      outcome.status === 'timeout' ? undefined : latencyMs,
    );
  } catch (err) {
    if (isAbortLikeError(err, nodeController.signal)) {
      return {
        node: nodeLabel,
        status: 'timeout',
        reasonCode: TELEMETRY_REASON_CODES.TIMEOUT,
        data: null,
      };
    }
    return {
      node: nodeLabel,
      status: 'error',
      reasonCode: TELEMETRY_REASON_CODES.COLLECTION_ERROR,
      data: null,
    };
  } finally {
    clearTimeout(nodeTimer);
    totalSignal.removeEventListener('abort', onTotalAbort);
  }
}

export async function collectFleetTelemetry<TData>(
  source: TelemetrySource<TData>,
  hc: HcRunner,
  options: CollectFleetTelemetryOptions = {},
): Promise<TelemetryResult<TData>> {
  const now = options.now ?? (() => new Date());
  const checkedAt = now().toISOString();
  const startedAt = performance.now();

  const totalTimeoutMs = resolveTimeoutMs(
    options.totalTimeoutMs,
    TELEMETRY_DEFAULT_TOTAL_TIMEOUT_MS,
  );
  const perNodeTimeoutMs = Math.min(
    resolveTimeoutMs(options.perNodeTimeoutMs, TELEMETRY_DEFAULT_PER_NODE_TIMEOUT_MS),
    totalTimeoutMs,
  );
  const totalDeadlineMs = startedAt + totalTimeoutMs;

  if (options.signal?.aborted) {
    return buildErrorResult(
      source.id,
      TELEMETRY_ERROR_CODES.STATUS_TIMEOUT,
      'Telemetry request was aborted.',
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
    totalController.abort(new Error('Total telemetry timeout budget exceeded'));
  }, totalTimeoutMs);
  totalTimer.unref();

  try {
    if (options.local) {
      const collectLocal = source.collectLocal;
      if (!collectLocal) {
        return buildErrorResult(
          source.id,
          TELEMETRY_ERROR_CODES.LOCAL_NOT_SUPPORTED,
          `Telemetry source "${source.id}" does not support --local mode.`,
          checkedAt,
          startedAt,
        );
      }

      const localEntry = await runWithNodeBudget(
        'local',
        perNodeTimeoutMs,
        totalDeadlineMs,
        totalController.signal,
        (signal, timeoutMs) => collectLocal({ hc, signal, timeoutMs }),
        true,
      );

      return {
        ok: true,
        schemaVersion: TELEMETRY_SCHEMA_VERSION,
        checkedAt,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        source: source.id,
        nodes: [localEntry],
      };
    }

    const preflight = await preflightFleet(hc, {
      ...(options.registry !== undefined ? { registry: options.registry } : {}),
      ...(options.nodesFile !== undefined ? { nodesFile: options.nodesFile } : {}),
      timeoutMs: totalTimeoutMs,
      signal: totalController.signal,
    });
    if (!preflight.ok) {
      return buildErrorResult(
        source.id,
        preflight.error.code,
        preflight.error.message,
        checkedAt,
        startedAt,
      );
    }

    const { registeredNodes, hcMachinesByName } = preflight;

    if (registeredNodes.length === 0) {
      return {
        ok: true,
        schemaVersion: TELEMETRY_SCHEMA_VERSION,
        checkedAt,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        source: source.id,
        nodes: [],
      };
    }

    const nodes = await Promise.all(
      registeredNodes.map((registered): Promise<TelemetryNodeEntry<TData>> => {
        const machine = hcMachinesByName.get(registered.name);
        if (!machine) {
          return Promise.resolve({
            node: registered.name,
            status: 'offline',
            reasonCode: TELEMETRY_REASON_CODES.NOT_IN_HC,
            data: null,
          });
        }

        const hcState = sanitizeToken(machine.state);
        if (hcState !== undefined && OFFLINE_HC_STATES.has(hcState)) {
          return Promise.resolve({
            node: registered.name,
            status: 'offline',
            reasonCode: TELEMETRY_REASON_CODES.OFFLINE,
            data: null,
          });
        }

        return runWithNodeBudget(
          registered.name,
          perNodeTimeoutMs,
          totalDeadlineMs,
          totalController.signal,
          (signal, timeoutMs) =>
            source.collectOnNode({
              node: registered.name,
              hc,
              signal,
              timeoutMs,
            }),
          false,
        );
      }),
    );

    return {
      ok: true,
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      checkedAt,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      source: source.id,
      nodes,
    };
  } finally {
    clearTimeout(totalTimer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}

export function createTelemetryEngine(hc: HcRunner): TelemetryEngine {
  return {
    collect<TData>(
      source: TelemetrySource<TData>,
      options?: CollectFleetTelemetryOptions,
    ): Promise<TelemetryResult<TData>> {
      return collectFleetTelemetry(source, hc, options);
    },
  };
}
