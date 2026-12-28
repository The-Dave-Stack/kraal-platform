import { execFile } from 'node:child_process';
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

export type LocalCommandRunner = (
  command: string,
  args: readonly string[],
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

export function defaultLocalCommandRunner(
  command: string,
  args: readonly string[],
): Promise<LocalCommandResult> {
  return new Promise<LocalCommandResult>((resolve) => {
    execFile(command, [...args], { encoding: 'utf8', timeout: 30_000 }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ stdout, stderr, exitCode: 0 });
        return;
      }
      const errCode = (error as NodeJS.ErrnoException).code;
      const exitCode = typeof errCode === 'number' ? errCode : errCode === 'ENOENT' ? 127 : 1;
      resolve({
        stdout,
        stderr: stderr || error.message,
        exitCode,
      });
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
        !/^--+$/.test(line),
    );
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
  const port53Occupied =
    (udp53.exitCode === 0 && udp53.stdout.trim().length > 0) ||
    (tcp53.exitCode === 0 && tcp53.stdout.trim().length > 0);

  if (port53Occupied) {
    warnings.push(
      'Port 53 is already bound on this host; configuring incusbr0 with raw.dnsmasq=port=0 (DHCP-only) to avoid dnsmasq EADDRINUSE conflicts.',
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

  // 7. ufw RFC1918 LAN-egress deny rules (MUST precede ufw route allow in on <bridge>).
  const ruleLines = getUfwRuleLines(ufwStatus.stdout);
  const escapedBridge = bridgeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const routeAllowIdx = findRuleIndex(
    ruleLines,
    new RegExp(`\\bALLOW\\s+FWD\\b.*\\b${escapedBridge}\\b`, 'i'),
  );

  for (const cidr of RFC1918_CIDRS) {
    const escapedCidr = cidr.replace(/\./g, '\\.').replace(/\//g, '\\/');
    const denyIdx = findRuleIndex(
      ruleLines,
      new RegExp(`${escapedCidr}.*\\bDENY\\s+FWD\\b.*\\b${escapedBridge}\\b`, 'i'),
    );
    const properlyOrdered = denyIdx !== -1 && (routeAllowIdx === -1 || denyIdx < routeAllowIdx);

    const applyArgs = ['route', 'insert', '1', 'deny', 'in', 'on', bridgeName, 'to', cidr] as const;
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
          : [`Will insert DENY FWD rule for ${cidr} on ${bridgeName} ahead of route allow.`],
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
  const appliedEntries: ExecutablePlanStep[] = [];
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

      const rollbackErrors: string[] = [];
      const rollbackExecutedCommands: string[] = [];
      for (const applied of [...appliedEntries].reverse()) {
        if (!applied.rollbackExec) {
          continue;
        }
        const cmdStr = formatCommand(applied.rollbackExec.command, applied.rollbackExec.args);
        rollbackExecutedCommands.push(cmdStr);
        const rbRes = await runner(applied.rollbackExec.command, applied.rollbackExec.args);
        if (rbRes.exitCode !== 0) {
          rollbackErrors.push(
            `${cmdStr}: ${sanitizeHostText(rbRes.stderr.trim() || `exit ${rbRes.exitCode}`)}`,
          );
        }
      }

      const rollback: ApplyRollbackSummary = {
        attempted: rollbackExecutedCommands.length > 0,
        succeeded: rollbackErrors.length === 0,
        commands: rollbackExecutedCommands,
        ...(rollbackErrors.length > 0 ? { errors: rollbackErrors } : {}),
      };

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

    entry.step.status = 'applied';
    appliedEntries.push(entry);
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
