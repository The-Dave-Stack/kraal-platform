import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { access } from 'node:fs/promises';

import { redactSecrets } from './checks/utils.js';
import { LIFECYCLE_SCHEMA_VERSION } from './lifecycle-types.js';
import type {
  ApplyResult,
  ApplyRollbackSummary,
  LifecycleErrorDetail,
  LifecycleMode,
  PlanStep,
} from './lifecycle-types.js';

export const DEFAULT_INCUS_BRIDGE = 'incusbr0';

export const RFC1918_CIDRS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'] as const;

export interface LocalCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface LocalCommandOptions {
  timeoutMs?: number;
}

export type LocalCommandRunner = (
  command: string,
  args: readonly string[],
  options?: LocalCommandOptions,
) => Promise<LocalCommandResult>;

export interface HostPrepareRunOptions {
  apply?: boolean;
  runner?: LocalCommandRunner;
  pathExists?: (filePath: string) => Promise<boolean>;
  getUid?: () => number;
  bridgeName?: string;
}

export interface HostPrepareResult extends ApplyResult {
  rollbackCommands: string[];
  operatorInstructions?: string[];
  warnings?: string[];
}

interface ExecutablePlanStep {
  step: PlanStep;
  exec?: {
    command: string;
    args: readonly string[];
  };
  rollbackExec?: {
    command: string;
    args: readonly string[];
  };
}

const RFC1918_PLACEHOLDERS: ReadonlyArray<readonly [RegExp, string, string]> = RFC1918_CIDRS.map(
  (cidr, idx) => [
    new RegExp(`(?<![\\d.])${cidr.replace(/\./g, '\\.')}(?!\\d)`, 'g'),
    `__KRAAL_RFC1918_CIDR_${idx}__`,
    cidr,
  ],
);

export function sanitizeHostText(text: string): string {
  let guarded = text;
  for (const [pattern, placeholder] of RFC1918_PLACEHOLDERS) {
    guarded = guarded.replace(pattern, placeholder);
  }
  let redacted = redactSecrets(guarded);
  for (const [, placeholder, cidr] of RFC1918_PLACEHOLDERS) {
    redacted = redacted.replaceAll(placeholder, cidr);
  }
  return redacted;
}

const DEFAULT_LOCAL_COMMAND_TIMEOUT_MS = 30_000;
const MAX_LOCAL_COMMAND_OUTPUT_BYTES = 10 * 1024 * 1024;
const LOCAL_COMMAND_KILL_GRACE_MS = 2_000;
const LOCAL_COMMAND_POST_SIGKILL_SETTLE_MS = 250;

function killLocalCommand(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // Ignore errors when the child has already exited.
  }
}

function appendBoundedChunk(chunks: Buffer[], currentBytes: number, chunk: Buffer): number {
  if (currentBytes >= MAX_LOCAL_COMMAND_OUTPUT_BYTES) {
    return currentBytes;
  }
  const remaining = MAX_LOCAL_COMMAND_OUTPUT_BYTES - currentBytes;
  const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
  chunks.push(slice);
  return currentBytes + slice.byteLength;
}

export function defaultLocalCommandRunner(
  command: string,
  args: readonly string[],
  options?: LocalCommandOptions,
): Promise<LocalCommandResult> {
  const timeout = options?.timeoutMs ?? DEFAULT_LOCAL_COMMAND_TIMEOUT_MS;
  return new Promise<LocalCommandResult>((resolve) => {
    // Ignore stdin (/dev/null) so non-interactive commands like `incus init` get immediate EOF.
    // Keep detached: false so Ctrl+C / SIGINT propagates to child commands and /dev/tty stays available.
    const child = spawn(command, [...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let postSigkillTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (postSigkillTimer !== undefined) {
        clearTimeout(postSigkillTimer);
        postSigkillTimer = undefined;
      }
    };

    const settle = (result: LocalCommandResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const formatTimeoutStderr = (stderr: string): string => {
      const timeoutMessage = `Command timed out after ${timeout}ms`;
      return stderr.trim().length > 0 ? `${stderr.trimEnd()}\n${timeoutMessage}` : timeoutMessage;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes = appendBoundedChunk(stdoutChunks, stdoutBytes, chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes = appendBoundedChunk(stderrChunks, stderrBytes, chunk);
    });

    if (timeout > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killLocalCommand(child, 'SIGTERM');
        killTimer = setTimeout(() => {
          if (settled) return;
          killLocalCommand(child, 'SIGKILL');
          postSigkillTimer = setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            const stdout = Buffer.concat(stdoutChunks).toString('utf8');
            const stderr = Buffer.concat(stderrChunks).toString('utf8');
            settle({
              stdout,
              stderr: formatTimeoutStderr(stderr),
              exitCode: 124,
            });
          }, LOCAL_COMMAND_POST_SIGKILL_SETTLE_MS);
          postSigkillTimer.unref();
        }, LOCAL_COMMAND_KILL_GRACE_MS);
        killTimer.unref();
      }, timeout);
      timeoutTimer.unref();
    }

    child.on('error', (error: NodeJS.ErrnoException) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const exitCode = error.code === 'ENOENT' ? 127 : 1;
      settle({
        stdout,
        stderr: stderr || error.message,
        exitCode,
      });
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        settle({
          stdout,
          stderr: formatTimeoutStderr(stderr),
          exitCode: 124,
        });
        return;
      }
      if (code === 0) {
        settle({ stdout, stderr, exitCode: 0 });
        return;
      }
      const exitCode = typeof code === 'number' ? code : 1;
      const detail = stderr || (signal ? `Command terminated by signal ${signal}` : '');
      settle({ stdout, stderr: detail, exitCode });
    });
  });
}

async function defaultPathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function defaultGetUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : -1;
}

function isSafeBridgeName(name: string): boolean {
  return /^[a-zA-Z0-9_-]{1,15}$/.test(name);
}

function formatCommand(command: string, args: readonly string[]): string {
  return [command, ...args].join(' ');
}

function isPermissionDenied(res: LocalCommandResult): boolean {
  if (res.exitCode === 0) {
    return false;
  }
  const combined = `${res.stdout}\n${res.stderr}`.toLowerCase();
  return (
    combined.includes('need to be root') ||
    combined.includes('permission denied') ||
    combined.includes('must be root') ||
    combined.includes('operation not permitted')
  );
}

interface UfwNonLockoutCheck {
  safe: boolean;
  reason: string;
  details: string[];
}

export function evaluateUfwNonLockout(ufwStatusOutput: string): UfwNonLockoutCheck {
  const lines = ufwStatusOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const statusLine = lines.find((line) => /^Status:\s+/i.test(line));
  const isInactive = statusLine ? /^Status:\s+inactive\b/i.test(statusLine) : false;
  const isActive = statusLine ? /^Status:\s+active\b/i.test(statusLine) : false;

  if (!isInactive && !isActive) {
    return {
      safe: false,
      reason:
        'Unable to determine ufw status (missing "Status: active|inactive" header); failing closed to avoid operator lockout.',
      details: [
        'Verify "ufw status verbose" returns a valid status header before running kraalctl host prepare.',
      ],
    };
  }

  const defaultLine = lines.find((line) => /^Default:\s+/i.test(line));
  const incomingPolicyMatch = defaultLine?.match(/(\w+)\s*\(incoming\)/i);
  const incomingPolicy = incomingPolicyMatch?.[1]?.toLowerCase() ?? 'unknown';

  const ruleLines = lines.filter(
    (line) =>
      !/^Status:/i.test(line) &&
      !/^Logging:/i.test(line) &&
      !/^Default:/i.test(line) &&
      !/^New profiles:/i.test(line) &&
      !/^To\s+Action\s+From/i.test(line) &&
      !/^--+$/.test(line),
  );

  // Check if loopback is explicitly denied (would break local herdr-core / SSH forwarding).
  const deniesLoopback = ruleLines.some((line) =>
    /\bon\s+lo\b.*\b(?:DENY|REJECT)\s+IN\b|\b(?:DENY|REJECT)\s+IN\b.*\bon\s+lo\b/i.test(line),
  );
  if (deniesLoopback) {
    return {
      safe: false,
      reason:
        'ufw contains an explicit DENY/REJECT rule on loopback (lo), which risks breaking local herdr-core reachability.',
      details: [
        'Remove the loopback deny rule before running kraalctl host prepare.',
        'Verify local SSH and herdr-core reachability are preserved.',
      ],
    };
  }

  // Check if SSH (22/tcp or OpenSSH) is explicitly denied.
  const deniesSsh = ruleLines.some((line) =>
    /^(?:22(?:\/tcp)?|OpenSSH|ssh)\b.*\b(?:DENY|REJECT)\s+IN\b/i.test(line),
  );
  if (deniesSsh) {
    return {
      safe: false,
      reason: 'ufw explicitly denies/rejects incoming SSH (port 22), which risks operator lockout.',
      details: [
        "Remove the SSH deny rule and add an explicit allow rule: ufw allow 22/tcp comment 'Allow operator SSH'",
      ],
    };
  }

  const allowsSsh = ruleLines.some((line) =>
    /^(?:22(?:\/tcp)?|OpenSSH|ssh)\b.*\b(?:ALLOW|LIMIT)\s+IN\b/i.test(line),
  );

  if (isActive && incomingPolicy !== 'allow' && !allowsSsh) {
    return {
      safe: false,
      reason:
        incomingPolicy === 'unknown'
          ? 'ufw is active with an unrecognized or missing Default incoming policy and no explicit SSH (port 22) allow rule; failing closed to prevent operator lockout.'
          : 'ufw is active with a default deny/reject incoming policy and no explicit SSH (port 22) allow rule; modifying firewall rules risks operator lockout.',
      details: [
        "Add an explicit SSH allow rule first: ufw allow 22/tcp comment 'Allow operator SSH'",
        'Confirm operator SSH and herdr-core reachability before re-running kraalctl host prepare.',
      ],
    };
  }

  const details: string[] = [];
  if (isInactive) {
    details.push(
      'ufw is currently inactive; operator SSH and loopback reachability are not blocked.',
    );
  } else if (allowsSsh) {
    details.push('Verified explicit incoming SSH allow rule is present in ufw.');
  } else {
    details.push(`Verified ufw incoming policy (${incomingPolicy}) does not block operator SSH.`);
  }
  details.push('Verified loopback (lo) traffic for herdr-core is not blocked.');

  return {
    safe: true,
    reason: 'Operator SSH and herdr-core reachability preserved.',
    details,
  };
}

function getUfwRuleLines(ufwStatusOutput: string): string[] {
  return ufwStatusOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^Status:/i.test(line) &&
        !/^Logging:/i.test(line) &&
        !/^Default:/i.test(line) &&
        !/^New profiles:/i.test(line) &&
        !/^To\s+Action\s+From/i.test(line) &&
        !/^\[\s*\]\s*To\s+Action\s+From/i.test(line) &&
        !/^--+$/.test(line),
    )
    .map((line) => line.replace(/^\[\s*\d+\]\s*/, ''));
}

const LOOPBACK_DNS_STUB_HOSTS = new Set(['127.0.0.53', '127.0.0.54', '127.0.0.1', '[::1]', '::1']);

export function extractIncusBridgeIpv4(networkShowOutput: string): string | null {
  const match = /^\s*ipv4\.address:\s*([0-9]{1,3}(?:\.[0-9]{1,3}){3})(?:\/\d+)?\b/m.exec(
    networkShowOutput,
  );
  return match?.[1] ?? null;
}

export interface Port53ConflictOptions {
  ignoredHosts?: ReadonlySet<string> | readonly string[];
  bridgeName?: string;
}

export function hasRealPort53Conflict(ssOutput: string, options?: Port53ConflictOptions): boolean {
  const ignoredHosts =
    options?.ignoredHosts instanceof Set
      ? options.ignoredHosts
      : new Set(options?.ignoredHosts ?? []);
  const ignoredBridgeName = options?.bridgeName;

  const lines = ssOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const line of lines) {
    const cols = line.split(/\s+/);
    // ss -ulnpH / -tlnpH columns: State Recv-Q Send-Q LocalAddress:Port PeerAddress:Port [Process]
    const localAddrPort = cols.length >= 4 ? cols[3]! : line;
    const withoutPort = localAddrPort.replace(/:53$/, '');
    const hostPart = withoutPort.replace(/%[^:\]]+$/, '');
    if (LOOPBACK_DNS_STUB_HOSTS.has(hostPart) || ignoredHosts.has(hostPart)) {
      continue;
    }
    if (ignoredBridgeName && withoutPort.endsWith(`%${ignoredBridgeName}`)) {
      continue;
    }
    if (
      hostPart.startsWith('127.0.0.53') ||
      hostPart.startsWith('127.0.0.54') ||
      (cols.length < 4 && /\b127\.0\.0\.5[34](?:%[^\s:]*)?:53\b/.test(line))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function findRuleIndex(ruleLines: readonly string[], pattern: RegExp): number {
  return ruleLines.findIndex((line) => pattern.test(line));
}

function buildErrorResult(
  mode: LifecycleMode,
  steps: PlanStep[],
  error: LifecycleErrorDetail,
  warnings: string[],
  rollback?: ApplyRollbackSummary,
): HostPrepareResult {
  const rollbackCommands = steps
    .filter((s) => (s.status === 'planned' || s.status === 'applied') && s.rollbackCommand)
    .map((s) => s.rollbackCommand!)
    .reverse();

  return {
    ok: false,
    schemaVersion: LIFECYCLE_SCHEMA_VERSION,
    command: 'host prepare',
    mode,
    target: 'local-host',
    steps,
    rollbackCommands,
    ...(rollback !== undefined ? { rollback } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    error: {
      code: error.code,
      message: sanitizeHostText(error.message),
    },
  };
}

export async function runHostPrepare(
  options: HostPrepareRunOptions = {},
): Promise<HostPrepareResult> {
  const mode: LifecycleMode = options.apply ? 'apply' : 'dry-run';
  const runner = options.runner ?? defaultLocalCommandRunner;
  const pathExists = options.pathExists ?? defaultPathExists;
  const getUid = options.getUid ?? defaultGetUid;
  const bridgeName = options.bridgeName ?? DEFAULT_INCUS_BRIDGE;
  const warnings: string[] = [];

  if (!isSafeBridgeName(bridgeName)) {
    return buildErrorResult(
      mode,
      [],
      {
        code: 'INVALID_BRIDGE_NAME',
        message: `Invalid bridge interface name "${bridgeName}".`,
      },
      warnings,
    );
  }

  // 1. Check privilege upfront in --apply mode (never invoke hidden sudo).
  if (mode === 'apply' && getUid() !== 0) {
    return buildErrorResult(
      mode,
      [],
      {
        code: 'INSUFFICIENT_PRIVILEGE',
        message:
          'kraalctl host prepare --apply requires root privileges (uid 0). Re-run explicitly as root (e.g. "sudo kraalctl host prepare --apply"); kraalctl never invokes sudo implicitly.',
      },
      warnings,
    );
  }

  // 2. Check required host binaries (incus, ufw) before inspecting or mutating anything.
  const incusVersion = await runner('incus', ['--version']);
  if (incusVersion.exitCode !== 0) {
    return buildErrorResult(
      mode,
      [],
      {
        code: 'MISSING_DEPENDENCY',
        message:
          'Incus binary ("incus") is not installed or not reachable in PATH. Install Incus for your Linux distribution and re-run kraalctl host prepare.',
      },
      warnings,
    );
  }

  const ufwVersion = await runner('ufw', ['--version']);
  if (ufwVersion.exitCode !== 0) {
    return buildErrorResult(
      mode,
      [],
      {
        code: 'MISSING_DEPENDENCY',
        message:
          'Firewall tool ("ufw") is not installed or not reachable in PATH. Install ufw and ensure operator SSH is allowed before running kraalctl host prepare.',
      },
      warnings,
    );
  }

  const executableSteps: ExecutablePlanStep[] = [];

  // 3. Hardware virtualization (/dev/kvm) check.
  const hasKvm = await pathExists('/dev/kvm');
  if (!hasKvm) {
    executableSteps.push({
      step: {
        id: 'kvm-virtualization',
        description: 'Verify hardware virtualization (/dev/kvm) for Incus VMs',
        status: 'failed',
        details: [
          '/dev/kvm was not found. Enable hardware virtualization (Intel VT-x / AMD-V) in BIOS/UEFI and load the kvm kernel module.',
        ],
      },
    });
    return buildErrorResult(
      mode,
      executableSteps.map((e) => e.step),
      {
        code: 'KVM_UNAVAILABLE',
        message:
          'Hardware virtualization device /dev/kvm is unavailable. Enable VT-x/AMD-V and load kvm before preparing this host for Incus VMs.',
      },
      warnings,
    );
  }

  executableSteps.push({
    step: {
      id: 'kvm-virtualization',
      description: 'Verify hardware virtualization (/dev/kvm) for Incus VMs',
      status: 'already_satisfied',
      details: ['/dev/kvm is present.'],
    },
  });

  // 4. Inspect ufw status & run non-lockout check BEFORE planning/applying any ufw rule.
  const ufwStatus = await runner('ufw', ['status', 'verbose']);
  if (ufwStatus.exitCode !== 0) {
    const permDenied = isPermissionDenied(ufwStatus);
    return buildErrorResult(
      mode,
      executableSteps.map((e) => e.step),
      {
        code: permDenied ? 'INSUFFICIENT_PRIVILEGE' : 'UFW_UNREADABLE',
        message: permDenied
          ? 'Cannot read ufw status without root privileges. Re-run explicitly with root privileges (e.g. "sudo kraalctl host prepare") to inspect firewall state safely.'
          : `Failed to inspect ufw firewall status: ${sanitizeHostText(ufwStatus.stderr.trim() || 'unknown error')}`,
      },
      warnings,
    );
  }

  const lockoutCheck = evaluateUfwNonLockout(ufwStatus.stdout);
  if (!lockoutCheck.safe) {
    executableSteps.push({
      step: {
        id: 'ufw-non-lockout',
        description: 'Verify operator SSH and herdr-core reachability are preserved',
        status: 'failed',
        details: lockoutCheck.details,
      },
    });
    return buildErrorResult(
      mode,
      executableSteps.map((e) => e.step),
      {
        code: 'UFW_LOCKOUT_RISK',
        message: lockoutCheck.reason,
      },
      warnings,
    );
  }

  executableSteps.push({
    step: {
      id: 'ufw-non-lockout',
      description: 'Verify operator SSH and herdr-core reachability are preserved',
      status: 'already_satisfied',
      details: lockoutCheck.details,
    },
  });

  const isUfwInactive = /^Status:\s+inactive\b/im.test(ufwStatus.stdout);
  if (isUfwInactive) {
    const inactiveInstruction =
      'ufw is inactive; LAN egress deny rules are not enforced while ufw is disabled. Verify an explicit SSH allow rule (e.g. "sudo ufw allow 22/tcp") and enable ufw ("sudo ufw enable") before running "kraalctl host prepare --apply".';
    if (mode === 'apply') {
      executableSteps.push({
        step: {
          id: 'ufw-active',
          description: 'Verify ufw firewall is active so LAN egress deny rules are enforced',
          status: 'failed',
          details: [inactiveInstruction],
        },
      });
      return {
        ...buildErrorResult(
          mode,
          executableSteps.map((e) => e.step),
          {
            code: 'UFW_INACTIVE',
            message: inactiveInstruction,
          },
          warnings,
        ),
        operatorInstructions: [
          'Verify operator SSH is allowed: sudo ufw allow 22/tcp',
          'Enable ufw: sudo ufw enable',
          'Then re-run: sudo kraalctl host prepare --apply',
        ],
      };
    }
    warnings.push(inactiveInstruction);
    executableSteps.push({
      step: {
        id: 'ufw-active',
        description: 'Verify ufw firewall is active so LAN egress deny rules are enforced',
        status: 'planned',
        command: 'ufw enable',
        details: [
          'ufw is currently inactive; enable ufw manually after verifying operator SSH allow rule before running --apply.',
        ],
      },
    });
  }

  // 5. Incus service & socket readiness.
  const [socketState, serviceState] = await Promise.all([
    runner('systemctl', ['is-active', 'incus.socket']),
    runner('systemctl', ['is-active', 'incus.service']),
  ]);
  const incusActive =
    socketState.exitCode === 0 &&
    socketState.stdout.trim() === 'active' &&
    serviceState.exitCode === 0 &&
    serviceState.stdout.trim() === 'active';

  const enableIncusArgs = ['enable', '--now', 'incus.socket', 'incus.service'] as const;
  const disableIncusArgs = ['disable', '--now', 'incus.service', 'incus.socket'] as const;
  executableSteps.push({
    step: {
      id: 'incus-service',
      description: 'Enable and start incus.socket and incus.service',
      status: incusActive ? 'already_satisfied' : 'planned',
      command: formatCommand('systemctl', enableIncusArgs),
      rollbackCommand: formatCommand('systemctl', disableIncusArgs),
      details: incusActive
        ? ['incus.socket and incus.service are active.']
        : ['incus.socket or incus.service is not active.'],
    },
    ...(incusActive
      ? {}
      : {
          exec: { command: 'systemctl', args: enableIncusArgs },
          rollbackExec: { command: 'systemctl', args: disableIncusArgs },
        }),
  });

  // 6. Incus bridge network & port 53 conflict check.
  const [bridgeCheck, udp53, tcp53] = await Promise.all([
    runner('incus', ['network', 'show', bridgeName]),
    runner('ss', ['-ulnpH', 'sport = :53']),
    runner('ss', ['-tlnpH', 'sport = :53']),
  ]);
  const bridgeExists = bridgeCheck.exitCode === 0;
  const bridgeIpv4 = bridgeExists ? extractIncusBridgeIpv4(bridgeCheck.stdout) : null;
  const port53Options: Port53ConflictOptions = {
    ...(bridgeIpv4 ? { ignoredHosts: [bridgeIpv4] } : {}),
    ...(bridgeExists ? { bridgeName } : {}),
  };
  const port53Occupied =
    (udp53.exitCode === 0 && hasRealPort53Conflict(udp53.stdout, port53Options)) ||
    (tcp53.exitCode === 0 && hasRealPort53Conflict(tcp53.stdout, port53Options));

  if (port53Occupied) {
    warnings.push(
      'Port 53 is already bound on a non-loopback address on this host; configuring incusbr0 with raw.dnsmasq=port=0 (DHCP-only), default storage pool, and default profile devices to avoid dnsmasq EADDRINUSE conflicts.',
    );
  }

  const createBridgeCommand = port53Occupied
    ? {
        command: 'incus',
        args: [
          'network',
          'create',
          bridgeName,
          'ipv4.address=auto',
          'ipv4.nat=true',
          'ipv6.address=none',
          'raw.dnsmasq=port=0',
        ] as const,
      }
    : {
        command: 'incus',
        args: ['admin', 'init', '--minimal'] as const,
      };
  const deleteBridgeArgs = ['network', 'delete', bridgeName] as const;

  executableSteps.push({
    step: {
      id: 'incus-bridge',
      description: `Ensure Incus NAT bridge (${bridgeName}) is configured`,
      status: bridgeExists ? 'already_satisfied' : 'planned',
      command: formatCommand(createBridgeCommand.command, createBridgeCommand.args),
      rollbackCommand: formatCommand('incus', deleteBridgeArgs),
      details: bridgeExists
        ? [`Bridge "${bridgeName}" already exists.`]
        : [
            port53Occupied
              ? `Bridge "${bridgeName}" not found; port 53 conflict detected, planning DHCP-only bridge.`
              : `Bridge "${bridgeName}" not found; planning minimal Incus initialization.`,
          ],
    },
    ...(bridgeExists
      ? {}
      : {
          exec: createBridgeCommand,
          rollbackExec: { command: 'incus', args: deleteBridgeArgs },
        }),
  });

  // When port 53 is occupied and we skip `incus admin init --minimal`, ensure default storage pool
  // and default profile devices (root disk + eth0 nic) exist so `node init` can create VMs.
  if (port53Occupied) {
    const [storageCheck, profileDevicesCheck] = await Promise.all([
      runner('incus', ['storage', 'show', 'default']),
      runner('incus', ['profile', 'device', 'list', 'default']),
    ]);
    const storageExists =
      storageCheck.exitCode === 0 &&
      /(?:^name:\s*default\b|^driver:\s*\S+)/m.test(storageCheck.stdout);
    const profileDevicesOut = profileDevicesCheck.exitCode === 0 ? profileDevicesCheck.stdout : '';
    const hasRootDevice = /^root$/m.test(profileDevicesOut);
    const hasEth0Device = /^eth0$/m.test(profileDevicesOut);

    const createStorageArgs = ['storage', 'create', 'default', 'dir'] as const;
    const deleteStorageArgs = ['storage', 'delete', 'default'] as const;
    executableSteps.push({
      step: {
        id: 'incus-storage-pool',
        description: 'Ensure default Incus storage pool ("default") exists',
        status: storageExists ? 'already_satisfied' : 'planned',
        command: formatCommand('incus', createStorageArgs),
        rollbackCommand: formatCommand('incus', deleteStorageArgs),
        details: storageExists
          ? ['Default Incus storage pool "default" already exists.']
          : [
              'Creates default Incus storage pool required when skipping incus admin init --minimal.',
            ],
      },
      ...(storageExists
        ? {}
        : {
            exec: { command: 'incus', args: createStorageArgs },
            rollbackExec: { command: 'incus', args: deleteStorageArgs },
          }),
    });

    const addRootArgs = [
      'profile',
      'device',
      'add',
      'default',
      'root',
      'disk',
      'path=/',
      'pool=default',
    ] as const;
    const removeRootArgs = ['profile', 'device', 'remove', 'default', 'root'] as const;
    executableSteps.push({
      step: {
        id: 'incus-profile-root',
        description: 'Attach root disk device to Incus "default" profile',
        status: hasRootDevice ? 'already_satisfied' : 'planned',
        command: formatCommand('incus', addRootArgs),
        rollbackCommand: formatCommand('incus', removeRootArgs),
        details: hasRootDevice
          ? ['Incus "default" profile already has a "root" disk device.']
          : ['Attaches root disk (pool=default) to the "default" profile so VMs can boot.'],
      },
      ...(hasRootDevice
        ? {}
        : {
            exec: { command: 'incus', args: addRootArgs },
            rollbackExec: { command: 'incus', args: removeRootArgs },
          }),
    });

    const addEth0Args = [
      'profile',
      'device',
      'add',
      'default',
      'eth0',
      'nic',
      `network=${bridgeName}`,
      'name=eth0',
    ] as const;
    const removeEth0Args = ['profile', 'device', 'remove', 'default', 'eth0'] as const;
    executableSteps.push({
      step: {
        id: 'incus-profile-eth0',
        description: `Attach eth0 nic (${bridgeName}) to Incus "default" profile`,
        status: hasEth0Device ? 'already_satisfied' : 'planned',
        command: formatCommand('incus', addEth0Args),
        rollbackCommand: formatCommand('incus', removeEth0Args),
        details: hasEth0Device
          ? ['Incus "default" profile already has an "eth0" nic device.']
          : [`Attaches eth0 nic (${bridgeName}) to the "default" profile.`],
      },
      ...(hasEth0Device
        ? {}
        : {
            exec: { command: 'incus', args: addEth0Args },
            rollbackExec: { command: 'incus', args: removeEth0Args },
          }),
    });
  }

  // 7. ufw RFC1918 LAN-egress deny rules (MUST precede ufw route allow in on <bridge>).
  const ruleLines = getUfwRuleLines(ufwStatus.stdout);
  const escapedBridge = bridgeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const routeAllowIdx = findRuleIndex(
    ruleLines,
    new RegExp(`\\bALLOW\\s+FWD\\b.*\\b${escapedBridge}\\b`, 'i'),
  );
  const ufwHasExistingRules = ruleLines.length > 0;

  for (const cidr of RFC1918_CIDRS) {
    const escapedCidr = cidr.replace(/\./g, '\\.').replace(/\//g, '\\/');
    const denyIdx = findRuleIndex(
      ruleLines,
      new RegExp(`${escapedCidr}.*\\bDENY\\s+FWD\\b.*\\b${escapedBridge}\\b`, 'i'),
    );
    const properlyOrdered = denyIdx !== -1 && (routeAllowIdx === -1 || denyIdx < routeAllowIdx);

    const applyArgs = ufwHasExistingRules
      ? (['route', 'insert', '1', 'deny', 'in', 'on', bridgeName, 'to', cidr] as const)
      : (['route', 'deny', 'in', 'on', bridgeName, 'to', cidr] as const);
    const rollbackArgs = ['route', 'delete', 'deny', 'in', 'on', bridgeName, 'to', cidr] as const;

    executableSteps.push({
      step: {
        id: `ufw-deny-rfc1918-${cidr.split('.')[0]}`,
        description: `Block outbound RFC1918 LAN egress (${cidr}) from ${bridgeName} before route allow`,
        status: properlyOrdered ? 'already_satisfied' : 'planned',
        command: formatCommand('ufw', applyArgs),
        rollbackCommand: formatCommand('ufw', rollbackArgs),
        details: properlyOrdered
          ? [`DENY FWD rule for ${cidr} on ${bridgeName} is already present before route allow.`]
          : [
              ufwHasExistingRules
                ? `Will insert DENY FWD rule for ${cidr} on ${bridgeName} ahead of route allow.`
                : `ufw has 0 existing rules; will add DENY FWD rule for ${cidr} on ${bridgeName} before route allow.`,
            ],
      },
      ...(properlyOrdered
        ? {}
        : {
            exec: { command: 'ufw', args: applyArgs },
            rollbackExec: { command: 'ufw', args: rollbackArgs },
          }),
    });
  }

  // 8. Minimal DHCP (67/udp) and DNS (53) rules on incusbr0.
  const hasDhcpRule =
    findRuleIndex(ruleLines, new RegExp(`67/udp\\s+on\\s+${escapedBridge}\\s+ALLOW\\s+IN`, 'i')) !==
    -1;
  const dhcpApplyArgs = [
    'allow',
    'in',
    'on',
    bridgeName,
    'to',
    'any',
    'port',
    '67',
    'proto',
    'udp',
  ] as const;
  const dhcpRollbackArgs = [
    'delete',
    'allow',
    'in',
    'on',
    bridgeName,
    'to',
    'any',
    'port',
    '67',
    'proto',
    'udp',
  ] as const;

  executableSteps.push({
    step: {
      id: 'ufw-allow-dhcp',
      description: `Allow DHCP (67/udp) on ${bridgeName}`,
      status: hasDhcpRule ? 'already_satisfied' : 'planned',
      command: formatCommand('ufw', dhcpApplyArgs),
      rollbackCommand: formatCommand('ufw', dhcpRollbackArgs),
      details: hasDhcpRule
        ? [`DHCP rule on ${bridgeName} is already present.`]
        : [`Will allow UDP port 67 on ${bridgeName}.`],
    },
    ...(hasDhcpRule
      ? {}
      : {
          exec: { command: 'ufw', args: dhcpApplyArgs },
          rollbackExec: { command: 'ufw', args: dhcpRollbackArgs },
        }),
  });

  const hasDnsRule =
    findRuleIndex(
      ruleLines,
      new RegExp(`53(?:\\/(?:udp|tcp))?\\s+on\\s+${escapedBridge}\\s+ALLOW\\s+IN`, 'i'),
    ) !== -1;
  const dnsApplyArgs = ['allow', 'in', 'on', bridgeName, 'to', 'any', 'port', '53'] as const;
  const dnsRollbackArgs = [
    'delete',
    'allow',
    'in',
    'on',
    bridgeName,
    'to',
    'any',
    'port',
    '53',
  ] as const;

  executableSteps.push({
    step: {
      id: 'ufw-allow-dns',
      description: `Allow DNS (port 53) on ${bridgeName}`,
      status: hasDnsRule ? 'already_satisfied' : 'planned',
      command: formatCommand('ufw', dnsApplyArgs),
      rollbackCommand: formatCommand('ufw', dnsRollbackArgs),
      details: hasDnsRule
        ? [`DNS rule on ${bridgeName} is already present.`]
        : [`Will allow port 53 on ${bridgeName}.`],
    },
    ...(hasDnsRule
      ? {}
      : {
          exec: { command: 'ufw', args: dnsApplyArgs },
          rollbackExec: { command: 'ufw', args: dnsRollbackArgs },
        }),
  });

  // 9. General NAT route allow on incusbr0 (ALWAYS AFTER RFC1918 denies).
  const hasRouteAllow = routeAllowIdx !== -1;
  const routeAllowArgs = ['route', 'allow', 'in', 'on', bridgeName] as const;
  const routeAllowRollbackArgs = ['route', 'delete', 'allow', 'in', 'on', bridgeName] as const;

  executableSteps.push({
    step: {
      id: 'ufw-route-allow',
      description: `Allow NAT forwarding from ${bridgeName} (after RFC1918 deny rules)`,
      status: hasRouteAllow ? 'already_satisfied' : 'planned',
      command: formatCommand('ufw', routeAllowArgs),
      rollbackCommand: formatCommand('ufw', routeAllowRollbackArgs),
      details: hasRouteAllow
        ? [`NAT forwarding rule on ${bridgeName} is already present.`]
        : [`Will allow NAT forwarding from ${bridgeName} after RFC1918 egress deny rules.`],
    },
    ...(hasRouteAllow
      ? {}
      : {
          exec: { command: 'ufw', args: routeAllowArgs },
          rollbackExec: { command: 'ufw', args: routeAllowRollbackArgs },
        }),
  });

  const plannedSteps = executableSteps.filter((entry) => entry.step.status === 'planned');

  // Dry-run: return plan without executing any mutations.
  if (mode === 'dry-run') {
    const rollbackCommands = plannedSteps
      .map((entry) => entry.step.rollbackCommand)
      .filter((cmd): cmd is string => Boolean(cmd))
      .reverse();

    return {
      ok: true,
      schemaVersion: LIFECYCLE_SCHEMA_VERSION,
      command: 'host prepare',
      mode: 'dry-run',
      target: 'local-host',
      steps: executableSteps.map((entry) => entry.step),
      rollbackCommands,
      ...(warnings.length > 0 ? { warnings } : {}),
      operatorInstructions:
        plannedSteps.length > 0
          ? ['Review the planned changes above, then run with --apply as root to execute.']
          : ['Host already satisfies all Kraal prerequisites; no changes needed.'],
    };
  }

  // Apply mode: execute only planned steps; roll back applied steps on failure.
  const runRollback = async (
    entries: readonly ExecutablePlanStep[],
  ): Promise<ApplyRollbackSummary> => {
    const rollbackErrors: string[] = [];
    const rollbackExecutedCommands: string[] = [];
    for (const applied of [...entries].reverse()) {
      if (!applied.rollbackExec) {
        continue;
      }
      const cmdStr = formatCommand(applied.rollbackExec.command, applied.rollbackExec.args);
      rollbackExecutedCommands.push(cmdStr);
      const rbRes = await runner(applied.rollbackExec.command, applied.rollbackExec.args, {
        timeoutMs: 60_000,
      });
      if (rbRes.exitCode !== 0) {
        rollbackErrors.push(
          `${cmdStr}: ${sanitizeHostText(rbRes.stderr.trim() || `exit ${rbRes.exitCode}`)}`,
        );
      }
    }
    return {
      attempted: rollbackExecutedCommands.length > 0,
      succeeded: rollbackErrors.length === 0,
      commands: rollbackExecutedCommands,
      ...(rollbackErrors.length > 0 ? { errors: rollbackErrors } : {}),
    };
  };

  const appliedEntries: ExecutablePlanStep[] = [];
  const rollbackableEntries: ExecutablePlanStep[] = [];
  for (let i = 0; i < executableSteps.length; i += 1) {
    const entry = executableSteps[i]!;
    if (entry.step.status !== 'planned' || !entry.exec) {
      continue;
    }

    const res = await runner(entry.exec.command, entry.exec.args);
    if (res.exitCode !== 0) {
      entry.step.status = 'failed';
      const errDetail = sanitizeHostText(
        res.stderr.trim() || res.stdout.trim() || 'command failed',
      );
      entry.step.details = [
        ...(entry.step.details ?? []),
        `Failed (exit ${res.exitCode}): ${errDetail}`,
      ];

      for (let j = i + 1; j < executableSteps.length; j += 1) {
        const remaining = executableSteps[j]!;
        if (remaining.step.status === 'planned') {
          remaining.step.status = 'skipped';
        }
      }

      const rollback = await runRollback(rollbackableEntries);
      return buildErrorResult(
        mode,
        executableSteps.map((e) => e.step),
        {
          code: 'APPLY_FAILED',
          message: `Step "${entry.step.id}" failed (exit ${res.exitCode}): ${errDetail}`,
        },
        warnings,
        rollback,
      );
    }

    const ufwSkippedExisting =
      entry.exec.command === 'ufw' &&
      /skipping\s+(?:inserting|adding)\s+existing\s+rule/i.test(`${res.stdout}\n${res.stderr}`);
    entry.step.status = 'applied';
    appliedEntries.push(entry);
    if (!ufwSkippedExisting) {
      rollbackableEntries.push(entry);
    }
  }

  // Post-apply verification: re-read `ufw status numbered` when any ufw rule was mutated
  // and verify all RFC1918 deny rules actually precede any ALLOW FWD rule on the bridge.
  const mutatedUfw = appliedEntries.some((entry) => entry.step.id.startsWith('ufw-'));
  if (mutatedUfw) {
    const verifyRes = await runner('ufw', ['status', 'numbered'], { timeoutMs: 30_000 });
    if (verifyRes.exitCode !== 0) {
      const rollback = await runRollback(rollbackableEntries);
      return buildErrorResult(
        mode,
        executableSteps.map((e) => e.step),
        {
          code: 'UFW_RULE_ORDER_INVALID',
          message: `Post-apply verification failed: unable to read "ufw status numbered" (exit ${verifyRes.exitCode}).`,
        },
        warnings,
        rollback,
      );
    }
    const finalRules = getUfwRuleLines(verifyRes.stdout);
    const finalRouteAllowIdx = findRuleIndex(
      finalRules,
      new RegExp(`\\bALLOW\\s+FWD\\b.*\\b${escapedBridge}\\b`, 'i'),
    );
    const misorderedCidrs: string[] = [];
    for (const cidr of RFC1918_CIDRS) {
      const escapedCidr = cidr.replace(/\./g, '\\.').replace(/\//g, '\\/');
      const finalDenyIdx = findRuleIndex(
        finalRules,
        new RegExp(`${escapedCidr}.*\\bDENY\\s+FWD\\b.*\\b${escapedBridge}\\b`, 'i'),
      );
      const okOrder =
        finalDenyIdx !== -1 && (finalRouteAllowIdx === -1 || finalDenyIdx < finalRouteAllowIdx);
      if (!okOrder) {
        misorderedCidrs.push(cidr);
        const stepId = `ufw-deny-rfc1918-${cidr.split('.')[0]}`;
        const matching = executableSteps.find((e) => e.step.id === stepId);
        if (matching) {
          matching.step.status = 'failed';
          matching.step.details = [
            ...(matching.step.details ?? []),
            `Post-apply "ufw status numbered" check failed: DENY FWD rule for ${cidr} does not precede ALLOW FWD on ${bridgeName}. Delete the existing misordered rule and re-run.`,
          ];
        }
      }
    }
    if (misorderedCidrs.length > 0) {
      const rollback = await runRollback(rollbackableEntries);
      return buildErrorResult(
        mode,
        executableSteps.map((e) => e.step),
        {
          code: 'UFW_RULE_ORDER_INVALID',
          message: `Post-apply ufw rule-order verification failed for ${misorderedCidrs.join(', ')}: DENY FWD rules must precede ALLOW FWD on ${bridgeName} (ufw skips inserting duplicate rules). Delete the misordered rule(s) first and re-run.`,
        },
        warnings,
        rollback,
      );
    }
  }

  const rollbackCommands = appliedEntries
    .map((entry) => entry.step.rollbackCommand)
    .filter((cmd): cmd is string => Boolean(cmd))
    .reverse();

  return {
    ok: true,
    schemaVersion: LIFECYCLE_SCHEMA_VERSION,
    command: 'host prepare',
    mode: 'apply',
    target: 'local-host',
    steps: executableSteps.map((entry) => entry.step),
    rollbackCommands,
    ...(warnings.length > 0 ? { warnings } : {}),
    operatorInstructions:
      appliedEntries.length > 0
        ? ['Host prerequisites applied. Run "kraalctl node init <name>" to initialize a node.']
        : ['Host already satisfies all Kraal prerequisites; 0 mutations performed.'],
  };
}

export function exitCodeForHostPrepare(result: HostPrepareResult): number {
  return result.ok ? 0 : 1;
}

export function formatHostPrepareJson(result: HostPrepareResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}

export function formatHostPrepareHuman(result: HostPrepareResult): string {
  const lines: string[] = [];
  lines.push(`kraalctl host prepare (${result.mode}) — target: ${result.target}`);
  lines.push('');

  if (result.steps.length > 0) {
    lines.push('Steps:');
    for (const step of result.steps) {
      lines.push(`  [${step.status.toUpperCase()}] ${step.id}: ${step.description}`);
      if (step.command && step.status !== 'already_satisfied') {
        lines.push(`    cmd: ${step.command}`);
      }
      if (step.rollbackCommand && step.status !== 'already_satisfied') {
        lines.push(`    undo: ${step.rollbackCommand}`);
      }
      if (step.details) {
        for (const detail of step.details) {
          lines.push(`    - ${detail}`);
        }
      }
    }
    lines.push('');
  }

  if (result.warnings && result.warnings.length > 0) {
    lines.push('Warnings:');
    for (const warning of result.warnings) {
      lines.push(`  - ${warning}`);
    }
    lines.push('');
  }

  if (result.rollbackCommands.length > 0) {
    lines.push('Undo / Rollback commands:');
    for (const cmd of result.rollbackCommands) {
      lines.push(`  ${cmd}`);
    }
    lines.push('');
  }

  if (result.rollback && result.rollback.attempted) {
    lines.push(
      `Rollback: ${result.rollback.succeeded ? 'SUCCEEDED' : 'PARTIAL/FAILED'} (${result.rollback.commands.length} command(s))`,
    );
    if (result.rollback.errors) {
      for (const err of result.rollback.errors) {
        lines.push(`  - ${err}`);
      }
    }
    lines.push('');
  }

  if (result.operatorInstructions && result.operatorInstructions.length > 0) {
    lines.push('Next steps:');
    for (const instruction of result.operatorInstructions) {
      lines.push(`  ${instruction}`);
    }
    lines.push('');
  }

  if (!result.ok && result.error) {
    lines.push(`Error [${result.error.code}]: ${result.error.message}`);
  } else {
    lines.push(`Result: OK (${result.mode})`);
  }

  return `${lines.join('\n')}\n`;
}
