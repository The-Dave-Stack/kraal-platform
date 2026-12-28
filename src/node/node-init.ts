import { randomBytes } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { assertValidNodeName } from '../hc/runner.js';
import type { HcRunner } from '../hc/runner.js';
import { defaultLocalCommandRunner } from './host-prepare.js';
import type { LocalCommandRunner } from './host-prepare.js';
import { LIFECYCLE_SCHEMA_VERSION } from './lifecycle-types.js';
import type {
  ApplyResult,
  ApplyRollbackSummary,
  LifecycleErrorDetail,
  LifecycleMode,
  NodeInitType,
  PlanStep,
} from './lifecycle-types.js';
import {
  NODE_REGISTRY_ERROR_CODES,
  NODE_REGISTRY_SCHEMA_VERSION,
  loadNodeRegistry,
  resolveNodeRegistryPath,
  validateNodeRegistry,
} from './registry.js';
import type { NodeRegistry } from './registry.js';

export interface NodeInitRunOptions {
  node: string;
  type?: NodeInitType;
  apply?: boolean;
  nodesFile?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  runner?: LocalCommandRunner;
  hc?: HcRunner;
}

export interface NodeInitResult extends ApplyResult {
  nodeType: NodeInitType;
  rollbackCommands: string[];
  operatorInstructions: string[];
  warnings?: string[];
}

interface ExecutableNodeInitStep {
  step: PlanStep;
  execute?: () => Promise<{ ok: boolean; error?: string; needsRollback?: boolean }>;
  rollback?: () => Promise<{ ok: boolean; command: string; error?: string }>;
}

const HOME_PATH_RE = /\/(?:home|Users)\/[A-Za-z0-9._-]+/g;
const SECRET_TOKEN_RE =
  /\b(?:ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,})\b/g;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?\b/g;

export function sanitizeNodeInitText(text: string): string {
  return text
    .replace(HOME_PATH_RE, '~')
    .replace(SECRET_TOKEN_RE, '<redacted>')
    .replace(BEARER_TOKEN_RE, 'Bearer <redacted>')
    .replace(IPV4_RE, '<redacted-ip>');
}

function buildOperatorInstructions(node: string): string[] {
  return [
    'Zero secrets, tokens, or private keys were copied to the node. Authenticate directly on the node:',
    `  hc exec --on ${node} -- gh auth login`,
    `  hc exec --on ${node} -- agy login`,
    `  hc exec --on ${node} -- claude login`,
    `Then verify readiness with: kraalctl node check ${node}`,
  ];
}

function buildCloudInitUserData(node: string): string {
  return [
    '#cloud-config',
    `hostname: ${node}`,
    'ssh_pwauth: false',
    'package_update: false',
    'users:',
    '  - name: kraal',
    '    shell: /bin/bash',
    '    lock_passwd: true',
    '  - name: kraal-admin',
    '    shell: /bin/bash',
    '    groups: [sudo]',
    '    sudo: ALL=(ALL) NOPASSWD:ALL',
    '    lock_passwd: true',
  ].join('\n');
}

function parseHcRegisteredNodes(stdout: string): Set<string> {
  const names = new Set<string>();
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return names;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const list: unknown[] = Array.isArray(parsed)
      ? parsed
      : typeof parsed === 'object' &&
          parsed !== null &&
          Array.isArray((parsed as { machines?: unknown }).machines)
        ? (parsed as { machines: unknown[] }).machines
        : [];
    for (const item of list) {
      if (typeof item === 'object' && item !== null) {
        const name = (item as { name?: unknown }).name;
        if (typeof name === 'string' && name.length > 0) {
          names.add(name);
        }
      }
    }
  } catch {
    // Ignore malformed hc machine ls output; treat as unregistered.
  }
  return names;
}

export async function writeNodeRegistryAtomic(
  registryPath: string,
  registry: NodeRegistry,
): Promise<void> {
  const validated = validateNodeRegistry(registry);
  if (!validated.ok) {
    throw new Error(validated.error.message);
  }
  const dir = dirname(registryPath);
  await mkdir(dir, { recursive: true });
  const tmpName = `.nodes.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = join(dir, tmpName);
  const serialized = `${JSON.stringify(validated.registry, null, 2)}\n`;
  try {
    await writeFile(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    await rename(tmpPath, registryPath);
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err;
  }
}

function buildErrorResult(
  node: string,
  nodeType: NodeInitType,
  mode: LifecycleMode,
  steps: PlanStep[],
  error: LifecycleErrorDetail,
  warnings: string[],
  rollback?: ApplyRollbackSummary,
): NodeInitResult {
  const rollbackCommands = steps
    .filter((s) => (s.status === 'planned' || s.status === 'applied') && s.rollbackCommand)
    .map((s) => s.rollbackCommand!)
    .reverse();

  const isInvalidName = error.code === 'INVALID_NODE_NAME';
  return {
    ok: false,
    schemaVersion: LIFECYCLE_SCHEMA_VERSION,
    command: 'node init',
    mode,
    target: sanitizeNodeInitText(node),
    nodeType,
    steps,
    rollbackCommands,
    operatorInstructions: isInvalidName ? [] : buildOperatorInstructions(node),
    ...(rollback !== undefined ? { rollback } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    error: {
      code: error.code,
      message: sanitizeNodeInitText(error.message),
    },
  };
}

export async function runNodeInit(options: NodeInitRunOptions): Promise<NodeInitResult> {
  const mode: LifecycleMode = options.apply ? 'apply' : 'dry-run';
  const nodeType: NodeInitType = options.type ?? 'incus';
  const warnings: string[] = [];

  if (nodeType !== 'incus' && nodeType !== 'native') {
    return buildErrorResult(
      options.node,
      'incus',
      mode,
      [],
      {
        code: 'INVALID_NODE_TYPE',
        message: `Invalid node type "${String(nodeType)}": expected "incus" or "native".`,
      },
      warnings,
    );
  }

  try {
    assertValidNodeName(options.node);
  } catch (err) {
    return buildErrorResult(
      options.node,
      nodeType,
      mode,
      [],
      {
        code: 'INVALID_NODE_NAME',
        message: err instanceof Error ? err.message : `Invalid node name "${options.node}".`,
      },
      warnings,
    );
  }

  const node = options.node;
  const runner = options.runner ?? defaultLocalCommandRunner;

  const registryLoadOptions = {
    ...(options.nodesFile !== undefined ? { nodesFile: options.nodesFile } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  };
  const registryPath = resolveNodeRegistryPath(registryLoadOptions);
  const loadedRegistry = await loadNodeRegistry(registryLoadOptions);

  if (!loadedRegistry.ok && loadedRegistry.error.code === NODE_REGISTRY_ERROR_CODES.INVALID) {
    return buildErrorResult(
      node,
      nodeType,
      mode,
      [],
      {
        code: loadedRegistry.error.code,
        message: `${loadedRegistry.error.message} Refusing to clobber invalid nodes.json.`,
      },
      warnings,
    );
  }

  const existingRegistry: NodeRegistry = loadedRegistry.ok
    ? loadedRegistry.registry
    : { schemaVersion: NODE_REGISTRY_SCHEMA_VERSION, nodes: [] };

  const alreadyInRegistry = existingRegistry.nodes.some((entry) => entry.name === node);

  // Check if node is already registered in hc (best-effort read-only check).
  let alreadyInHc = false;
  if (options.hc) {
    try {
      const machineLs = await options.hc.machineLs();
      if (machineLs.exitCode === 0) {
        alreadyInHc = parseHcRegisteredNodes(machineLs.stdout).has(node);
      }
    } catch {
      // Treat unreachable hc as unregistered during planning.
    }
  } else {
    const machineLs = await runner('hc', ['machine', 'ls', '--json']);
    if (machineLs.exitCode === 0) {
      alreadyInHc = parseHcRegisteredNodes(machineLs.stdout).has(node);
    }
  }

  const executableSteps: ExecutableNodeInitStep[] = [];

  const runCmd = async (
    command: string,
    args: readonly string[],
  ): Promise<{ ok: boolean; error?: string }> => {
    const res = await runner(command, args);
    if (res.exitCode === 0) {
      return { ok: true };
    }
    return {
      ok: false,
      error: sanitizeNodeInitText(res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`),
    };
  };

  if (nodeType === 'incus') {
    const incusCheck = await runner('incus', ['--version']);
    if (mode === 'apply' && incusCheck.exitCode !== 0) {
      return buildErrorResult(
        node,
        nodeType,
        mode,
        [],
        {
          code: 'MISSING_DEPENDENCY',
          message:
            'Incus binary ("incus") is not installed or not reachable in PATH. Run "kraalctl host prepare" first.',
        },
        warnings,
      );
    }

    let vmExists = false;
    if (incusCheck.exitCode === 0) {
      const vmInfo = await runner('incus', ['info', node]);
      vmExists = vmInfo.exitCode === 0;
    } else {
      warnings.push(
        'Incus binary ("incus") was not detected locally; dry-run plan assumes VM does not yet exist.',
      );
    }

    const userData = buildCloudInitUserData(node);
    executableSteps.push({
      step: {
        id: 'incus-vm-create',
        description:
          'Create and start Ubuntu 24.04 Incus VM with two-user least-privilege cloud-init (kraal unprivileged, kraal-admin sudo)',
        status: vmExists ? 'already_satisfied' : 'planned',
        command: `incus init images:ubuntu/24.04/cloud ${node} --vm -c limits.cpu=4 -c limits.memory=6GiB && incus config device override ${node} root size=40GiB size.state=80GiB && incus start ${node}`,
        rollbackCommand: `incus delete -f ${node}`,
        details: vmExists
          ? [`Incus VM "${node}" already exists.`]
          : [
              'Provisions unprivileged "kraal" user (no sudo, no docker) and "kraal-admin" operator user (with sudo).',
              'Sets root disk size=40GiB and size.state=80GiB (2x size for Btrfs VM safety).',
            ],
      },
      ...(vmExists
        ? {}
        : {
            execute: async () => {
              const initRes = await runCmd('incus', [
                'init',
                'images:ubuntu/24.04/cloud',
                node,
                '--vm',
                '-c',
                'limits.cpu=4',
                '-c',
                'limits.memory=6GiB',
                '-c',
                `cloud-init.user-data=${userData}`,
              ]);
              if (!initRes.ok) return initRes;

              const diskRes = await runCmd('incus', [
                'config',
                'device',
                'override',
                node,
                'root',
                'size=40GiB',
                'size.state=80GiB',
              ]);
              if (!diskRes.ok) return { ...diskRes, needsRollback: true };

              const startRes = await runCmd('incus', ['start', node]);
              if (!startRes.ok) return { ...startRes, needsRollback: true };
              return startRes;
            },
            rollback: async () => {
              const res = await runCmd('incus', ['delete', '-f', node]);
              return {
                ok: res.ok,
                command: `incus delete -f ${node}`,
                ...(res.error ? { error: res.error } : {}),
              };
            },
          }),
    });

    executableSteps.push({
      step: {
        id: 'cloud-init-wait',
        description: 'Wait for cloud-init provisioning to complete inside the VM',
        status: vmExists ? 'already_satisfied' : 'planned',
        command: `incus exec ${node} -- cloud-init status --wait`,
        details: vmExists
          ? [`VM "${node}" already provisioned.`]
          : ['Ensures users and base networking are ready before package setup.'],
      },
      ...(vmExists
        ? {}
        : {
            execute: () => runCmd('incus', ['exec', node, '--', 'cloud-init', 'status', '--wait']),
          }),
    });

    const sshHardeningCmd =
      "apt-get update && apt-get install -y openssh-server git gh jq curl build-essential ca-certificates gnupg unzip && printf 'PasswordAuthentication no\\nKbdInteractiveAuthentication no\\nPermitRootLogin no\\nPubkeyAuthentication yes\\n' > /etc/ssh/sshd_config.d/99-kraal.conf && (systemctl reload ssh || systemctl reload sshd)";
    executableSteps.push({
      step: {
        id: 'ssh-hardening',
        description:
          'Install base packages and write hardened key-only SSH config (/etc/ssh/sshd_config.d/99-kraal.conf)',
        status: 'planned',
        command: `incus exec ${node} -- sh -c "${sshHardeningCmd}"`,
        rollbackCommand: `incus exec ${node} -- rm -f /etc/ssh/sshd_config.d/99-kraal.conf`,
        details: [
          'Enforces PasswordAuthentication no, KbdInteractiveAuthentication no, PermitRootLogin no, PubkeyAuthentication yes.',
        ],
      },
      execute: () => runCmd('incus', ['exec', node, '--', 'sh', '-c', sshHardeningCmd]),
      rollback: async () => {
        const res = await runCmd('incus', [
          'exec',
          node,
          '--',
          'rm',
          '-f',
          '/etc/ssh/sshd_config.d/99-kraal.conf',
        ]);
        return {
          ok: res.ok,
          command: `incus exec ${node} -- rm -f /etc/ssh/sshd_config.d/99-kraal.conf`,
          ...(res.error ? { error: res.error } : {}),
        };
      },
    });

    // Must run BEFORE SSH bootstrap / hc registration so cloud-init's lock_passwd: true ('!') does not block pubkey SSH.
    const unlockShadowCmd = "usermod -p '*' kraal && usermod -p '*' kraal-admin";
    executableSteps.push({
      step: {
        id: 'unlock-shadow-for-pubkey',
        description:
          "Set shadow password field to '*' for kraal and kraal-admin before SSH bootstrap (prevents cloud-init '!' pubkey lockout)",
        status: 'planned',
        command: `incus exec ${node} -- sh -c "${unlockShadowCmd}"`,
        rollbackCommand: `incus exec ${node} -- sh -c "usermod -p '!' kraal && usermod -p '!' kraal-admin"`,
        details: [
          "Runs usermod -p '*' kraal and usermod -p '*' kraal-admin before SSH/hc bootstrap.",
          'Password authentication remains disabled while public-key authentication succeeds.',
        ],
      },
      execute: () => runCmd('incus', ['exec', node, '--', 'sh', '-c', unlockShadowCmd]),
      rollback: async () => {
        const res = await runCmd('incus', [
          'exec',
          node,
          '--',
          'sh',
          '-c',
          "usermod -p '!' kraal && usermod -p '!' kraal-admin",
        ]);
        return {
          ok: res.ok,
          command: `incus exec ${node} -- sh -c "usermod -p '!' kraal && usermod -p '!' kraal-admin"`,
          ...(res.error ? { error: res.error } : {}),
        };
      },
    });

    const sysctlCmd =
      "printf 'kernel.apparmor_restrict_unprivileged_userns = 1\\n' > /etc/sysctl.d/99-kraal-userns.conf && sysctl --system";
    executableSteps.push({
      step: {
        id: 'apparmor-userns-sysctl',
        description:
          'Persist kernel.apparmor_restrict_unprivileged_userns = 1 in /etc/sysctl.d/99-kraal-userns.conf',
        status: 'planned',
        command: `incus exec ${node} -- sh -c "${sysctlCmd}"`,
        rollbackCommand: `incus exec ${node} -- sh -c "rm -f /etc/sysctl.d/99-kraal-userns.conf && sysctl --system"`,
        details: ['Keeps local hc Unix socket reachable for harness sessions inside the VM.'],
      },
      execute: () => runCmd('incus', ['exec', node, '--', 'sh', '-c', sysctlCmd]),
      rollback: async () => {
        const res = await runCmd('incus', [
          'exec',
          node,
          '--',
          'sh',
          '-c',
          'rm -f /etc/sysctl.d/99-kraal-userns.conf && sysctl --system',
        ]);
        return {
          ok: res.ok,
          command: `incus exec ${node} -- sh -c "rm -f /etc/sysctl.d/99-kraal-userns.conf && sysctl --system"`,
          ...(res.error ? { error: res.error } : {}),
        };
      },
    });

    // Must run BEFORE first hc startup so hc binds under /run/user/<uid>/ instead of ~/.local/state/.
    executableSteps.push({
      step: {
        id: 'enable-linger',
        description: 'Enable systemd user lingering for kraal before first hc startup',
        status: 'planned',
        command: `incus exec ${node} -- loginctl enable-linger kraal`,
        rollbackCommand: `incus exec ${node} -- loginctl disable-linger kraal`,
        details: ['Must run before hc machine add --install so hc binds under /run/user/<uid>/.'],
      },
      execute: () => runCmd('incus', ['exec', node, '--', 'loginctl', 'enable-linger', 'kraal']),
      rollback: async () => {
        const res = await runCmd('incus', [
          'exec',
          node,
          '--',
          'loginctl',
          'disable-linger',
          'kraal',
        ]);
        return {
          ok: res.ok,
          command: `incus exec ${node} -- loginctl disable-linger kraal`,
          ...(res.error ? { error: res.error } : {}),
        };
      },
    });

    const toolchainCmd =
      'curl -fsSL https://mise.run | sh && ~/.local/bin/mise use -g node@26 pnpm@latest && mkdir -p ~/.local/bin && for b in node npm npx pnpm pnpx corepack; do ln -sf ~/.local/share/mise/shims/"$b" ~/.local/bin/"$b"; done';
    executableSteps.push({
      step: {
        id: 'toolchain-node26',
        description:
          'Install mise, Node 26 LTS, and pnpm as kraal and symlink shims into ~/.local/bin/',
        status: 'planned',
        command: `incus exec ${node} -- su - kraal -c '${toolchainCmd}'`,
        details: [
          'Symlinks node, npm, npx, pnpm, pnpx, and corepack into ~/.local/bin/ for non-interactive hc exec PATH.',
        ],
      },
      execute: () => runCmd('incus', ['exec', node, '--', 'su', '-', 'kraal', '-c', toolchainCmd]),
    });
  } else {
    // Native Linux host provisioning (no Incus VM creation or cloud-init steps).
    const nativeVerifyCmd =
      "id kraal && ! id -Gn kraal | grep -Eq '\\b(sudo|wheel|docker|incus-admin|lxd|disk|libvirt)\\b' && test -f /etc/ssh/sshd_config.d/99-kraal.conf";
    executableSteps.push({
      step: {
        id: 'verify-two-user-layout',
        description:
          'Verify two-user least-privilege layout (kraal unprivileged without sudo/docker, kraal-admin sudo) and hardened key-only SSH',
        status: 'planned',
        command: `ssh ${node} "${nativeVerifyCmd}"`,
        details: [
          'Native node mode: skips Incus VM creation and cloud-init.',
          'Verifies kraal has no root-equivalent groups and key-only SSH hardening is present.',
        ],
      },
      execute: () => runCmd('ssh', [node, nativeVerifyCmd]),
    });

    const nativeUnlockCmd = "usermod -p '*' kraal && usermod -p '*' kraal-admin";
    executableSteps.push({
      step: {
        id: 'unlock-shadow-for-pubkey',
        description:
          "Ensure shadow password field is '*' (not '!') for kraal and kraal-admin where applicable before SSH bootstrap",
        status: 'planned',
        command: `ssh ${node} "${nativeUnlockCmd}"`,
        rollbackCommand: `ssh ${node} "usermod -p '!' kraal && usermod -p '!' kraal-admin"`,
        details: ["Prevents locked-account ('!') rejections during public-key SSH authentication."],
      },
      execute: () => runCmd('ssh', [node, nativeUnlockCmd]),
      rollback: async () => {
        const res = await runCmd('ssh', [
          node,
          "usermod -p '!' kraal && usermod -p '!' kraal-admin",
        ]);
        return {
          ok: res.ok,
          command: `ssh ${node} "usermod -p '!' kraal && usermod -p '!' kraal-admin"`,
          ...(res.error ? { error: res.error } : {}),
        };
      },
    });

    executableSteps.push({
      step: {
        id: 'enable-linger',
        description: 'Enable systemd user lingering for kraal before first hc startup',
        status: 'planned',
        command: `ssh ${node} "loginctl enable-linger kraal"`,
        rollbackCommand: `ssh ${node} "loginctl disable-linger kraal"`,
        details: ['Must run before hc machine add --install so hc binds under /run/user/<uid>/.'],
      },
      execute: () => runCmd('ssh', [node, 'loginctl enable-linger kraal']),
      rollback: async () => {
        const res = await runCmd('ssh', [node, 'loginctl disable-linger kraal']);
        return {
          ok: res.ok,
          command: `ssh ${node} "loginctl disable-linger kraal"`,
          ...(res.error ? { error: res.error } : {}),
        };
      },
    });

    const nativeToolchainCmd =
      'curl -fsSL https://mise.run | sh && ~/.local/bin/mise use -g node@26 pnpm@latest && mkdir -p ~/.local/bin && for b in node npm npx pnpm pnpx corepack; do ln -sf ~/.local/share/mise/shims/"$b" ~/.local/bin/"$b"; done';
    executableSteps.push({
      step: {
        id: 'toolchain-node26',
        description: 'Install mise, Node 26 LTS, and pnpm and symlink shims into ~/.local/bin/',
        status: 'planned',
        command: `ssh ${node} '${nativeToolchainCmd}'`,
        details: [
          'Symlinks node, npm, npx, pnpm, pnpx, and corepack into ~/.local/bin/ for non-interactive hc exec PATH.',
        ],
      },
      execute: () => runCmd('ssh', [node, nativeToolchainCmd]),
    });
  }

  // Register node with local herdr-core (hc) AFTER linger is enabled.
  executableSteps.push({
    step: {
      id: 'hc-machine-register',
      description: `Register node "${node}" with local herdr-core (hc machine add --install)`,
      status: alreadyInHc ? 'already_satisfied' : 'planned',
      command: `hc machine add --name ${node} --install`,
      rollbackCommand: `hc machine rm ${node}`,
      details: alreadyInHc
        ? [`Node "${node}" is already registered in local hc.`]
        : ['Installs and connects hc on the node over SSH stdio transport.'],
    },
    ...(alreadyInHc
      ? {}
      : {
          execute: () => runCmd('hc', ['machine', 'add', '--name', node, '--install']),
          rollback: async () => {
            const res = await runCmd('hc', ['machine', 'rm', node]);
            return {
              ok: res.ok,
              command: `hc machine rm ${node}`,
              ...(res.error ? { error: res.error } : {}),
            };
          },
        }),
  });

  // Register node in Kraal node registry (~/.config/kraal/nodes.json).
  executableSteps.push({
    step: {
      id: 'register-node',
      description: `Register node "${node}" in Kraal node registry (~/.config/kraal/nodes.json)`,
      status: alreadyInRegistry ? 'already_satisfied' : 'planned',
      command: `register "${node}" in ~/.config/kraal/nodes.json`,
      details: alreadyInRegistry
        ? [
            `Node "${node}" is already registered in Kraal node registry; preserving existing entry without duplicating or overwriting.`,
          ]
        : ['Atomically updates Kraal node registry (temp file + rename) with schemaVersion "1".'],
    },
    ...(alreadyInRegistry
      ? {}
      : {
          execute: async () => {
            const updated: NodeRegistry = {
              schemaVersion: NODE_REGISTRY_SCHEMA_VERSION,
              nodes: [...existingRegistry.nodes, { name: node }],
            };
            try {
              await writeNodeRegistryAtomic(registryPath, updated);
              return { ok: true };
            } catch (err) {
              return {
                ok: false,
                error: sanitizeNodeInitText(
                  err instanceof Error ? err.message : 'Failed to write node registry',
                ),
              };
            }
          },
          rollback: async () => {
            try {
              await writeNodeRegistryAtomic(registryPath, existingRegistry);
              return { ok: true, command: `restore ~/.config/kraal/nodes.json` };
            } catch (err) {
              return {
                ok: false,
                command: `restore ~/.config/kraal/nodes.json`,
                error: sanitizeNodeInitText(
                  err instanceof Error ? err.message : 'Failed to restore node registry',
                ),
              };
            }
          },
        }),
  });

  const plannedSteps = executableSteps.filter((entry) => entry.step.status === 'planned');

  if (mode === 'dry-run') {
    const rollbackCommands = plannedSteps
      .map((entry) => entry.step.rollbackCommand)
      .filter((cmd): cmd is string => Boolean(cmd))
      .reverse();

    return {
      ok: true,
      schemaVersion: LIFECYCLE_SCHEMA_VERSION,
      command: 'node init',
      mode: 'dry-run',
      target: node,
      nodeType,
      steps: executableSteps.map((entry) => entry.step),
      rollbackCommands,
      operatorInstructions: buildOperatorInstructions(node),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  // Apply mode: execute planned steps sequentially; roll back applied steps on failure.
  const appliedEntries: ExecutableNodeInitStep[] = [];
  for (let i = 0; i < executableSteps.length; i += 1) {
    const entry = executableSteps[i]!;
    if (entry.step.status !== 'planned' || !entry.execute) {
      continue;
    }

    const res = await entry.execute();
    if (!res.ok) {
      entry.step.status = 'failed';
      const detail = sanitizeNodeInitText(res.error ?? 'step failed');
      entry.step.details = [...(entry.step.details ?? []), `Failed: ${detail}`];

      if (res.needsRollback && entry.rollback) {
        appliedEntries.push(entry);
      }

      for (let j = i + 1; j < executableSteps.length; j += 1) {
        const remaining = executableSteps[j]!;
        if (remaining.step.status === 'planned') {
          remaining.step.status = 'skipped';
        }
      }

      const rollbackCommands: string[] = [];
      const rollbackErrors: string[] = [];
      for (const applied of [...appliedEntries].reverse()) {
        if (!applied.rollback) {
          continue;
        }
        const rb = await applied.rollback();
        rollbackCommands.push(rb.command);
        if (!rb.ok) {
          rollbackErrors.push(`${rb.command}: ${rb.error ?? 'rollback failed'}`);
        }
      }

      const rollback: ApplyRollbackSummary = {
        attempted: rollbackCommands.length > 0,
        succeeded: rollbackErrors.length === 0,
        commands: rollbackCommands,
        ...(rollbackErrors.length > 0 ? { errors: rollbackErrors } : {}),
      };

      return buildErrorResult(
        node,
        nodeType,
        mode,
        executableSteps.map((e) => e.step),
        {
          code: 'APPLY_FAILED',
          message: `Step "${entry.step.id}" failed: ${detail}`,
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
    command: 'node init',
    mode: 'apply',
    target: node,
    nodeType,
    steps: executableSteps.map((entry) => entry.step),
    rollbackCommands,
    operatorInstructions: buildOperatorInstructions(node),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export function exitCodeForNodeInit(result: NodeInitResult): number {
  if (result.ok) {
    return 0;
  }
  if (result.error?.code === 'INVALID_NODE_NAME' || result.error?.code === 'INVALID_NODE_TYPE') {
    return 2;
  }
  return 1;
}

export function formatNodeInitJson(result: NodeInitResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}

export function formatNodeInitHuman(result: NodeInitResult): string {
  const lines: string[] = [];
  lines.push(
    `kraalctl node init (${result.mode}, type: ${result.nodeType}) — target: ${result.target}`,
  );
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

  if (result.operatorInstructions.length > 0) {
    lines.push('Operator auth instructions (zero secrets copied):');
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
