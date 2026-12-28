import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hasRealPort53Conflict, runHostPrepare } from '../src/node/host-prepare.js';
import type { LocalCommandOptions, LocalCommandRunner } from '../src/node/host-prepare.js';
import {
  NODE_INIT_TIMEOUTS,
  buildCloudInitUserData,
  buildHcMachineAddArgs,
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
              'SSH_HARDENED=1',
              'SHADOW_UNLOCKED=1',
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
});
