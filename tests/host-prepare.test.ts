import { describe, expect, it } from 'vitest';

import {
  RFC1918_CIDRS,
  evaluateUfwNonLockout,
  exitCodeForHostPrepare,
  formatHostPrepareHuman,
  formatHostPrepareJson,
  runHostPrepare,
  sanitizeHostText,
} from '../src/node/host-prepare.js';
import type { LocalCommandResult, LocalCommandRunner } from '../src/node/host-prepare.js';

interface RecordedCall {
  command: string;
  args: readonly string[];
}

const UFW_SAFE_MINIMAL = [
  'Status: active',
  'Logging: on (low)',
  'Default: deny (incoming), allow (outgoing), deny (routed)',
  'New profiles: skip',
  '',
  'To                         Action      From',
  '--                         ------      ----',
  '22/tcp                     ALLOW IN    Anywhere',
].join('\n');

const UFW_ALREADY_PREPARED = [
  'Status: active',
  'Logging: on (low)',
  'Default: deny (incoming), allow (outgoing), deny (routed)',
  'New profiles: skip',
  '',
  'To                         Action      From',
  '--                         ------      ----',
  '22/tcp                     ALLOW IN    Anywhere',
  '67/udp on incusbr0         ALLOW IN    Anywhere',
  '53 on incusbr0             ALLOW IN    Anywhere',
  '10.0.0.0/8                 DENY FWD    Anywhere on incusbr0',
  '172.16.0.0/12              DENY FWD    Anywhere on incusbr0',
  '192.168.0.0/16             DENY FWD    Anywhere on incusbr0',
  'Anywhere                   ALLOW FWD   Anywhere on incusbr0',
].join('\n');

function createMockRunner(
  overrides: Record<string, LocalCommandResult | (() => LocalCommandResult)> = {},
): { runner: LocalCommandRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const defaults: Record<string, LocalCommandResult> = {
    'incus --version': { stdout: '6.8\n', stderr: '', exitCode: 0 },
    'ufw --version': { stdout: 'ufw 0.36.2\n', stderr: '', exitCode: 0 },
    'ufw status verbose': { stdout: UFW_SAFE_MINIMAL, stderr: '', exitCode: 0 },
    'systemctl is-active incus.socket': { stdout: 'inactive\n', stderr: '', exitCode: 3 },
    'systemctl is-active incus.service': { stdout: 'inactive\n', stderr: '', exitCode: 3 },
    'incus network show incusbr0': { stdout: '', stderr: 'Error: Network not found', exitCode: 1 },
    'ss -ulnpH sport = :53': { stdout: '', stderr: '', exitCode: 0 },
    'ss -tlnpH sport = :53': { stdout: '', stderr: '', exitCode: 0 },
  };

  const runner: LocalCommandRunner = async (command, args) => {
    calls.push({ command, args });
    const key = [command, ...args].join(' ');
    const override = overrides[key];
    if (override) {
      return typeof override === 'function' ? override() : override;
    }
    if (defaults[key]) {
      return defaults[key]!;
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };

  return { runner, calls };
}

function isMutatingCall(call: RecordedCall): boolean {
  if (call.command === 'systemctl' && (call.args[0] === 'enable' || call.args[0] === 'disable')) {
    return true;
  }
  if (
    call.command === 'incus' &&
    (call.args[0] === 'admin' ||
      (call.args[0] === 'network' && (call.args[1] === 'create' || call.args[1] === 'delete')))
  ) {
    return true;
  }
  if (call.command === 'ufw' && call.args[0] !== '--version' && call.args[0] !== 'status') {
    return true;
  }
  return false;
}

describe('host prepare (E4-04, E4-05)', () => {
  it('defaults to dry-run (0 mutations), plans RFC1918 denies before route allow, verifies non-lockout, and emits rollback commands', async () => {
    const { runner, calls } = createMockRunner();
    const result = await runHostPrepare({
      runner,
      pathExists: async () => true,
      getUid: () => 1000,
    });

    expect(result.ok).toBe(true);
    expect(exitCodeForHostPrepare(result)).toBe(0);
    expect(result.schemaVersion).toBe('1');
    expect(result.command).toBe('host prepare');
    expect(result.mode).toBe('dry-run');
    expect(calls.filter(isMutatingCall)).toHaveLength(0);
    expect(calls.some((c) => c.command === 'sudo')).toBe(false);

    const stepIds = result.steps.map((s) => s.id);
    expect(stepIds).toContain('kvm-virtualization');
    expect(stepIds).toContain('ufw-non-lockout');
    expect(stepIds).toContain('incus-service');
    expect(stepIds).toContain('incus-bridge');
    expect(stepIds).toContain('ufw-allow-dhcp');
    expect(stepIds).toContain('ufw-allow-dns');
    expect(stepIds).toContain('ufw-route-allow');

    // RFC1918 deny steps MUST precede ufw-route-allow
    const routeAllowIndex = stepIds.indexOf('ufw-route-allow');
    for (const cidr of RFC1918_CIDRS) {
      const denyId = `ufw-deny-rfc1918-${cidr.split('.')[0]}`;
      const denyIndex = stepIds.indexOf(denyId);
      expect(denyIndex).toBeGreaterThan(-1);
      expect(denyIndex).toBeLessThan(routeAllowIndex);
      const step = result.steps[denyIndex]!;
      expect(step.status).toBe('planned');
      expect(step.command).toContain(cidr);
      expect(step.rollbackCommand).toContain(`ufw route delete deny in on incusbr0 to ${cidr}`);
    }

    // Every planned step must have an exact rollbackCommand reflected in top-level rollbackCommands
    const plannedSteps = result.steps.filter((s) => s.status === 'planned');
    expect(plannedSteps.length).toBeGreaterThan(0);
    for (const step of plannedSteps) {
      expect(step.rollbackCommand).toBeTruthy();
      expect(result.rollbackCommands).toContain(step.rollbackCommand);
    }

    const human = formatHostPrepareHuman(result);
    expect(human).toContain('Undo / Rollback commands:');
    expect(human).toContain('ufw route delete allow in on incusbr0');
    expect(human).toContain('10.0.0.0/8');

    const json = JSON.parse(formatHostPrepareJson(result)) as typeof result;
    expect(json.schemaVersion).toBe('1');
    expect(json.rollbackCommands.length).toBe(plannedSteps.length);
  });

  it('detects port 53 conflict and plans DHCP-only incusbr0 with raw.dnsmasq=port=0', async () => {
    const { runner } = createMockRunner({
      'ss -ulnpH sport = :53': {
        stdout: 'UNCONN 0 0 0.0.0.0:53 0.0.0.0:* users:(("AdGuardHome",pid=999,fd=12))\n',
        stderr: '',
        exitCode: 0,
      },
    });
    const result = await runHostPrepare({
      runner,
      pathExists: async () => true,
    });

    expect(result.ok).toBe(true);
    expect(result.warnings?.some((w) => w.includes('Port 53'))).toBe(true);
    const bridgeStep = result.steps.find((s) => s.id === 'incus-bridge');
    expect(bridgeStep?.command).toContain('raw.dnsmasq=port=0');
    expect(bridgeStep?.command).toContain('ipv4.address=auto');
  });

  it('fails closed (0 mutations) when ufw active with deny incoming has no SSH allow rule', async () => {
    const lockoutUfw = [
      'Status: active',
      'Default: deny (incoming), allow (outgoing), deny (routed)',
      'To                         Action      From',
      '--                         ------      ----',
      '443/tcp                    ALLOW IN    Anywhere',
    ].join('\n');

    const { runner, calls } = createMockRunner({
      'ufw status verbose': { stdout: lockoutUfw, stderr: '', exitCode: 0 },
    });

    const result = await runHostPrepare({
      apply: true,
      runner,
      pathExists: async () => true,
      getUid: () => 0,
    });

    expect(result.ok).toBe(false);
    expect(exitCodeForHostPrepare(result)).toBe(1);
    expect(result.error?.code).toBe('UFW_LOCKOUT_RISK');
    expect(calls.filter(isMutatingCall)).toHaveLength(0);
  });

  it('evaluateUfwNonLockout rejects explicit SSH deny, loopback deny, and missing Status/Default headers (fail-closed)', () => {
    const sshDenied = [
      'Status: active',
      'Default: allow (incoming), allow (outgoing), deny (routed)',
      '22/tcp                     DENY IN     Anywhere',
    ].join('\n');
    expect(evaluateUfwNonLockout(sshDenied).safe).toBe(false);

    const loopbackDenied = [
      'Status: active',
      'Default: deny (incoming), allow (outgoing), deny (routed)',
      '22/tcp                     ALLOW IN    Anywhere',
      'Anywhere on lo             DENY IN     Anywhere',
    ].join('\n');
    expect(evaluateUfwNonLockout(loopbackDenied).safe).toBe(false);

    // Missing Status: header fails closed
    expect(evaluateUfwNonLockout('').safe).toBe(false);
    expect(
      evaluateUfwNonLockout('Default: allow (incoming), allow (outgoing), deny (routed)').safe,
    ).toBe(false);

    // Active ufw with missing Default: header and no explicit SSH allow rule fails closed
    expect(evaluateUfwNonLockout('Status: active\n443/tcp ALLOW IN Anywhere').safe).toBe(false);

    // Active ufw with missing Default: header BUT explicit SSH allow rule passes
    expect(evaluateUfwNonLockout('Status: active\n22/tcp ALLOW IN Anywhere').safe).toBe(true);

    // Inactive ufw passes
    expect(evaluateUfwNonLockout('Status: inactive').safe).toBe(true);
  });

  it('is idempotent on an already-prepared host (--apply performs 0 mutations)', async () => {
    const { runner, calls } = createMockRunner({
      'ufw status verbose': { stdout: UFW_ALREADY_PREPARED, stderr: '', exitCode: 0 },
      'systemctl is-active incus.socket': { stdout: 'active\n', stderr: '', exitCode: 0 },
      'systemctl is-active incus.service': { stdout: 'active\n', stderr: '', exitCode: 0 },
      'incus network show incusbr0': { stdout: 'name: incusbr0\n', stderr: '', exitCode: 0 },
    });

    const result = await runHostPrepare({
      apply: true,
      runner,
      pathExists: async () => true,
      getUid: () => 0,
    });

    expect(result.ok).toBe(true);
    expect(exitCodeForHostPrepare(result)).toBe(0);
    expect(result.steps.every((s) => s.status === 'already_satisfied')).toBe(true);
    expect(calls.filter(isMutatingCall)).toHaveLength(0);
  });

  it('re-inserts RFC1918 deny rules ahead of existing ALLOW FWD when misordered', async () => {
    const misorderedUfw = [
      'Status: active',
      'Default: deny (incoming), allow (outgoing), deny (routed)',
      '22/tcp                     ALLOW IN    Anywhere',
      '67/udp on incusbr0         ALLOW IN    Anywhere',
      '53 on incusbr0             ALLOW IN    Anywhere',
      'Anywhere                   ALLOW FWD   Anywhere on incusbr0',
      '10.0.0.0/8                 DENY FWD    Anywhere on incusbr0',
    ].join('\n');

    const { runner } = createMockRunner({
      'ufw status verbose': { stdout: misorderedUfw, stderr: '', exitCode: 0 },
      'systemctl is-active incus.socket': { stdout: 'active\n', stderr: '', exitCode: 0 },
      'systemctl is-active incus.service': { stdout: 'active\n', stderr: '', exitCode: 0 },
      'incus network show incusbr0': { stdout: 'name: incusbr0\n', stderr: '', exitCode: 0 },
    });

    const result = await runHostPrepare({
      runner,
      pathExists: async () => true,
    });

    expect(result.ok).toBe(true);
    expect(result.steps.find((s) => s.id === 'ufw-deny-rfc1918-10')?.status).toBe('planned');
    expect(result.steps.find((s) => s.id === 'ufw-route-allow')?.status).toBe('already_satisfied');
  });

  it('fails cleanly with 0 mutations when incus or ufw is missing, KVM is absent, or unprivileged in --apply', async () => {
    // Missing incus
    const missingIncus = createMockRunner({
      'incus --version': { stdout: '', stderr: 'not found', exitCode: 127 },
    });
    const r1 = await runHostPrepare({
      apply: true,
      runner: missingIncus.runner,
      pathExists: async () => true,
      getUid: () => 0,
    });
    expect(r1.ok).toBe(false);
    expect(r1.error?.code).toBe('MISSING_DEPENDENCY');
    expect(r1.error?.message).toContain('incus');
    expect(missingIncus.calls.filter(isMutatingCall)).toHaveLength(0);

    // Missing ufw
    const missingUfw = createMockRunner({
      'ufw --version': { stdout: '', stderr: 'not found', exitCode: 127 },
    });
    const r2 = await runHostPrepare({
      apply: true,
      runner: missingUfw.runner,
      pathExists: async () => true,
      getUid: () => 0,
    });
    expect(r2.ok).toBe(false);
    expect(r2.error?.code).toBe('MISSING_DEPENDENCY');
    expect(r2.error?.message).toContain('ufw');
    expect(missingUfw.calls.filter(isMutatingCall)).toHaveLength(0);

    // Missing /dev/kvm
    const noKvm = createMockRunner();
    const r3 = await runHostPrepare({
      apply: true,
      runner: noKvm.runner,
      pathExists: async () => false,
      getUid: () => 0,
    });
    expect(r3.ok).toBe(false);
    expect(r3.error?.code).toBe('KVM_UNAVAILABLE');
    expect(noKvm.calls.filter(isMutatingCall)).toHaveLength(0);

    // Unprivileged --apply (never invokes sudo)
    const unpriv = createMockRunner();
    const r4 = await runHostPrepare({
      apply: true,
      runner: unpriv.runner,
      pathExists: async () => true,
      getUid: () => 1000,
    });
    expect(r4.ok).toBe(false);
    expect(r4.error?.code).toBe('INSUFFICIENT_PRIVILEGE');
    expect(r4.error?.message).toContain('never invokes sudo');
    expect(unpriv.calls).toHaveLength(0);
  });

  it('applies planned mutations in order and rolls back applied steps on failure while sanitizing errors', async () => {
    const { runner, calls } = createMockRunner({
      'ufw route insert 1 deny in on incusbr0 to 172.16.0.0/12': {
        stdout: '',
        stderr:
          'ERROR: failed at /home/alice/ufw.conf for 192.168.44.55 with token ghp_1234567890abcdefghij',
        exitCode: 1,
      },
    });

    const result = await runHostPrepare({
      apply: true,
      runner,
      pathExists: async () => true,
      getUid: () => 0,
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('APPLY_FAILED');
    expect(result.rollback?.attempted).toBe(true);
    expect(result.rollback?.succeeded).toBe(true);
    expect(result.rollback?.commands).toEqual([
      'ufw route delete deny in on incusbr0 to 10.0.0.0/8',
      'incus network delete incusbr0',
      'systemctl disable --now incus.service incus.socket',
    ]);
    expect(result.steps.find((s) => s.id === 'ufw-route-allow')?.status).toBe('skipped');
    expect(calls.some((c) => c.command === 'sudo')).toBe(false);

    const serialized = formatHostPrepareJson(result) + formatHostPrepareHuman(result);
    expect(serialized).not.toContain('/home/alice');
    expect(serialized).not.toContain('192.168.44.55');
    expect(serialized).not.toContain('ghp_1234567890abcdefghij');
  });

  it('delegates sanitizeHostText to redactSecrets while preserving only exact RFC1918_CIDRS', () => {
    const raw = [
      'deny 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16',
      'tokens gho_oauthToken123 ghu_userToken456 sk-short12345',
      'ipv6 2001:db8::42 fe80::1',
      'host alice@internal.example.com and 110.0.0.0/8 and 10.0.0.0/80',
      'key /home/alice/.ssh/id_ed25519',
    ].join(' | ');

    const sanitized = sanitizeHostText(raw);
    for (const cidr of RFC1918_CIDRS) {
      expect(sanitized).toContain(cidr);
    }
    expect(sanitized).not.toContain('gho_oauthToken123');
    expect(sanitized).not.toContain('ghu_userToken456');
    expect(sanitized).not.toContain('sk-short12345');
    expect(sanitized).not.toContain('2001:db8::42');
    expect(sanitized).not.toContain('fe80::1');
    expect(sanitized).not.toContain('alice@internal.example.com');
    expect(sanitized).not.toContain('110.0.0.0');
    expect(sanitized).not.toContain('id_ed25519');
    expect(sanitized).not.toContain('/home/alice');
    expect(sanitized).toContain('[REDACTED_TOKEN]');
    expect(sanitized).toContain('[REDACTED_IP]');
    expect(sanitized).toContain('[REDACTED_HOST]');
    expect(sanitized).toContain('[REDACTED_KEY_PATH]');
  });
});
