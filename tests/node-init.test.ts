import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { LocalCommandResult, LocalCommandRunner } from '../src/node/host-prepare.js';
import {
  exitCodeForNodeInit,
  formatNodeInitHuman,
  formatNodeInitJson,
  runNodeInit,
} from '../src/node/node-init.js';
import { loadNodeRegistry } from '../src/node/registry.js';

interface RecordedCall {
  command: string;
  args: readonly string[];
}

const TEST_SSH_PUBKEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockTestPublicKeyMaterialForKraalUnitTests01 test@example.com';

function createMockRunner(overrides: Record<string, LocalCommandResult> = {}): {
  runner: LocalCommandRunner;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const defaults: Record<string, LocalCommandResult> = {
    'incus --version': { stdout: '6.8\n', stderr: '', exitCode: 0 },
    'hc machine ls --json': { stdout: '[]\n', stderr: '', exitCode: 0 },
  };

  const runner: LocalCommandRunner = async (command, args) => {
    calls.push({ command, args });
    const key = [command, ...args].join(' ');
    if (overrides[key]) {
      return overrides[key]!;
    }
    if (command === 'incus' && args[0] === 'info') {
      return { stdout: '', stderr: 'Error: Instance not found', exitCode: 1 };
    }
    if (command === 'incus' && args[0] === 'list' && args[2] === '--format' && args[3] === 'json') {
      const vmName = args[1] ?? 'vm';
      return {
        stdout: JSON.stringify([
          {
            name: vmName,
            state: {
              network: {
                eth0: {
                  addresses: [{ family: 'inet', address: '192.0.2.42', scope: 'global' }],
                },
              },
            },
          },
        ]),
        stderr: '',
        exitCode: 0,
      };
    }
    if (defaults[key]) {
      return defaults[key]!;
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };

  return { runner, calls };
}

describe('node init (E4-06, E4-07, E4-08)', () => {
  let tempDir: string;
  let nodesFile: string;
  let sshPubkeyPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'kraal-node-init-'));
    nodesFile = join(tempDir, 'nodes.json');
    sshPubkeyPath = join(tempDir, 'test_key.pub');
    await writeFile(sshPubkeyPath, `${TEST_SSH_PUBKEY}\n`, 'utf8');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('plans incus node initialization in dry-run by default with 0 mutations and correct step ordering (E4-06, D-W2-3)', async () => {
    const { runner, calls } = createMockRunner();
    const result = await runNodeInit({
      node: 'kraal-vm-1',
      type: 'incus',
      nodesFile,
      runner,
    });

    expect(result.ok).toBe(true);
    expect(exitCodeForNodeInit(result)).toBe(0);
    expect(result.schemaVersion).toBe('1');
    expect(result.command).toBe('node init');
    expect(result.mode).toBe('dry-run');
    expect(result.nodeType).toBe('incus');
    expect(result.target).toBe('kraal-vm-1');

    // No mutating calls in dry-run
    expect(
      calls.every(
        (c) => c.args[0] === '--version' || c.args[0] === 'info' || c.args[0] === 'machine',
      ),
    ).toBe(true);
    expect(
      calls.some((c) => c.args[0] === 'init' || c.args[0] === 'exec' || c.args[1] === 'add'),
    ).toBe(false);

    // Registry file must NOT be created in dry-run
    const regCheck = await loadNodeRegistry({ nodesFile });
    expect(regCheck.ok).toBe(false);

    const ids = result.steps.map((s) => s.id);
    expect(ids).toEqual([
      'incus-vm-create',
      'cloud-init-wait',
      'ssh-hardening',
      'unlock-shadow-for-pubkey',
      'apparmor-userns-sysctl',
      'enable-linger',
      'toolchain-node26',
      'hc-machine-register',
      'register-node',
    ]);

    // ssh-hardening groups reload fallback so apt-get / config failures are never swallowed
    const sshHardeningStep = result.steps.find((s) => s.id === 'ssh-hardening')!;
    expect(sshHardeningStep.command).toContain(
      '&& (systemctl try-reload-or-restart ssh || systemctl try-reload-or-restart sshd)',
    );

    // D-W2-3: usermod -p '*' MUST precede hc registration / SSH bootstrap
    const unlockStep = result.steps.find((s) => s.id === 'unlock-shadow-for-pubkey')!;
    expect(unlockStep.command).toContain("usermod -p '*' kraal");
    expect(unlockStep.command).toContain("usermod -p '*' kraal-admin");
    expect(ids.indexOf('unlock-shadow-for-pubkey')).toBeLessThan(
      ids.indexOf('hc-machine-register'),
    );

    // enable-linger MUST precede hc machine add --install
    expect(ids.indexOf('enable-linger')).toBeLessThan(ids.indexOf('hc-machine-register'));

    // Node 26 LTS + pnpm + ~/.local/bin symlinks
    const toolchainStep = result.steps.find((s) => s.id === 'toolchain-node26')!;
    expect(toolchainStep.command).toContain('node@26');
    expect(toolchainStep.command).toContain('pnpm');
    expect(toolchainStep.command).toContain('~/.local/bin');

    expect(result.rollbackCommands).toContain('incus delete -f kraal-vm-1');
    expect(result.rollbackCommands).toContain('hc machine rm kraal-vm-1');
  });

  it('plans native node initialization without Incus VM / cloud-init steps (E4-06)', async () => {
    const { runner } = createMockRunner();
    const result = await runNodeInit({
      node: 'native-box-1',
      type: 'native',
      nodesFile,
      runner,
    });

    expect(result.ok).toBe(true);
    expect(result.nodeType).toBe('native');
    const ids = result.steps.map((s) => s.id);
    expect(ids).not.toContain('incus-vm-create');
    expect(ids).not.toContain('cloud-init-wait');
    expect(ids).toEqual([
      'verify-two-user-layout',
      'unlock-shadow-for-pubkey',
      'enable-linger',
      'toolchain-node26',
      'hc-machine-register',
      'register-node',
    ]);
  });

  it('applies node init (mocked), registers node atomically in temp nodes.json, copies 0 secrets, and emits operator auth instructions (E4-07)', async () => {
    const { runner, calls } = createMockRunner();
    const result = await runNodeInit({
      node: 'kraal-vm-2',
      type: 'incus',
      apply: true,
      nodesFile,
      sshPubkey: sshPubkeyPath,
      runner,
    });

    expect(result.ok).toBe(true);
    expect(exitCodeForNodeInit(result)).toBe(0);
    expect(result.steps.every((s) => s.status === 'applied')).toBe(true);

    // Registry written with valid schema
    const loaded = await loadNodeRegistry({ nodesFile });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.registry.schemaVersion).toBe('1');
      expect(loaded.registry.nodes).toEqual([{ name: 'kraal-vm-2' }]);
    }

    // Operator auth instructions emitted
    const instructionsText = result.operatorInstructions.join('\n');
    expect(instructionsText).toContain('gh auth login');
    expect(instructionsText).toContain('agy login');
    expect(instructionsText).toContain('claude login');
    expect(instructionsText).toContain('kraalctl node check kraal-vm-2');

    // Zero secrets/tokens/keys/credentials copied in any executed command
    const allExecutedText = calls.map((c) => `${c.command} ${c.args.join(' ')}`).join('\n');
    expect(allExecutedText).not.toMatch(
      /id_ed25519|id_rsa|authorized_keys.*PRIVATE|cookout\/credentials|\.env\b|ghp_|github_pat_|sk-/i,
    );

    // Zero /home/<user> paths or private IPs in JSON or human output
    const combinedOutput = formatNodeInitJson(result) + formatNodeInitHuman(result);
    expect(combinedOutput).not.toMatch(/\/home\/[A-Za-z0-9._-]+/);
    expect(combinedOutput).not.toMatch(
      /\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/,
    );
  });

  it('rejects invalid node names with exit code 2, 0 mutations, sanitized target, and empty operatorInstructions (E4-08)', async () => {
    const invalidNames = [
      '',
      'node 1',
      'kraal@192.168.1.10',
      'node;rm -rf /',
      '-leading-dash',
      'a/b',
    ];
    for (const badName of invalidNames) {
      const { runner, calls } = createMockRunner();
      const result = await runNodeInit({
        node: badName,
        type: 'incus',
        apply: true,
        nodesFile,
        runner,
      });
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('INVALID_NODE_NAME');
      expect(exitCodeForNodeInit(result)).toBe(2);
      expect(result.operatorInstructions).toEqual([]);
      expect(calls).toHaveLength(0);

      const serialized = formatNodeInitJson(result) + formatNodeInitHuman(result);
      expect(serialized).not.toContain('192.168.1.10');
      expect(serialized).not.toContain('hc exec --on');
    }
  });

  it('handles duplicate node idempotently without duplicating or clobbering existing metadata (E4-08)', async () => {
    const existing = {
      schemaVersion: '1',
      nodes: [
        { name: 'existing-vm', description: 'Primary dev node', tags: ['gpu', 'incus'] },
        { name: 'other-vm' },
      ],
    };
    await writeFile(nodesFile, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');

    const { runner } = createMockRunner({
      'incus info existing-vm': { stdout: 'Name: existing-vm\n', stderr: '', exitCode: 0 },
      'hc machine ls --json': {
        stdout: JSON.stringify([{ name: 'existing-vm' }]),
        stderr: '',
        exitCode: 0,
      },
    });

    const result = await runNodeInit({
      node: 'existing-vm',
      type: 'incus',
      apply: true,
      nodesFile,
      runner,
    });

    expect(result.ok).toBe(true);
    expect(result.steps.find((s) => s.id === 'register-node')?.status).toBe('already_satisfied');

    const rawAfter = await readFile(nodesFile, 'utf8');
    expect(JSON.parse(rawAfter)).toEqual(existing);
  });

  it('fails closed without clobbering malformed nodes.json (E4-08)', async () => {
    const malformed = '{ not valid json';
    await writeFile(nodesFile, malformed, 'utf8');

    const { runner, calls } = createMockRunner();
    const result = await runNodeInit({
      node: 'fresh-vm',
      type: 'native',
      apply: true,
      nodesFile,
      runner,
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('NODE_REGISTRY_INVALID');
    expect(exitCodeForNodeInit(result)).toBe(1);
    expect(calls).toHaveLength(0);
    expect(await readFile(nodesFile, 'utf8')).toBe(malformed);
  });

  it('rolls back applied steps and scrubs private paths/IPs/tokens on --apply failure', async () => {
    const { runner } = createMockRunner({
      'hc machine add --name rollback-vm --install kraal@192.0.2.42': {
        stdout: '',
        stderr: 'ssh failed for /home/bob/.ssh at 192.168.55.9 token github_pat_1234567890abcdef',
        exitCode: 1,
      },
    });

    const result = await runNodeInit({
      node: 'rollback-vm',
      type: 'incus',
      apply: true,
      nodesFile,
      sshPubkey: sshPubkeyPath,
      runner,
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('APPLY_FAILED');
    expect(result.steps.find((s) => s.id === 'hc-machine-register')?.status).toBe('failed');
    expect(result.steps.find((s) => s.id === 'register-node')?.status).toBe('skipped');
    expect(result.rollback?.attempted).toBe(true);
    expect(result.rollback?.succeeded).toBe(true);
    expect(result.rollback?.commands).toContain('incus delete -f rollback-vm');

    // Registry was not created
    const regCheck = await loadNodeRegistry({ nodesFile });
    expect(regCheck.ok).toBe(false);

    // Output is sanitized
    const output = formatNodeInitJson(result) + formatNodeInitHuman(result);
    expect(output).not.toContain('/home/bob');
    expect(output).not.toContain('192.168.55.9');
    expect(output).not.toContain('github_pat_1234567890abcdef');
  });

  it('aligns native verify-two-user-layout plan and apply commands including 99-kraal.conf check', async () => {
    const { runner, calls } = createMockRunner();
    const result = await runNodeInit({
      node: 'native-box-2',
      type: 'native',
      apply: true,
      nodesFile,
      runner,
    });

    expect(result.ok).toBe(true);
    const verifyStep = result.steps.find((s) => s.id === 'verify-two-user-layout')!;
    expect(verifyStep.command).toContain('test -f /etc/ssh/sshd_config.d/99-kraal.conf');

    const sshVerifyCall = calls.find(
      (c) => c.command === 'ssh' && c.args[0] === 'native-box-2' && c.args[1]?.includes('id kraal'),
    );
    expect(sshVerifyCall).toBeDefined();
    expect(sshVerifyCall?.args[1]).toContain('test -f /etc/ssh/sshd_config.d/99-kraal.conf');
    expect(verifyStep.command).toBe(`ssh native-box-2 "${sshVerifyCall?.args[1]}"`);
  });

  it('rolls back a partially created Incus VM when device override or start fails inside incus-vm-create', async () => {
    const { runner: r1, calls: c1 } = createMockRunner({
      'incus config device override partial-vm-1 root size=40GiB size.state=80GiB': {
        stdout: '',
        stderr: 'Error: insufficient pool space',
        exitCode: 1,
      },
    });
    const res1 = await runNodeInit({
      node: 'partial-vm-1',
      type: 'incus',
      apply: true,
      nodesFile,
      sshPubkey: sshPubkeyPath,
      runner: r1,
    });
    expect(res1.ok).toBe(false);
    expect(res1.steps.find((s) => s.id === 'incus-vm-create')?.status).toBe('failed');
    expect(res1.rollback?.attempted).toBe(true);
    expect(res1.rollback?.succeeded).toBe(true);
    expect(res1.rollback?.commands).toEqual(['incus delete -f partial-vm-1']);
    expect(
      c1.some((c) => c.command === 'incus' && c.args.join(' ') === 'delete -f partial-vm-1'),
    ).toBe(true);

    const { runner: r2, calls: c2 } = createMockRunner({
      'incus start partial-vm-2': {
        stdout: '',
        stderr: 'Error: KVM busy',
        exitCode: 1,
      },
    });
    const res2 = await runNodeInit({
      node: 'partial-vm-2',
      type: 'incus',
      apply: true,
      nodesFile,
      sshPubkey: sshPubkeyPath,
      runner: r2,
    });
    expect(res2.ok).toBe(false);
    expect(res2.rollback?.attempted).toBe(true);
    expect(res2.rollback?.succeeded).toBe(true);
    expect(res2.rollback?.commands).toEqual(['incus delete -f partial-vm-2']);
    expect(
      c2.some((c) => c.command === 'incus' && c.args.join(' ') === 'delete -f partial-vm-2'),
    ).toBe(true);
  });

  it('redacts gho_/ghu_, short sk-, IPv6, user@host, and .ssh key paths via canonical redactSecrets and sanitizes INVALID_NODE_TYPE', async () => {
    const { runner } = createMockRunner({
      'hc machine add --name secret-vm --install kraal@192.0.2.42': {
        stdout: '',
        stderr:
          'failed for bob@host.example.com at 2001:db8::99 using /home/bob/.ssh/id_ed25519 with gho_abc12345 ghu_xyz67890 sk-short12345',
        exitCode: 1,
      },
    });

    const res = await runNodeInit({
      node: 'secret-vm',
      type: 'incus',
      apply: true,
      nodesFile,
      sshPubkey: sshPubkeyPath,
      runner,
    });
    expect(res.ok).toBe(false);
    const out = formatNodeInitJson(res) + formatNodeInitHuman(res);
    expect(out).not.toContain('bob@host.example.com');
    expect(out).not.toContain('2001:db8::99');
    expect(out).not.toContain('id_ed25519');
    expect(out).not.toContain('gho_abc12345');
    expect(out).not.toContain('ghu_xyz67890');
    expect(out).not.toContain('sk-short12345');
    expect(out).toContain('[REDACTED_TOKEN]');
    expect(out).toContain('[REDACTED_IP]');
    expect(out).toContain('[REDACTED_HOST]');
    expect(out).toContain('[REDACTED_KEY_PATH]');

    // INVALID_NODE_TYPE must sanitize target AND return empty operatorInstructions
    const badTypeRes = await runNodeInit({
      node: 'alice@192.168.77.88',
      type: 'docker' as unknown as 'incus',
      apply: false,
      nodesFile,
      runner,
    });
    expect(badTypeRes.ok).toBe(false);
    expect(badTypeRes.error?.code).toBe('INVALID_NODE_TYPE');
    expect(badTypeRes.operatorInstructions).toEqual([]);
    const badTypeOut = formatNodeInitJson(badTypeRes) + formatNodeInitHuman(badTypeRes);
    expect(badTypeOut).not.toContain('192.168.77.88');
    expect(badTypeOut).not.toContain('alice@');
  });

  it('runs non-interactive lock-safe apt-get with stage markers in ssh-hardening for both plan display and incus exec args', async () => {
    const { runner, calls } = createMockRunner();
    const result = await runNodeInit({
      node: 'kraal-vm-apt',
      type: 'incus',
      apply: true,
      nodesFile,
      sshPubkey: sshPubkeyPath,
      runner,
    });

    expect(result.ok).toBe(true);

    const expectedSnippets = [
      "echo '[ssh-hardening] 1/4 apt-get update'",
      'DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -o DPkg::Lock::Timeout=120 update </dev/null',
      "echo '[ssh-hardening] 2/4 apt-get install'",
      'DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get install -y -o DPkg::Lock::Timeout=120 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold openssh-server git gh jq curl build-essential ca-certificates gnupg unzip </dev/null',
      "echo '[ssh-hardening] 3/4 write 99-kraal.conf'",
      "echo '[ssh-hardening] 4/4 reload ssh'",
    ];

    const sshHardeningStep = result.steps.find((s) => s.id === 'ssh-hardening');
    expect(sshHardeningStep).toBeDefined();
    for (const snippet of expectedSnippets) {
      expect(sshHardeningStep?.command).toContain(snippet);
    }

    const execCall = calls.find(
      (c) =>
        c.command === 'incus' &&
        c.args[0] === 'exec' &&
        c.args[1] === 'kraal-vm-apt' &&
        c.args[3] === 'sh' &&
        c.args[4] === '-c' &&
        c.args[5]?.includes('/etc/ssh/sshd_config.d/99-kraal.conf'),
    );
    expect(execCall).toBeDefined();
    const script = execCall!.args[5]!;
    for (const snippet of expectedSnippets) {
      expect(script).toContain(snippet);
    }
    expect(script).not.toContain('"');
    expect(sshHardeningStep?.command).toBe(`incus exec kraal-vm-apt -- sh -c "${script}"`);
  });

  it('includes stderr, bounded redacted stdout tail, exit code, and elapsed duration when a node init step fails', async () => {
    const longPrefix = 'A'.repeat(1_500);
    const runner: LocalCommandRunner = async (command, args) => {
      if (command === 'incus' && args[0] === '--version') {
        return { stdout: '6.8\n', stderr: '', exitCode: 0 };
      }
      if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'info') {
        return { stdout: '', stderr: 'Error: Instance not found', exitCode: 1 };
      }
      if (
        command === 'incus' &&
        args[0] === 'exec' &&
        args[5]?.includes('/etc/ssh/sshd_config.d/99-kraal.conf')
      ) {
        await new Promise((r) => setTimeout(r, 15));
        return {
          stdout: `${longPrefix}\n[ssh-hardening] 2/4 apt-get install\nsecret token ghp_1234567890abcdefghij\n`,
          stderr: 'dpkg-preconfigure: unable to re-open stdin\nCommand timed out after 600000ms\n',
          exitCode: 124,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const result = await runNodeInit({
      node: 'kraal-vm-diag',
      type: 'incus',
      apply: true,
      nodesFile,
      sshPubkey: sshPubkeyPath,
      runner,
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('APPLY_FAILED');

    const failedStep = result.steps.find((s) => s.id === 'ssh-hardening');
    expect(failedStep?.status).toBe('failed');
    const detail = failedStep?.details?.join('\n') ?? '';
    const errMsg = result.error?.message ?? '';

    for (const text of [detail, errMsg]) {
      expect(text).toContain('exit=124');
      expect(text).toMatch(/duration=\d+ms/);
      expect(text).toContain('dpkg-preconfigure: unable to re-open stdin');
      expect(text).toContain('Command timed out after 600000ms');
      expect(text).toContain('[ssh-hardening] 2/4 apt-get install');
      expect(text).toContain('[REDACTED_TOKEN]');
      expect(text).not.toContain('ghp_1234567890abcdefghij');
      expect(text).toContain('stdout tail: ...');
    }
    expect(detail.length).toBeLessThan(1_500);
  });
});
