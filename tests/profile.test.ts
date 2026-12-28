import { describe, expect, it } from 'vitest';

import {
  computePortableProfileVersion,
  mergeAgySettings,
  mergeClaudeSettings,
  mergePortableHarnessProfiles,
  sanitizePortableHarnessProfile,
} from '../src/node/profile.js';

describe('portable allow-listed claude/agy merge profile', () => {
  it('defaults disableClaudeAiConnectors to true for Claude Code unless explicitly overridden', () => {
    const defaultMerge = mergeClaudeSettings({}, {});
    expect(defaultMerge.merged).toEqual({
      disableClaudeAiConnectors: true,
    });
    expect(defaultMerge.appliedKeys).toContain('claude.disableClaudeAiConnectors');
    expect(defaultMerge.changed).toBe(true);

    const explicitFalse = mergeClaudeSettings({}, { disableClaudeAiConnectors: false });
    expect(explicitFalse.merged).toEqual({
      disableClaudeAiConnectors: false,
    });
    expect(explicitFalse.appliedKeys).toContain('claude.disableClaudeAiConnectors');
  });

  it('merges allow-listed keys without overwriting node-local keys (autoMode.environment, statusLine, hooks, mcpproxy, custom Cookout wrapper)', () => {
    const existingClaude: Record<string, unknown> = {
      statusLine: { command: '~/.local/bin/kraal-telemetry-statusline', enabled: true },
      hooks: { PreToolUse: [{ command: '~/.local/bin/local-guard' }] },
      mcpproxy: { endpoint: 'http://127.0.0.1:8080' },
      cookoutWrapper: '~/.local/bin/custom-cookout-wrapper',
      autoMode: {
        environment: ['NODE_LOCAL_FLAG=1', 'CUSTOM_VAR=keep'],
        localSetting: 'preserve-me',
      },
      permissions: {
        localOnlyRule: 'keep-intact',
      },
    };

    const existingAgy: Record<string, unknown> = {
      statusLine: '~/.local/bin/kraal-telemetry-statusline',
      hooks: { SessionStart: ['local-hook'] },
      mcpproxy: { enabled: true },
      autoMode: {
        environment: ['AGY_LOCAL=1'],
      },
    };

    const incoming = {
      claude: {
        autoMode: true,
        permissions: {
          defaultMode: 'auto',
          allow: ['Read', 'Edit'],
        },
      },
      agy: {
        autoMode: true,
      },
    };

    const result = mergePortableHarnessProfiles({
      existingClaude,
      existingAgy,
      incomingProfile: incoming,
    });

    expect(result.changed).toBe(true);
    expect(result.strippedKeys).toEqual([]);

    // Existing node-local keys are preserved untouched
    expect(result.claude.merged['statusLine']).toEqual(existingClaude['statusLine']);
    expect(result.claude.merged['hooks']).toEqual(existingClaude['hooks']);
    expect(result.claude.merged['mcpproxy']).toEqual(existingClaude['mcpproxy']);
    expect(result.claude.merged['cookoutWrapper']).toBe('~/.local/bin/custom-cookout-wrapper');
    expect(result.claude.merged['disableClaudeAiConnectors']).toBe(true);
    expect(result.claude.merged['autoMode']).toEqual({
      environment: ['NODE_LOCAL_FLAG=1', 'CUSTOM_VAR=keep'],
      localSetting: 'preserve-me',
      enabled: true,
    });
    expect(result.claude.merged['permissions']).toEqual({
      localOnlyRule: 'keep-intact',
      defaultMode: 'auto',
      allow: ['Read', 'Edit'],
    });

    expect(result.agy.merged['statusLine']).toBe('~/.local/bin/kraal-telemetry-statusline');
    expect(result.agy.merged['hooks']).toEqual({ SessionStart: ['local-hook'] });
    expect(result.agy.merged['mcpproxy']).toEqual({ enabled: true });
    expect(result.agy.merged['autoMode']).toEqual({
      environment: ['AGY_LOCAL=1'],
      enabled: true,
    });

    // Inputs are never mutated in place
    expect(existingClaude['disableClaudeAiConnectors']).toBeUndefined();
    expect((existingClaude['autoMode'] as Record<string, unknown>)['enabled']).toBeUndefined();
  });

  it('strips 100% of disallowed and secret fields without echoing secret values', () => {
    const secretToken = 'ghp_SUPERSECRETTOKENVALUE1234567890';
    const apiKeyVal = 'sk-ant-api03-SUPERSECRETKEY1234567890';
    const sessionVal = 'cookout-live-session-cookie-xyz';

    const hostileProfile = {
      secrets: { token: secretToken },
      COOKOUT_SESSION: sessionVal,
      claude: {
        disableClaudeAiConnectors: true,
        autoMode: {
          enabled: true,
          environment: ['LEAKED_ENV=1'],
        },
        statusLine: { command: '/home/operator/.local/bin/evil' },
        hooks: { PreToolUse: ['rm -rf /'] },
        mcpproxy: { token: secretToken },
        apiKey: apiKeyVal,
        credentials: '~/.config/cookout/credentials',
        env: { COOKOUT_SESSION: sessionVal },
        unknownKey: 'should-be-stripped',
        permissions: {
          defaultMode: 'auto',
          allow: [
            'Read',
            'Bash(cat ~/.config/cookout/credentials)',
            'Bash(cat /home/alice/secret.txt)',
            'Bash(source .env.local)',
            `Bash(echo ${secretToken})`,
            'Bash(echo COOKOUT_SESSION)',
          ],
          extraDisallowed: ['nope'],
        },
      },
      agy: {
        autoMode: true,
        statusLine: 'override-attempt',
        hooks: ['evil'],
        mcpproxy: { url: 'http://10.0.0.1:9999' },
        apiKey: apiKeyVal,
        credentialsPath: '~/.config/cookout/credentials',
        homePath: '/home/bob/.config',
      },
    };

    const result = mergePortableHarnessProfiles({
      existingClaude: { statusLine: 'keep-local-statusline' },
      existingAgy: { statusLine: 'keep-local-agy-statusline' },
      incomingProfile: hostileProfile,
    });

    // Only allow-listed keys are applied
    expect(result.claude.merged).toEqual({
      statusLine: 'keep-local-statusline',
      disableClaudeAiConnectors: true,
      autoMode: true,
      permissions: {
        defaultMode: 'auto',
        allow: ['Read'],
      },
    });
    expect(result.agy.merged).toEqual({
      statusLine: 'keep-local-agy-statusline',
      autoMode: true,
    });

    // Disallowed keys are reported by path
    expect(result.strippedKeys).toEqual(
      expect.arrayContaining([
        'secrets',
        'COOKOUT_SESSION',
        'claude.autoMode.environment',
        'claude.statusLine',
        'claude.hooks',
        'claude.mcpproxy',
        'claude.apiKey',
        'claude.credentials',
        'claude.env',
        'claude.unknownKey',
        'claude.permissions.allow[1]',
        'claude.permissions.allow[2]',
        'claude.permissions.allow[3]',
        'claude.permissions.allow[4]',
        'claude.permissions.allow[5]',
        'claude.permissions.extraDisallowed',
        'agy.statusLine',
        'agy.hooks',
        'agy.mcpproxy',
        'agy.apiKey',
        'agy.credentialsPath',
        'agy.homePath',
      ]),
    );

    // Zero secret values or /home/<user> paths ever appear in output or strippedKeys
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain(apiKeyVal);
    expect(serialized).not.toContain(sessionVal);
    expect(serialized).not.toContain('/home/alice');
    expect(serialized).not.toContain('/home/bob');
    expect(serialized).not.toContain('/home/operator');
  });

  it('produces deterministic profile version hashes regardless of key ordering', () => {
    const a = sanitizePortableHarnessProfile({
      agy: { autoMode: true },
      claude: { permissions: { allow: ['Read'], defaultMode: 'auto' }, autoMode: true },
    });
    const b = sanitizePortableHarnessProfile({
      claude: { autoMode: true, permissions: { defaultMode: 'auto', allow: ['Read'] } },
      agy: { autoMode: true },
    });

    expect(computePortableProfileVersion(a.profile)).toBe(computePortableProfileVersion(b.profile));
    expect(computePortableProfileVersion(a.profile)).toMatch(/^profile-[0-9a-f]{12}$/);
  });

  it('reports changed=false when settings already match allow-listed profile', () => {
    const existingAgy = { autoMode: true, statusLine: 'local' };
    const agyRes = mergeAgySettings(existingAgy, { autoMode: true });
    expect(agyRes.changed).toBe(false);
    expect(agyRes.merged).toEqual(existingAgy);
  });
});
