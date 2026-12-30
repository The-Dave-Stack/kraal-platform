import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  defaultLocalCommandRunner,
  extractIncusBridgeIpv4,
  hasRealPort53Conflict,
  runHostPrepare,
} from '../src/node/host-prepare.js';
import type { LocalCommandOptions, LocalCommandRunner } from '../src/node/host-prepare.js';
import {
  NODE_INIT_TIMEOUTS,
  buildCloudInitUserData,
  buildHcMachineAddArgs,
  buildSshViaCommand,
  exitCodeForNodeInit,
  extractIncusVmIpv4,
  runNodeInit,
  validateSshPublicKeyContent,
} from '../src/node/node-init.js';

const TEST_PUBKEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKeyMaterialForContractTestsOnly001 test@example.com';

interface RecordedCall {
  command: string;
  args: readonly string[];
  options?: LocalCommandOptions;
}

describe('node init & host prepare remediation contracts', () => {
  let tempDir: string;
  let nodesFile: string;
  let pubkeyFile: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'kraal-init-prepare-contracts-'));
    nodesFile = join(tempDir, 'nodes.json');
    pubkeyFile = join(tempDir, 'kraal_test.pub');
    await writeFile(pubkeyFile, `${TEST_PUBKEY}\n`, 'utf8');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('1. Real hc machine add CLI contract & target/via handling', () => {
    it('validates generated hc machine add args against real `hc machine add --help` when hc is on PATH', () => {
      const targetArgs = buildHcMachineAddArgs({ node: 'vm-alpha', target: 'kraal@192.0.2.15' });
      expect(targetArgs).toEqual([
        'machine',
        'add',
        '--name',
        'vm-alpha',
        '--install',
        'kraal@192.0.2.15',
      ]);

      const viaArgs = buildHcMachineAddArgs({
        node: 'vm-alpha',
        via: 'ssh -o BatchMode=yes kraal@192.0.2.15',
      });
      expect(viaArgs).toEqual([
        'machine',
        'add',
        '--name',
        'vm-alpha',
        '--via',
        'ssh -o BatchMode=yes kraal@192.0.2.15',
        '--install',
      ]);
      // --via must never be combined with a positional <TARGET>
      expect(viaArgs[viaArgs.length - 1]).toBe('--install');

      const helpProbe = spawnSync('hc', ['machine', 'add', '--help'], { encoding: 'utf8' });
      if (helpProbe.error || helpProbe.status !== 0) {
        return;
      }
      const helpText = `${helpProbe.stdout}\n${helpProbe.stderr}`;
      expect(helpText).toContain('--name');
      expect(helpText).toContain('--install');
      expect(helpText).toContain('--via');
      expect(helpText).toContain('[TARGET]');

      // Verify every flag we generate appears in real hc help output
      for (const args of [targetArgs, viaArgs]) {
        const flags = args.filter((a) => a.startsWith('--'));
        for (const flag of flags) {
          expect(helpText).toContain(flag);
        }
        const hasVia = args.includes('--via');
        const hasPositionalTarget = !hasVia && !args[args.length - 1]!.startsWith('--');
        expect(hasVia || hasPositionalTarget).toBe(true);
      }
    });

    it('auto-discovers Incus VM IPv4 via `incus list <node> --format json` when --target/--via omitted', async () => {
      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args, options) => {
        calls.push({ command, args, ...(options ? { options } : {}) });
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        if (command === 'incus' && args[0] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                name: 'vm-auto-ip',
                state: {
                  network: {
                    lo: { addresses: [{ family: 'inet', address: '127.0.0.1', scope: 'local' }] },
                    eth0: {
                      addresses: [
                        { family: 'inet6', address: 'fe80::1', scope: 'link' },
                        { family: 'inet', address: '198.51.100.24', scope: 'global' },
                      ],
                    },
                  },
                },
              },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
          return { stdout: '[]\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const res = await runNodeInit({
        node: 'vm-auto-ip',
        type: 'incus',
        apply: true,
        nodesFile,
        sshPubkey: pubkeyFile,
        runner,
      });

      expect(res.ok).toBe(true);
      const hcAddCall = calls.find(
        (c) => c.command === 'hc' && c.args[0] === 'machine' && c.args[1] === 'add',
      );
      expect(hcAddCall?.args).toEqual([
        'machine',
        'add',
        '--name',
        'vm-auto-ip',
        '--install',
        'kraal@198.51.100.24',
      ]);
      expect(hcAddCall?.options?.timeoutMs).toBe(NODE_INIT_TIMEOUTS.hcMachineAdd);
    });

    it('passes --via without positional TARGET and rejects combining --target and --via', async () => {
      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args, options) => {
        calls.push({ command, args, ...(options ? { options } : {}) });
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
          return { stdout: '[]\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const bothRes = await runNodeInit({
        node: 'vm-conflict',
        type: 'incus',
        target: 'kraal@192.0.2.10',
        via: 'ssh kraal@192.0.2.10',
        nodesFile,
        sshPubkey: pubkeyFile,
        runner,
      });
      expect(bothRes.ok).toBe(false);
      expect(bothRes.error?.code).toBe('INVALID_ARGUMENTS');
      expect(exitCodeForNodeInit(bothRes)).toBe(2);

      const viaCmd = 'ssh -o IdentitiesOnly=yes -o BatchMode=yes kraal@192.0.2.10';
      const viaRes = await runNodeInit({
        node: 'vm-via',
        type: 'incus',
        apply: true,
        via: viaCmd,
        nodesFile,
        sshPubkey: pubkeyFile,
        runner,
      });
      expect(viaRes.ok).toBe(true);
      const hcAddCall = calls.find(
        (c) => c.command === 'hc' && c.args[0] === 'machine' && c.args[1] === 'add',
      );
      expect(hcAddCall?.args).toEqual([
        'machine',
        'add',
        '--name',
        'vm-via',
        '--via',
        viaCmd,
        '--install',
      ]);
    });

    it('extractIncusVmIpv4 ignores loopback and link-local addresses', () => {
      const json = JSON.stringify([
        {
          name: 'node-a',
          state: {
            network: {
              lo: { addresses: [{ family: 'inet', address: '127.0.0.1', scope: 'local' }] },
              enp5s0: { addresses: [{ family: 'inet', address: '203.0.113.9', scope: 'global' }] },
            },
          },
        },
      ]);
      expect(extractIncusVmIpv4(json, 'node-a')).toBe('203.0.113.9');
      expect(extractIncusVmIpv4(json, 'missing')).toBeNull();
      expect(extractIncusVmIpv4('not-json', 'node-a')).toBeNull();
    });
  });

  describe('2. Cloud-init ssh_authorized_keys & fail-closed private key rejection', () => {
    it('injects ssh_authorized_keys for both kraal and kraal-admin in cloud-init', async () => {
      const userData = buildCloudInitUserData('vm-keys', TEST_PUBKEY);
      expect(userData).toContain('name: kraal');
      expect(userData).toContain('name: kraal-admin');
      const occurrences = userData.split(TEST_PUBKEY).length - 1;
      expect(occurrences).toBe(2);

      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args) => {
        calls.push({ command, args });
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        if (command === 'incus' && args[0] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                name: 'vm-keys',
                state: {
                  network: {
                    eth0: {
                      addresses: [{ family: 'inet', address: '192.0.2.5', scope: 'global' }],
                    },
                  },
                },
              },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      };

      const res = await runNodeInit({
        node: 'vm-keys',
        type: 'incus',
        apply: true,
        nodesFile,
        sshPubkey: pubkeyFile,
        runner,
      });
      expect(res.ok).toBe(true);
      const initCall = calls.find((c) => c.command === 'incus' && c.args[0] === 'init');
      const userDataArg = initCall?.args.find((a) => a.startsWith('cloud-init.user-data='));
      expect(userDataArg).toContain('ssh_authorized_keys:');
      expect(userDataArg?.split(TEST_PUBKEY).length).toBe(3);
    });

    it('fails closed when a private key file is passed to --ssh-pubkey', async () => {
      const fakePrivKeyPath = join(tempDir, 'id_ed25519');
      await writeFile(
        fakePrivKeyPath,
        '-----BEGIN OPENSSH PRIVATE KEY-----\nnot-a-real-key\n-----END OPENSSH PRIVATE KEY-----\n',
        'utf8',
      );

      expect(validateSshPublicKeyContent('-----BEGIN RSA PRIVATE KEY-----\nabc').ok).toBe(false);

      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args) => {
        calls.push({ command, args });
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const res = await runNodeInit({
        node: 'vm-priv',
        type: 'incus',
        apply: true,
        nodesFile,
        sshPubkey: fakePrivKeyPath,
        runner,
      });
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe('PRIVATE_KEY_REJECTED');
      expect(calls.some((c) => c.command === 'incus' && c.args[0] === 'init')).toBe(false);
    });

    it('fails closed with MISSING_SSH_PUBKEY in --apply when no pubkey exists, and auto-detects ~/.ssh/id_ed25519_kraal.pub first', async () => {
      const emptyHome = join(tempDir, 'empty-home');
      await mkdir(emptyHome, { recursive: true });

      const runner: LocalCommandRunner = async (command, args) => {
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      };

      const missingRes = await runNodeInit({
        node: 'vm-nokey',
        type: 'incus',
        apply: true,
        homeDir: emptyHome,
        nodesFile,
        runner,
      });
      expect(missingRes.ok).toBe(false);
      expect(missingRes.error?.code).toBe('MISSING_SSH_PUBKEY');

      // Now place both keys in homeDir/.ssh and confirm id_ed25519_kraal.pub takes precedence
      const sshDir = join(emptyHome, '.ssh');
      await mkdir(sshDir, { recursive: true });
      const kraalKey =
        'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKraalDedicatedPublicKeyMaterialForTests0002 kraal@example.com';
      const defaultKey =
        'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDefaultFallbackPublicKeyMaterialForTests003 default@example.com';
      await writeFile(join(sshDir, 'id_ed25519_kraal.pub'), `${kraalKey}\n`, 'utf8');
      await writeFile(join(sshDir, 'id_ed25519.pub'), `${defaultKey}\n`, 'utf8');

      const calls: RecordedCall[] = [];
      const trackingRunner: LocalCommandRunner = async (command, args) => {
        calls.push({ command, args });
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        if (command === 'incus' && args[0] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                name: 'vm-autokey',
                state: {
                  network: {
                    eth0: {
                      addresses: [{ family: 'inet', address: '192.0.2.8', scope: 'global' }],
                    },
                  },
                },
              },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      };

      const autoRes = await runNodeInit({
        node: 'vm-autokey',
        type: 'incus',
        apply: true,
        homeDir: emptyHome,
        nodesFile,
        runner: trackingRunner,
      });
      expect(autoRes.ok).toBe(true);
      const initCall = calls.find((c) => c.command === 'incus' && c.args[0] === 'init');
      const userDataArg = initCall?.args.find((a) => a.startsWith('cloud-init.user-data='));
      expect(userDataArg).toContain(kraalKey);
      expect(userDataArg).not.toContain(defaultKey);
    });
  });

  describe('3. Per-step timeouts & orphan VM rollback on timed-out incus init', () => {
    it('passes realistic per-step timeoutMs values and cleans up orphan VM when incus init times out after creating partial VM', async () => {
      const calls: RecordedCall[] = [];
      let vmCreatedPartially = false;

      const runner: LocalCommandRunner = async (command, args, options) => {
        calls.push({ command, args, ...(options ? { options } : {}) });
        if (command === 'incus' && args[0] === 'info') {
          return vmCreatedPartially
            ? { stdout: 'Name: vm-slow\nStatus: STOPPED\n', stderr: '', exitCode: 0 }
            : { stdout: '', stderr: 'Error: Instance not found', exitCode: 1 };
        }
        if (command === 'incus' && args[0] === 'init') {
          // Simulate a slow image download that partially created the VM before timing out
          vmCreatedPartially = true;
          return { stdout: '', stderr: 'Command timed out after 900000ms', exitCode: 124 };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
          return { stdout: '[]\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const res = await runNodeInit({
        node: 'vm-slow',
        type: 'incus',
        apply: true,
        nodesFile,
        sshPubkey: pubkeyFile,
        runner,
      });

      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe('APPLY_FAILED');
      expect(res.rollback?.attempted).toBe(true);
      expect(res.rollback?.succeeded).toBe(true);
      expect(res.rollback?.commands).toEqual(['incus delete -f vm-slow']);

      const initCall = calls.find((c) => c.command === 'incus' && c.args[0] === 'init');
      expect(initCall?.options?.timeoutMs).toBe(NODE_INIT_TIMEOUTS.incusInit);
      expect(initCall?.options?.timeoutMs).toBeGreaterThanOrEqual(900_000);

      const deleteCall = calls.find(
        (c) => c.command === 'incus' && c.args.join(' ') === 'delete -f vm-slow',
      );
      expect(deleteCall).toBeDefined();
      expect(deleteCall?.options?.timeoutMs).toBe(NODE_INIT_TIMEOUTS.rollback);
    });

    it('passes extended timeouts to cloud-init wait, ssh-hardening, toolchain, and hc machine add', async () => {
      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args, options) => {
        calls.push({ command, args, ...(options ? { options } : {}) });
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        if (command === 'incus' && args[0] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                name: 'vm-timeouts',
                state: {
                  network: {
                    eth0: {
                      addresses: [{ family: 'inet', address: '192.0.2.9', scope: 'global' }],
                    },
                  },
                },
              },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      };

      const res = await runNodeInit({
        node: 'vm-timeouts',
        type: 'incus',
        apply: true,
        nodesFile,
        sshPubkey: pubkeyFile,
        runner,
      });
      expect(res.ok).toBe(true);

      const cloudInitCall = calls.find((c) => c.args.includes('cloud-init'));
      expect(cloudInitCall?.options?.timeoutMs).toBe(NODE_INIT_TIMEOUTS.cloudInitWait);

      const aptCall = calls.find((c) => c.args.some((a) => a.includes('apt-get update')));
      expect(aptCall?.options?.timeoutMs).toBe(NODE_INIT_TIMEOUTS.sshHardening);

      const miseCall = calls.find((c) => c.args.some((a) => a.includes('mise.run')));
      expect(miseCall?.options?.timeoutMs).toBe(NODE_INIT_TIMEOUTS.toolchain);

      const hcAddCall = calls.find((c) => c.command === 'hc' && c.args[1] === 'add');
      expect(hcAddCall?.options?.timeoutMs).toBe(NODE_INIT_TIMEOUTS.hcMachineAdd);
    });
  });

  describe('4. Safe non-destructive idempotency on existing node', () => {
    it('never removes 99-kraal.conf, disables linger, or locks shadow accounts when re-run fails on a later step', async () => {
      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args, options) => {
        calls.push({ command, args, ...(options ? { options } : {}) });
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: 'Name: existing-node\nStatus: RUNNING\n', stderr: '', exitCode: 0 };
        }
        if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('SSH_HARDENED=1')) {
          return {
            stdout: [
              'SSH_CONF_EXISTS=1',
              'SSH_HARDENED=1',
              'KRAAL_SHADOW_UNLOCKED=1',
              'ADMIN_SHADOW_UNLOCKED=1',
              'SYSCTL_OK=1',
              'LINGER=yes',
              'TOOLCHAIN_OK=1',
            ].join('\n'),
            stderr: '',
            exitCode: 0,
          };
        }
        if (command === 'incus' && args[0] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                name: 'existing-node',
                state: {
                  network: {
                    eth0: {
                      addresses: [{ family: 'inet', address: '192.0.2.30', scope: 'global' }],
                    },
                  },
                },
              },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
          return { stdout: '[]\n', stderr: '', exitCode: 0 };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'add') {
          return { stdout: '', stderr: 'SSH connection refused', exitCode: 1 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const res = await runNodeInit({
        node: 'existing-node',
        type: 'incus',
        apply: true,
        nodesFile,
        runner,
      });

      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe('APPLY_FAILED');

      // Every pre-existing step MUST be already_satisfied
      for (const id of [
        'incus-vm-create',
        'cloud-init-wait',
        'ssh-hardening',
        'unlock-shadow-for-pubkey',
        'apparmor-userns-sysctl',
        'enable-linger',
        'toolchain-node26',
      ]) {
        expect(res.steps.find((s) => s.id === id)?.status).toBe('already_satisfied');
      }

      // Rollback MUST NOT touch pre-existing state
      expect(res.rollback?.attempted).toBe(false);
      expect(res.rollback?.commands).toEqual([]);

      const allCmds = calls.map((c) => `${c.command} ${c.args.join(' ')}`).join('\n');
      expect(allCmds).not.toContain('rm -f /etc/ssh/sshd_config.d/99-kraal.conf');
      expect(allCmds).not.toContain('disable-linger');
      expect(allCmds).not.toContain("usermod -p '!'");
      expect(allCmds).not.toContain('rm -f /etc/sysctl.d/99-kraal-userns.conf');
      expect(allCmds).not.toContain('incus delete -f');
    });
  });

  describe('5. host prepare: 0-rule ufw, post-apply order verification, inactive ufw, systemd-resolved & real :53 storage/profile', () => {
    it('uses `ufw route deny` (without `insert 1`) when ufw has 0 existing rules', async () => {
      const emptyUfwActive = [
        'Status: active',
        'Logging: on (low)',
        'Default: allow (incoming), allow (outgoing), deny (routed)',
        'New profiles: skip',
      ].join('\n');

      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args) => {
        calls.push({ command, args });
        const key = [command, ...args].join(' ');
        if (key === 'ufw status verbose') {
          return { stdout: emptyUfwActive, stderr: '', exitCode: 0 };
        }
        if (key === 'ufw status numbered') {
          return {
            stdout: [
              'Status: active',
              '',
              '     To                         Action      From',
              '     --                         ------      ----',
              '[ 1] 10.0.0.0/8                 DENY FWD    Anywhere on incusbr0',
              '[ 2] 172.16.0.0/12              DENY FWD    Anywhere on incusbr0',
              '[ 3] 192.168.0.0/16             DENY FWD    Anywhere on incusbr0',
              '[ 4] 67/udp on incusbr0         ALLOW IN    Anywhere',
              '[ 5] 53 on incusbr0             ALLOW IN    Anywhere',
              '[ 6] Anywhere                   ALLOW FWD   Anywhere on incusbr0',
            ].join('\n'),
            stderr: '',
            exitCode: 0,
          };
        }
        if (key === 'incus network show incusbr0') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const res = await runHostPrepare({
        apply: true,
        runner,
        pathExists: async () => true,
        getUid: () => 0,
      });

      expect(res.ok).toBe(true);
      const ufwRouteCalls = calls.filter((c) => c.command === 'ufw' && c.args[0] === 'route');
      expect(ufwRouteCalls.some((c) => c.args.includes('insert'))).toBe(false);
      expect(ufwRouteCalls.map((c) => c.args.join(' '))).toContain(
        'route deny in on incusbr0 to 10.0.0.0/8',
      );
      expect(ufwRouteCalls.map((c) => c.args.join(' '))).toContain(
        'route deny in on incusbr0 to 172.16.0.0/12',
      );
      expect(ufwRouteCalls.map((c) => c.args.join(' '))).toContain(
        'route deny in on incusbr0 to 192.168.0.0/16',
      );
    });

    it('fails closed on post-apply verification when ufw prints Skipping inserting existing rule and deny remains after ALLOW FWD', async () => {
      const misorderedUfw = [
        'Status: active',
        'Default: deny (incoming), allow (outgoing), deny (routed)',
        'To                         Action      From',
        '--                         ------      ----',
        '22/tcp                     ALLOW IN    Anywhere',
        '67/udp on incusbr0         ALLOW IN    Anywhere',
        '53 on incusbr0             ALLOW IN    Anywhere',
        'Anywhere                   ALLOW FWD   Anywhere on incusbr0',
        '10.0.0.0/8                 DENY FWD    Anywhere on incusbr0',
      ].join('\n');

      const misorderedNumbered = [
        'Status: active',
        '',
        '     To                         Action      From',
        '     --                         ------      ----',
        '[ 1] 192.168.0.0/16             DENY FWD    Anywhere on incusbr0',
        '[ 2] 172.16.0.0/12              DENY FWD    Anywhere on incusbr0',
        '[ 3] 22/tcp                     ALLOW IN    Anywhere',
        '[ 4] 67/udp on incusbr0         ALLOW IN    Anywhere',
        '[ 5] 53 on incusbr0             ALLOW IN    Anywhere',
        '[ 6] Anywhere                   ALLOW FWD   Anywhere on incusbr0',
        '[ 7] 10.0.0.0/8                 DENY FWD    Anywhere on incusbr0',
      ].join('\n');

      const runner: LocalCommandRunner = async (command, args) => {
        const key = [command, ...args].join(' ');
        if (key === 'ufw status verbose') {
          return { stdout: misorderedUfw, stderr: '', exitCode: 0 };
        }
        if (key === 'ufw route insert 1 deny in on incusbr0 to 10.0.0.0/8') {
          return { stdout: 'Skipping inserting existing rule\n', stderr: '', exitCode: 0 };
        }
        if (key === 'ufw status numbered') {
          return { stdout: misorderedNumbered, stderr: '', exitCode: 0 };
        }
        if (
          key === 'systemctl is-active incus.socket' ||
          key === 'systemctl is-active incus.service'
        ) {
          return { stdout: 'active\n', stderr: '', exitCode: 0 };
        }
        if (key === 'incus network show incusbr0') {
          return { stdout: 'name: incusbr0\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const res = await runHostPrepare({
        apply: true,
        runner,
        pathExists: async () => true,
        getUid: () => 0,
      });

      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe('UFW_RULE_ORDER_INVALID');
      expect(res.error?.message).toContain('10.0.0.0/8');
      expect(res.steps.find((s) => s.id === 'ufw-deny-rfc1918-10')?.status).toBe('failed');
      // Must NOT delete the pre-existing 10.0.0.0/8 rule that ufw skipped inserting
      expect(res.rollback?.commands).not.toContain(
        'ufw route delete deny in on incusbr0 to 10.0.0.0/8',
      );
    });

    it('fails closed with UFW_INACTIVE in --apply (0 mutations) and emits warning + non-satisfied step in --dry-run', async () => {
      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args) => {
        calls.push({ command, args });
        const key = [command, ...args].join(' ');
        if (key === 'ufw status verbose') {
          return { stdout: 'Status: inactive\n', stderr: '', exitCode: 0 };
        }
        if (key === 'incus network show incusbr0') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const applyRes = await runHostPrepare({
        apply: true,
        runner,
        pathExists: async () => true,
        getUid: () => 0,
      });
      expect(applyRes.ok).toBe(false);
      expect(applyRes.error?.code).toBe('UFW_INACTIVE');
      expect(applyRes.steps.find((s) => s.id === 'ufw-active')?.status).toBe('failed');
      expect(
        calls.some(
          (c) => c.command === 'ufw' && c.args[0] !== '--version' && c.args[0] !== 'status',
        ),
      ).toBe(false);

      const dryRes = await runHostPrepare({
        apply: false,
        runner,
        pathExists: async () => true,
        getUid: () => 1000,
      });
      expect(dryRes.ok).toBe(true);
      expect(dryRes.warnings?.some((w) => /inactive/i.test(w))).toBe(true);
      const activeStep = dryRes.steps.find((s) => s.id === 'ufw-active');
      expect(activeStep).toBeDefined();
      expect(activeStep?.status).not.toBe('already_satisfied');
    });

    it('does NOT treat systemd-resolved 127.0.0.53:53 stub as a port-53 conflict', async () => {
      const systemdResolvedSs = [
        'UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:* users:(("systemd-resolve",pid=512,fd=14))',
        'UNCONN 0 0 127.0.0.54:53 0.0.0.0:* users:(("systemd-resolve",pid=512,fd=16))',
      ].join('\n');
      expect(hasRealPort53Conflict(systemdResolvedSs)).toBe(false);
      expect(
        hasRealPort53Conflict(
          'UNCONN 0 0 0.0.0.0:53 0.0.0.0:* users:(("AdGuardHome",pid=999,fd=12))',
        ),
      ).toBe(true);
      expect(hasRealPort53Conflict('LISTEN 0 4096 *:53 *:* users:(("coredns",pid=888,fd=7))')).toBe(
        true,
      );

      const runner: LocalCommandRunner = async (command, args) => {
        const key = [command, ...args].join(' ');
        if (key === 'ufw status verbose') {
          return {
            stdout:
              'Status: active\nDefault: deny (incoming), allow (outgoing), deny (routed)\n22/tcp ALLOW IN Anywhere\n',
            stderr: '',
            exitCode: 0,
          };
        }
        if (key === 'ss -ulnpH sport = :53' || key === 'ss -tlnpH sport = :53') {
          return { stdout: `${systemdResolvedSs}\n`, stderr: '', exitCode: 0 };
        }
        if (key === 'incus network show incusbr0') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const res = await runHostPrepare({
        runner,
        pathExists: async () => true,
      });

      expect(res.ok).toBe(true);
      expect(res.warnings ?? []).toEqual([]);
      const bridgeStep = res.steps.find((s) => s.id === 'incus-bridge');
      expect(bridgeStep?.command).toBe('incus admin init --minimal');
    });

    it('creates default storage pool and attaches root disk + eth0 nic on default profile when real :53 conflict exists', async () => {
      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args) => {
        calls.push({ command, args });
        const key = [command, ...args].join(' ');
        if (key === 'ufw status verbose') {
          return {
            stdout:
              'Status: active\nDefault: deny (incoming), allow (outgoing), deny (routed)\n22/tcp ALLOW IN Anywhere\n',
            stderr: '',
            exitCode: 0,
          };
        }
        if (key === 'ufw status numbered') {
          return {
            stdout: [
              'Status: active',
              '[ 1] 192.168.0.0/16             DENY FWD    Anywhere on incusbr0',
              '[ 2] 172.16.0.0/12              DENY FWD    Anywhere on incusbr0',
              '[ 3] 10.0.0.0/8                 DENY FWD    Anywhere on incusbr0',
              '[ 4] 22/tcp                     ALLOW IN    Anywhere',
              '[ 5] Anywhere                   ALLOW FWD   Anywhere on incusbr0',
            ].join('\n'),
            stderr: '',
            exitCode: 0,
          };
        }
        if (key === 'ss -ulnpH sport = :53') {
          return {
            stdout: 'UNCONN 0 0 0.0.0.0:53 0.0.0.0:* users:(("dnsmasq",pid=400,fd=5))\n',
            stderr: '',
            exitCode: 0,
          };
        }
        if (key === 'incus network show incusbr0' || key === 'incus storage show default') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        if (key === 'incus profile device list default') {
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const res = await runHostPrepare({
        apply: true,
        runner,
        pathExists: async () => true,
        getUid: () => 0,
      });

      expect(res.ok).toBe(true);
      const executed = calls.map((c) => `${c.command} ${c.args.join(' ')}`);
      expect(executed).toContain('incus storage create default dir');
      expect(executed).toContain('incus profile device add default root disk path=/ pool=default');
      expect(executed).toContain(
        'incus profile device add default eth0 nic network=incusbr0 name=eth0',
      );
      expect(res.steps.find((s) => s.id === 'incus-storage-pool')?.status).toBe('applied');
      expect(res.steps.find((s) => s.id === 'incus-profile-root')?.status).toBe('applied');
      expect(res.steps.find((s) => s.id === 'incus-profile-eth0')?.status).toBe('applied');
    });
  });

  describe('6. E4-22 r2 surgical fixes & E4-16 readiness', () => {
    it('fails closed with STATE_PROBE_FAILED (0 mutations, 0 rollbacks) when state probe fails on an existing Incus VM or native node', async () => {
      const incusCalls: RecordedCall[] = [];
      const incusRunner: LocalCommandRunner = async (command, args) => {
        incusCalls.push({ command, args });
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: 'Name: existing-vm\nStatus: RUNNING\n', stderr: '', exitCode: 0 };
        }
        if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('SSH_HARDENED=1')) {
          return { stdout: '', stderr: 'Command timed out after 30000ms', exitCode: 124 };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
          return { stdout: '[]\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const incusRes = await runNodeInit({
        node: 'existing-vm',
        type: 'incus',
        apply: true,
        nodesFile,
        runner: incusRunner,
      });

      expect(incusRes.ok).toBe(false);
      expect(incusRes.error?.code).toBe('STATE_PROBE_FAILED');
      expect(incusRes.steps).toEqual([]);
      expect(incusRes.rollback).toBeUndefined();
      // Zero mutating commands (no apt-get, usermod, sysctl, enable-linger, hc machine add, incus delete)
      const incusCmdText = incusCalls.map((c) => `${c.command} ${c.args.join(' ')}`).join('\n');
      expect(incusCmdText).not.toContain('apt-get');
      expect(incusCmdText).not.toContain('usermod');
      expect(incusCmdText).not.toContain('enable-linger');
      expect(incusCmdText).not.toContain('machine add');
      expect(incusCmdText).not.toContain('delete -f');

      // Native node state probe failure in --apply also fails closed with 0 mutations
      const nativeCalls: RecordedCall[] = [];
      const nativeRunner: LocalCommandRunner = async (command, args) => {
        nativeCalls.push({ command, args });
        if (command === 'ssh' && args[1]?.includes('SSH_HARDENED=1')) {
          return { stdout: '', stderr: 'ssh: connect to host timed out', exitCode: 255 };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
          return { stdout: '[]\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const nativeRes = await runNodeInit({
        node: 'native-broken',
        type: 'native',
        apply: true,
        nodesFile,
        runner: nativeRunner,
      });
      expect(nativeRes.ok).toBe(false);
      expect(nativeRes.error?.code).toBe('STATE_PROBE_FAILED');
      expect(nativeRes.steps).toEqual([]);
      expect(nativeCalls.some((c) => c.args.join(' ').includes('usermod'))).toBe(false);
    });

    it('probes kraal and kraal-admin shadow lock separately; when only kraal-admin is locked, rollback re-locks ONLY kraal-admin', async () => {
      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args) => {
        calls.push({ command, args });
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: 'Name: partial-shadow\nStatus: RUNNING\n', stderr: '', exitCode: 0 };
        }
        if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('SSH_HARDENED=1')) {
          return {
            stdout: [
              'SSH_CONF_EXISTS=1',
              'SSH_HARDENED=1',
              'KRAAL_SHADOW_UNLOCKED=1',
              'ADMIN_SHADOW_UNLOCKED=0',
              'SYSCTL_OK=1',
              'LINGER=yes',
              'TOOLCHAIN_OK=1',
            ].join('\n'),
            stderr: '',
            exitCode: 0,
          };
        }
        if (command === 'incus' && args[0] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                name: 'partial-shadow',
                state: {
                  network: {
                    eth0: {
                      addresses: [{ family: 'inet', address: '192.0.2.40', scope: 'global' }],
                    },
                  },
                },
              },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
          return { stdout: '[]\n', stderr: '', exitCode: 0 };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'add') {
          return { stdout: '', stderr: 'hc bootstrap failed', exitCode: 1 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const res = await runNodeInit({
        node: 'partial-shadow',
        type: 'incus',
        apply: true,
        nodesFile,
        runner,
      });

      expect(res.ok).toBe(false);
      expect(res.rollback?.attempted).toBe(true);
      expect(res.rollback?.succeeded).toBe(true);

      const unlockCall = calls.find(
        (c) => c.command === 'incus' && c.args[5]?.includes("usermod -p '*'"),
      );
      expect(unlockCall?.args[5]).toBe("usermod -p '*' kraal-admin");

      const relockCall = calls.find(
        (c) => c.command === 'incus' && c.args[5]?.includes("usermod -p '!'"),
      );
      expect(relockCall?.args[5]).toBe("usermod -p '!' kraal-admin");
      expect(relockCall?.args[5]).not.toMatch(/usermod -p '!' kraal(?:\s|$)/);
    });

    it('backs up pre-existing 99-kraal.conf with different content and restores backup on rollback instead of deleting it', async () => {
      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args) => {
        calls.push({ command, args });
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: 'Name: custom-ssh-vm\nStatus: RUNNING\n', stderr: '', exitCode: 0 };
        }
        if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('SSH_HARDENED=1')) {
          return {
            stdout: [
              'SSH_CONF_EXISTS=1',
              'KRAAL_SHADOW_UNLOCKED=1',
              'ADMIN_SHADOW_UNLOCKED=1',
              'SYSCTL_OK=1',
              'LINGER=yes',
              'TOOLCHAIN_OK=1',
            ].join('\n'),
            stderr: '',
            exitCode: 0,
          };
        }
        if (command === 'incus' && args[0] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                name: 'custom-ssh-vm',
                state: {
                  network: {
                    eth0: {
                      addresses: [{ family: 'inet', address: '192.0.2.41', scope: 'global' }],
                    },
                  },
                },
              },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
          return { stdout: '[]\n', stderr: '', exitCode: 0 };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'add') {
          return { stdout: '', stderr: 'hc bootstrap failed', exitCode: 1 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const res = await runNodeInit({
        node: 'custom-ssh-vm',
        type: 'incus',
        apply: true,
        nodesFile,
        runner,
      });

      expect(res.ok).toBe(false);
      expect(res.rollback?.attempted).toBe(true);
      expect(res.rollback?.succeeded).toBe(true);

      const applySshCall = calls.find(
        (c) => c.command === 'incus' && c.args[5]?.includes('apt-get update'),
      );
      expect(applySshCall?.args[5]).toContain(
        'cp -p /etc/ssh/sshd_config.d/99-kraal.conf /etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak &&',
      );
      expect(applySshCall?.args[5]).toContain(
        '(systemctl try-reload-or-restart ssh || systemctl try-reload-or-restart sshd)',
      );

      const allCmds = calls.map((c) => `${c.command} ${c.args.join(' ')}`).join('\n');
      expect(allCmds).toContain(
        'mv -f /etc/ssh/sshd_config.d/.99-kraal.conf.kraal-bak /etc/ssh/sshd_config.d/99-kraal.conf',
      );
      expect(allCmds).not.toContain('rm -f /etc/ssh/sshd_config.d/99-kraal.conf');
    });

    it('polls incus exec -- true until VM agent is ready before running cloud-init status --wait', async () => {
      let agentAttempts = 0;
      const order: string[] = [];
      const runner: LocalCommandRunner = async (command, args) => {
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        if (command === 'incus' && args[0] === 'exec' && args[3] === 'true') {
          agentAttempts += 1;
          order.push(`agent-probe-${agentAttempts}`);
          if (agentAttempts < 3) {
            return { stdout: '', stderr: 'Error: VM agent isnt currently running', exitCode: 1 };
          }
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (command === 'incus' && args[0] === 'exec' && args[3] === 'cloud-init') {
          order.push('cloud-init-wait');
          return { stdout: 'status: done\n', stderr: '', exitCode: 0 };
        }
        if (command === 'incus' && args[0] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                name: 'vm-boot-poll',
                state: {
                  network: {
                    eth0: {
                      addresses: [{ family: 'inet', address: '192.0.2.50', scope: 'global' }],
                    },
                  },
                },
              },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      };

      const res = await runNodeInit({
        node: 'vm-boot-poll',
        type: 'incus',
        apply: true,
        nodesFile,
        sshPubkey: pubkeyFile,
        runner,
        vmAgentWaitMs: 5_000,
        vmAgentPollIntervalMs: 1,
      });

      expect(res.ok).toBe(true);
      expect(agentAttempts).toBe(3);
      expect(order).toEqual(['agent-probe-1', 'agent-probe-2', 'agent-probe-3', 'cloud-init-wait']);
    });

    it('fails closed with NODE_ALREADY_REGISTERED_VM_MISSING when node is registered in hc or registry but Incus VM is missing', async () => {
      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args) => {
        calls.push({ command, args });
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: '', stderr: 'Error: Instance not found', exitCode: 1 };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
          return { stdout: JSON.stringify([{ name: 'wrong-host-vm' }]), stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const applyRes = await runNodeInit({
        node: 'wrong-host-vm',
        type: 'incus',
        apply: true,
        nodesFile,
        sshPubkey: pubkeyFile,
        runner,
      });
      expect(applyRes.ok).toBe(false);
      expect(applyRes.error?.code).toBe('NODE_ALREADY_REGISTERED_VM_MISSING');
      expect(calls.some((c) => c.command === 'incus' && c.args[0] === 'init')).toBe(false);

      const dryRes = await runNodeInit({
        node: 'wrong-host-vm',
        type: 'incus',
        apply: false,
        nodesFile,
        sshPubkey: pubkeyFile,
        runner,
      });
      expect(dryRes.ok).toBe(true);
      expect(dryRes.warnings?.some((w) => w.includes('already registered'))).toBe(true);
    });

    it('registers via ssh -i <privKeyPath> when autodetected non-default key has a local private key (without copying it)', async () => {
      const homeWithKraalKey = join(tempDir, 'home-with-kraal-key');
      const sshDir = join(homeWithKraalKey, '.ssh');
      await mkdir(sshDir, { recursive: true });
      const privKeyPath = join(sshDir, 'id_ed25519_kraal');
      const pubKeyPath = join(sshDir, 'id_ed25519_kraal.pub');
      await writeFile(pubKeyPath, `${TEST_PUBKEY}\n`, 'utf8');
      await writeFile(privKeyPath, 'mock-private-key-placeholder\n', 'utf8');

      const calls: RecordedCall[] = [];
      const runner: LocalCommandRunner = async (command, args) => {
        calls.push({ command, args });
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        if (command === 'incus' && args[0] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                name: 'vm-via-key',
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
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      };

      const res = await runNodeInit({
        node: 'vm-via-key',
        type: 'incus',
        apply: true,
        homeDir: homeWithKraalKey,
        nodesFile,
        runner,
      });

      expect(res.ok).toBe(true);
      const hcAddCall = calls.find(
        (c) => c.command === 'hc' && c.args[0] === 'machine' && c.args[1] === 'add',
      );
      expect(hcAddCall?.args).toEqual([
        'machine',
        'add',
        '--name',
        'vm-via-key',
        '--via',
        buildSshViaCommand(privKeyPath, 'kraal@192.0.2.77'),
        '--install',
      ]);
      // Private key material was NEVER injected into cloud-init
      const initCall = calls.find((c) => c.command === 'incus' && c.args[0] === 'init');
      expect(initCall?.args.join(' ')).not.toContain('mock-private-key-placeholder');
    });

    it('host prepare ignores incusbr0 own bridge IP on port 53 when incusbr0 already exists', async () => {
      const bridgeShowOut = [
        'config:',
        '  ipv4.address: 10.222.55.1/24',
        '  ipv4.nat: "true"',
        '  ipv6.address: none',
        'name: incusbr0',
        'type: bridge',
      ].join('\n');
      expect(extractIncusBridgeIpv4(bridgeShowOut)).toBe('10.222.55.1');

      const ssOwnBridge = 'UNCONN 0 0 10.222.55.1:53 0.0.0.0:* users:(("dnsmasq",pid=1200,fd=6))\n';
      const ssOwnBridgeIface =
        'UNCONN 0 0 10.222.55.1%incusbr0:53 0.0.0.0:* users:(("dnsmasq",pid=1200,fd=6))\n';
      expect(
        hasRealPort53Conflict(ssOwnBridge, {
          ignoredHosts: ['10.222.55.1'],
          bridgeName: 'incusbr0',
        }),
      ).toBe(false);
      expect(hasRealPort53Conflict(ssOwnBridgeIface, { bridgeName: 'incusbr0' })).toBe(false);

      const runner: LocalCommandRunner = async (command, args) => {
        const key = [command, ...args].join(' ');
        if (key === 'ufw status verbose') {
          return {
            stdout: [
              'Status: active',
              'Default: deny (incoming), allow (outgoing), deny (routed)',
              '22/tcp ALLOW IN Anywhere',
              '10.0.0.0/8 DENY FWD Anywhere on incusbr0',
              '172.16.0.0/12 DENY FWD Anywhere on incusbr0',
              '192.168.0.0/16 DENY FWD Anywhere on incusbr0',
              '67/udp on incusbr0 ALLOW IN Anywhere',
              '53 on incusbr0 ALLOW IN Anywhere',
              'Anywhere ALLOW FWD Anywhere on incusbr0',
            ].join('\n'),
            stderr: '',
            exitCode: 0,
          };
        }
        if (
          key === 'systemctl is-active incus.socket' ||
          key === 'systemctl is-active incus.service'
        ) {
          return { stdout: 'active\n', stderr: '', exitCode: 0 };
        }
        if (key === 'incus network show incusbr0') {
          return { stdout: bridgeShowOut, stderr: '', exitCode: 0 };
        }
        if (key === 'ss -ulnpH sport = :53' || key === 'ss -tlnpH sport = :53') {
          return { stdout: ssOwnBridge, stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const res = await runHostPrepare({
        runner,
        pathExists: async () => true,
      });

      expect(res.ok).toBe(true);
      expect(res.warnings ?? []).toEqual([]);
      expect(res.steps.every((s) => s.status === 'already_satisfied')).toBe(true);
    });
  });

  describe('7. Compiled CLI VM-agent retry delay event-loop regression', () => {
    it('keeps the compiled CLI process alive across VM-agent retry delays instead of exiting 13', async () => {
      const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
      const binPath = resolve(repoRoot, 'dist/bin/kraalctl.js');
      const nodeInitSrc = resolve(repoRoot, 'src/node/node-init.ts');
      const hostPrepareSrc = resolve(repoRoot, 'src/node/host-prepare.ts');

      if (
        !existsSync(binPath) ||
        statSync(binPath).mtimeMs <
          Math.max(statSync(nodeInitSrc).mtimeMs, statSync(hostPrepareSrc).mtimeMs)
      ) {
        execFileSync('pnpm', ['build'], { cwd: repoRoot, stdio: 'pipe' });
      }

      const fakeBinDir = join(tempDir, 'bin');
      const fakeHome = join(tempDir, 'home');
      const fakeConfig = join(tempDir, 'config');
      const attemptsFile = join(tempDir, 'agent-attempts.txt');
      await mkdir(fakeBinDir, { recursive: true });
      await mkdir(fakeHome, { recursive: true });
      await mkdir(fakeConfig, { recursive: true });

      const incusStubPath = join(fakeBinDir, 'incus');
      const incusStub = `#!/usr/bin/env sh
set -eu
if [ "$1" = "info" ]; then
  echo "Error: Instance not found" >&2
  exit 1
fi
if [ "$1" = "init" ]; then
  if [ ! -t 0 ]; then
    cat >/dev/null
  fi
  exit 0
fi
if [ "$1" = "list" ]; then
  printf '%s\n' '[{"name":"vm-cli-retry","state":{"network":{"eth0":{"addresses":[{"family":"inet","address":"192.0.2.88","scope":"global"}]}}}}]'
  exit 0
fi
if [ "$1" = "exec" ] && [ "\${4:-}" = "true" ]; then
  count=0
  if [ -f "$KRAAL_TEST_ATTEMPTS_FILE" ]; then
    count="$(cat "$KRAAL_TEST_ATTEMPTS_FILE")"
  fi
  count=$((count + 1))
  printf '%s\n' "$count" > "$KRAAL_TEST_ATTEMPTS_FILE"
  if [ "$count" -lt 3 ]; then
    echo "Error: VM agent isnt currently running" >&2
    exit 1
  fi
  exit 0
fi
exit 0
`;
      await writeFile(incusStubPath, incusStub, 'utf8');
      await chmod(incusStubPath, 0o755);

      const hcStubPath = join(fakeBinDir, 'hc');
      const hcStub = `#!/usr/bin/env sh
set -eu
if [ "\${1:-}" = "machine" ] && [ "\${2:-}" = "ls" ]; then
  printf '[]\n'
  exit 0
fi
exit 0
`;
      await writeFile(hcStubPath, hcStub, 'utf8');
      await chmod(hcStubPath, 0o755);

      const proc = spawnSync(
        process.execPath,
        [
          binPath,
          'node',
          'init',
          'vm-cli-retry',
          '--type',
          'incus',
          '--apply',
          '--ssh-pubkey',
          pubkeyFile,
          '--json',
        ],
        {
          cwd: repoRoot,
          encoding: 'utf8',
          timeout: 20_000,
          env: {
            ...process.env,
            HOME: fakeHome,
            XDG_CONFIG_HOME: fakeConfig,
            PATH: `${fakeBinDir}:${process.env['PATH'] ?? ''}`,
            KRAAL_TEST_ATTEMPTS_FILE: attemptsFile,
          },
        },
      );

      expect(proc.error).toBeUndefined();
      expect(proc.status).toBe(0);

      const attempts = Number((await readFile(attemptsFile, 'utf8')).trim());
      expect(attempts).toBe(3);

      const parsed = JSON.parse(proc.stdout) as { ok?: boolean; target?: string; mode?: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.target).toBe('vm-cli-retry');
      expect(parsed.mode).toBe('apply');
    }, 25_000);
  });

  describe('8. node init npm global prefix (~/.local) & hc exec PATH contract', () => {
    it('configures npm global prefix "$HOME/.local" in both Incus and native toolchain-node26 commands', async () => {
      const incusCalls: RecordedCall[] = [];
      const incusRunner: LocalCommandRunner = async (command, args) => {
        incusCalls.push({ command, args });
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        if (command === 'incus' && args[0] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                name: 'vm-npm-prefix',
                state: {
                  network: {
                    eth0: {
                      addresses: [{ family: 'inet', address: '192.0.2.91', scope: 'global' }],
                    },
                  },
                },
              },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        return { stdout: '[]\n', stderr: '', exitCode: 0 };
      };

      const incusRes = await runNodeInit({
        node: 'vm-npm-prefix',
        type: 'incus',
        apply: true,
        nodesFile,
        sshPubkey: pubkeyFile,
        runner: incusRunner,
      });
      expect(incusRes.ok).toBe(true);

      const expectedPrefixSuffix = '&& ~/.local/bin/npm config set prefix "$HOME/.local"';
      const incusStep = incusRes.steps.find((s) => s.id === 'toolchain-node26');
      expect(incusStep?.command).toContain('mkdir -p ~/.local/bin');
      expect(incusStep?.command).toContain(expectedPrefixSuffix);
      expect(incusStep!.command!.indexOf('mkdir -p ~/.local/bin')).toBeLessThan(
        incusStep!.command!.indexOf(expectedPrefixSuffix),
      );

      const incusExecCall = incusCalls.find(
        (c) =>
          c.command === 'incus' &&
          c.args[0] === 'exec' &&
          c.args[3] === 'su' &&
          c.args[5] === 'kraal',
      );
      expect(incusExecCall?.args[7]).toContain(expectedPrefixSuffix);

      const nativeCalls: RecordedCall[] = [];
      const nativeRunner: LocalCommandRunner = async (command, args) => {
        nativeCalls.push({ command, args });
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
          return { stdout: '[]\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const nativeRes = await runNodeInit({
        node: 'native-npm-prefix',
        type: 'native',
        apply: true,
        nodesFile,
        runner: nativeRunner,
      });
      expect(nativeRes.ok).toBe(true);

      const nativeStep = nativeRes.steps.find((s) => s.id === 'toolchain-node26');
      expect(nativeStep?.command).toContain('mkdir -p ~/.local/bin');
      expect(nativeStep?.command).toContain(expectedPrefixSuffix);
      expect(nativeStep!.command!.indexOf('mkdir -p ~/.local/bin')).toBeLessThan(
        nativeStep!.command!.indexOf(expectedPrefixSuffix),
      );

      const nativeExecCall = nativeCalls.find(
        (c) => c.command === 'ssh' && c.args[1]?.includes('mise.run'),
      );
      expect(nativeExecCall?.args[1]).toContain(expectedPrefixSuffix);
    });

    it('requires both Node >= 26 and npm prefix $HOME/.local in probe script for idempotent re-runs', async () => {
      const npmBin = realpathSync(join(dirname(process.execPath), 'npm'));
      const nodeBin = realpathSync(process.execPath);

      const fakeHome = join(tempDir, 'probe-home');
      const localBin = join(fakeHome, '.local', 'bin');
      await mkdir(localBin, { recursive: true });
      await symlink(nodeBin, join(localBin, 'node'));
      await symlink(npmBin, join(localBin, 'npm'));

      const cleanEnv: NodeJS.ProcessEnv = {
        HOME: fakeHome,
        PATH: `${localBin}:/usr/bin:/bin`,
      };

      const runProbeAndBaseFlags = (probeScript: string): string => {
        const probeRes = spawnSync('sh', ['-c', probeScript], {
          encoding: 'utf8',
          env: cleanEnv,
          timeout: 15_000,
        });
        expect(probeRes.error).toBeUndefined();
        expect(probeRes.status).toBe(0);
        // Combine real toolchain probe output with pre-satisfied OS flags
        return [
          'SSH_CONF_EXISTS=1',
          'SSH_HARDENED=1',
          'KRAAL_SHADOW_UNLOCKED=1',
          'ADMIN_SHADOW_UNLOCKED=1',
          'SYSCTL_OK=1',
          'LINGER=yes',
          probeRes.stdout,
        ].join('\n');
      };

      const makeRunner = (): LocalCommandRunner => async (command, args) => {
        if (command === 'incus' && args[0] === 'info') {
          return { stdout: 'Name: vm-idempotent\nStatus: RUNNING\n', stderr: '', exitCode: 0 };
        }
        if (command === 'incus' && args[0] === 'exec' && args[5]?.includes('SSH_HARDENED=1')) {
          return { stdout: runProbeAndBaseFlags(args[5]), stderr: '', exitCode: 0 };
        }
        if (command === 'incus' && args[0] === 'exec' && args[3] === 'su' && args[5] === 'kraal') {
          // Simulate applying only the prefix configuration inside the fake HOME
          const setPrefixRes = spawnSync(
            'sh',
            ['-c', '~/.local/bin/npm config set prefix "$HOME/.local"'],
            { encoding: 'utf8', env: cleanEnv, timeout: 15_000 },
          );
          return {
            stdout: setPrefixRes.stdout,
            stderr: setPrefixRes.stderr,
            exitCode: setPrefixRes.status ?? 1,
          };
        }
        if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
          return {
            stdout: JSON.stringify([{ name: 'vm-idempotent' }]),
            stderr: '',
            exitCode: 0,
          };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      // Pre-seed nodes.json so only toolchain-node26 is pending on first re-run
      await writeFile(
        nodesFile,
        JSON.stringify({ schemaVersion: '1', nodes: [{ name: 'vm-idempotent' }] }, null, 2),
        'utf8',
      );

      // First re-run: Node >= 26 exists, but npm prefix is NOT $HOME/.local -> must apply toolchain-node26
      const firstRun = await runNodeInit({
        node: 'vm-idempotent',
        type: 'incus',
        apply: true,
        nodesFile,
        runner: makeRunner(),
      });
      expect(firstRun.ok).toBe(true);
      expect(firstRun.steps.find((s) => s.id === 'toolchain-node26')?.status).toBe('applied');
      expect(firstRun.steps.filter((s) => s.status === 'applied').map((s) => s.id)).toEqual([
        'toolchain-node26',
      ]);

      // Second re-run: Node >= 26 AND npm prefix === $HOME/.local -> 0 applied steps (idempotent)
      const secondRun = await runNodeInit({
        node: 'vm-idempotent',
        type: 'incus',
        apply: true,
        nodesFile,
        runner: makeRunner(),
      });
      expect(secondRun.ok).toBe(true);
      expect(secondRun.steps.find((s) => s.id === 'toolchain-node26')?.status).toBe(
        'already_satisfied',
      );
      expect(secondRun.steps.filter((s) => s.status === 'applied')).toEqual([]);
    }, 30_000);

    it('real npm install -g installs bin into $HOME/.local/bin and executes directly under hc exec PATH', async () => {
      const npmBin = realpathSync(join(dirname(process.execPath), 'npm'));
      const nodeBin = realpathSync(process.execPath);

      const fakeHome = join(tempDir, 'npm-install-home');
      const localBin = join(fakeHome, '.local', 'bin');
      await mkdir(localBin, { recursive: true });
      await symlink(nodeBin, join(localBin, 'node'));
      await symlink(npmBin, join(localBin, 'npm'));

      const pkgDir = join(tempDir, 'tiny-cli-pkg');
      await mkdir(pkgDir, { recursive: true });
      await writeFile(
        join(pkgDir, 'package.json'),
        JSON.stringify(
          {
            name: 'kraal-prefix-smoke-pkg',
            version: '1.0.0',
            bin: {
              'kraal-prefix-smoke': './bin.js',
            },
          },
          null,
          2,
        ),
        'utf8',
      );
      const binScript = join(pkgDir, 'bin.js');
      await writeFile(binScript, '#!/usr/bin/env node\nconsole.log("kraal-prefix-ok");\n', 'utf8');
      await chmod(binScript, 0o755);

      // Minimal non-interactive PATH matching hc exec
      const hcExecEnv: NodeJS.ProcessEnv = {
        HOME: fakeHome,
        PATH: `${localBin}:/usr/bin:/bin`,
      };

      const setPrefix = spawnSync(
        'sh',
        ['-c', '~/.local/bin/npm config set prefix "$HOME/.local"'],
        { encoding: 'utf8', env: hcExecEnv, timeout: 15_000 },
      );
      expect(setPrefix.error).toBeUndefined();
      expect(setPrefix.status).toBe(0);

      const getPrefix = spawnSync('sh', ['-c', '~/.local/bin/npm config get prefix'], {
        encoding: 'utf8',
        env: hcExecEnv,
        timeout: 15_000,
      });
      expect(getPrefix.error).toBeUndefined();
      expect(getPrefix.status).toBe(0);
      expect(getPrefix.stdout.trim()).toBe(join(fakeHome, '.local'));

      const installRes = spawnSync(
        join(localBin, 'npm'),
        ['install', '-g', pkgDir, '--no-audit', '--no-fund'],
        { encoding: 'utf8', env: hcExecEnv, timeout: 30_000 },
      );
      expect(installRes.error).toBeUndefined();
      expect(installRes.status).toBe(0);

      const installedBin = join(localBin, 'kraal-prefix-smoke');
      expect(existsSync(installedBin)).toBe(true);

      const execRes = spawnSync('sh', ['-c', 'kraal-prefix-smoke'], {
        encoding: 'utf8',
        env: hcExecEnv,
        timeout: 15_000,
      });
      expect(execRes.error).toBeUndefined();
      expect(execRes.status).toBe(0);
      expect(execRes.stdout.trim()).toBe('kraal-prefix-ok');
    }, 45_000);
  });

  describe('9. defaultLocalCommandRunner closes stdin (immediate EOF), enforces timeouts, and reports ENOENT', () => {
    it('closes stdin immediately so commands reading stdin (e.g. cat / incus init) get EOF without hanging', async () => {
      const startedAt = performance.now();
      const res = await defaultLocalCommandRunner('sh', ['-c', 'cat'], { timeoutMs: 3_000 });
      const elapsedMs = performance.now() - startedAt;

      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
      expect(elapsedMs).toBeLessThan(1_000);
    });

    it('enforces timeoutMs, terminates the child process tree, and resolves with exitCode 124', async () => {
      const startedAt = performance.now();
      const res = await defaultLocalCommandRunner('sh', ['-c', 'sleep 5'], { timeoutMs: 150 });
      const elapsedMs = performance.now() - startedAt;

      expect(res.exitCode).toBe(124);
      expect(res.stderr.toLowerCase()).toContain('timed out');
      expect(elapsedMs).toBeLessThan(3_000);
    });

    it('preserves captured stderr alongside timeout message when a child writes to stderr before timing out', async () => {
      const res = await defaultLocalCommandRunner(
        'sh',
        ['-c', 'printf "dpkg-preconfigure: unable to re-open stdin\\n" >&2; sleep 5'],
        { timeoutMs: 200 },
      );

      expect(res.exitCode).toBe(124);
      expect(res.stderr).toBe(
        'dpkg-preconfigure: unable to re-open stdin\nCommand timed out after 200ms',
      );

      const whitespaceOnly = await defaultLocalCommandRunner(
        'sh',
        ['-c', 'printf "   \\n" >&2; sleep 5'],
        { timeoutMs: 200 },
      );

      expect(whitespaceOnly.exitCode).toBe(124);
      expect(whitespaceOnly.stderr).toBe('Command timed out after 200ms');
    });

    it('resolves with exitCode 127 when the binary does not exist (ENOENT)', async () => {
      const res = await defaultLocalCommandRunner('kraal-nonexistent-binary-e4-16', [], {
        timeoutMs: 3_000,
      });

      expect(res.exitCode).toBe(127);
      expect(res.stderr).toContain('ENOENT');
    });

    it('captures stdout, stderr, and non-zero exit codes accurately', async () => {
      const res = await defaultLocalCommandRunner(
        'sh',
        ['-c', 'printf "hello-out"; printf "hello-err" >&2; exit 42'],
        { timeoutMs: 3_000 },
      );

      expect(res.exitCode).toBe(42);
      expect(res.stdout).toBe('hello-out');
      expect(res.stderr).toBe('hello-err');
    });

    it.skipIf(process.platform === 'win32')(
      'propagates SIGINT to child incus init so Ctrl+C does not leave an orphan process running',
      async () => {
        const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
        const binPath = resolve(repoRoot, 'dist/bin/kraalctl.js');
        const nodeInitSrc = resolve(repoRoot, 'src/node/node-init.ts');
        const hostPrepareSrc = resolve(repoRoot, 'src/node/host-prepare.ts');

        if (
          !existsSync(binPath) ||
          statSync(binPath).mtimeMs <
            Math.max(statSync(nodeInitSrc).mtimeMs, statSync(hostPrepareSrc).mtimeMs)
        ) {
          execFileSync('pnpm', ['build'], { cwd: repoRoot, stdio: 'pipe' });
        }

        const fakeBinDir = join(tempDir, 'sigint-bin');
        const fakeHome = join(tempDir, 'sigint-home');
        const fakeConfig = join(tempDir, 'sigint-config');
        const pidFile = join(tempDir, 'incus-init.pid');
        await mkdir(fakeBinDir, { recursive: true });
        await mkdir(fakeHome, { recursive: true });
        await mkdir(fakeConfig, { recursive: true });

        const incusStubPath = join(fakeBinDir, 'incus');
        const incusStub = `#!/usr/bin/env sh
set -eu
if [ "$1" = "info" ]; then
  echo "Error: Instance not found" >&2
  exit 1
fi
if [ "$1" = "init" ]; then
  printf '%s\\n' "$$" > "\${KRAAL_TEST_INCUS_PID_FILE}.tmp"
  mv "\${KRAAL_TEST_INCUS_PID_FILE}.tmp" "$KRAAL_TEST_INCUS_PID_FILE"
  exec sleep 5
fi
exit 0
`;
        await writeFile(incusStubPath, incusStub, 'utf8');
        await chmod(incusStubPath, 0o755);

        const isProcessAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            return true;
          } catch (err: unknown) {
            return (err as NodeJS.ErrnoException).code !== 'ESRCH';
          }
        };

        const waitUntil = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if (predicate()) return true;
            await new Promise((r) => setTimeout(r, 25));
          }
          return predicate();
        };

        const child = spawn(
          process.execPath,
          [
            binPath,
            'node',
            'init',
            'vm-sigint-orphan',
            '--type',
            'incus',
            '--apply',
            '--ssh-pubkey',
            pubkeyFile,
          ],
          {
            cwd: repoRoot,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              HOME: fakeHome,
              XDG_CONFIG_HOME: fakeConfig,
              PATH: `${fakeBinDir}:${process.env['PATH'] ?? ''}`,
              KRAAL_TEST_INCUS_PID_FILE: pidFile,
            },
          },
        );

        let incusPid: number | undefined;
        try {
          expect(child.pid).toBeDefined();
          const kraalPid = child.pid!;

          const pidFileAppeared = await waitUntil(() => existsSync(pidFile), 5_000);
          expect(pidFileAppeared).toBe(true);

          incusPid = Number((await readFile(pidFile, 'utf8')).trim());
          expect(Number.isInteger(incusPid) && incusPid > 0).toBe(true);
          expect(isProcessAlive(incusPid)).toBe(true);

          const exited = new Promise<void>((resolveExit) => {
            child.once('close', () => resolveExit());
          });

          process.kill(-kraalPid, 'SIGINT');

          await Promise.race([exited, new Promise((r) => setTimeout(r, 2_000))]);

          const incusDied = await waitUntil(() => !isProcessAlive(incusPid!), 1_500);
          expect(incusDied).toBe(true);
          expect(isProcessAlive(incusPid)).toBe(false);
        } finally {
          if (child.pid !== undefined && isProcessAlive(child.pid)) {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              // Ignore if already gone.
            }
          }
          if (incusPid !== undefined && isProcessAlive(incusPid)) {
            try {
              process.kill(incusPid, 'SIGKILL');
            } catch {
              // Ignore if already gone.
            }
          }
        }
      },
      15_000,
    );
  });
});
