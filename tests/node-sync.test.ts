import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { runCli } from '../src/cli/run.js';
import type { CliIo } from '../src/cli/types.js';
import type { HcExecResult, HcRunner } from '../src/hc/runner.js';
import {
  DEFAULT_PINNED_SYNC_TARGETS,
  NODE_SYNC_ERROR_CODES,
  buildSafetyProbeScript,
  buildVersionProbeScript,
  evaluateNodeSyncSafety,
  runNodeSync,
  validatePinnedSyncTargets,
  validatePinnedTarget,
} from '../src/node/node-sync.js';
import type { NodeSyncSafetySnapshot, PinnedSyncTargets } from '../src/node/node-sync.js';
import {
  computePortableProfileVersion,
  sanitizePortableHarnessProfile,
} from '../src/node/profile.js';
import type { NodeRegistry } from '../src/node/registry.js';

function createCapturedIo(): { io: CliIo; stdout: () => string; stderr: () => string } {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

function okExec(stdout: string, durationMs = 5): HcExecResult {
  return { stdout, stderr: '', exitCode: 0, durationMs };
}

function machinesJson(machines: Array<{ name: string; state: string }>): string {
  return JSON.stringify({ machines });
}

function failExec(exitCode = 1, stderr = 'command failed', durationMs = 5): HcExecResult {
  return { stdout: '', stderr, exitCode, durationMs };
}

const DEFAULT_PROFILE_VERSION = computePortableProfileVersion(
  sanitizePortableHarnessProfile(DEFAULT_PINNED_SYNC_TARGETS.portableProfile).profile,
);

function buildProbeStdout(overrides: Partial<Record<string, string>> = {}): string {
  const fields: Record<string, string> = {
    HOME_DIR: '/home/kraal',
    KRAALCTL_VERSION: DEFAULT_PINNED_SYNC_TARGETS.kraalctl,
    PARALLEL_WORK_VERSION: DEFAULT_PINNED_SYNC_TARGETS.parallelWork,
    TELEMETRY_COLLECTOR_VERSION: DEFAULT_PINNED_SYNC_TARGETS.telemetryCollector,
    COOKOUT_VERSION: DEFAULT_PINNED_SYNC_TARGETS.cookout,
    COOKOUT_SERVICE_STATE: 'active',
    AGY_VERSION: '1.2.3',
    CLAUDE_VERSION: '2.1.0',
    PORTABLE_PROFILE_JSON: JSON.stringify({
      claude: { disableClaudeAiConnectors: true },
      agy: null,
    }),
    ...overrides,
  };
  return Object.entries(fields)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function buildSafeSnapshot(
  overrides: Partial<NodeSyncSafetySnapshot> = {},
): NodeSyncSafetySnapshot {
  return {
    epicsReadable: true,
    epics: [{ name: 'old-epic', status: 'CLOSED' }],
    agentsReadable: true,
    agents: [],
    reposReadable: true,
    repos: [
      {
        path: '/home/kraal/.gemini/config/plugins/parallel-work',
        dirty: false,
        ahead: 0,
        behind: 0,
        diverged: false,
      },
    ],
    ...overrides,
  };
}

describe('pinned sync target validation (E4-12)', () => {
  it('accepts pinned semver tags and full 40-char lowercase commit SHAs', () => {
    expect(validatePinnedTarget('kraalctl', 'v0.1.0').ok).toBe(true);
    expect(validatePinnedTarget('kraalctl', '0.2.3-rc.1').ok).toBe(true);
    expect(
      validatePinnedTarget('parallel-work', '0123456789abcdef0123456789abcdef01234567').ok,
    ).toBe(true);
  });

  it.each([
    '/home/dev/work/kraal',
    './local-checkout',
    '../sibling-repo',
    '~/Development/kraal',
    'file:///tmp/kraal',
    'C:\\work\\kraal',
    'v0.1.0 --local',
  ])('rejects local filesystem path / workstation working tree: %s', (badTarget) => {
    const res = validatePinnedTarget('parallel-work', badTarget);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe(NODE_SYNC_ERROR_CODES.LOCAL_WORKTREE_REJECTED);
    }
  });

  it.each(['', 'HEAD', 'main', 'master', 'latest', 'working-tree', 'dirty', 'abc1234'])(
    'rejects unpinned or mutable ref: %s',
    (badRef) => {
      const res = validatePinnedTarget('cookout', badRef);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe(NODE_SYNC_ERROR_CODES.UNPINNED_SYNC_TARGET);
      }
    },
  );

  it('rejects runNodeSync immediately when any target points to a local working tree', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec('[]')),
      execOnNode: vi.fn(async () => okExec('')),
    };

    const badTargets: PinnedSyncTargets = {
      ...DEFAULT_PINNED_SYNC_TARGETS,
      parallelWork: './local-parallel-work',
    };
    const report = await runNodeSync(hc, {
      node: 'node-1',
      all: false,
      apply: false,
      allowIdleAgents: false,
      json: true,
      targets: badTargets,
    });

    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.error?.code).toBe(NODE_SYNC_ERROR_CODES.LOCAL_WORKTREE_REJECTED);
    expect(hc.machineLs).not.toHaveBeenCalled();
    expect(hc.execOnNode).not.toHaveBeenCalled();
  });

  it('validates a full PinnedSyncTargets object cleanly', () => {
    expect(validatePinnedSyncTargets(DEFAULT_PINNED_SYNC_TARGETS).ok).toBe(true);
  });
});

describe('kraalctl node sync dry-run & fleet drift contract (E4-09, E4-15)', () => {
  it('defaults to dry-run (updatePolicy: notify), performs 0 mutations, and isolates offline nodes in --all', async () => {
    const registry: NodeRegistry = {
      schemaVersion: '1',
      nodes: [{ name: 'node-up' }, { name: 'node-outdated' }, { name: 'node-offline' }],
    };

    const executedScripts: Array<{ node: string; script: string }> = [];
    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(
          machinesJson([
            { name: 'node-up', state: 'connected' },
            { name: 'node-outdated', state: 'connected' },
            { name: 'node-offline', state: 'disconnected' },
          ]),
        ),
      ),
      execOnNode: vi.fn(async (node, args) => {
        const script = args[2] ?? '';
        executedScripts.push({ node, script });
        if (node === 'node-up') {
          return okExec(buildProbeStdout());
        }
        return okExec(
          buildProbeStdout({
            KRAALCTL_VERSION: 'v0.0.9',
            COOKOUT_VERSION: 'v0.28.0',
          }),
        );
      }),
    };

    const report = await runNodeSync(hc, {
      all: true,
      apply: false,
      allowIdleAgents: false,
      json: true,
      registry,
    });

    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(report.mode).toBe('dry-run');
    expect(report.updatePolicy).toBe('notify');
    expect(report.applyResults).toBeUndefined();
    expect(report.nodes).toHaveLength(3);

    const upNode = report.nodes.find((n) => n.node === 'node-up');
    expect(upNode?.status).toBe('upToDate');
    expect(upNode?.updatePolicy).toBe('notify');
    expect(upNode?.components.find((c) => c.component === 'portable-profile')?.currentVersion).toBe(
      DEFAULT_PROFILE_VERSION,
    );
    expect(upNode?.components.find((c) => c.component === 'cookout')?.details).toContain(
      'binary=cookout',
    );
    expect(upNode?.components.find((c) => c.component === 'cookout')?.details).toContain(
      'service=cookout-runner.service',
    );

    const outdatedNode = report.nodes.find((n) => n.node === 'node-outdated');
    expect(outdatedNode?.status).toBe('outdated');
    expect(outdatedNode?.components.find((c) => c.component === 'kraalctl')).toMatchObject({
      currentVersion: 'v0.0.9',
      targetVersion: DEFAULT_PINNED_SYNC_TARGETS.kraalctl,
      status: 'outdated',
    });

    const offlineNode = report.nodes.find((n) => n.node === 'node-offline');
    expect(offlineNode?.status).toBe('unknown');
    expect(offlineNode?.error?.code).toBe(NODE_SYNC_ERROR_CODES.NODE_OFFLINE);

    // Offline node was never probed; remaining nodes were probed strictly read-only
    expect(executedScripts.map((s) => s.node).sort()).toEqual(['node-outdated', 'node-up']);
    for (const { script } of executedScripts) {
      expect(script).toContain('agy --version');
      expect(script).not.toContain('agy auth');
      expect(script).not.toContain('npm install');
      expect(script).not.toContain('git reset');
    }

    // Public repo hygiene: zero /home/<user> paths or secrets leaked in report JSON
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('/home/');
  });

  it('supports per-node configurable cookout binary and service overrides without hardcoding personal names', async () => {
    const scripts: string[] = [];
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec(machinesJson([{ name: 'node-1', state: 'connected' }]))),
      execOnNode: vi.fn(async (_node, args) => {
        scripts.push(args[2] ?? '');
        return okExec(buildProbeStdout());
      }),
    };

    const report = await runNodeSync(hc, {
      node: 'node-1',
      all: false,
      apply: false,
      allowIdleAgents: false,
      json: true,
      nodeConfigs: {
        'node-1': {
          cookoutBinary: 'custom-cookout',
          cookoutService: 'custom-cookout.service',
        },
      },
    });

    expect(report.ok).toBe(true);
    expect(scripts[0]).toContain("'custom-cookout' --version");
    expect(scripts[0]).toContain("is-active 'custom-cookout.service'");
    expect(report.nodes[0]?.components.find((c) => c.component === 'cookout')?.details).toContain(
      'binary=custom-cookout, service=custom-cookout.service',
    );
  });

  it('rejects neither <node> nor --all and rejects both <node> and --all with exit code 2', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec('[]')),
      execOnNode: vi.fn(async () => okExec('')),
    };

    const neither = await runNodeSync(hc, {
      all: false,
      apply: false,
      allowIdleAgents: false,
      json: true,
    });
    expect(neither.ok).toBe(false);
    expect(neither.exitCode).toBe(2);
    expect(neither.error?.code).toBe(NODE_SYNC_ERROR_CODES.INVALID_ARGUMENTS);

    const both = await runNodeSync(hc, {
      node: 'node-1',
      all: true,
      apply: false,
      allowIdleAgents: false,
      json: true,
    });
    expect(both.ok).toBe(false);
    expect(both.exitCode).toBe(2);
    expect(both.error?.code).toBe(NODE_SYNC_ERROR_CODES.INVALID_ARGUMENTS);
  });
});

describe('fail-closed --apply safety tiers (E4-10, E4-11)', () => {
  it('hard-stops on ACTIVE epic even if --allow-idle-agents is passed', () => {
    const res = evaluateNodeSyncSafety(
      buildSafeSnapshot({ epics: [{ name: 'm2-e4', status: 'ACTIVE' }] }),
      { allowIdleAgents: true },
    );
    expect(res.safe).toBe(false);
    expect(res.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_ACTIVE_OR_PAUSED_EPIC);
    expect(res.activeOrPausedEpics).toContain('m2-e4 (ACTIVE)');
  });

  it('hard-stops on PAUSED epic even if --allow-idle-agents is passed', () => {
    const res = evaluateNodeSyncSafety(
      buildSafeSnapshot({ epics: [{ name: 'm2-e3', status: 'PAUSED' }] }),
      { allowIdleAgents: true },
    );
    expect(res.safe).toBe(false);
    expect(res.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_ACTIVE_OR_PAUSED_EPIC);
    expect(res.activeOrPausedEpics).toContain('m2-e3 (PAUSED)');
  });

  it('fails closed on unreadable node state, epic store, telemetry, or repo state', () => {
    expect(evaluateNodeSyncSafety(null, { allowIdleAgents: true })).toMatchObject({
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_STATE,
    });

    expect(
      evaluateNodeSyncSafety(buildSafeSnapshot({ epicsReadable: false }), {
        allowIdleAgents: true,
      }),
    ).toMatchObject({
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_EPIC_STORE,
    });

    expect(
      evaluateNodeSyncSafety(
        buildSafeSnapshot({
          epics: [{ name: 'malformed-epic', status: 'UNKNOWN' }],
        }),
        { allowIdleAgents: true },
      ),
    ).toMatchObject({
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_EPIC_STORE,
    });

    expect(
      evaluateNodeSyncSafety(
        buildSafeSnapshot({
          epics: [{ name: 'weird-epic', status: 'IN_FLIGHT_UNRECOGNIZED' }],
        }),
        { allowIdleAgents: true },
      ),
    ).toMatchObject({
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_EPIC_STORE,
    });

    expect(
      evaluateNodeSyncSafety(buildSafeSnapshot({ agentsReadable: false }), {
        allowIdleAgents: true,
      }),
    ).toMatchObject({
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_TELEMETRY,
    });

    expect(
      evaluateNodeSyncSafety(
        buildSafeSnapshot({
          agents: [{ name: 'mystery-agent', state: null }],
        }),
        { allowIdleAgents: true },
      ),
    ).toMatchObject({
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_TELEMETRY,
    });

    expect(
      evaluateNodeSyncSafety(buildSafeSnapshot({ reposReadable: false }), {
        allowIdleAgents: true,
      }),
    ).toMatchObject({
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_REPO,
    });
  });

  it('hard-stops on dirty working tree, local unpushed commits, or diverged history with exact sanitized path (E4-11)', () => {
    const dirtyRes = evaluateNodeSyncSafety(
      buildSafeSnapshot({
        repos: [
          {
            path: '/home/kraal/.gemini/config/plugins/parallel-work',
            dirty: true,
            ahead: 0,
            behind: 0,
            diverged: false,
          },
        ],
      }),
      { allowIdleAgents: true, homeDir: '/home/kraal' },
    );
    expect(dirtyRes.safe).toBe(false);
    expect(dirtyRes.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_DIRTY_OR_DIVERGED_REPO);
    expect(dirtyRes.dirtyRepos?.[0]).toContain('~/.gemini/config/plugins/parallel-work');
    expect(dirtyRes.dirtyRepos?.[0]).toContain('uncommitted changes');
    expect(dirtyRes.message).not.toContain('/home/kraal');

    const unpushedRes = evaluateNodeSyncSafety(
      buildSafeSnapshot({
        repos: [
          {
            path: '/home/kraal/.gemini/config/plugins/parallel-work',
            dirty: false,
            ahead: 2,
            behind: 0,
            diverged: false,
          },
        ],
      }),
      { allowIdleAgents: true, homeDir: '/home/kraal' },
    );
    expect(unpushedRes.safe).toBe(false);
    expect(unpushedRes.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_DIRTY_OR_DIVERGED_REPO);
    expect(unpushedRes.dirtyRepos?.[0]).toContain('local unpushed commits (2 ahead)');

    const divergedRes = evaluateNodeSyncSafety(
      buildSafeSnapshot({
        repos: [
          {
            path: '/home/kraal/.gemini/config/plugins/parallel-work',
            dirty: false,
            ahead: 1,
            behind: 3,
            diverged: true,
          },
        ],
      }),
      { allowIdleAgents: true, homeDir: '/home/kraal' },
    );
    expect(divergedRes.safe).toBe(false);
    expect(divergedRes.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_DIRTY_OR_DIVERGED_REPO);
    expect(divergedRes.dirtyRepos?.[0]).toContain('diverged history (1 ahead, 3 behind)');
  });

  it('stops on actively working agents even when --allow-idle-agents is passed', () => {
    const res = evaluateNodeSyncSafety(
      buildSafeSnapshot({
        agents: [
          { name: 'agent-worker', state: 'working' },
          { name: 'agent-idle', state: 'idle' },
        ],
      }),
      { allowIdleAgents: true },
    );
    expect(res.safe).toBe(false);
    expect(res.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_WORKING_AGENTS);
    expect(res.workingAgents).toEqual(['agent-worker']);
  });

  it('lists open idle agents and stops by default, then proceeds ONLY with --allow-idle-agents', () => {
    const snapshot = buildSafeSnapshot({
      agents: [
        { name: 'agent-alpha', state: 'idle' },
        { name: 'agent-beta', state: 'done' },
      ],
    });

    const withoutFlag = evaluateNodeSyncSafety(snapshot, { allowIdleAgents: false });
    expect(withoutFlag.safe).toBe(false);
    expect(withoutFlag.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_IDLE_AGENTS_REQUIRE_OPT_IN);
    expect(withoutFlag.idleAgents).toEqual(['agent-alpha', 'agent-beta']);
    expect(withoutFlag.message).toContain('agent-alpha, agent-beta');
    expect(withoutFlag.message).toContain('--allow-idle-agents');

    const withFlag = evaluateNodeSyncSafety(snapshot, { allowIdleAgents: true });
    expect(withFlag.safe).toBe(true);
    expect(withFlag.acknowledgedIdleAgents).toEqual(['agent-alpha', 'agent-beta']);
  });

  it('executes zero mutations when --apply is blocked by dirty repo and never runs git reset/stash/clean', async () => {
    const executedCmds: string[] = [];
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec(machinesJson([{ name: 'node-1', state: 'connected' }]))),
      execOnNode: vi.fn(async (_node, args) => {
        const script = args[2] ?? '';
        executedCmds.push(script);
        if (script.includes('KRAALCTL_VERSION=')) {
          return okExec(buildProbeStdout({ KRAALCTL_VERSION: 'v0.0.9' }));
        }
        return okExec(
          JSON.stringify(
            buildSafeSnapshot({
              repos: [
                {
                  path: '/home/kraal/.gemini/config/plugins/parallel-work',
                  dirty: true,
                  ahead: 0,
                  behind: 0,
                  diverged: false,
                },
              ],
            }),
          ),
        );
      }),
    };

    const report = await runNodeSync(hc, {
      node: 'node-1',
      all: false,
      apply: true,
      allowIdleAgents: true,
      json: true,
    });

    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.error?.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_DIRTY_OR_DIVERGED_REPO);
    // Only version probe + safety probe ran — zero mutation commands!
    expect(executedCmds).toHaveLength(2);
    for (const cmd of executedCmds) {
      expect(cmd).not.toMatch(/git\b.*\b(reset|stash|clean)\b/);
    }
  });
});

describe('full rollback and rollback-failure reporting (E4-13)', () => {
  it('runs full rollback across configs, units, plugins, kraalctl, and cookout when post-sync verification fails', async () => {
    const executedCmds: string[] = [];
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec(machinesJson([{ name: 'node-1', state: 'connected' }]))),
      execOnNode: vi.fn(async (_node, args) => {
        const script = args[2] ?? '';
        executedCmds.push(script);
        if (script.includes('KRAALCTL_VERSION=')) {
          return okExec(
            buildProbeStdout({
              KRAALCTL_VERSION: 'v0.0.9',
              PARALLEL_WORK_VERSION: 'v0.22.0',
              TELEMETRY_COLLECTOR_VERSION: 'v0.0.1',
              COOKOUT_VERSION: 'v0.28.0',
            }),
          );
        }
        if (script.includes('epicsReadable')) {
          return okExec(JSON.stringify(buildSafeSnapshot()));
        }
        // Fail post-sync verification
        if (script.includes('systemctl --user is-active') && script.includes('JSON.parse')) {
          return failExec(1, 'cookout-runner.service inactive');
        }
        return okExec('ok');
      }),
    };

    const report = await runNodeSync(hc, {
      node: 'node-1',
      all: false,
      apply: true,
      allowIdleAgents: false,
      json: true,
    });

    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.error?.code).toBe(NODE_SYNC_ERROR_CODES.SYNC_VERIFY_FAILED);

    const applyRes = report.applyResults?.[0];
    expect(applyRes?.ok).toBe(false);
    expect(applyRes?.rollback).toBeDefined();
    expect(applyRes?.rollback?.attempted).toBe(true);
    expect(applyRes?.rollback?.succeeded).toBe(true);
    expect(applyRes?.rollback?.commands).toHaveLength(6);
    expect(applyRes?.rollback?.errors).toBeUndefined();

    // Verify all 6 rollback domains executed: configs, telemetry, cookout, units, plugins, kraalctl
    const rollbackJoined = (applyRes?.rollback?.commands ?? []).join('\n');
    expect(rollbackJoined).toContain('claude-settings.json');
    expect(rollbackJoined).toContain('kraal-telemetry-statusline');
    expect(rollbackJoined).toContain('cookout-runner.service');
    expect(rollbackJoined).toContain('v0.22.0');
    expect(rollbackJoined).toContain('kraalctl@v0.0.9');
    expect(rollbackJoined).toContain('@ai-hero/cookout@0.28.0');
    expect(rollbackJoined).not.toMatch(/git\b.*\b(reset|stash|clean)\b/);
  });

  it('reports partial rollback state and actionable operator remediation when rollback itself fails', async () => {
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec(machinesJson([{ name: 'node-1', state: 'connected' }]))),
      execOnNode: vi.fn(async (_node, args) => {
        const script = args[2] ?? '';
        if (script.includes('KRAALCTL_VERSION=')) {
          return okExec(
            buildProbeStdout({
              KRAALCTL_VERSION: 'v0.0.9',
              PARALLEL_WORK_VERSION: 'v0.22.0',
              TELEMETRY_COLLECTOR_VERSION: 'v0.0.1',
              COOKOUT_VERSION: 'v0.28.0',
            }),
          );
        }
        if (script.includes('epicsReadable')) {
          return okExec(JSON.stringify(buildSafeSnapshot()));
        }
        // Fail post-sync verification
        if (script.includes('systemctl --user is-active') && script.includes('JSON.parse')) {
          return failExec(1, 'verification failed');
        }
        // Fail rollback for systemd units and kraalctl
        if (script.includes('daemon-reload') && script.includes('kraal-sync-backup')) {
          return failExec(1, 'systemd reload denied');
        }
        if (script.includes('npm install -g') && script.includes('kraalctl@v0.0.9')) {
          return failExec(1, 'npm registry offline');
        }
        return okExec('ok');
      }),
    };

    const report = await runNodeSync(hc, {
      node: 'node-1',
      all: false,
      apply: true,
      allowIdleAgents: false,
      json: true,
    });

    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.error?.code).toBe(NODE_SYNC_ERROR_CODES.SYNC_ROLLBACK_FAILED);
    expect(report.error?.message).toContain('rollback partially failed');

    const rollback = report.applyResults?.[0]?.rollback;
    expect(rollback?.attempted).toBe(true);
    expect(rollback?.succeeded).toBe(false);
    expect(rollback?.commands).toHaveLength(6);
    expect(rollback?.errors).toHaveLength(2);
    expect(rollback?.errors?.join('\n')).toContain('rollback-units');
    expect(rollback?.errors?.join('\n')).toContain('rollback-kraalctl');
    expect(rollback?.remediation).toHaveLength(2);
    expect(rollback?.remediation?.join('\n')).toContain('cookout-runner.service');
    expect(rollback?.remediation?.join('\n')).toContain('kraalctl');
  });
});

describe('CLI integration for kraalctl node sync', () => {
  it('runs dry-run single node via CLI and emits structured JSON with exit 0', async () => {
    const capture = createCapturedIo();
    const hc: HcRunner = {
      machineLs: vi.fn(async () =>
        okExec(machinesJson([{ name: 'kraal-vm-1', state: 'connected' }])),
      ),
      execOnNode: vi.fn(async () => okExec(buildProbeStdout())),
    };

    const code = await runCli(['node', 'sync', 'kraal-vm-1', '--json'], {
      io: capture.io,
      hc,
    });

    expect(code).toBe(0);
    const parsed = JSON.parse(capture.stdout()) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      ok: true,
      schemaVersion: '1',
      command: 'node sync',
      mode: 'dry-run',
      updatePolicy: 'notify',
    });
    expect(capture.stderr()).toBe('');
  });

  it('rejects --force (distinct from --allow-idle-agents) with exit code 2', async () => {
    const capture = createCapturedIo();
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec('[]')),
      execOnNode: vi.fn(async () => okExec('')),
    };

    const code = await runCli(['node', 'sync', 'node-1', '--apply', '--force'], {
      io: capture.io,
      hc,
    });

    expect(code).toBe(2);
    expect(capture.stderr()).toMatch(/unknown option '--force'/i);
  });

  it('renders human-readable rollback failure and remediation steps on stderr/stdout', async () => {
    const capture = createCapturedIo();
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec(machinesJson([{ name: 'node-1', state: 'connected' }]))),
      execOnNode: vi.fn(async (_node, args) => {
        const script = args[2] ?? '';
        if (script.includes('KRAALCTL_VERSION=')) {
          return okExec(buildProbeStdout({ KRAALCTL_VERSION: 'v0.0.9' }));
        }
        if (script.includes('epicsReadable')) {
          return okExec(JSON.stringify(buildSafeSnapshot()));
        }
        if (script.includes('systemctl --user is-active') && script.includes('JSON.parse')) {
          return failExec(1, 'post-sync verify failed');
        }
        if (script.includes('npm install -g') && script.includes('kraalctl@v0.0.9')) {
          return failExec(1, 'rollback failed');
        }
        return okExec('ok');
      }),
    };

    const code = await runCli(['node', 'sync', 'node-1', '--apply'], {
      io: capture.io,
      hc,
    });

    expect(code).toBe(1);
    expect(capture.stdout()).toContain('rollback: FAILED (partial rollback)');
    expect(capture.stdout()).toContain('remediation:');
    expect(capture.stderr()).toContain('SYNC_ROLLBACK_FAILED');
  });
});

describe('safety probe script, snapshot, telemetry installer & rollback propagation', () => {
  it('reads live agent states from telemetry files and hc item.status while ignoring exited terminals', () => {
    const root = mkdtempSync(join(tmpdir(), 'kraal-sync-probe-'));
    try {
      const binDir = join(root, 'bin');
      const stateHome = join(root, 'state');
      const telDir = join(stateHome, 'kraal', 'telemetry', 'agents');
      const storeDir = join(root, 'store');
      const epicDir = join(storeDir, 'work', 'kraal', 'bad-epic');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(telDir, { recursive: true });
      mkdirSync(epicDir, { recursive: true });

      // Telemetry file for live idle agent t10
      writeFileSync(
        join(telDir, 't10.json'),
        JSON.stringify({ terminal: 't10', state: 'idle' }),
        'utf8',
      );
      // Malformed STATE.md missing Status header -> must emit UNKNOWN
      writeFileSync(join(epicDir, 'STATE.md'), '# Malformed\nEpic: bad-epic\n', 'utf8');

      const hcPayload = JSON.stringify({
        terminals: [
          { address: 't10', name: 'idle-agent', state: 'live', status: 'working' },
          { address: 't11', name: 'working-agent', state: 'live', status: 'working' },
          { address: 't12', name: 'exited-agent', state: 'exited', status: 'working' },
          { address: 't13', name: 'plain-shell', state: 'live', status: null },
        ],
      });
      const fakeHc = join(binDir, 'hc');
      writeFileSync(fakeHc, `#!/bin/sh\nprintf '%s\\n' '${hcPayload}'\n`, 'utf8');
      chmodSync(fakeHc, 0o755);

      const script = buildSafetyProbeScript({
        cookoutBinary: 'cookout',
        cookoutService: 'cookout-runner.service',
        parallelWorkDir: join(root, 'nonexistent-pw'),
        storeDir,
        syncedRepoDirs: [],
        claudeSettingsPath: join(root, 'claude.json'),
        agySettingsPath: join(root, 'agy.json'),
      });

      const emptyProc = join(root, 'empty-proc');
      mkdirSync(emptyProc, { recursive: true });
      const stdout = execFileSync('sh', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
          XDG_STATE_HOME: stateHome,
          KRAAL_PROC_ROOT: emptyProc,
        },
      });

      const snapshot = JSON.parse(stdout) as NodeSyncSafetySnapshot;
      expect(snapshot.agentsReadable).toBe(true);
      // t10 read 'idle' from telemetry file, t11 read 'working' from item.status, t12 exited ignored, t13 plain shell ignored
      expect(snapshot.agents).toEqual([
        { name: 'idle-agent', state: 'idle' },
        { name: 'working-agent', state: 'working' },
      ]);
      expect(snapshot.epics).toEqual([{ name: 'bad-epic', status: 'UNKNOWN' }]);

      // And evaluateNodeSyncSafety must fail closed on that malformed STATE.md
      const safety = evaluateNodeSyncSafety(snapshot, { allowIdleAgents: true });
      expect(safety.safe).toBe(false);
      expect(safety.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_EPIC_STORE);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('backs up kraalctl.bin in snapshot, invokes bundled scripts/telemetry/install.sh, and never masks cp rollback failures with "; true"', async () => {
    const executedCmds: string[] = [];
    const hc: HcRunner = {
      machineLs: vi.fn(async () => okExec(machinesJson([{ name: 'node-1', state: 'connected' }]))),
      execOnNode: vi.fn(async (_node, args) => {
        const script = args[2] ?? '';
        executedCmds.push(script);
        if (script.includes('KRAALCTL_VERSION=')) {
          return okExec(
            buildProbeStdout({
              TELEMETRY_COLLECTOR_VERSION: 'v0.0.1',
              COOKOUT_VERSION: 'v0.28.0',
            }),
          );
        }
        if (script.includes('epicsReadable')) {
          return okExec(JSON.stringify(buildSafeSnapshot()));
        }
        if (script.includes('systemctl --user is-active') && script.includes('JSON.parse')) {
          return failExec(1, 'force rollback');
        }
        return okExec('ok');
      }),
    };

    const report = await runNodeSync(hc, {
      node: 'node-1',
      all: false,
      apply: true,
      allowIdleAgents: false,
      json: true,
    });

    const applyRes = report.applyResults?.[0];
    const snapshotStep = applyRes?.steps.find((s) => s.id === 'snapshot-pre-sync');
    expect(snapshotStep?.command).toContain('kraalctl.bin');

    const telemetryStep = applyRes?.steps.find((s) => s.id === 'sync-telemetry-collector');
    expect(telemetryStep?.command).toContain('scripts/telemetry/install.sh');
    expect(telemetryStep?.command).toContain(
      'command -v bash >/dev/null 2>&1 && bash "$_installer"',
    );
    expect(telemetryStep?.command).not.toContain('kraal-telemetry-install');

    const rollbackCmds = applyRes?.rollback?.commands ?? [];
    const rollbackConfigsIdx = rollbackCmds.findIndex((c) => c.includes('claude-settings.json'));
    const rollbackCookoutIdx = rollbackCmds.findIndex((c) => c.includes('@ai-hero/cookout@0.28.0'));
    const rollbackUnitsIdx = rollbackCmds.findIndex((c) => c.includes('daemon-reload'));
    expect(rollbackConfigsIdx).toBeGreaterThanOrEqual(0);
    expect(rollbackCookoutIdx).toBeGreaterThanOrEqual(0);
    expect(rollbackUnitsIdx).toBeGreaterThan(rollbackCookoutIdx);

    const rollbackConfigsCmd = rollbackCmds[rollbackConfigsIdx] ?? '';
    const rollbackCookoutCmd = rollbackCmds[rollbackCookoutIdx] ?? '';
    const rollbackUnitsCmd = rollbackCmds[rollbackUnitsIdx] ?? '';
    expect(rollbackConfigsCmd).not.toContain('; true');
    expect(rollbackConfigsCmd).toContain('|| exit 1');
    expect(rollbackCookoutCmd).toContain('npm install -g');
    expect(rollbackCookoutCmd).not.toContain('--version');
    expect(rollbackUnitsCmd).toContain('|| exit 1');
    expect(rollbackUnitsCmd).toContain('fi && systemctl --user daemon-reload');
  });

  it('probes telemetry collector in install.sh default XDG_DATA_HOME bin dir and falls back to ~/.local/bin', () => {
    const root = mkdtempSync(join(tmpdir(), 'kraal-ver-probe-'));
    try {
      const homeDir = join(root, 'home');
      const xdgData = join(root, 'xdg-data');
      const defaultBinDir = join(xdgData, 'kraal', 'telemetry', 'bin');
      mkdirSync(defaultBinDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });

      const statusline = join(defaultBinDir, 'kraal-telemetry-statusline');
      writeFileSync(statusline, '#!/bin/sh\necho "v0.1.0"\n', 'utf8');
      chmodSync(statusline, 0o755);

      const script = buildVersionProbeScript({
        cookoutBinary: 'cookout',
        cookoutService: 'cookout-runner.service',
        parallelWorkDir: join(root, 'pw'),
        storeDir: join(root, 'store'),
        syncedRepoDirs: [],
        claudeSettingsPath: join(root, 'claude.json'),
        agySettingsPath: join(root, 'agy.json'),
      });

      const outDefault = execFileSync('sh', ['-c', script], {
        encoding: 'utf8',
        env: { ...process.env, HOME: homeDir, XDG_DATA_HOME: xdgData },
      });
      expect(outDefault).toContain('TELEMETRY_COLLECTOR_VERSION=v0.1.0');

      // Remove from XDG_DATA_HOME and place in ~/.local/bin -> fallback must detect it
      rmSync(statusline, { force: true });
      const fallbackBinDir = join(homeDir, '.local', 'bin');
      mkdirSync(fallbackBinDir, { recursive: true });
      const fallbackBin = join(fallbackBinDir, 'kraal-telemetry-statusline');
      writeFileSync(fallbackBin, '#!/bin/sh\necho "v0.1.0"\n', 'utf8');
      chmodSync(fallbackBin, 0o755);

      const outFallback = execFileSync('sh', ['-c', script], {
        encoding: 'utf8',
        env: { ...process.env, HOME: homeDir, XDG_DATA_HOME: xdgData },
      });
      expect(outFallback).toContain('TELEMETRY_COLLECTOR_VERSION=v0.1.0');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('executes generated sync-telemetry-collector command under /bin/sh against real scripts/telemetry/install.sh via bash', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kraal-tel-sync-'));
    try {
      let capturedCmd = '';
      const hc: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'node-1', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async (_node, args) => {
          const script = args[2] ?? '';
          if (script.includes('KRAALCTL_VERSION=')) {
            return okExec(buildProbeStdout({ TELEMETRY_COLLECTOR_VERSION: 'v0.0.1' }));
          }
          if (script.includes('epicsReadable')) {
            return okExec(JSON.stringify(buildSafeSnapshot()));
          }
          if (script.includes('scripts/telemetry/install.sh')) {
            capturedCmd = script;
          }
          return okExec('ok');
        }),
      };

      await runNodeSync(hc, {
        node: 'node-1',
        all: false,
        apply: true,
        allowIdleAgents: false,
        json: true,
      });

      expect(capturedCmd).toContain('bash "$_installer"');

      // Build a fake kraalctl binary layout pointing at the real repo's scripts/telemetry/install.sh
      const repoRoot = resolve('.');
      const fakeDistBin = join(root, 'pkg', 'dist', 'bin');
      const fakeBinDir = join(root, 'bin');
      const fakeHome = join(root, 'home');
      const fakeXdgData = join(root, 'xdg-data');
      const fakeXdgConfig = join(root, 'xdg-config');
      mkdirSync(fakeDistBin, { recursive: true });
      mkdirSync(fakeBinDir, { recursive: true });
      mkdirSync(join(fakeHome, '.claude'), { recursive: true });
      mkdirSync(fakeXdgData, { recursive: true });
      mkdirSync(fakeXdgConfig, { recursive: true });
      symlinkSync(join(repoRoot, 'scripts'), join(root, 'pkg', 'scripts'));
      const fakeKraalctl = join(fakeDistBin, 'kraalctl.js');
      writeFileSync(fakeKraalctl, '#!/bin/sh\necho "v0.1.0"\n', 'utf8');
      chmodSync(fakeKraalctl, 0o755);
      symlinkSync(fakeKraalctl, join(fakeBinDir, 'kraalctl'));

      const runRes = spawnSync('sh', ['-c', capturedCmd], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: fakeHome,
          XDG_DATA_HOME: fakeXdgData,
          XDG_CONFIG_HOME: fakeXdgConfig,
          PATH: `${fakeBinDir}:${process.env['PATH'] ?? ''}`,
        },
      });

      expect(runRes.status).toBe(0);
      expect(
        existsSync(join(fakeXdgData, 'kraal', 'telemetry', 'bin', 'kraal-telemetry-statusline')),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('sync-portable-profile fails closed on malformed/non-object settings.json and preserves symlink target & 0600 mode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kraal-profile-merge-'));
    try {
      const claudeSettingsPath = join(root, 'claude', 'settings.json');
      const agySettingsPath = join(root, 'agy', 'settings.json');
      let capturedMergeCmd = '';

      const hc: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'node-1', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async (_node, args) => {
          const script = args[2] ?? '';
          if (script.includes('KRAALCTL_VERSION=')) {
            return okExec(
              buildProbeStdout({
                PORTABLE_PROFILE_JSON: JSON.stringify({
                  claude: { disableClaudeAiConnectors: false },
                  agy: null,
                }),
              }),
            );
          }
          if (script.includes('epicsReadable')) {
            return okExec(JSON.stringify(buildSafeSnapshot()));
          }
          if (script.includes('mergeFile')) {
            capturedMergeCmd = script;
          }
          return okExec('ok');
        }),
      };

      await runNodeSync(hc, {
        node: 'node-1',
        all: false,
        apply: true,
        allowIdleAgents: false,
        json: true,
        nodeConfigs: {
          'node-1': { claudeSettingsPath, agySettingsPath },
        },
      });

      expect(capturedMergeCmd).toContain('mergeFile');

      // (a) Malformed settings.json -> must fail closed and leave file intact
      mkdirSync(join(root, 'claude'), { recursive: true });
      const malformedContent = '{ "statusLine": "keep-me", broken';
      writeFileSync(claudeSettingsPath, malformedContent, 'utf8');

      const malformedRes = spawnSync('sh', ['-c', capturedMergeCmd], { encoding: 'utf8' });
      expect(malformedRes.status).not.toBe(0);
      expect(readFileSync(claudeSettingsPath, 'utf8')).toBe(malformedContent);

      // (b) Non-object JSON root -> must fail closed and leave file intact
      const arrayContent = '["not-an-object"]\n';
      writeFileSync(claudeSettingsPath, arrayContent, 'utf8');

      const arrayRes = spawnSync('sh', ['-c', capturedMergeCmd], { encoding: 'utf8' });
      expect(arrayRes.status).not.toBe(0);
      expect(readFileSync(claudeSettingsPath, 'utf8')).toBe(arrayContent);

      // (c) Symlinked 0600 settings.json -> must preserve symlink, 0600 mode, and node-local keys
      rmSync(claudeSettingsPath, { force: true });
      const realDir = join(root, 'real-secrets');
      mkdirSync(realDir, { recursive: true });
      const realTarget = join(realDir, 'claude-settings.json');
      writeFileSync(
        realTarget,
        JSON.stringify({
          statusLine: { command: '/usr/local/bin/my-statusline' },
          hooks: { preToolUse: ['keep'] },
          disableClaudeAiConnectors: false,
        }),
        { encoding: 'utf8', mode: 0o600 },
      );
      chmodSync(realTarget, 0o600);
      symlinkSync(realTarget, claudeSettingsPath);

      const symlinkRes = spawnSync('sh', ['-c', capturedMergeCmd], { encoding: 'utf8' });
      expect(symlinkRes.status).toBe(0);
      expect(lstatSync(claudeSettingsPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(claudeSettingsPath)).toBe(realTarget);
      expect(statSync(realTarget).mode & 0o777).toBe(0o600);

      const merged = JSON.parse(readFileSync(realTarget, 'utf8')) as Record<string, unknown>;
      expect(merged['disableClaudeAiConnectors']).toBe(true);
      expect(merged['statusLine']).toEqual({ command: '/usr/local/bin/my-statusline' });
      expect(merged['hooks']).toEqual({ preToolUse: ['keep'] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed on corrupt telemetry with stale hc idle, unlabeled live claude process, and EACCES store/repo dirs', () => {
    const root = mkdtempSync(join(tmpdir(), 'kraal-safety-b3-'));
    let fakeClaudeProc: ReturnType<typeof spawn> | null = null;
    const lockedStoreParent = join(root, 'locked-store-parent');
    const lockedRepoParent = join(root, 'locked-repo-parent');
    try {
      const binDir = join(root, 'bin');
      const stateHome = join(root, 'state');
      const telDir = join(stateHome, 'kraal', 'telemetry', 'agents');
      const storeDir = join(lockedStoreParent, 'store');
      const repoDir = join(lockedRepoParent, 'repo');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(telDir, { recursive: true });
      mkdirSync(storeDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });

      // Corrupt telemetry file for t10 while hc reports stale 'idle'
      writeFileSync(join(telDir, 't10.json'), '{corrupt-json', 'utf8');

      // Spawn a real temp process named 'claude' so /proc/<pid>/stat has comm === "claude"
      const fakeClaudeBin = join(binDir, 'claude');
      writeFileSync(fakeClaudeBin, '#!/bin/sh\nsleep 30\n', 'utf8');
      chmodSync(fakeClaudeBin, 0o755);
      fakeClaudeProc = spawn(fakeClaudeBin, [], { stdio: 'ignore' });
      const claudePid = fakeClaudeProc.pid!;

      const hcLsPayload = JSON.stringify({
        terminals: [
          { address: 't10', name: 'corrupt-tel-agent', state: 'live', status: 'idle' },
          { address: 't20', name: 'unlabeled-claude', state: 'live', status: null },
        ],
      });
      const hcGetT20Payload = JSON.stringify({
        address: 't20',
        pid: claudePid,
        foreground: { pid: claudePid },
      });
      const fakeHc = join(binDir, 'hc');
      writeFileSync(
        fakeHc,
        [
          '#!/bin/sh',
          'if [ "$1" = "ls" ]; then',
          `  printf '%s\\n' '${hcLsPayload}'`,
          'elif [ "$1" = "get" ] && [ "$2" = "t20" ]; then',
          `  printf '%s\\n' '${hcGetT20Payload}'`,
          'else',
          '  printf "{}\\n"',
          'fi',
        ].join('\n'),
        'utf8',
      );
      chmodSync(fakeHc, 0o755);

      // Lock store & repo parent dirs to trigger EACCES on non-root systems
      const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
      if (!isRoot) {
        chmodSync(lockedStoreParent, 0o000);
        chmodSync(lockedRepoParent, 0o000);
      }

      const script = buildSafetyProbeScript({
        cookoutBinary: 'cookout',
        cookoutService: 'cookout-runner.service',
        parallelWorkDir: repoDir,
        storeDir,
        syncedRepoDirs: [],
        claudeSettingsPath: join(root, 'claude.json'),
        agySettingsPath: join(root, 'agy.json'),
      });

      const stdout = execFileSync('sh', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
          XDG_STATE_HOME: stateHome,
        },
      });

      const snapshot = JSON.parse(stdout) as NodeSyncSafetySnapshot;
      expect(snapshot.agentsReadable).toBe(true);
      // t10 must emit state: null (NOT fall back to hc 'idle'); t20 unlabeled live claude must be detected with state: null
      expect(snapshot.agents).toEqual(
        expect.arrayContaining([
          { name: 'corrupt-tel-agent', state: null },
          { name: 'unlabeled-claude', state: null },
        ]),
      );

      if (!isRoot) {
        expect(snapshot.epicsReadable).toBe(false);
        expect(snapshot.reposReadable).toBe(false);
      }

      // evaluateNodeSyncSafety must fail closed on corrupt telemetry + unlabeled agent even with allowIdleAgents: true
      const safetyAgents = evaluateNodeSyncSafety(
        { ...snapshot, epicsReadable: true, reposReadable: true, repos: [] },
        { allowIdleAgents: true },
      );
      expect(safetyAgents.safe).toBe(false);
      expect(safetyAgents.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_TELEMETRY);
    } finally {
      try {
        chmodSync(lockedStoreParent, 0o755);
      } catch {
        // best-effort restore
      }
      try {
        chmodSync(lockedRepoParent, 0o755);
      } catch {
        // best-effort restore
      }
      if (fakeClaudeProc && fakeClaudeProc.pid) {
        try {
          fakeClaudeProc.kill('SIGKILL');
        } catch {
          // already exited
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rolls back only mutated domains when step 1 fails, and removes newly created settings.json on rollback', async () => {
    // Part 1: When sync-kraalctl (step 1) fails, untouched domains (configs, cookout, units, plugins) must NOT run
    const hcStep1Fail: HcRunner = {
      machineLs: vi.fn(async () => okExec(machinesJson([{ name: 'node-1', state: 'connected' }]))),
      execOnNode: vi.fn(async (_node, args) => {
        const script = args[2] ?? '';
        if (script.includes('KRAALCTL_VERSION=')) {
          return okExec(
            buildProbeStdout({
              KRAALCTL_VERSION: 'v0.0.9',
              COOKOUT_VERSION: 'v0.28.0',
            }),
          );
        }
        if (script.includes('epicsReadable')) {
          return okExec(JSON.stringify(buildSafeSnapshot()));
        }
        if (script.includes('npm install -g') && script.includes('kraalctl@v0.1.0')) {
          return failExec(1, 'npm install failed');
        }
        return okExec('ok');
      }),
    };

    const failReport = await runNodeSync(hcStep1Fail, {
      node: 'node-1',
      all: false,
      apply: true,
      allowIdleAgents: false,
      json: true,
    });
    const step1RollbackCmds = failReport.applyResults?.[0]?.rollback?.commands ?? [];
    expect(step1RollbackCmds).toHaveLength(1);
    expect(step1RollbackCmds[0]).toContain('kraalctl@v0.0.9');

    // Part 2: Snapshot + sync-portable-profile + rollback-configs removes a newly created settings.json
    const root = mkdtempSync(join(tmpdir(), 'kraal-rb-absent-'));
    try {
      const fakeHome = join(root, 'home');
      mkdirSync(fakeHome, { recursive: true });
      const claudeSettingsPath = join(fakeHome, '.claude', 'settings.json');
      const agySettingsPath = join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json');
      let snapshotCmd = '';
      let mergeCmd = '';
      let rollbackConfigsCmd = '';

      const hcCapture: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'node-1', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async (_node, args) => {
          const script = args[2] ?? '';
          if (script.includes('KRAALCTL_VERSION=')) {
            return okExec(
              buildProbeStdout({
                PORTABLE_PROFILE_JSON: JSON.stringify({ claude: null, agy: null }),
              }),
            );
          }
          if (script.includes('epicsReadable')) {
            return okExec(JSON.stringify(buildSafeSnapshot()));
          }
          if (script.includes('claude-settings.absent') && script.includes('mkdir -p')) {
            snapshotCmd = script;
          } else if (script.includes('mergeFile')) {
            mergeCmd = script;
          } else if (
            script.includes('systemctl --user is-active') &&
            script.includes('JSON.parse')
          ) {
            return failExec(1, 'force rollback');
          } else if (script.includes('claude-settings.absent') && script.includes('rm -f')) {
            rollbackConfigsCmd = script;
          }
          return okExec('ok');
        }),
      };

      await runNodeSync(hcCapture, {
        node: 'node-1',
        all: false,
        apply: true,
        allowIdleAgents: false,
        json: true,
        nodeConfigs: {
          'node-1': { claudeSettingsPath, agySettingsPath },
        },
      });

      expect(snapshotCmd).toContain('claude-settings.absent');
      expect(mergeCmd).toContain('mergeFile');
      expect(rollbackConfigsCmd).toContain('claude-settings.absent');

      const env = { ...process.env, HOME: fakeHome };
      expect(spawnSync('sh', ['-c', snapshotCmd], { env, encoding: 'utf8' }).status).toBe(0);
      expect(existsSync(claudeSettingsPath)).toBe(false);

      expect(spawnSync('sh', ['-c', mergeCmd], { env, encoding: 'utf8' }).status).toBe(0);
      expect(existsSync(claudeSettingsPath)).toBe(true);
      expect(statSync(claudeSettingsPath).mode & 0o777).toBe(0o600);

      expect(spawnSync('sh', ['-c', rollbackConfigsCmd], { env, encoding: 'utf8' }).status).toBe(0);
      expect(existsSync(claudeSettingsPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
