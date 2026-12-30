import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { assertValidNodeName } from '../hc/runner.js';
import type { HcRunner } from '../hc/runner.js';
import { redactSecrets } from './checks/utils.js';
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

export const NODE_INIT_TIMEOUTS = {
  probe: 30_000,
  incusInit: 900_000,
  incusStart: 120_000,
  vmAgentWait: 90_000,
  vmAgentPollInterval: 3_000,
  vmAgentProbe: 5_000,
  cloudInitWait: 600_000,
  sshHardening: 600_000,
  toolchain: 600_000,
  hcMachineAdd: 300_000,
  rollback: 60_000,
} as const;

export interface NodeInitRunOptions {
  node: string;
  type?: NodeInitType;
  apply?: boolean;
  nodesFile?: string;
  target?: string;
  via?: string;
  sshPubkey?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  runner?: LocalCommandRunner;
  hc?: HcRunner;
  vmAgentWaitMs?: number;
  vmAgentPollIntervalMs?: number;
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

interface ExistingNodeState {
  sshHardened: boolean;
  sshConfExists: boolean;
  kraalShadowUnlocked: boolean;
  adminShadowUnlocked: boolean;
  sysctlConfigured: boolean;
  lingerEnabled: boolean;
  toolchainInstalled: boolean;
}

const DEFAULT_EXISTING_NODE_STATE: ExistingNodeState = {
  sshHardened: false,
  sshConfExists: false,
  kraalShadowUnlocked: false,
  adminShadowUnlocked: false,
  sysctlConfigured: false,
  lingerEnabled: false,
  toolchainInstalled: false,
};

const SSH_PUBKEY_LINE_PATTERN =
  /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+[A-Za-z0-9+/=]{16,}(?:\s+[^\r\n]*)?$/;

const DEFAULT_SSH_KEY_NAMES = new Set([
  'id_ed25519',
  'id_ed25519_sk',
  'id_rsa',
  'id_ecdsa',
  'id_ecdsa_sk',
  'id_dsa',
]);

const SSHD_EFFECTIVE_VERIFY_CMD =
  "mkdir -p -m 0755 /run/sshd && sshd -T | grep -Fxiq 'passwordauthentication no' && sshd -T | grep -Fxiq 'kbdinteractiveauthentication no' && sshd -T | grep -Fxiq 'permitrootlogin no' && sshd -T | grep -Fxiq 'pubkeyauthentication yes' && sshd -T | grep -Fxiq 'usepam yes'";

const NODE_STATE_PROBE_SCRIPT = [
  'if [ -f /etc/ssh/sshd_config.d/99-kraal.conf ]; then',
  '  echo "SSH_CONF_EXISTS=1"',
  'else',
  '  echo "SSH_CONF_EXISTS=0"',
  'fi',
  'mkdir -p -m 0755 /run/sshd 2>/dev/null || true',
  'SSHD_T_OUT=$(sshd -T 2>/dev/null || true)',
  'if [ -f /etc/ssh/sshd_config.d/99-kraal.conf ] \\',
  '  && [ -n "$SSHD_T_OUT" ] \\',
  "  && printf '%s\\n' \"$SSHD_T_OUT\" | grep -Fxiq 'passwordauthentication no' \\",
  "  && printf '%s\\n' \"$SSHD_T_OUT\" | grep -Fxiq 'kbdinteractiveauthentication no' \\",
  "  && printf '%s\\n' \"$SSHD_T_OUT\" | grep -Fxiq 'permitrootlogin no' \\",
  "  && printf '%s\\n' \"$SSHD_T_OUT\" | grep -Fxiq 'pubkeyauthentication yes' \\",
  "  && printf '%s\\n' \"$SSHD_T_OUT\" | grep -Fxiq 'usepam yes'; then",
  '  echo "SSH_HARDENED=1"',
  'fi',
  'KRAAL_PW=$(getent shadow kraal 2>/dev/null | cut -d: -f2)',
  'if [ -n "$KRAAL_PW" ] && [ "$KRAAL_PW" != "!" ] && [ "$KRAAL_PW" != "!!" ]; then',
  '  echo "KRAAL_SHADOW_UNLOCKED=1"',
  'else',
  '  echo "KRAAL_SHADOW_UNLOCKED=0"',
  'fi',
  'ADMIN_PW=$(getent shadow kraal-admin 2>/dev/null | cut -d: -f2)',
  'if [ -n "$ADMIN_PW" ] && [ "$ADMIN_PW" != "!" ] && [ "$ADMIN_PW" != "!!" ]; then',
  '  echo "ADMIN_SHADOW_UNLOCKED=1"',
  'else',
  '  echo "ADMIN_SHADOW_UNLOCKED=0"',
  'fi',
  'if [ -f /etc/sysctl.d/99-kraal-userns.conf ] \\',
  "  && grep -Eq '^[[:space:]]*kernel\\.apparmor_restrict_unprivileged_userns[[:space:]]*=[[:space:]]*1\\b' /etc/sysctl.d/99-kraal-userns.conf; then",
  '  echo "SYSCTL_OK=1"',
  'fi',
  'LINGER_VAL=$(loginctl show-user kraal -p Linger 2>/dev/null || true)',
  "if printf '%s\\n' \"$LINGER_VAL\" | grep -Eq '^(Linger=)?yes$'; then",
  '  echo "LINGER=yes"',
  'fi',
  "NODE_VER=$(su - kraal -c '~/.local/bin/node -v' 2>/dev/null || ~/.local/bin/node -v 2>/dev/null || true)",
  "NODE_MAJOR=$(printf '%s' \"$NODE_VER\" | sed -n 's/^v\\([0-9][0-9]*\\).*/\\1/p')",
  'NPM_PREFIX_OK=$(su - kraal -c \'p=$(~/.local/bin/npm config get prefix 2>/dev/null || true); [ "${p%/}" = "${HOME%/}/.local" ] && echo 1 || true\' 2>/dev/null || { p=$(~/.local/bin/npm config get prefix 2>/dev/null || true); [ "${p%/}" = "${HOME%/}/.local" ] && echo 1 || true; })',
  'if [ -n "$NODE_MAJOR" ] && [ "$NODE_MAJOR" -ge 26 ] 2>/dev/null && [ "$NPM_PREFIX_OK" = "1" ]; then',
  '  echo "TOOLCHAIN_OK=1"',
  'fi',
].join('\n');

function parseExistingNodeState(stdout: string): ExistingNodeState {
  const legacyShadowUnlocked = /^SHADOW_UNLOCKED=1$/m.test(stdout);
  const sshHardened = /^SSH_HARDENED=1$/m.test(stdout);
  return {
    sshHardened,
    sshConfExists: /^SSH_CONF_EXISTS=1$/m.test(stdout) || sshHardened,
    kraalShadowUnlocked: /^KRAAL_SHADOW_UNLOCKED=1$/m.test(stdout) || legacyShadowUnlocked,
    adminShadowUnlocked: /^ADMIN_SHADOW_UNLOCKED=1$/m.test(stdout) || legacyShadowUnlocked,
    sysctlConfigured: /^SYSCTL_OK=1$/m.test(stdout),
    lingerEnabled: /^LINGER=yes$/m.test(stdout),
    toolchainInstalled: /^TOOLCHAIN_OK=1$/m.test(stdout),
  };
}

export function validateSshPublicKeyContent(
  content: string,
):
  | { ok: true; publicKey: string }
  | { ok: false; code: 'PRIVATE_KEY_REJECTED' | 'INVALID_SSH_PUBKEY'; message: string } {
  if (/PRIVATE KEY/i.test(content)) {
    return {
      ok: false,
      code: 'PRIVATE_KEY_REJECTED',
      message:
        'Refusing to inject SSH private key material into cloud-init. Pass a public key (.pub) file via --ssh-pubkey.',
    };
  }
  const firstKeyLine = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('#'));

  if (!firstKeyLine || !SSH_PUBKEY_LINE_PATTERN.test(firstKeyLine)) {
    return {
      ok: false,
      code: 'INVALID_SSH_PUBKEY',
      message:
        'SSH public key file does not contain a valid OpenSSH public key line (expected ssh-ed25519, ssh-rsa, ecdsa-sha2-*, or sk-*).',
    };
  }
  return { ok: true, publicKey: firstKeyLine };
}

async function resolveSshPublicKey(options: {
  sshPubkey?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<
  | { ok: true; publicKey: string | null; pubkeyPath: string | null }
  | { ok: false; code: 'PRIVATE_KEY_REJECTED' | 'INVALID_SSH_PUBKEY'; message: string }
> {
  if (options.sshPubkey !== undefined) {
    let raw: string;
    try {
      raw = await readFile(options.sshPubkey, 'utf8');
    } catch {
      return {
        ok: false,
        code: 'INVALID_SSH_PUBKEY',
        message: 'Unable to read SSH public key file specified by --ssh-pubkey.',
      };
    }
    const validated = validateSshPublicKeyContent(raw);
    if (!validated.ok) {
      return validated;
    }
    return { ok: true, publicKey: validated.publicKey, pubkeyPath: options.sshPubkey };
  }

  const home = options.homeDir ?? options.env?.['HOME'] ?? homedir();
  const candidates = [
    join(home, '.ssh', 'id_ed25519_kraal.pub'),
    join(home, '.ssh', 'id_ed25519.pub'),
  ];
  for (const candidate of candidates) {
    let raw: string;
    try {
      raw = await readFile(candidate, 'utf8');
    } catch {
      continue;
    }
    const validated = validateSshPublicKeyContent(raw);
    if (!validated.ok) {
      return validated;
    }
    return { ok: true, publicKey: validated.publicKey, pubkeyPath: candidate };
  }

  return { ok: true, publicKey: null, pubkeyPath: null };
}

async function resolveMatchingNonDefaultPrivateKey(
  pubkeyPath: string | null,
  home: string,
): Promise<string | null> {
  if (!pubkeyPath || !pubkeyPath.endsWith('.pub')) {
    return null;
  }
  const candidate = pubkeyPath.slice(0, -4);
  if (candidate.length === 0) {
    return null;
  }
  const isDefaultKey =
    dirname(candidate) === join(home, '.ssh') && DEFAULT_SSH_KEY_NAMES.has(basename(candidate));
  if (isDefaultKey) {
    return null;
  }
  try {
    await access(candidate);
    return candidate;
  } catch {
    return null;
  }
}

function quoteViaArg(value: string): string {
  return /^[A-Za-z0-9_./:@+-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildSshViaCommand(privateKeyPath: string, target: string): string {
  return `ssh -i ${quoteViaArg(privateKeyPath)} -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new ${quoteViaArg(target)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function buildHcMachineAddArgs(options: {
  node: string;
  target?: string;
  via?: string;
}): string[] {
  if (options.via !== undefined && options.via.trim().length > 0) {
    return ['machine', 'add', '--name', options.node, '--via', options.via.trim(), '--install'];
  }
  const target =
    options.target !== undefined && options.target.trim().length > 0
      ? options.target.trim()
      : options.node;
  return ['machine', 'add', '--name', options.node, '--install', target];
}

export function extractIncusVmIpv4(incusListJson: string, node: string): string | null {
  const trimmed = incusListJson.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) {
    return null;
  }
  const instance = parsed.find(
    (entry): entry is { name?: unknown; state?: { network?: Record<string, unknown> } } =>
      typeof entry === 'object' && entry !== null && (entry as { name?: unknown }).name === node,
  );
  const network = instance?.state?.network;
  if (!network || typeof network !== 'object') {
    return null;
  }

  const ifaceNames = Object.keys(network).sort((a, b) => {
    if (a === 'eth0') return -1;
    if (b === 'eth0') return 1;
    return a.localeCompare(b);
  });

  for (const ifaceName of ifaceNames) {
    if (ifaceName === 'lo') {
      continue;
    }
    const iface = network[ifaceName] as {
      addresses?: Array<{ family?: unknown; address?: unknown; scope?: unknown }>;
    };
    if (!Array.isArray(iface?.addresses)) {
      continue;
    }
    for (const addr of iface.addresses) {
      if (
        addr?.family === 'inet' &&
        typeof addr.address === 'string' &&
        addr.address.length > 0 &&
        !addr.address.startsWith('127.') &&
        (addr.scope === undefined || addr.scope === 'global')
      ) {
        return addr.address;
      }
    }
  }
  return null;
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

export function buildCloudInitUserData(node: string, sshPublicKey: string): string {
  return [
    '#cloud-config',
    `hostname: ${node}`,
    'ssh_pwauth: false',
    'package_update: false',
    'users:',
    '  - name: kraal',
    '    shell: /bin/bash',
    '    lock_passwd: true',
    '    ssh_authorized_keys:',
    `      - ${sshPublicKey}`,
    '  - name: kraal-admin',
    '    shell: /bin/bash',
    '    groups: [sudo]',
    '    sudo: ALL=(ALL) NOPASSWD:ALL',
    '    lock_passwd: true',
    '    ssh_authorized_keys:',
    `      - ${sshPublicKey}`,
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

  const suppressInstructions =
    error.code === 'INVALID_NODE_NAME' ||
    error.code === 'INVALID_NODE_TYPE' ||
    error.code === 'INVALID_ARGUMENTS' ||
    error.code === 'PRIVATE_KEY_REJECTED' ||
    error.code === 'INVALID_SSH_PUBKEY' ||
    error.code === 'MISSING_SSH_PUBKEY';
  return {
    ok: false,
    schemaVersion: LIFECYCLE_SCHEMA_VERSION,
    command: 'node init',
    mode,
    target: redactSecrets(node),
    nodeType,
    steps,
    rollbackCommands,
    operatorInstructions: suppressInstructions ? [] : buildOperatorInstructions(node),
    ...(rollback !== undefined ? { rollback } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    error: {
      code: error.code,
      message: redactSecrets(error.message),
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

  const trimmedTarget = options.target?.trim();
  const trimmedVia = options.via?.trim();
  if (trimmedTarget && trimmedVia) {
    return buildErrorResult(
      options.node,
      nodeType,
      mode,
      [],
      {
        code: 'INVALID_ARGUMENTS',
        message: 'Options --target and --via are mutually exclusive; specify only one.',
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
    const machineLs = await runner('hc', ['machine', 'ls', '--json'], {
      timeoutMs: NODE_INIT_TIMEOUTS.probe,
    });
    if (machineLs.exitCode === 0) {
      alreadyInHc = parseHcRegisteredNodes(machineLs.stdout).has(node);
    }
  }

  const executableSteps: ExecutableNodeInitStep[] = [];

  const MAX_RUN_CMD_STDERR_CHARS = 2_000;
  const MAX_RUN_CMD_STDOUT_TAIL_CHARS = 1_000;
  const boundTail = (text: string, maxChars: number): string =>
    text.length > maxChars ? `...${text.slice(-maxChars)}` : text;

  const runCmd = async (
    command: string,
    args: readonly string[],
    timeoutMs: number = NODE_INIT_TIMEOUTS.probe,
  ): Promise<{ ok: boolean; error?: string }> => {
    const startedAt = Date.now();
    const res = await runner(command, args, { timeoutMs });
    if (res.exitCode === 0) {
      return { ok: true };
    }
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    const trimmedStderr = res.stderr.trim();
    const trimmedStdout = res.stdout.trim();
    const parts: string[] = [`exit=${res.exitCode}, duration=${elapsedMs}ms`];
    if (trimmedStderr.length > 0) {
      parts.push(`stderr: ${boundTail(redactSecrets(trimmedStderr), MAX_RUN_CMD_STDERR_CHARS)}`);
    }
    if (trimmedStdout.length > 0 && trimmedStdout !== trimmedStderr) {
      parts.push(
        `stdout tail: ${boundTail(redactSecrets(trimmedStdout), MAX_RUN_CMD_STDOUT_TAIL_CHARS)}`,
      );
    }
    return {
      ok: false,
      error: parts.join(' | '),
    };
  };

  let existingState: ExistingNodeState = { ...DEFAULT_EXISTING_NODE_STATE };
  let matchingPrivateKeyPath: string | null = null;
  const resolvedHome = options.homeDir ?? options.env?.['HOME'] ?? homedir();

  if (nodeType === 'incus') {
    const pubkeyResolution = await resolveSshPublicKey({
      ...(options.sshPubkey !== undefined ? { sshPubkey: options.sshPubkey } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    if (!pubkeyResolution.ok) {
      return buildErrorResult(
        node,
        nodeType,
        mode,
        [],
        {
          code: pubkeyResolution.code,
          message: pubkeyResolution.message,
        },
        warnings,
      );
    }

    if (!trimmedVia) {
      matchingPrivateKeyPath = await resolveMatchingNonDefaultPrivateKey(
        pubkeyResolution.pubkeyPath,
        resolvedHome,
      );
    }

    const incusCheck = await runner('incus', ['--version'], {
      timeoutMs: NODE_INIT_TIMEOUTS.probe,
    });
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
      const vmInfo = await runner('incus', ['info', node], {
        timeoutMs: NODE_INIT_TIMEOUTS.probe,
      });
      vmExists = vmInfo.exitCode === 0;
    } else {
      warnings.push(
        'Incus binary ("incus") was not detected locally; dry-run plan assumes VM does not yet exist.',
      );
    }

    if (!vmExists && (alreadyInHc || alreadyInRegistry)) {
      const whereRegistered =
        alreadyInHc && alreadyInRegistry
          ? 'in local hc and Kraal node registry'
          : alreadyInHc
            ? 'in local hc'
            : 'in Kraal node registry';
      const msg = `Node "${node}" is already registered (${whereRegistered}), but no local Incus VM "${node}" exists on this host. Refusing to create a duplicate VM; verify you are on the intended Incus host or remove the stale registration first.`;
      if (mode === 'apply') {
        return buildErrorResult(
          node,
          nodeType,
          mode,
          [],
          {
            code: 'NODE_ALREADY_REGISTERED_VM_MISSING',
            message: msg,
          },
          warnings,
        );
      }
      warnings.push(msg);
    }

    if (!vmExists && pubkeyResolution.publicKey === null) {
      if (mode === 'apply') {
        return buildErrorResult(
          node,
          nodeType,
          mode,
          [],
          {
            code: 'MISSING_SSH_PUBKEY',
            message:
              'No SSH public key found for cloud-init. Pass --ssh-pubkey <path-to-.pub> or create ~/.ssh/id_ed25519_kraal.pub (or ~/.ssh/id_ed25519.pub).',
          },
          warnings,
        );
      }
      warnings.push(
        'No SSH public key found at ~/.ssh/id_ed25519_kraal.pub or ~/.ssh/id_ed25519.pub; pass --ssh-pubkey <path> before running --apply.',
      );
    }

    if (vmExists) {
      const stateProbe = await runner(
        'incus',
        ['exec', node, '--', 'sh', '-c', NODE_STATE_PROBE_SCRIPT],
        { timeoutMs: NODE_INIT_TIMEOUTS.probe },
      );
      if (stateProbe.exitCode !== 0) {
        const detail = redactSecrets(
          stateProbe.stderr.trim() || stateProbe.stdout.trim() || `exit ${stateProbe.exitCode}`,
        );
        if (mode === 'apply') {
          return buildErrorResult(
            node,
            nodeType,
            mode,
            [],
            {
              code: 'STATE_PROBE_FAILED',
              message: `Fail-closed: unable to probe existing Incus VM "${node}" state (${detail}); refusing to mutate or roll back blindly.`,
            },
            warnings,
          );
        }
        warnings.push(
          `State probe for existing Incus VM "${node}" failed (${detail}); dry-run plan assumes unconfigured state.`,
        );
      } else {
        existingState = parseExistingNodeState(stateProbe.stdout);
      }
    }

    const userData = buildCloudInitUserData(
      node,
      pubkeyResolution.publicKey ?? '<OPERATOR_SSH_PUBLIC_KEY>',
    );
    executableSteps.push({
      step: {
        id: 'incus-vm-create',
        description:
          'Create and start Ubuntu 24.04 Incus VM with two-user least-privilege cloud-init (kraal unprivileged, kraal-admin sudo)',
        status: vmExists ? 'already_satisfied' : 'planned',
        command: `incus init images:ubuntu/24.04/cloud ${node} --vm -c limits.cpu=4 -c limits.memory=6GiB && incus config device override ${node} root size=40GiB size.state=80GiB && incus start ${node}`,
        ...(vmExists ? {} : { rollbackCommand: `incus delete -f ${node}` }),
        details: vmExists
          ? [`Incus VM "${node}" already exists.`]
          : [
              'Provisions unprivileged "kraal" user (no sudo, no docker) and "kraal-admin" operator user (with sudo) with SSH public key injection.',
              'Sets root disk size=40GiB and size.state=80GiB (2x size for Btrfs VM safety).',
            ],
      },
      ...(vmExists
        ? {}
        : {
            execute: async () => {
              const initRes = await runCmd(
                'incus',
                [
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
                ],
                NODE_INIT_TIMEOUTS.incusInit,
              );
              if (!initRes.ok) {
                const orphanProbe = await runner('incus', ['info', node], {
                  timeoutMs: NODE_INIT_TIMEOUTS.probe,
                });
                if (orphanProbe.exitCode === 0) {
                  return { ...initRes, needsRollback: true };
                }
                return initRes;
              }

              const diskRes = await runCmd(
                'incus',
                ['config', 'device', 'override', node, 'root', 'size=40GiB', 'size.state=80GiB'],
                NODE_INIT_TIMEOUTS.probe,
              );
              if (!diskRes.ok) return { ...diskRes, needsRollback: true };

              const startRes = await runCmd(
                'incus',
                ['start', node],
                NODE_INIT_TIMEOUTS.incusStart,
              );
              if (!startRes.ok) return { ...startRes, needsRollback: true };
              return startRes;
            },
            rollback: async () => {
              const res = await runCmd(
                'incus',
                ['delete', '-f', node],
                NODE_INIT_TIMEOUTS.rollback,
              );
              return {
                ok: res.ok,
                command: `incus delete -f ${node}`,
                ...(res.error ? { error: res.error } : {}),
              };
            },
          }),
    });

    const vmAgentWaitMs = options.vmAgentWaitMs ?? NODE_INIT_TIMEOUTS.vmAgentWait;
    const vmAgentPollIntervalMs =
      options.vmAgentPollIntervalMs ?? NODE_INIT_TIMEOUTS.vmAgentPollInterval;

    executableSteps.push({
      step: {
        id: 'cloud-init-wait',
        description:
          'Wait for Incus VM agent and cloud-init provisioning to complete inside the VM',
        status: vmExists ? 'already_satisfied' : 'planned',
        command: `incus exec ${node} -- cloud-init status --wait`,
        details: vmExists
          ? [`VM "${node}" already provisioned.`]
          : [
              'Polls Incus VM agent readiness (incus exec -- true) before running cloud-init status --wait.',
            ],
      },
      ...(vmExists
        ? {}
        : {
            execute: async () => {
              const deadline = Date.now() + vmAgentWaitMs;
              let agentReady = false;
              let lastErr: string | undefined;
              while (true) {
                const probe = await runCmd(
                  'incus',
                  ['exec', node, '--', 'true'],
                  NODE_INIT_TIMEOUTS.vmAgentProbe,
                );
                if (probe.ok) {
                  agentReady = true;
                  break;
                }
                lastErr = probe.error;
                if (Date.now() >= deadline) {
                  break;
                }
                await delay(vmAgentPollIntervalMs);
              }
              if (!agentReady) {
                return {
                  ok: false,
                  error: `Timed out waiting for Incus VM agent on "${node}": ${lastErr ?? 'agent unavailable'}`,
                };
              }
              return runCmd(
                'incus',
                ['exec', node, '--', 'cloud-init', 'status', '--wait'],
                NODE_INIT_TIMEOUTS.cloudInitWait,
              );
            },
          }),
    });

    const sshReloadCmd =
      '(systemctl try-reload-or-restart ssh || systemctl try-reload-or-restart sshd)';
    const sshRollbackReloadCmd =
      'if systemctl cat ssh.service >/dev/null 2>&1; then systemctl try-reload-or-restart ssh; elif systemctl cat sshd.service >/dev/null 2>&1; then systemctl try-reload-or-restart sshd; fi';
    const sshConfBackupPrefix = existingState.sshConfExists
      ? 'cp -p /etc/ssh/sshd_config.d/99-kraal.conf /etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak && '
      : '';
    const ensureSshdIncludeCmd =
      "(grep -Eq '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\\.d/\\*\\.conf' /etc/ssh/sshd_config || { cp -p /etc/ssh/sshd_config /etc/ssh/sshd_config.kraal-bak && (printf 'Include /etc/ssh/sshd_config.d/*.conf\\n'; cat /etc/ssh/sshd_config.kraal-bak) > /etc/ssh/sshd_config; })";
    const sshHardeningCmd = `rm -f /etc/ssh/sshd_config.kraal-bak /etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak && ${sshConfBackupPrefix}echo '[ssh-hardening] 1/5 apt-get update' && DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -o DPkg::Lock::Timeout=120 update </dev/null && echo '[ssh-hardening] 2/5 apt-get install' && DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a UCF_FORCE_CONFFNEW=1 apt-get install -y -o DPkg::Lock::Timeout=120 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold openssh-server git gh jq curl build-essential ca-certificates gnupg unzip </dev/null && echo '[ssh-hardening] 3/5 write 99-kraal.conf' && printf 'PasswordAuthentication no\\nKbdInteractiveAuthentication no\\nPermitRootLogin no\\nPubkeyAuthentication yes\\nUsePAM yes\\n' > /etc/ssh/sshd_config.d/99-kraal.conf && ${ensureSshdIncludeCmd} && echo '[ssh-hardening] 4/5 reload ssh' && mkdir -p -m 0755 /run/sshd && sshd -t && ${sshReloadCmd} && echo '[ssh-hardening] 5/5 verify sshd -T' && ${SSHD_EFFECTIVE_VERIFY_CMD}`;
    const restoreSshdConfigCmd =
      '(! test -f /etc/ssh/sshd_config.kraal-bak || mv -f /etc/ssh/sshd_config.kraal-bak /etc/ssh/sshd_config)';
    const restoreKraalConfCmd =
      '(! test -f /etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak || mv -f /etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak /etc/ssh/sshd_config.d/99-kraal.conf)';
    const sshHardeningRollbackCmd = existingState.sshConfExists
      ? `${restoreKraalConfCmd} && ${restoreSshdConfigCmd} && ${sshRollbackReloadCmd}`
      : `rm -f /etc/ssh/sshd_config.d/99-kraal.conf && ${restoreSshdConfigCmd} && ${sshRollbackReloadCmd}`;
    const sshHardeningRollbackDisplay = `incus exec ${node} -- sh -c "${sshHardeningRollbackCmd}"`;

    executableSteps.push({
      step: {
        id: 'ssh-hardening',
        description:
          'Install base packages and write hardened key-only SSH config (/etc/ssh/sshd_config.d/99-kraal.conf)',
        status: existingState.sshHardened ? 'already_satisfied' : 'planned',
        command: `incus exec ${node} -- sh -c "${sshHardeningCmd}"`,
        ...(existingState.sshHardened ? {} : { rollbackCommand: sshHardeningRollbackDisplay }),
        details: existingState.sshHardened
          ? ['/etc/ssh/sshd_config.d/99-kraal.conf already contains required hardening directives.']
          : [
              'Enforces PasswordAuthentication no, KbdInteractiveAuthentication no, PermitRootLogin no, PubkeyAuthentication yes, UsePAM yes.',
              ...(existingState.sshConfExists
                ? [
                    'Pre-existing /etc/ssh/sshd_config.d/99-kraal.conf will be backed up to .99-kraal.conf.kraal-bak and restored on rollback.',
                  ]
                : []),
            ],
      },
      ...(existingState.sshHardened
        ? {}
        : {
            execute: async () => {
              const res = await runCmd(
                'incus',
                ['exec', node, '--', 'sh', '-c', sshHardeningCmd],
                NODE_INIT_TIMEOUTS.sshHardening,
              );
              if (!res.ok) {
                return { ...res, needsRollback: true };
              }
              return res;
            },
            rollback: async () => {
              const res = await runCmd(
                'incus',
                ['exec', node, '--', 'sh', '-c', sshHardeningRollbackCmd],
                NODE_INIT_TIMEOUTS.rollback,
              );
              return {
                ok: res.ok,
                command: sshHardeningRollbackDisplay,
                ...(res.error ? { error: res.error } : {}),
              };
            },
          }),
    });

    // Must run BEFORE SSH bootstrap / hc registration so cloud-init's lock_passwd: true ('!') does not block pubkey SSH.
    const incusUsersToUnlock: string[] = [];
    if (!existingState.kraalShadowUnlocked) incusUsersToUnlock.push('kraal');
    if (!existingState.adminShadowUnlocked) incusUsersToUnlock.push('kraal-admin');
    const incusAllShadowUnlocked = incusUsersToUnlock.length === 0;
    const unlockShadowCmd = incusUsersToUnlock.map((u) => `usermod -p '*' ${u}`).join(' && ');
    const relockShadowCmd = incusUsersToUnlock.map((u) => `usermod -p '!' ${u}`).join(' && ');

    executableSteps.push({
      step: {
        id: 'unlock-shadow-for-pubkey',
        description:
          "Set shadow password field to '*' for kraal and kraal-admin before SSH bootstrap (prevents cloud-init '!' pubkey lockout)",
        status: incusAllShadowUnlocked ? 'already_satisfied' : 'planned',
        command: incusAllShadowUnlocked
          ? `incus exec ${node} -- sh -c "usermod -p '*' kraal && usermod -p '*' kraal-admin"`
          : `incus exec ${node} -- sh -c "${unlockShadowCmd}"`,
        ...(incusAllShadowUnlocked
          ? {}
          : {
              rollbackCommand: `incus exec ${node} -- sh -c "${relockShadowCmd}"`,
            }),
        details: incusAllShadowUnlocked
          ? ["Shadow entries for kraal and kraal-admin are already unlocked (not '!')."]
          : [
              `Runs ${unlockShadowCmd} before SSH/hc bootstrap.`,
              'Password authentication remains disabled while public-key authentication succeeds.',
            ],
      },
      ...(incusAllShadowUnlocked
        ? {}
        : {
            execute: () =>
              runCmd(
                'incus',
                ['exec', node, '--', 'sh', '-c', unlockShadowCmd],
                NODE_INIT_TIMEOUTS.probe,
              ),
            rollback: async () => {
              const res = await runCmd(
                'incus',
                ['exec', node, '--', 'sh', '-c', relockShadowCmd],
                NODE_INIT_TIMEOUTS.rollback,
              );
              return {
                ok: res.ok,
                command: `incus exec ${node} -- sh -c "${relockShadowCmd}"`,
                ...(res.error ? { error: res.error } : {}),
              };
            },
          }),
    });

    const sysctlCmd =
      "printf 'kernel.apparmor_restrict_unprivileged_userns = 1\\n' > /etc/sysctl.d/99-kraal-userns.conf && sysctl --system";
    executableSteps.push({
      step: {
        id: 'apparmor-userns-sysctl',
        description:
          'Persist kernel.apparmor_restrict_unprivileged_userns = 1 in /etc/sysctl.d/99-kraal-userns.conf',
        status: existingState.sysctlConfigured ? 'already_satisfied' : 'planned',
        command: `incus exec ${node} -- sh -c "${sysctlCmd}"`,
        ...(existingState.sysctlConfigured
          ? {}
          : {
              rollbackCommand: `incus exec ${node} -- sh -c "rm -f /etc/sysctl.d/99-kraal-userns.conf && sysctl --system"`,
            }),
        details: existingState.sysctlConfigured
          ? ['/etc/sysctl.d/99-kraal-userns.conf is already configured.']
          : ['Keeps local hc Unix socket reachable for harness sessions inside the VM.'],
      },
      ...(existingState.sysctlConfigured
        ? {}
        : {
            execute: () =>
              runCmd(
                'incus',
                ['exec', node, '--', 'sh', '-c', sysctlCmd],
                NODE_INIT_TIMEOUTS.probe,
              ),
            rollback: async () => {
              const res = await runCmd(
                'incus',
                [
                  'exec',
                  node,
                  '--',
                  'sh',
                  '-c',
                  'rm -f /etc/sysctl.d/99-kraal-userns.conf && sysctl --system',
                ],
                NODE_INIT_TIMEOUTS.rollback,
              );
              return {
                ok: res.ok,
                command: `incus exec ${node} -- sh -c "rm -f /etc/sysctl.d/99-kraal-userns.conf && sysctl --system"`,
                ...(res.error ? { error: res.error } : {}),
              };
            },
          }),
    });

    // Must run BEFORE first hc startup so hc binds under /run/user/<uid>/ instead of ~/.local/state/.
    executableSteps.push({
      step: {
        id: 'enable-linger',
        description: 'Enable systemd user lingering for kraal before first hc startup',
        status: existingState.lingerEnabled ? 'already_satisfied' : 'planned',
        command: `incus exec ${node} -- loginctl enable-linger kraal`,
        ...(existingState.lingerEnabled
          ? {}
          : { rollbackCommand: `incus exec ${node} -- loginctl disable-linger kraal` }),
        details: existingState.lingerEnabled
          ? ['Systemd user lingering is already enabled for kraal (Linger=yes).']
          : ['Must run before hc machine add --install so hc binds under /run/user/<uid>/.'],
      },
      ...(existingState.lingerEnabled
        ? {}
        : {
            execute: () =>
              runCmd(
                'incus',
                ['exec', node, '--', 'loginctl', 'enable-linger', 'kraal'],
                NODE_INIT_TIMEOUTS.probe,
              ),
            rollback: async () => {
              const res = await runCmd(
                'incus',
                ['exec', node, '--', 'loginctl', 'disable-linger', 'kraal'],
                NODE_INIT_TIMEOUTS.rollback,
              );
              return {
                ok: res.ok,
                command: `incus exec ${node} -- loginctl disable-linger kraal`,
                ...(res.error ? { error: res.error } : {}),
              };
            },
          }),
    });

    const toolchainCmd =
      'curl -fsSL https://mise.run | sh && ~/.local/bin/mise use -g node@26 pnpm@latest && mkdir -p ~/.local/bin && for b in node npm npx pnpm pnpx corepack; do ln -sf ~/.local/share/mise/shims/"$b" ~/.local/bin/"$b"; done && ~/.local/bin/npm config set prefix "$HOME/.local"';
    executableSteps.push({
      step: {
        id: 'toolchain-node26',
        description:
          'Install mise, Node 26 LTS, and pnpm as kraal, symlink shims into ~/.local/bin/, and configure npm global prefix ~/.local',
        status: existingState.toolchainInstalled ? 'already_satisfied' : 'planned',
        command: `incus exec ${node} -- su - kraal -c '${toolchainCmd}'`,
        details: existingState.toolchainInstalled
          ? ['Node >= 26 is already installed in ~/.local/bin with npm prefix ~/.local for kraal.']
          : [
              'Symlinks node, npm, npx, pnpm, pnpx, and corepack into ~/.local/bin/ and sets npm global prefix to ~/.local for non-interactive hc exec PATH.',
            ],
      },
      ...(existingState.toolchainInstalled
        ? {}
        : {
            execute: () =>
              runCmd(
                'incus',
                ['exec', node, '--', 'su', '-', 'kraal', '-c', toolchainCmd],
                NODE_INIT_TIMEOUTS.toolchain,
              ),
          }),
    });
  } else {
    // Native Linux host provisioning (no Incus VM creation or cloud-init steps).
    const nativeSshTarget = trimmedTarget || node;

    if (mode === 'apply') {
      const stateProbe = await runner('ssh', [nativeSshTarget, NODE_STATE_PROBE_SCRIPT], {
        timeoutMs: NODE_INIT_TIMEOUTS.probe,
      });
      if (stateProbe.exitCode !== 0) {
        const detail = redactSecrets(
          stateProbe.stderr.trim() || stateProbe.stdout.trim() || `exit ${stateProbe.exitCode}`,
        );
        return buildErrorResult(
          node,
          nodeType,
          mode,
          [],
          {
            code: 'STATE_PROBE_FAILED',
            message: `Fail-closed: unable to probe native node "${node}" state (${detail}); refusing to mutate or roll back blindly.`,
          },
          warnings,
        );
      }
      existingState = parseExistingNodeState(stateProbe.stdout);
    }

    const nativeVerifyCmd = `id kraal && ! id -Gn kraal | grep -Eq '\\b(sudo|wheel|docker|incus-admin|lxd|disk|libvirt)\\b' && test -f /etc/ssh/sshd_config.d/99-kraal.conf && ${SSHD_EFFECTIVE_VERIFY_CMD}`;
    executableSteps.push({
      step: {
        id: 'verify-two-user-layout',
        description:
          'Verify two-user least-privilege layout (kraal unprivileged without sudo/docker, kraal-admin sudo) and hardened key-only SSH',
        status: 'planned',
        command: `ssh ${nativeSshTarget} "${nativeVerifyCmd}"`,
        details: [
          'Native node mode: skips Incus VM creation and cloud-init.',
          'Verifies kraal has no root-equivalent groups and key-only SSH hardening is present.',
        ],
      },
      execute: () => runCmd('ssh', [nativeSshTarget, nativeVerifyCmd], NODE_INIT_TIMEOUTS.probe),
    });

    const nativeUsersToUnlock: string[] = [];
    if (!existingState.kraalShadowUnlocked) nativeUsersToUnlock.push('kraal');
    if (!existingState.adminShadowUnlocked) nativeUsersToUnlock.push('kraal-admin');
    const nativeAllShadowUnlocked = nativeUsersToUnlock.length === 0;
    const nativeUnlockCmd = nativeUsersToUnlock.map((u) => `usermod -p '*' ${u}`).join(' && ');
    const nativeRelockCmd = nativeUsersToUnlock.map((u) => `usermod -p '!' ${u}`).join(' && ');

    executableSteps.push({
      step: {
        id: 'unlock-shadow-for-pubkey',
        description:
          "Ensure shadow password field is '*' (not '!') for kraal and kraal-admin where applicable before SSH bootstrap",
        status: nativeAllShadowUnlocked ? 'already_satisfied' : 'planned',
        command: nativeAllShadowUnlocked
          ? `ssh ${nativeSshTarget} "usermod -p '*' kraal && usermod -p '*' kraal-admin"`
          : `ssh ${nativeSshTarget} "${nativeUnlockCmd}"`,
        ...(nativeAllShadowUnlocked
          ? {}
          : {
              rollbackCommand: `ssh ${nativeSshTarget} "${nativeRelockCmd}"`,
            }),
        details: nativeAllShadowUnlocked
          ? ["Shadow entries for kraal and kraal-admin are already unlocked (not '!')."]
          : ["Prevents locked-account ('!') rejections during public-key SSH authentication."],
      },
      ...(nativeAllShadowUnlocked
        ? {}
        : {
            execute: () =>
              runCmd('ssh', [nativeSshTarget, nativeUnlockCmd], NODE_INIT_TIMEOUTS.probe),
            rollback: async () => {
              const res = await runCmd(
                'ssh',
                [nativeSshTarget, nativeRelockCmd],
                NODE_INIT_TIMEOUTS.rollback,
              );
              return {
                ok: res.ok,
                command: `ssh ${nativeSshTarget} "${nativeRelockCmd}"`,
                ...(res.error ? { error: res.error } : {}),
              };
            },
          }),
    });

    executableSteps.push({
      step: {
        id: 'enable-linger',
        description: 'Enable systemd user lingering for kraal before first hc startup',
        status: existingState.lingerEnabled ? 'already_satisfied' : 'planned',
        command: `ssh ${nativeSshTarget} "loginctl enable-linger kraal"`,
        ...(existingState.lingerEnabled
          ? {}
          : { rollbackCommand: `ssh ${nativeSshTarget} "loginctl disable-linger kraal"` }),
        details: existingState.lingerEnabled
          ? ['Systemd user lingering is already enabled for kraal (Linger=yes).']
          : ['Must run before hc machine add --install so hc binds under /run/user/<uid>/.'],
      },
      ...(existingState.lingerEnabled
        ? {}
        : {
            execute: () =>
              runCmd(
                'ssh',
                [nativeSshTarget, 'loginctl enable-linger kraal'],
                NODE_INIT_TIMEOUTS.probe,
              ),
            rollback: async () => {
              const res = await runCmd(
                'ssh',
                [nativeSshTarget, 'loginctl disable-linger kraal'],
                NODE_INIT_TIMEOUTS.rollback,
              );
              return {
                ok: res.ok,
                command: `ssh ${nativeSshTarget} "loginctl disable-linger kraal"`,
                ...(res.error ? { error: res.error } : {}),
              };
            },
          }),
    });

    const nativeToolchainCmd =
      'curl -fsSL https://mise.run | sh && ~/.local/bin/mise use -g node@26 pnpm@latest && mkdir -p ~/.local/bin && for b in node npm npx pnpm pnpx corepack; do ln -sf ~/.local/share/mise/shims/"$b" ~/.local/bin/"$b"; done && ~/.local/bin/npm config set prefix "$HOME/.local"';
    executableSteps.push({
      step: {
        id: 'toolchain-node26',
        description:
          'Install mise, Node 26 LTS, and pnpm, symlink shims into ~/.local/bin/, and configure npm global prefix ~/.local',
        status: existingState.toolchainInstalled ? 'already_satisfied' : 'planned',
        command: `ssh ${nativeSshTarget} '${nativeToolchainCmd}'`,
        details: existingState.toolchainInstalled
          ? ['Node >= 26 is already installed in ~/.local/bin with npm prefix ~/.local.']
          : [
              'Symlinks node, npm, npx, pnpm, pnpx, and corepack into ~/.local/bin/ and sets npm global prefix to ~/.local for non-interactive hc exec PATH.',
            ],
      },
      ...(existingState.toolchainInstalled
        ? {}
        : {
            execute: () =>
              runCmd('ssh', [nativeSshTarget, nativeToolchainCmd], NODE_INIT_TIMEOUTS.toolchain),
          }),
    });
  }

  // Register node with local herdr-core (hc) AFTER linger is enabled.
  const plannedTarget = trimmedTarget || (nodeType === 'incus' ? 'kraal@<vm-ipv4>' : node);
  const plannedHcAddArgs = trimmedVia
    ? buildHcMachineAddArgs({ node, via: trimmedVia })
    : matchingPrivateKeyPath
      ? buildHcMachineAddArgs({
          node,
          via: buildSshViaCommand(matchingPrivateKeyPath, plannedTarget),
        })
      : buildHcMachineAddArgs({ node, target: plannedTarget });
  const plannedHcAddCommand = redactSecrets(`hc ${plannedHcAddArgs.join(' ')}`);

  executableSteps.push({
    step: {
      id: 'hc-machine-register',
      description: `Register node "${node}" with local herdr-core (hc machine add --install)`,
      status: alreadyInHc ? 'already_satisfied' : 'planned',
      command: plannedHcAddCommand,
      ...(alreadyInHc ? {} : { rollbackCommand: `hc machine rm ${node}` }),
      details: alreadyInHc
        ? [`Node "${node}" is already registered in local hc.`]
        : ['Installs and connects hc on the node over SSH stdio transport.'],
    },
    ...(alreadyInHc
      ? {}
      : {
          execute: async () => {
            let hcArgs: string[];
            if (trimmedVia) {
              hcArgs = buildHcMachineAddArgs({ node, via: trimmedVia });
            } else {
              let effectiveTarget: string;
              if (trimmedTarget) {
                effectiveTarget = trimmedTarget;
              } else if (nodeType === 'incus') {
                const listRes = await runner('incus', ['list', node, '--format', 'json'], {
                  timeoutMs: NODE_INIT_TIMEOUTS.probe,
                });
                if (listRes.exitCode !== 0) {
                  return {
                    ok: false,
                    error: `Failed to discover IPv4 for Incus VM "${node}" via "incus list ${node} --format json". Pass --target <ssh-target> or --via <command>.`,
                  };
                }
                const vmIpv4 = extractIncusVmIpv4(listRes.stdout, node);
                if (!vmIpv4) {
                  return {
                    ok: false,
                    error: `Unable to auto-discover IPv4 address for Incus VM "${node}". Pass --target <ssh-target> or --via <command>.`,
                  };
                }
                effectiveTarget = `kraal@${vmIpv4}`;
              } else {
                effectiveTarget = node;
              }
              hcArgs = matchingPrivateKeyPath
                ? buildHcMachineAddArgs({
                    node,
                    via: buildSshViaCommand(matchingPrivateKeyPath, effectiveTarget),
                  })
                : buildHcMachineAddArgs({ node, target: effectiveTarget });
            }
            return runCmd('hc', hcArgs, NODE_INIT_TIMEOUTS.hcMachineAdd);
          },
          rollback: async () => {
            const res = await runCmd('hc', ['machine', 'rm', node], NODE_INIT_TIMEOUTS.rollback);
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
                error: redactSecrets(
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
                error: redactSecrets(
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
      const detail = redactSecrets(res.error ?? 'step failed');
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

  if (
    nodeType === 'incus' &&
    appliedEntries.some(
      (entry) => entry.step.id === 'ssh-hardening' && entry.step.status === 'applied',
    )
  ) {
    try {
      await runner(
        'incus',
        [
          'exec',
          node,
          '--',
          'rm',
          '-f',
          '/etc/ssh/sshd_config.kraal-bak',
          '/etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak',
        ],
        { timeoutMs: NODE_INIT_TIMEOUTS.probe },
      );
    } catch {
      // Best-effort cleanup of backup files after successful init.
    }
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
  if (
    result.error?.code === 'INVALID_NODE_NAME' ||
    result.error?.code === 'INVALID_NODE_TYPE' ||
    result.error?.code === 'INVALID_ARGUMENTS'
  ) {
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
