import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { runCli } from '../src/cli/run.js';
import type { CliIo } from '../src/cli/types.js';
import type { HcExecResult, HcRunner } from '../src/hc/runner.js';
import {
  DEFAULT_PINNED_SYNC_TARGETS,
  NODE_SYNC_ERROR_CODES,
  buildSafetyProbeScript,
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
    expect(applyRes?.rollback?.commands).toHaveLength(5);
    expect(applyRes?.rollback?.errors).toBeUndefined();

    // Verify all 5 rollback domains executed: configs, units, plugins, kraalctl, cookout
    const rollbackJoined = (applyRes?.rollback?.commands ?? []).join('\n');
    expect(rollbackJoined).toContain('claude-settings.json');
    expect(rollbackJoined).toContain('cookout-runner.service');
    expect(rollbackJoined).toContain('v0.22.0');
    expect(rollbackJoined).toContain('kraalctl@v0.0.9');
    expect(rollbackJoined).toContain('cookout.bin');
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
    expect(rollback?.commands).toHaveLength(5);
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
    expect(telemetryStep?.command).not.toContain('kraal-telemetry-install');

    const rollbackConfigsCmd = applyRes?.rollback?.commands[0] ?? '';
    const rollbackUnitsCmd = applyRes?.rollback?.commands[1] ?? '';
    expect(rollbackConfigsCmd).not.toContain('; true');
    expect(rollbackConfigsCmd).toContain('|| exit 1');
    expect(rollbackUnitsCmd).toContain('|| exit 1');
    expect(rollbackUnitsCmd).toContain('fi && systemctl --user daemon-reload');
  });
});
