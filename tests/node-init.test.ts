import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
    for (const directive of [
      "sshd -T | grep -Fxiq 'passwordauthentication no'",
      "sshd -T | grep -Fxiq 'kbdinteractiveauthentication no'",
      "sshd -T | grep -Fxiq 'permitrootlogin no'",
      "sshd -T | grep -Fxiq 'pubkeyauthentication yes'",
      "sshd -T | grep -Fxiq 'usepam yes'",
    ]) {
      expect(verifyStep.command).toContain(directive);
      expect(sshVerifyCall?.args[1]).toContain(directive);
    }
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
      "echo '[ssh-hardening] 1/5 apt-get update'",
      'DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -o DPkg::Lock::Timeout=120 update </dev/null',
      "echo '[ssh-hardening] 2/5 apt-get install'",
      'DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a UCF_FORCE_CONFFNEW=1 apt-get install -y -o DPkg::Lock::Timeout=120 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold openssh-server git gh jq curl build-essential ca-certificates gnupg unzip </dev/null',
      "echo '[ssh-hardening] 3/5 write 99-kraal.conf'",
      'UsePAM yes\\n',
      "grep -Eq '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\\.d/\\*\\.conf' /etc/ssh/sshd_config",
      'cp -p /etc/ssh/sshd_config /etc/ssh/sshd_config.kraal-bak',
      "printf 'Include /etc/ssh/sshd_config.d/*.conf\\n'",
      "echo '[ssh-hardening] 4/5 reload ssh' && mkdir -p -m 0755 /run/sshd && sshd -t && ",
      "echo '[ssh-hardening] 5/5 verify sshd -T'",
      "sshd -T | grep -Fxiq 'passwordauthentication no'",
      "sshd -T | grep -Fxiq 'kbdinteractiveauthentication no'",
      "sshd -T | grep -Fxiq 'permitrootlogin no'",
      "sshd -T | grep -Fxiq 'pubkeyauthentication yes'",
      "sshd -T | grep -Fxiq 'usepam yes'",
    ];

    const sshHardeningStep = result.steps.find((s) => s.id === 'ssh-hardening');
    expect(sshHardeningStep).toBeDefined();
    for (const snippet of expectedSnippets) {
      expect(sshHardeningStep?.command).toContain(snippet);
    }
    expect(sshHardeningStep?.rollbackCommand).toContain(
      '(! test -f /etc/ssh/sshd_config.kraal-bak || mv -f /etc/ssh/sshd_config.kraal-bak /etc/ssh/sshd_config)',
    );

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
          stdout: `${longPrefix}\n[ssh-hardening] 2/5 apt-get install\nsecret token ghp_1234567890abcdefghij\n`,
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
      expect(text).toContain('[ssh-hardening] 2/5 apt-get install');
      expect(text).toContain('[REDACTED_TOKEN]');
      expect(text).not.toContain('ghp_1234567890abcdefghij');
      expect(text).toContain('stdout tail: ...');
    }
    expect(detail.length).toBeLessThan(1_500);
  });

  it('repairs 1-line sshd_config missing Include, restores backup on rollback, and probes sshd -T for all 5 effective directives', async () => {
    let capturedProbeScript = '';
    let capturedSshHardeningScript = '';
    let capturedRollbackScript = '';

    const runner: LocalCommandRunner = async (command, args) => {
      if (command === 'incus' && args[0] === '--version') {
        return { stdout: '6.8\n', stderr: '', exitCode: 0 };
      }
      if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'info') {
        return { stdout: 'Name: vm-1line\nStatus: RUNNING\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('SSH_HARDENED=1')) {
        capturedProbeScript = args[5];
        // Simulate existing VM where 99-kraal.conf exists on disk but sshd -T does NOT reflect it
        return { stdout: 'SSH_CONF_EXISTS=1\n', stderr: '', exitCode: 0 };
      }
      if (
        command === 'incus' &&
        args[0] === 'exec' &&
        args[5]?.includes('[ssh-hardening] 3/5 write 99-kraal.conf')
      ) {
        capturedSshHardeningScript = args[5];
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('sshd_config.kraal-bak')) {
        capturedRollbackScript = args[5];
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('usermod')) {
        return { stdout: '', stderr: 'trigger rollback', exitCode: 1 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const res = await runNodeInit({
      node: 'vm-1line',
      type: 'incus',
      apply: true,
      nodesFile,
      sshPubkey: sshPubkeyPath,
      runner,
    });

    expect(res.ok).toBe(false);
    expect(res.steps.find((s) => s.id === 'ssh-hardening')?.status).toBe('applied');
    expect(capturedProbeScript).toContain('sshd -T');
    expect(capturedSshHardeningScript).toContain('sshd_config.kraal-bak');
    expect(capturedRollbackScript).toContain('sshd_config.kraal-bak');
    expect(capturedRollbackScript).not.toContain('"');

    // Execute the exact Include guard + rollback shell snippets against a real 1-line sshd_config
    const sshDir = join(tempDir, 'etc-ssh');
    await mkdir(sshDir, { recursive: true });
    const fakeSshdConfig = join(sshDir, 'sshd_config');
    const fakeSshdConfigBak = `${fakeSshdConfig}.kraal-bak`;
    await writeFile(fakeSshdConfig, 'PasswordAuthentication no\n', 'utf8');

    const includeMatch = capturedSshHardeningScript.match(
      /\(grep -Eq '[^']+' \/etc\/ssh\/sshd_config \|\| \{[^}]+\}\)/,
    );
    expect(includeMatch).not.toBeNull();
    const includeSnippet = includeMatch![0]
      .replaceAll('/etc/ssh/sshd_config.kraal-bak', fakeSshdConfigBak)
      .replace(/ \/etc\/ssh\/sshd_config(?=[ ;)])/g, ` ${fakeSshdConfig}`);

    const firstApply = spawnSync('sh', ['-c', includeSnippet], { encoding: 'utf8' });
    expect(firstApply.status).toBe(0);
    expect(await readFile(fakeSshdConfigBak, 'utf8')).toBe('PasswordAuthentication no\n');
    expect(await readFile(fakeSshdConfig, 'utf8')).toBe(
      'Include /etc/ssh/sshd_config.d/*.conf\nPasswordAuthentication no\n',
    );

    // Second run must be idempotent (no duplicate Include line)
    const secondApply = spawnSync('sh', ['-c', includeSnippet], { encoding: 'utf8' });
    expect(secondApply.status).toBe(0);
    expect(await readFile(fakeSshdConfig, 'utf8')).toBe(
      'Include /etc/ssh/sshd_config.d/*.conf\nPasswordAuthentication no\n',
    );

    // Rollback snippet must restore the original 1-line file and remove the backup
    const restoreMatch = capturedRollbackScript.match(
      /\(! test -f \/etc\/ssh\/sshd_config\.kraal-bak \|\| mv -f \/etc\/ssh\/sshd_config\.kraal-bak \/etc\/ssh\/sshd_config\)/,
    );
    expect(restoreMatch).not.toBeNull();
    const restoreSnippet = restoreMatch![0]
      .replaceAll('/etc/ssh/sshd_config.kraal-bak', fakeSshdConfigBak)
      .replaceAll(' /etc/ssh/sshd_config)', ` ${fakeSshdConfig})`);
    const restoreRun = spawnSync('sh', ['-c', restoreSnippet], { encoding: 'utf8' });
    expect(restoreRun.status).toBe(0);
    expect(await readFile(fakeSshdConfig, 'utf8')).toBe('PasswordAuthentication no\n');

    // Execute NODE_STATE_PROBE_SCRIPT SSH section against stub sshd to prove 99-kraal.conf alone is not enough
    const fakeDropIn = join(sshDir, '99-kraal.conf');
    await writeFile(
      fakeDropIn,
      'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\nPubkeyAuthentication yes\nUsePAM yes\n',
      'utf8',
    );
    const fakeBinDir = join(tempDir, 'fake-sshd-bin');
    await mkdir(fakeBinDir, { recursive: true });
    const fakeSshd = join(fakeBinDir, 'sshd');
    const probeSshOnly = capturedProbeScript
      .split('KRAAL_PW=')[0]!
      .replaceAll('/etc/ssh/sshd_config.d/99-kraal.conf', fakeDropIn);

    // Case A: omitting any single effective directive from sshd -T (e.g. 1-line sshd_config ignoring 99-kraal.conf) -> SSH_HARDENED NOT set
    const effectiveDirectives = [
      'passwordauthentication no',
      'kbdinteractiveauthentication no',
      'permitrootlogin no',
      'pubkeyauthentication yes',
      'usepam yes',
    ];
    for (const omitted of effectiveDirectives) {
      const partialLines = effectiveDirectives.filter((d) => d !== omitted).join('\\n');
      await writeFile(fakeSshd, `#!/usr/bin/env sh\nprintf "${partialLines}\\n"\n`, 'utf8');
      await chmod(fakeSshd, 0o755);
      const probePartial = spawnSync('sh', ['-c', probeSshOnly], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${fakeBinDir}:${process.env['PATH'] ?? ''}` },
      });
      expect(probePartial.status).toBe(0);
      expect(probePartial.stdout).toContain('SSH_CONF_EXISTS=1');
      expect(probePartial.stdout).not.toContain('SSH_HARDENED=1');
    }

    // Case B: sshd -T fails (exit 1) -> SSH_HARDENED NOT set
    await writeFile(fakeSshd, '#!/usr/bin/env sh\nexit 1\n', 'utf8');
    const probeFailing = spawnSync('sh', ['-c', probeSshOnly], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env['PATH'] ?? ''}` },
    });
    expect(probeFailing.status).toBe(0);
    expect(probeFailing.stdout).not.toContain('SSH_HARDENED=1');

    // Case C: sshd -T outputs all 5 effective directives -> SSH_HARDENED=1
    await writeFile(
      fakeSshd,
      '#!/usr/bin/env sh\nprintf "passwordauthentication no\\nkbdinteractiveauthentication no\\npermitrootlogin no\\npubkeyauthentication yes\\nusepam yes\\n"\n',
      'utf8',
    );
    const probeEffective = spawnSync('sh', ['-c', probeSshOnly], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env['PATH'] ?? ''}` },
    });
    expect(probeEffective.status).toBe(0);
    expect(probeEffective.stdout).toContain('SSH_HARDENED=1');
  });

  it('creates /run/sshd (0755) before sshd -t and sshd -T across ssh-hardening, nativeVerifyCmd, and NODE_STATE_PROBE_SCRIPT', async () => {
    let capturedProbeScript = '';
    let capturedHardeningScript = '';

    const incusRunner: LocalCommandRunner = async (command, args) => {
      if (command === 'incus' && args[0] === '--version') {
        return { stdout: '6.8\n', stderr: '', exitCode: 0 };
      }
      if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'info') {
        return { stdout: 'Name: vm-run-sshd\nStatus: RUNNING\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('SSH_HARDENED=1')) {
        capturedProbeScript = args[5];
        return { stdout: 'SSH_CONF_EXISTS=0\n', stderr: '', exitCode: 0 };
      }
      if (
        command === 'incus' &&
        args[0] === 'exec' &&
        args[5]?.includes('[ssh-hardening] 4/5 reload ssh')
      ) {
        capturedHardeningScript = args[5];
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'list') {
        return {
          stdout: JSON.stringify([
            {
              name: 'vm-run-sshd',
              state: {
                network: {
                  eth0: {
                    addresses: [{ family: 'inet', address: '192.0.2.55', scope: 'global' }],
                  },
                },
              },
            },
          ]),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const incusRes = await runNodeInit({
      node: 'vm-run-sshd',
      type: 'incus',
      apply: true,
      nodesFile,
      sshPubkey: sshPubkeyPath,
      runner: incusRunner,
    });
    expect(incusRes.ok).toBe(true);

    // 1) sshHardeningCmd creates /run/sshd right before sshd -t AND in step 5/5 before sshd -T
    const step4Idx = capturedHardeningScript.indexOf("echo '[ssh-hardening] 4/5 reload ssh'");
    const mkdirBeforeTestIdx = capturedHardeningScript.indexOf(
      'mkdir -p -m 0755 /run/sshd',
      step4Idx,
    );
    const sshdTestIdx = capturedHardeningScript.indexOf('sshd -t', step4Idx);
    expect(mkdirBeforeTestIdx).toBeGreaterThan(step4Idx);
    expect(mkdirBeforeTestIdx).toBeLessThan(sshdTestIdx);

    const step5Marker = "echo '[ssh-hardening] 5/5 verify sshd -T'";
    const step5Idx = capturedHardeningScript.indexOf(step5Marker);
    const afterStep5 = step5Idx + step5Marker.length;
    const mkdirBeforeVerifyIdx = capturedHardeningScript.indexOf(
      'mkdir -p -m 0755 /run/sshd',
      afterStep5,
    );
    const sshdVerifyIdx = capturedHardeningScript.indexOf('sshd -T', afterStep5);
    expect(mkdirBeforeVerifyIdx).toBeGreaterThan(step5Idx);
    expect(mkdirBeforeVerifyIdx).toBeLessThan(sshdVerifyIdx);
    expect(capturedHardeningScript).not.toContain('"');

    // 2) nativeVerifyCmd includes mkdir -p -m 0755 /run/sshd before sshd -T and has zero double quotes
    const { runner: nativeRunner, calls: nativeCalls } = createMockRunner();
    const nativeRes = await runNodeInit({
      node: 'native-run-sshd',
      type: 'native',
      apply: true,
      nodesFile,
      runner: nativeRunner,
    });
    expect(nativeRes.ok).toBe(true);
    const nativeVerifyCall = nativeCalls.find(
      (c) =>
        c.command === 'ssh' && c.args[0] === 'native-run-sshd' && c.args[1]?.includes('id kraal'),
    );
    expect(nativeVerifyCall).toBeDefined();
    const nativeCmd = nativeVerifyCall!.args[1]!;
    expect(nativeCmd).not.toContain('"');
    expect(nativeCmd.indexOf('mkdir -p -m 0755 /run/sshd')).toBeGreaterThan(-1);
    expect(nativeCmd.indexOf('mkdir -p -m 0755 /run/sshd')).toBeLessThan(
      nativeCmd.indexOf('sshd -T'),
    );

    // 3) NODE_STATE_PROBE_SCRIPT creates /run/sshd (mode 0755) before running sshd -T
    expect(capturedProbeScript.indexOf('mkdir -p -m 0755 /run/sshd')).toBeGreaterThan(-1);
    expect(capturedProbeScript.indexOf('mkdir -p -m 0755 /run/sshd')).toBeLessThan(
      capturedProbeScript.indexOf('sshd -T'),
    );

    const fakeRunSshd = join(tempDir, 'run-sshd');
    const fakeDropIn = join(tempDir, '99-kraal.conf');
    await writeFile(fakeDropIn, 'PasswordAuthentication no\n', 'utf8');
    const fakeBinDir = join(tempDir, 'fake-sshd-rundir-bin');
    await mkdir(fakeBinDir, { recursive: true });
    const fakeSshd = join(fakeBinDir, 'sshd');
    await writeFile(
      fakeSshd,
      [
        '#!/usr/bin/env sh',
        `if [ ! -d "${fakeRunSshd}" ]; then`,
        '  echo "Missing privilege separation directory: /run/sshd" >&2',
        '  exit 255',
        'fi',
        'printf "passwordauthentication no\\nkbdinteractiveauthentication no\\npermitrootlogin no\\npubkeyauthentication yes\\nusepam yes\\n"',
        '',
      ].join('\n'),
      'utf8',
    );
    await chmod(fakeSshd, 0o755);

    const probeSshOnly = capturedProbeScript
      .split('KRAAL_PW=')[0]!
      .replaceAll('/etc/ssh/sshd_config.d/99-kraal.conf', fakeDropIn)
      .replaceAll('/run/sshd', fakeRunSshd);

    const probeRun = spawnSync('sh', ['-c', probeSshOnly], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env['PATH'] ?? ''}` },
    });
    expect(probeRun.status).toBe(0);
    expect(probeRun.stdout).toContain('SSH_HARDENED=1');
  });

  it('rolls back ssh-hardening on failure (needsRollback: true) and guards rollback SSH reload when openssh-server is missing', async () => {
    let capturedRollbackScript = '';
    const execScripts: string[] = [];

    const runner: LocalCommandRunner = async (command, args) => {
      if (command === 'incus' && args[0] === '--version') {
        return { stdout: '6.8\n', stderr: '', exitCode: 0 };
      }
      if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'info') {
        return { stdout: 'Name: vm-ssh-fail\nStatus: RUNNING\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('SSH_HARDENED=1')) {
        return { stdout: 'SSH_CONF_EXISTS=1\n', stderr: '', exitCode: 0 };
      }
      if (
        command === 'incus' &&
        args[0] === 'exec' &&
        args[5]?.includes('[ssh-hardening] 1/5 apt-get update')
      ) {
        execScripts.push(args[5]);
        return {
          stdout: '[ssh-hardening] 2/5 apt-get install\n',
          stderr: 'apt failed',
          exitCode: 100,
        };
      }
      if (
        command === 'incus' &&
        args[0] === 'exec' &&
        args[5]?.includes('systemctl cat ssh.service')
      ) {
        capturedRollbackScript = args[5];
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const res = await runNodeInit({
      node: 'vm-ssh-fail',
      type: 'incus',
      apply: true,
      nodesFile,
      sshPubkey: sshPubkeyPath,
      runner,
    });

    expect(res.ok).toBe(false);
    expect(res.steps.find((s) => s.id === 'ssh-hardening')?.status).toBe('failed');
    expect(res.rollback?.attempted).toBe(true);
    expect(res.rollback?.succeeded).toBe(true);
    expect(capturedRollbackScript).toContain('systemctl cat ssh.service');
    expect(capturedRollbackScript).toContain('systemctl cat sshd.service');
    expect(capturedRollbackScript).not.toContain('"');

    // Execute the exact rollback script in sh -c against fake filesystem + stub systemctl
    const fakeEtcSsh = join(tempDir, 'rb-etc-ssh');
    const fakeEtcSshD = join(fakeEtcSsh, 'sshd_config.d');
    await mkdir(fakeEtcSshD, { recursive: true });
    const fakeBinDir = join(tempDir, 'rb-bin');
    await mkdir(fakeBinDir, { recursive: true });
    const fakeSystemctl = join(fakeBinDir, 'systemctl');

    const localizedRollback = capturedRollbackScript
      .replaceAll('/etc/ssh/sshd_config.d', fakeEtcSshD)
      .replaceAll('/etc/ssh/sshd_config', join(fakeEtcSsh, 'sshd_config'));

    // Case 1: neither ssh.service nor sshd.service exists (openssh-server not installed) -> exit 0
    await writeFile(
      fakeSystemctl,
      '#!/usr/bin/env sh\nif [ "$1" = "cat" ]; then exit 1; fi\nexit 99\n',
      'utf8',
    );
    await chmod(fakeSystemctl, 0o755);
    const rbNoUnit = spawnSync('sh', ['-c', localizedRollback], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env['PATH'] ?? ''}` },
    });
    expect(rbNoUnit.status).toBe(0);

    // Case 2: ssh.service exists and try-reload-or-restart ssh succeeds -> exit 0
    await writeFile(
      fakeSystemctl,
      [
        '#!/usr/bin/env sh',
        'if [ "$1" = "cat" ] && [ "$2" = "ssh.service" ]; then exit 0; fi',
        'if [ "$1" = "try-reload-or-restart" ] && [ "$2" = "ssh" ]; then exit 0; fi',
        'exit 1',
        '',
      ].join('\n'),
      'utf8',
    );
    const rbSshOk = spawnSync('sh', ['-c', localizedRollback], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env['PATH'] ?? ''}` },
    });
    expect(rbSshOk.status).toBe(0);

    // Case 3: ssh.service exists and try-reload-or-restart ssh fails -> fails closed (non-zero)
    await writeFile(
      fakeSystemctl,
      [
        '#!/usr/bin/env sh',
        'if [ "$1" = "cat" ] && [ "$2" = "ssh.service" ]; then exit 0; fi',
        'if [ "$1" = "try-reload-or-restart" ] && [ "$2" = "ssh" ]; then exit 1; fi',
        'exit 0',
        '',
      ].join('\n'),
      'utf8',
    );
    const rbSshFail = spawnSync('sh', ['-c', localizedRollback], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env['PATH'] ?? ''}` },
    });
    expect(rbSshFail.status).not.toBe(0);

    // Case 4: only sshd.service exists and try-reload-or-restart sshd fails -> fails closed (non-zero)
    await writeFile(
      fakeSystemctl,
      [
        '#!/usr/bin/env sh',
        'if [ "$1" = "cat" ] && [ "$2" = "sshd.service" ]; then exit 0; fi',
        'if [ "$1" = "cat" ]; then exit 1; fi',
        'if [ "$1" = "try-reload-or-restart" ] && [ "$2" = "sshd" ]; then exit 1; fi',
        'exit 0',
        '',
      ].join('\n'),
      'utf8',
    );
    const rbSshdFail = spawnSync('sh', ['-c', localizedRollback], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env['PATH'] ?? ''}` },
    });
    expect(rbSshdFail.status).not.toBe(0);
  });

  it('clears stale .kraal-bak files before ssh-hardening backups, cleans them up on success, and keeps them for rollback on failure', async () => {
    // 1) Success path on existing VM with pre-existing 99-kraal.conf
    const successCalls: RecordedCall[] = [];
    const successRunner: LocalCommandRunner = async (command, args) => {
      successCalls.push({ command, args });
      if (command === 'incus' && args[0] === '--version') {
        return { stdout: '6.8\n', stderr: '', exitCode: 0 };
      }
      if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'info') {
        return { stdout: 'Name: vm-bak-ok\nStatus: RUNNING\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('SSH_HARDENED=1')) {
        return { stdout: 'SSH_CONF_EXISTS=1\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'list') {
        return {
          stdout: JSON.stringify([
            {
              name: 'vm-bak-ok',
              state: {
                network: {
                  eth0: {
                    addresses: [{ family: 'inet', address: '192.0.2.77', scope: 'global' }],
                  },
                },
              },
            },
          ]),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const okRes = await runNodeInit({
      node: 'vm-bak-ok',
      type: 'incus',
      apply: true,
      nodesFile,
      sshPubkey: sshPubkeyPath,
      runner: successRunner,
    });
    expect(okRes.ok).toBe(true);

    const hardeningCall = successCalls.find(
      (c) =>
        c.command === 'incus' &&
        c.args[0] === 'exec' &&
        c.args[5]?.includes('[ssh-hardening] 1/5 apt-get update'),
    );
    expect(hardeningCall).toBeDefined();
    const hardeningScript = hardeningCall!.args[5]!;
    const staleRmPrefix =
      'rm -f /etc/ssh/sshd_config.kraal-bak /etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak && ';
    expect(hardeningScript.startsWith(staleRmPrefix)).toBe(true);
    expect(hardeningScript.indexOf(staleRmPrefix)).toBeLessThan(
      hardeningScript.indexOf(
        'cp -p /etc/ssh/sshd_config.d/99-kraal.conf /etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak',
      ),
    );

    const cleanupCall = successCalls.find(
      (c) =>
        c.command === 'incus' &&
        c.args.join(' ') ===
          'exec vm-bak-ok -- rm -f /etc/ssh/sshd_config.kraal-bak /etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak',
    );
    expect(cleanupCall).toBeDefined();

    // 2) Failure in a subsequent step must NOT run post-success cleanup, and must run rollback to restore backups
    const failCalls: RecordedCall[] = [];
    const failRunner: LocalCommandRunner = async (command, args) => {
      failCalls.push({ command, args });
      if (command === 'incus' && args[0] === '--version') {
        return { stdout: '6.8\n', stderr: '', exitCode: 0 };
      }
      if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'info') {
        return { stdout: 'Name: vm-bak-fail\nStatus: RUNNING\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('SSH_HARDENED=1')) {
        return { stdout: 'SSH_CONF_EXISTS=1\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('usermod')) {
        return { stdout: '', stderr: 'usermod failed', exitCode: 1 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const failRes = await runNodeInit({
      node: 'vm-bak-fail',
      type: 'incus',
      apply: true,
      nodesFile: join(tempDir, 'nodes-fail.json'),
      sshPubkey: sshPubkeyPath,
      runner: failRunner,
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.rollback?.attempted).toBe(true);
    expect(failRes.rollback?.succeeded).toBe(true);
    expect(
      failCalls.some(
        (c) =>
          c.command === 'incus' &&
          c.args.join(' ') ===
            'exec vm-bak-fail -- rm -f /etc/ssh/sshd_config.kraal-bak /etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak',
      ),
    ).toBe(false);
    expect(
      failCalls.some(
        (c) =>
          c.command === 'incus' &&
          c.args[5]?.includes(
            'mv -f /etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak /etc/ssh/sshd_config.d/99-kraal.conf',
          ),
      ),
    ).toBe(true);

    // 3) When ssh-hardening is already_satisfied, post-success backup cleanup is skipped
    const satisfiedCalls: RecordedCall[] = [];
    const satisfiedRunner: LocalCommandRunner = async (command, args) => {
      satisfiedCalls.push({ command, args });
      if (command === 'incus' && args[0] === '--version') {
        return { stdout: '6.8\n', stderr: '', exitCode: 0 };
      }
      if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
        return { stdout: JSON.stringify([{ name: 'vm-bak-sat' }]), stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'info') {
        return { stdout: 'Name: vm-bak-sat\nStatus: RUNNING\n', stderr: '', exitCode: 0 };
      }
      if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('SSH_HARDENED=1')) {
        return {
          stdout:
            'SSH_CONF_EXISTS=1\nSSH_HARDENED=1\nKRAAL_SHADOW_UNLOCKED=1\nADMIN_SHADOW_UNLOCKED=1\nSYSCTL_OK=1\nLINGER=yes\nTOOLCHAIN_OK=1\n',
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const satRes = await runNodeInit({
      node: 'vm-bak-sat',
      type: 'incus',
      apply: true,
      nodesFile: join(tempDir, 'nodes-sat.json'),
      sshPubkey: sshPubkeyPath,
      runner: satisfiedRunner,
    });
    expect(satRes.ok).toBe(true);
    expect(
      satisfiedCalls.some(
        (c) =>
          c.command === 'incus' &&
          c.args.join(' ') ===
            'exec vm-bak-sat -- rm -f /etc/ssh/sshd_config.kraal-bak /etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak',
      ),
    ).toBe(false);
  });
});
