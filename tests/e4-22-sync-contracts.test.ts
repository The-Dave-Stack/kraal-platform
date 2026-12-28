import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HcExecResult, HcRunner } from '../src/hc/runner.js';
import { writeNodeRegistryAtomic } from '../src/node/node-init.js';
import {
  DEFAULT_PINNED_SYNC_TARGETS,
  DEFAULT_SYNC_ROLLBACK_TIMEOUT_MS,
  DEFAULT_SYNC_STEP_TIMEOUT_MS,
  DEFAULT_SYNC_TOTAL_TIMEOUT_MS,
  NODE_SYNC_ERROR_CODES,
  buildPostApplyVerifyScript,
  buildSafetyProbeScript,
  buildVersionProbeScript,
  compareSemver,
  evaluateNodeSyncSafety,
  runNodeSync,
} from '../src/node/node-sync.js';
import type { NodeSyncSafetySnapshot } from '../src/node/node-sync.js';
import {
  computeObservedManagedProfileVersion,
  computePortableProfileVersion,
  isPortableProfileSatisfied,
  mergeClaudeSettings,
  sanitizePortableHarnessProfile,
} from '../src/node/profile.js';
import { loadNodeRegistry, parseNodeRegistry } from '../src/node/registry.js';

function okExec(stdout: string, durationMs = 5): HcExecResult {
  return { stdout, stderr: '', exitCode: 0, durationMs };
}

function machinesJson(machines: Array<{ name: string; state: string }>): string {
  return JSON.stringify({ machines });
}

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
    repos: [],
    ...overrides,
  };
}

describe('E4-22 remediation contracts (node sync, profile, registry, rollback)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'kraal-e422-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('1. Per-node config in nodes.json & Cookout npm vs external contract', () => {
    it('loads per-node cookoutMode, cookoutBin, cookoutService, cookoutPackage, epicStore, and pluginDir from nodes.json automatically', async () => {
      const root = makeTempDir();
      const nodesFile = join(root, 'nodes.json');
      writeFileSync(
        nodesFile,
        JSON.stringify({
          schemaVersion: '1',
          nodes: [
            {
              name: 'vm-npm',
              cookoutMode: 'npm',
              cookoutBin: 'custom-cookout',
              cookoutService: 'custom-cookout-runner.service',
              cookoutPackage: '@scope/custom-cookout',
              epicStore: '~/Development/parallel-work-store',
              pluginDir: '~/plugins/parallel-work',
            },
          ],
        }),
        'utf8',
      );

      const capturedScripts: string[] = [];
      const hc: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'vm-npm', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async (_node, args) => {
          const script = args[2] ?? '';
          capturedScripts.push(script);
          if (script.includes('KRAALCTL_VERSION=')) {
            return okExec(buildProbeStdout({ COOKOUT_VERSION: 'v0.28.0' }));
          }
          if (script.includes('epicsReadable')) {
            return okExec(JSON.stringify(buildSafeSnapshot()));
          }
          if (script.includes('VERIFY_KRAALCTL_VER=')) {
            return okExec(
              [
                `VERIFY_KRAALCTL_VER=${DEFAULT_PINNED_SYNC_TARGETS.kraalctl}`,
                `VERIFY_PW_VER=${DEFAULT_PINNED_SYNC_TARGETS.parallelWork}`,
                `VERIFY_TC_VER=${DEFAULT_PINNED_SYNC_TARGETS.telemetryCollector}`,
                `VERIFY_COOKOUT_VER=${DEFAULT_PINNED_SYNC_TARGETS.cookout}`,
              ].join('\n'),
            );
          }
          return okExec('ok');
        }),
      };

      const report = await runNodeSync(hc, {
        node: 'vm-npm',
        all: false,
        apply: true,
        allowIdleAgents: false,
        json: true,
        nodesFile,
      });

      expect(report.ok).toBe(true);
      expect(capturedScripts[0]).toContain("'custom-cookout' --version");
      expect(capturedScripts[0]).toContain("is-active 'custom-cookout-runner.service'");
      expect(capturedScripts[0]).toContain('"$HOME/"\'plugins/parallel-work\'');
      expect(capturedScripts[1]).toContain('"$HOME/"\'Development/parallel-work-store\'');

      const cookoutStep = report.applyResults?.[0]?.steps.find((s) => s.id === 'sync-cookout');
      expect(cookoutStep?.status).toBe('applied');
      expect(cookoutStep?.command).toContain("npm install -g '@scope/custom-cookout@0.29.0'");
      expect(cookoutStep?.command).toContain("restart 'custom-cookout-runner.service'");
      expect(cookoutStep?.command).not.toContain('cookout upgrade');
    });

    it('verifies real cookout CLI contract when cookout is on PATH and never emits nonexistent cookout upgrade', async () => {
      const whichRes = spawnSync('sh', ['-c', 'command -v cookout'], { encoding: 'utf8' });
      if (whichRes.status === 0 && whichRes.stdout.trim().length > 0) {
        const helpRes = spawnSync('cookout', ['--help'], { encoding: 'utf8', timeout: 5_000 });
        expect(helpRes.status).toBe(0);
        // Real cookout CLI does not ship an `upgrade` subcommand (it has `update`, which takes no --version).
        expect(helpRes.stdout).not.toMatch(/^\s+upgrade\b/m);
        const updateHelp = spawnSync('cookout', ['update', '--help'], {
          encoding: 'utf8',
          timeout: 5_000,
        });
        expect(updateHelp.stdout + updateHelp.stderr).not.toContain('--version');
      }

      // Regardless of whether cookout is installed locally, node sync must use npm install -g
      const cmds: string[] = [];
      const hc: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'node-1', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async (_node, args) => {
          const script = args[2] ?? '';
          cmds.push(script);
          if (script.includes('KRAALCTL_VERSION=')) {
            return okExec(buildProbeStdout({ COOKOUT_VERSION: 'v0.28.0' }));
          }
          if (script.includes('epicsReadable')) {
            return okExec(JSON.stringify(buildSafeSnapshot()));
          }
          if (script.includes('VERIFY_KRAALCTL_VER=')) {
            return okExec(`VERIFY_COOKOUT_VER=${DEFAULT_PINNED_SYNC_TARGETS.cookout}`);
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

      expect(report.ok).toBe(true);
      const allJoined = cmds.join('\n');
      expect(allJoined).toContain("npm install -g '@ai-hero/cookout@0.29.0'");
      expect(allJoined).not.toContain('cookout upgrade');
    });

    it('cookoutMode: "external" reports read-only upToDate and executes ZERO Cookout commands or service restarts on --apply', async () => {
      const root = makeTempDir();
      const nodesFile = join(root, 'nodes.json');
      writeFileSync(
        nodesFile,
        JSON.stringify({
          schemaVersion: '1',
          nodes: [
            {
              name: 'vm-ext',
              cookoutMode: 'external',
              cookoutBin: 'cookout',
              cookoutService: 'cookout-runner.service',
              epicStore: 'none',
            },
          ],
        }),
        'utf8',
      );

      const executedScripts: string[] = [];
      const hc: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'vm-ext', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async (_node, args) => {
          const script = args[2] ?? '';
          executedScripts.push(script);
          if (script.includes('KRAALCTL_VERSION=')) {
            // Even when installed Cookout is older than pinned target, external mode must stay upToDate & untouched
            return okExec(buildProbeStdout({ COOKOUT_VERSION: 'v0.25.0' }));
          }
          if (script.includes('epicsReadable')) {
            return okExec(JSON.stringify(buildSafeSnapshot({ epics: [] })));
          }
          return okExec('ok');
        }),
      };

      const report = await runNodeSync(hc, {
        node: 'vm-ext',
        all: false,
        apply: true,
        allowIdleAgents: false,
        json: true,
        nodesFile,
      });

      expect(report.ok).toBe(true);
      const cookoutDrift = report.nodes[0]?.components.find((c) => c.component === 'cookout');
      expect(cookoutDrift?.status).toBe('upToDate');
      expect(cookoutDrift?.currentVersion).toBe('v0.25.0');
      expect(cookoutDrift?.details).toContain('externally managed');

      const cookoutStep = report.applyResults?.[0]?.steps.find((s) => s.id === 'sync-cookout');
      expect(cookoutStep?.status).toBe('skipped');

      // Zero Cookout npm installs and zero cookout-runner.service restarts across all executed scripts
      const mutatingScripts = executedScripts.slice(1); // skip read-only version probe
      for (const script of mutatingScripts) {
        expect(script).not.toContain('@ai-hero/cookout');
        expect(script).not.toContain('cookout-runner.service');
        expect(script).not.toContain('systemctl --user restart');
      }
    });

    it('rejects unsafe per-node config values in nodes.json while preserving backward compatibility', () => {
      expect(
        parseNodeRegistry(JSON.stringify({ schemaVersion: '1', nodes: [{ name: 'plain-vm' }] })).ok,
      ).toBe(true);

      for (const badEntry of [
        { name: 'vm-1', cookoutMode: 'invalid' },
        { name: 'vm-1', cookoutBin: 'cookout; rm -rf /' },
        { name: 'vm-1', cookoutBin: '../evil' },
        { name: 'vm-1', cookoutService: 'bad service name' },
        { name: 'vm-1', cookoutPackage: '@ai-hero/cookout;id' },
        { name: 'vm-1', epicStore: '   ' },
        { name: 'vm-1', epicStore: '$HOME/store"; id; #' },
        { name: 'vm-1', epicStore: '~/store$(id)' },
        { name: 'vm-1', epicStore: '~/store`id`' },
        { name: 'vm-1', epicStore: '${KRAAL_STORE_DIR:-$(id)}' },
        { name: 'vm-1', pluginDir: 'bad\npath' },
        { name: 'vm-1', pluginDir: '$HOME/pw"; touch /tmp/pwned; #' },
        { name: 'vm-1', pluginDir: '/opt/pw | cat /etc/passwd' },
      ]) {
        const res = parseNodeRegistry(JSON.stringify({ schemaVersion: '1', nodes: [badEntry] }));
        expect(res.ok).toBe(false);
      }
    });

    it('rejects shell-injection payloads in epicStore/pluginDir via nodeConfigs and safely quotes even if buildSafetyProbeScript is called directly', async () => {
      const hc: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'node-1', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async () => okExec('')),
      };

      const report = await runNodeSync(hc, {
        node: 'node-1',
        all: false,
        apply: false,
        allowIdleAgents: false,
        json: true,
        nodeConfigs: {
          'node-1': {
            epicStore: '$HOME/store"; id; #',
          },
        },
      });
      expect(report.ok).toBe(false);
      expect(report.error?.code).toBe(NODE_SYNC_ERROR_CODES.INVALID_NODE_CONFIG);
      expect(hc.execOnNode).not.toHaveBeenCalled();

      // Defense-in-depth: even if a hostile path reaches buildSafetyProbeScript directly,
      // shellPathExpr single-quotes the remainder so zero injected commands execute.
      const root = makeTempDir();
      const binDir = join(root, 'bin');
      const emptyProc = join(root, 'empty-proc');
      const markerFile = join(root, 'pwned-marker');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(emptyProc, { recursive: true });
      const fakeHc = join(binDir, 'hc');
      writeFileSync(fakeHc, '#!/bin/sh\nprintf "[]\\n"\n', 'utf8');
      chmodSync(fakeHc, 0o755);

      const hostileStore = `$HOME/store"; touch ${markerFile}; #`;
      const script = buildSafetyProbeScript({
        cookoutBinary: 'cookout',
        cookoutService: 'cookout-runner.service',
        parallelWorkDir: `$HOME/pw"; touch ${markerFile}; #`,
        storeDir: hostileStore,
        syncedRepoDirs: [],
        claudeSettingsPath: join(root, 'claude.json'),
        agySettingsPath: join(root, 'agy.json'),
      });

      execFileSync('sh', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: root,
          PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
          KRAAL_PROC_ROOT: emptyProc,
        },
      });

      expect(() => readFileSync(markerFile, 'utf8')).toThrow();
    });

    it('preserves existing node cookoutMode, epicStore, and other optional fields when adding a second node via writeNodeRegistryAtomic()', async () => {
      const root = makeTempDir();
      const nodesFile = join(root, 'nodes.json');

      const existingEntry = {
        name: 'vm-existing',
        description: 'Externally managed Cookout node',
        tags: ['dev'],
        cookoutMode: 'external' as const,
        cookoutBin: '/usr/local/bin/cookout',
        cookoutService: 'custom-cookout.service',
        cookoutPackage: '@scope/custom-cookout',
        epicStore: '~/Development/parallel-work-store',
        pluginDir: '~/plugins/parallel-work',
      };

      await writeNodeRegistryAtomic(nodesFile, {
        schemaVersion: '1',
        nodes: [existingEntry],
      });

      const firstLoad = await loadNodeRegistry({ nodesFile });
      expect(firstLoad.ok).toBe(true);
      if (!firstLoad.ok) throw new Error(firstLoad.error.message);

      // Register a second node using the same load -> append -> writeNodeRegistryAtomic path as node init
      await writeNodeRegistryAtomic(nodesFile, {
        schemaVersion: '1',
        nodes: [...firstLoad.registry.nodes, { name: 'vm-second', epicStore: 'none' }],
      });

      const secondLoad = await loadNodeRegistry({ nodesFile });
      expect(secondLoad.ok).toBe(true);
      if (!secondLoad.ok) throw new Error(secondLoad.error.message);

      expect(secondLoad.registry.nodes).toEqual([
        existingEntry,
        { name: 'vm-second', epicStore: 'none' },
      ]);
    });
  });

  describe('2. Fail-closed epic store guard & project-management/STATE.md exclusion', () => {
    it('fails closed with actionable guidance when epic store directory does not exist', () => {
      const root = makeTempDir();
      const binDir = join(root, 'bin');
      const emptyProc = join(root, 'empty-proc');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(emptyProc, { recursive: true });

      const fakeHc = join(binDir, 'hc');
      writeFileSync(fakeHc, '#!/bin/sh\nprintf "[]\\n"\n', 'utf8');
      chmodSync(fakeHc, 0o755);

      const script = buildSafetyProbeScript({
        cookoutBinary: 'cookout',
        cookoutService: 'cookout-runner.service',
        parallelWorkDir: join(root, 'nonexistent-pw'),
        storeDir: join(root, 'missing-store-dir'),
        syncedRepoDirs: [],
        claudeSettingsPath: join(root, 'claude.json'),
        agySettingsPath: join(root, 'agy.json'),
      });

      const stdout = execFileSync('sh', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
          KRAAL_PROC_ROOT: emptyProc,
        },
      });

      const snapshot = JSON.parse(stdout) as NodeSyncSafetySnapshot;
      expect(snapshot.epicsReadable).toBe(false);
      expect(snapshot.epicStoreMissing).toBe(true);

      const safety = evaluateNodeSyncSafety(snapshot, { allowIdleAgents: true });
      expect(safety.safe).toBe(false);
      expect(safety.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_EPIC_STORE);
      expect(safety.message).toContain('"epicStore"');
      expect(safety.message).toContain('"none"');
      expect(safety.message).toContain('~/.config/kraal/nodes.json');
    });

    it('succeeds when epicStore is explicitly set to "none" for fresh/disposable nodes', () => {
      const root = makeTempDir();
      const binDir = join(root, 'bin');
      const emptyProc = join(root, 'empty-proc');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(emptyProc, { recursive: true });

      const fakeHc = join(binDir, 'hc');
      writeFileSync(fakeHc, '#!/bin/sh\nprintf "[]\\n"\n', 'utf8');
      chmodSync(fakeHc, 0o755);

      const script = buildSafetyProbeScript({
        cookoutBinary: 'cookout',
        cookoutService: 'cookout-runner.service',
        epicStoreNone: true,
        parallelWorkDir: join(root, 'nonexistent-pw'),
        storeDir: join(root, 'missing-store-dir'),
        syncedRepoDirs: [],
        claudeSettingsPath: join(root, 'claude.json'),
        agySettingsPath: join(root, 'agy.json'),
      });

      const stdout = execFileSync('sh', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
          KRAAL_PROC_ROOT: emptyProc,
        },
      });

      const snapshot = JSON.parse(stdout) as NodeSyncSafetySnapshot;
      expect(snapshot.epicsReadable).toBe(true);
      expect(snapshot.epics).toEqual([]);
      expect(evaluateNodeSyncSafety(snapshot, { allowIdleAgents: false }).safe).toBe(true);
    });

    it('ignores */project-management/STATE.md and Tier: portfolio files while still detecting real epics', () => {
      const root = makeTempDir();
      const binDir = join(root, 'bin');
      const emptyProc = join(root, 'empty-proc');
      const storeDir = join(root, 'store');
      const pmDir = join(storeDir, 'work', 'kraal', 'project-management');
      const portfolioDir = join(storeDir, 'work', 'kraal', 'portfolio-summary');
      const closedEpicDir = join(storeDir, 'work', 'kraal', 'm1-done');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(emptyProc, { recursive: true });
      mkdirSync(pmDir, { recursive: true });
      mkdirSync(portfolioDir, { recursive: true });
      mkdirSync(closedEpicDir, { recursive: true });

      // Portfolio STATE.md without epic Status header -> must be ignored
      writeFileSync(join(pmDir, 'STATE.md'), '# Project Management\nTier: portfolio\n', 'utf8');
      writeFileSync(
        join(portfolioDir, 'STATE.md'),
        '# Portfolio\nTier: portfolio\nStatus: ACTIVE\n',
        'utf8',
      );
      // Real closed epic -> kept
      writeFileSync(
        join(closedEpicDir, 'STATE.md'),
        '# m1-done\nTier: epic\nEpic: m1-done\nStatus: CLOSED\n',
        'utf8',
      );

      const fakeHc = join(binDir, 'hc');
      writeFileSync(fakeHc, '#!/bin/sh\nprintf "[]\\n"\n', 'utf8');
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
          KRAAL_PROC_ROOT: emptyProc,
        },
      });

      const snapshot = JSON.parse(stdout) as NodeSyncSafetySnapshot;
      expect(snapshot.epicsReadable).toBe(true);
      expect(snapshot.epics).toEqual([{ name: 'm1-done', status: 'CLOSED' }]);
      expect(evaluateNodeSyncSafety(snapshot, { allowIdleAgents: false }).safe).toBe(true);
    });
  });

  describe('3. Realistic timeouts & independent rollback AbortSignal/budget', () => {
    it('exports realistic production defaults for sync apply (2m step, 10m total, 2m rollback)', () => {
      expect(DEFAULT_SYNC_STEP_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
      expect(DEFAULT_SYNC_TOTAL_TIMEOUT_MS).toBeGreaterThanOrEqual(600_000);
      expect(DEFAULT_SYNC_ROLLBACK_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
    });

    it('still executes rollback cleanly with a fresh non-aborted signal after forward totalTimeoutMs expires', async () => {
      const rollbackSignalsAborted: boolean[] = [];
      let rolledBack = false;

      const hc: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'node-1', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async (_node, args, opts) => {
          const script = args[2] ?? '';
          if (script.includes('KRAALCTL_VERSION=')) {
            return okExec(
              buildProbeStdout({
                KRAALCTL_VERSION: rolledBack ? 'v0.0.9' : 'v0.0.9',
                COOKOUT_VERSION: 'v0.28.0',
              }),
            );
          }
          if (script.includes('epicsReadable')) {
            return okExec(JSON.stringify(buildSafeSnapshot()));
          }
          // Step 1 (kraalctl) succeeds quickly
          if (script.includes("npm install -g 'kraalctl@v0.1.0'")) {
            return okExec('ok');
          }
          // Step 2 (cookout) hangs until the forward totalTimeoutMs aborts its signal!
          if (script.includes("npm install -g '@ai-hero/cookout@0.29.0'")) {
            await new Promise<void>((resolve) => {
              if (opts?.signal?.aborted) {
                resolve();
                return;
              }
              opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            return {
              stdout: '',
              stderr: 'timed out',
              exitCode: 124,
              timedOut: true,
              aborted: true,
              durationMs: 60,
            };
          }
          // Rollback commands MUST receive a fresh, non-aborted AbortSignal!
          if (
            script.includes("npm install -g 'kraalctl@v0.0.9'") ||
            script.includes("npm install -g '@ai-hero/cookout@0.28.0'") ||
            script.includes('daemon-reload')
          ) {
            rollbackSignalsAborted.push(Boolean(opts?.signal?.aborted));
            rolledBack = true;
            return okExec('ok');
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
        totalTimeoutMs: 60,
        rollbackTimeoutMs: 5_000,
      });

      expect(report.ok).toBe(false);
      expect(report.error?.code).toBe(NODE_SYNC_ERROR_CODES.SYNC_APPLY_FAILED);
      const rollback = report.applyResults?.[0]?.rollback;
      expect(rollback?.attempted).toBe(true);
      expect(rollback?.succeeded).toBe(true);
      expect(rollbackSignalsAborted.length).toBeGreaterThanOrEqual(2);
      expect(rollbackSignalsAborted.every((aborted) => aborted === false)).toBe(true);
    });
  });

  describe('4. Real post-apply & post-rollback version verification + no downgrade + collector unknown', () => {
    it('fails post-apply verification and triggers rollback when mutated component does not reach target version', async () => {
      let currentCookout = 'v0.28.0';
      const hc: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'node-1', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async (_node, args) => {
          const script = args[2] ?? '';
          if (script.includes('KRAALCTL_VERSION=')) {
            return okExec(buildProbeStdout({ COOKOUT_VERSION: currentCookout }));
          }
          if (script.includes('epicsReadable')) {
            return okExec(JSON.stringify(buildSafeSnapshot()));
          }
          if (script.includes("npm install -g '@ai-hero/cookout@0.29.0'")) {
            // Simulate silent no-op install where binary stayed at v0.28.0
            return okExec('ok');
          }
          if (script.includes('VERIFY_KRAALCTL_VER=')) {
            return okExec(`VERIFY_COOKOUT_VER=${currentCookout}`);
          }
          if (script.includes("npm install -g '@ai-hero/cookout@0.28.0'")) {
            currentCookout = 'v0.28.0';
            return okExec('ok');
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
      expect(report.error?.code).toBe(NODE_SYNC_ERROR_CODES.SYNC_VERIFY_FAILED);
      expect(report.applyResults?.[0]?.rollback?.attempted).toBe(true);
      expect(report.applyResults?.[0]?.rollback?.succeeded).toBe(true);
    });

    it('reports rollback.succeeded: false when post-rollback probe shows component stayed on the new version', async () => {
      let currentCookout = 'v0.28.0';
      const hc: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'node-1', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async (_node, args) => {
          const script = args[2] ?? '';
          if (script.includes('KRAALCTL_VERSION=')) {
            return okExec(buildProbeStdout({ COOKOUT_VERSION: currentCookout }));
          }
          if (script.includes('epicsReadable')) {
            return okExec(JSON.stringify(buildSafeSnapshot()));
          }
          if (script.includes("npm install -g '@ai-hero/cookout@0.29.0'")) {
            currentCookout = 'v0.29.0';
            return okExec('ok');
          }
          if (script.includes('VERIFY_KRAALCTL_VER=')) {
            return { stdout: '', stderr: 'service unhealthy', exitCode: 1, durationMs: 5 };
          }
          if (script.includes("npm install -g '@ai-hero/cookout@0.28.0'")) {
            // Rollback command exited 0, but failed to actually downgrade Cookout (stayed at v0.29.0!)
            return okExec('ok');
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
      expect(report.error?.code).toBe(NODE_SYNC_ERROR_CODES.SYNC_ROLLBACK_FAILED);
      const rollback = report.applyResults?.[0]?.rollback;
      expect(rollback?.attempted).toBe(true);
      expect(rollback?.succeeded).toBe(false);
      expect(rollback?.errors?.join('\n')).toContain('verify-post-rollback (cookout)');
      expect(rollback?.errors?.join('\n')).toContain(
        'expected pre-sync version v0.28.0, found v0.29.0',
      );
      expect(rollback?.remediation?.length).toBeGreaterThan(0);
    });

    it('treats installed Cookout & kraalctl versions ahead of pinned floor as upToDate (never downgrades)', async () => {
      expect(compareSemver('0.30.0', '0.29.0')).toBe(1);
      expect(compareSemver('v0.30.0', 'v0.29.0')).toBe(1);
      expect(compareSemver('0.29.0', '0.29.0')).toBe(0);
      expect(compareSemver('0.28.9', '0.29.0')).toBe(-1);

      const hc: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'node-1', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async () =>
          okExec(
            buildProbeStdout({
              KRAALCTL_VERSION: 'v0.2.0',
              COOKOUT_VERSION: '0.30.0',
            }),
          ),
        ),
      };

      const report = await runNodeSync(hc, {
        node: 'node-1',
        all: false,
        apply: false,
        allowIdleAgents: false,
        json: true,
      });

      expect(report.ok).toBe(true);
      expect(report.nodes[0]?.status).toBe('upToDate');
      expect(report.nodes[0]?.components.find((c) => c.component === 'cookout')?.status).toBe(
        'upToDate',
      );
      expect(report.nodes[0]?.components.find((c) => c.component === 'kraalctl')?.status).toBe(
        'upToDate',
      );
    });

    it('reports telemetry-collector as unknown (null) rather than fabricating v0.1.0 when binary emits no version', () => {
      const root = makeTempDir();
      const homeDir = join(root, 'home');
      const xdgData = join(root, 'xdg-data');
      const binDir = join(xdgData, 'kraal', 'telemetry', 'bin');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });

      const statusline = join(binDir, 'kraal-telemetry-statusline');
      writeFileSync(statusline, '#!/bin/sh\nexit 0\n', 'utf8');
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

      const out = execFileSync('sh', ['-c', script], {
        encoding: 'utf8',
        env: { ...process.env, HOME: homeDir, XDG_DATA_HOME: xdgData },
      });

      expect(out).toContain('TELEMETRY_COLLECTOR_VERSION=\n');
      expect(out).not.toContain('TELEMETRY_COLLECTOR_VERSION=v0.1.0');
    });
  });

  describe('5. Git local commits on detached HEAD & branch without upstream (E4-11)', () => {
    function initTempGitRepo(dir: string): void {
      execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test User'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], {
        stdio: 'ignore',
      });
      writeFileSync(join(dir, 'README.md'), 'init\n', 'utf8');
      execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'tag', 'v0.23.0'], { stdio: 'ignore' });
    }

    function runGitSafetyProbe(root: string, repoDir: string): NodeSyncSafetySnapshot {
      const binDir = join(root, 'bin');
      const emptyProc = join(root, 'empty-proc');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(emptyProc, { recursive: true });
      const fakeHc = join(binDir, 'hc');
      writeFileSync(fakeHc, '#!/bin/sh\nprintf "[]\\n"\n', 'utf8');
      chmodSync(fakeHc, 0o755);

      const script = buildSafetyProbeScript({
        cookoutBinary: 'cookout',
        cookoutService: 'cookout-runner.service',
        epicStoreNone: true,
        parallelWorkDir: repoDir,
        storeDir: join(root, 'store'),
        syncedRepoDirs: [],
        claudeSettingsPath: join(root, 'claude.json'),
        agySettingsPath: join(root, 'agy.json'),
      });

      const stdout = execFileSync('sh', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
          KRAAL_PROC_ROOT: emptyProc,
        },
      });
      return JSON.parse(stdout) as NodeSyncSafetySnapshot;
    }

    it('passes when detached HEAD is cleanly at a tagged commit, and fails closed when a local commit is made on detached HEAD', () => {
      const root = makeTempDir();
      const repoDir = join(root, 'plugin');
      initTempGitRepo(repoDir);

      // Detached HEAD at tag v0.23.0 -> clean and safe
      execFileSync('git', ['-C', repoDir, 'checkout', '--detach', 'v0.23.0'], { stdio: 'ignore' });
      const cleanSnap = runGitSafetyProbe(root, repoDir);
      expect(evaluateNodeSyncSafety(cleanSnap, { allowIdleAgents: false }).safe).toBe(true);

      // Make a local commit on detached HEAD -> MUST fail closed!
      writeFileSync(join(repoDir, 'local-fix.txt'), 'wip\n', 'utf8');
      execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' });
      execFileSync('git', ['-C', repoDir, 'commit', '-m', 'local detached commit'], {
        stdio: 'ignore',
      });

      const dirtySnap = runGitSafetyProbe(root, repoDir);
      expect(dirtySnap.repos[0]?.ahead).toBe(1);
      const safety = evaluateNodeSyncSafety(dirtySnap, { allowIdleAgents: true });
      expect(safety.safe).toBe(false);
      expect(safety.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_DIRTY_OR_DIVERGED_REPO);
    });

    it('fails closed on a local branch without upstream that has an unpushed commit', () => {
      const root = makeTempDir();
      const repoDir = join(root, 'plugin-branch');
      initTempGitRepo(repoDir);

      execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'local-wip'], { stdio: 'ignore' });
      writeFileSync(join(repoDir, 'branch-work.txt'), 'local\n', 'utf8');
      execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' });
      execFileSync('git', ['-C', repoDir, 'commit', '-m', 'unpushed branch commit'], {
        stdio: 'ignore',
      });

      const snap = runGitSafetyProbe(root, repoDir);
      expect(snap.repos[0]?.ahead).toBe(1);
      const safety = evaluateNodeSyncSafety(snap, { allowIdleAgents: true });
      expect(safety.safe).toBe(false);
      expect(safety.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_DIRTY_OR_DIVERGED_REPO);
    });
  });

  describe('6. Managed-key profile diff, explicit disableClaudeAiConnectors & non-hc live agents', () => {
    it('treats missing disableClaudeAiConnectors as outdated, and reaches upToDate with extra node-local permissions', async () => {
      const targetProfile = sanitizePortableHarnessProfile({
        claude: {
          disableClaudeAiConnectors: true,
          permissions: {
            allow: ['Read', 'Edit'],
          },
        },
      }).profile;

      // Missing disableClaudeAiConnectors -> MUST be outdated!
      expect(
        isPortableProfileSatisfied(
          { claude: { permissions: { allow: ['Read', 'Edit', 'Bash(git status)'] } } },
          targetProfile,
        ),
      ).toBe(false);

      // Extra node-local permissions WITH disableClaudeAiConnectors: true -> MUST be upToDate!
      const withLocalPerms = {
        claude: {
          disableClaudeAiConnectors: true,
          permissions: {
            allow: ['Bash(git status)', 'Read', 'Edit', 'Bash(pnpm test)'],
            deny: ['Bash(rm -rf /)'],
          },
        },
      };
      expect(isPortableProfileSatisfied(withLocalPerms, targetProfile)).toBe(true);
      expect(computeObservedManagedProfileVersion(withLocalPerms, targetProfile)).toBe(
        computePortableProfileVersion(targetProfile),
      );

      // Union-merging permissions preserves node-local entries and second apply is a no-op (changed: false)
      const firstMerge = mergeClaudeSettings(
        { permissions: { allow: ['Bash(git status)', 'Read'] } },
        targetProfile.claude,
      );
      expect(firstMerge.changed).toBe(true);
      expect(firstMerge.merged['disableClaudeAiConnectors']).toBe(true);
      expect((firstMerge.merged['permissions'] as Record<string, unknown>)['allow']).toEqual([
        'Bash(git status)',
        'Read',
        'Edit',
      ]);

      const secondMerge = mergeClaudeSettings(firstMerge.merged, targetProfile.claude);
      expect(secondMerge.changed).toBe(false);
      expect(isPortableProfileSatisfied({ claude: secondMerge.merged }, targetProfile)).toBe(true);

      // Verify end-to-end in runNodeSync dry-run: missing disableClaudeAiConnectors => outdated
      const hcMissing: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'node-1', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async () =>
          okExec(
            buildProbeStdout({
              PORTABLE_PROFILE_JSON: JSON.stringify({
                claude: { permissions: { allow: ['Bash(ls)'] } },
                agy: null,
              }),
            }),
          ),
        ),
      };
      const missingReport = await runNodeSync(hcMissing, {
        node: 'node-1',
        all: false,
        apply: false,
        allowIdleAgents: false,
        json: true,
      });
      expect(
        missingReport.nodes[0]?.components.find((c) => c.component === 'portable-profile')?.status,
      ).toBe('outdated');
    });

    it('detects standalone / systemd-started agy process outside hc and blocks --apply even with --allow-idle-agents', () => {
      const root = makeTempDir();
      let standaloneAgy: ReturnType<typeof spawn> | null = null;
      try {
        const binDir = join(root, 'bin');
        mkdirSync(binDir, { recursive: true });

        // Empty hc ls (no hc terminals at all!)
        const fakeHc = join(binDir, 'hc');
        writeFileSync(fakeHc, '#!/bin/sh\nprintf "[]\\n"\n', 'utf8');
        chmodSync(fakeHc, 0o755);

        // Spawn a real standalone process named 'agy' (not in hc!)
        const fakeAgyBin = join(binDir, 'agy');
        writeFileSync(fakeAgyBin, '#!/bin/sh\nsleep 30\n', 'utf8');
        chmodSync(fakeAgyBin, 0o755);
        standaloneAgy = spawn(fakeAgyBin, [], { stdio: 'ignore' });
        const agyPid = standaloneAgy.pid!;

        // Build a controlled proc root containing ONLY our spawned standalone agy process
        const fakeProc = join(root, 'proc');
        const pidDir = join(fakeProc, String(agyPid));
        mkdirSync(pidDir, { recursive: true });
        writeFileSync(join(pidDir, 'stat'), `${agyPid} (agy) S 1 1 1 0 -1 0\n`, 'utf8');
        writeFileSync(join(pidDir, 'cmdline'), `${fakeAgyBin}\0`, 'utf8');

        const script = buildSafetyProbeScript({
          cookoutBinary: 'cookout',
          cookoutService: 'cookout-runner.service',
          epicStoreNone: true,
          parallelWorkDir: join(root, 'nonexistent-pw'),
          storeDir: join(root, 'store'),
          syncedRepoDirs: [],
          claudeSettingsPath: join(root, 'claude.json'),
          agySettingsPath: join(root, 'agy.json'),
        });

        const stdout = execFileSync('sh', ['-c', script], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
            KRAAL_PROC_ROOT: fakeProc,
          },
        });

        const snapshot = JSON.parse(stdout) as NodeSyncSafetySnapshot;
        expect(snapshot.agentsReadable).toBe(true);
        expect(snapshot.agents).toEqual([
          { name: `agy (pid ${agyPid}, standalone)`, state: 'working' },
        ]);

        const safety = evaluateNodeSyncSafety(snapshot, { allowIdleAgents: true });
        expect(safety.safe).toBe(false);
        expect(safety.code).toBe(NODE_SYNC_ERROR_CODES.SAFETY_WORKING_AGENTS);
      } finally {
        if (standaloneAgy?.pid) {
          try {
            standaloneAgy.kill('SIGKILL');
          } catch {
            // already exited
          }
        }
      }
    });

    it('remote sync-portable-profile script union-merges permissions without clobbering node-local entries', async () => {
      const root = makeTempDir();
      const claudeSettingsPath = join(root, 'claude', 'settings.json');
      const agySettingsPath = join(root, 'agy', 'settings.json');
      mkdirSync(join(root, 'claude'), { recursive: true });
      writeFileSync(
        claudeSettingsPath,
        JSON.stringify({
          permissions: {
            allow: ['Bash(git status)', 'Read'],
          },
          statusLine: 'keep-local',
        }),
        'utf8',
      );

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
                  claude: { permissions: { allow: ['Bash(git status)', 'Read'] } },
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
        targets: {
          ...DEFAULT_PINNED_SYNC_TARGETS,
          portableProfile: {
            claude: {
              disableClaudeAiConnectors: true,
              permissions: {
                allow: ['Read', 'Edit'],
              },
            },
          },
        },
        nodeConfigs: {
          'node-1': { claudeSettingsPath, agySettingsPath },
        },
      });

      expect(capturedMergeCmd).toContain('mergeFile');
      const res = spawnSync('sh', ['-c', capturedMergeCmd], { encoding: 'utf8' });
      expect(res.status).toBe(0);

      const merged = JSON.parse(readFileSync(claudeSettingsPath, 'utf8')) as Record<
        string,
        unknown
      >;
      expect(merged['disableClaudeAiConnectors']).toBe(true);
      expect(merged['statusLine']).toBe('keep-local');
      expect((merged['permissions'] as Record<string, unknown>)['allow']).toEqual([
        'Bash(git status)',
        'Read',
        'Edit',
      ]);
    });
  });

  describe('7. E4-22 r2 surgical fixes: statusline --version, post-apply verify fail-closed, telemetry rollback', () => {
    it('executes the real scripts/telemetry/kraal-telemetry-statusline --version and -v scripts and gets v0.1.0 with exit 0', () => {
      const scriptPath = join(process.cwd(), 'scripts', 'telemetry', 'kraal-telemetry-statusline');
      const vLong = spawnSync(scriptPath, ['--version'], {
        encoding: 'utf8',
        input: '',
        timeout: 5_000,
      });
      expect(vLong.status).toBe(0);
      expect(vLong.stdout.trim()).toBe('v0.1.0');

      const vShort = spawnSync(scriptPath, ['-v'], {
        encoding: 'utf8',
        input: '',
        timeout: 5_000,
      });
      expect(vShort.status).toBe(0);
      expect(vShort.stdout.trim()).toBe('v0.1.0');
    });

    it('buildPostApplyVerifyScript exits non-zero in real sh -c when systemctl is-active fails or settings.json is corrupt, triggering rollback', async () => {
      const root = makeTempDir();
      const homeDir = join(root, 'home');
      const binDir = join(root, 'bin');
      const claudeSettings = join(homeDir, '.claude', 'settings.json');
      const agySettings = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(homeDir, '.claude'), { recursive: true });
      mkdirSync(join(homeDir, '.gemini', 'antigravity-cli'), { recursive: true });
      writeFileSync(claudeSettings, '{"disableClaudeAiConnectors":true}\n', 'utf8');
      writeFileSync(agySettings, '{}\n', 'utf8');

      // Fake failing systemctl on PATH
      const fakeSystemctl = join(binDir, 'systemctl');
      writeFileSync(fakeSystemctl, '#!/bin/sh\nexit 3\n', 'utf8');
      chmodSync(fakeSystemctl, 0o755);

      const script = buildPostApplyVerifyScript({
        cookoutMode: 'npm',
        cookoutBinary: 'cookout',
        cookoutService: 'cookout-runner.service',
        parallelWorkDir: join(root, 'pw'),
        storeDir: join(root, 'store'),
        syncedRepoDirs: [],
        claudeSettingsPath: claudeSettings,
        agySettingsPath: agySettings,
      });

      // Case A: systemctl is-active fails -> script MUST exit non-zero (must NOT be masked by later `;`)
      const failedSvcRes = spawnSync('sh', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: homeDir,
          PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
        },
      });
      expect(failedSvcRes.status).not.toBe(0);

      // Case B: systemctl succeeds, but settings.json is corrupt -> script MUST exit non-zero
      writeFileSync(fakeSystemctl, '#!/bin/sh\nexit 0\n', 'utf8');
      chmodSync(fakeSystemctl, 0o755);
      writeFileSync(claudeSettings, '{corrupt json', 'utf8');

      const corruptJsonRes = spawnSync('sh', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: homeDir,
          PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
        },
      });
      expect(corruptJsonRes.status).not.toBe(0);

      // End-to-end: runNodeSync executing the real verify script against failing systemctl triggers rollback (ok: false)
      writeFileSync(claudeSettings, '{"disableClaudeAiConnectors":true}\n', 'utf8');
      writeFileSync(fakeSystemctl, '#!/bin/sh\nexit 3\n', 'utf8');
      chmodSync(fakeSystemctl, 0o755);

      let rolledBack = false;
      const hc: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'node-1', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async (_node, args) => {
          const cmd = args[2] ?? '';
          if (cmd.includes('KRAALCTL_VERSION=')) {
            return okExec(buildProbeStdout({ COOKOUT_VERSION: 'v0.28.0' }));
          }
          if (cmd.includes('epicsReadable')) {
            return okExec(JSON.stringify(buildSafeSnapshot()));
          }
          if (cmd.includes('VERIFY_KRAALCTL_VER=')) {
            const realRes = spawnSync('sh', ['-c', cmd], {
              encoding: 'utf8',
              env: {
                ...process.env,
                HOME: homeDir,
                PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
              },
            });
            return {
              stdout: realRes.stdout,
              stderr: realRes.stderr,
              exitCode: realRes.status ?? 1,
              durationMs: 5,
            };
          }
          if (cmd.includes("npm install -g '@ai-hero/cookout@0.28.0'")) {
            rolledBack = true;
            return okExec('ok');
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
        nodeConfigs: {
          'node-1': {
            claudeSettingsPath: claudeSettings,
            agySettingsPath: agySettings,
          },
        },
      });

      expect(report.ok).toBe(false);
      expect(report.error?.code).toBe(NODE_SYNC_ERROR_CODES.SYNC_VERIFY_FAILED);
      expect(rolledBack).toBe(true);
      expect(report.applyResults?.[0]?.rollback?.attempted).toBe(true);
      expect(report.applyResults?.[0]?.rollback?.succeeded).toBe(true);
    });

    it('backs up and restores telemetry collector binaries (statusline, collect, gc) on rollback when telemetry was mutated', async () => {
      const root = makeTempDir();
      const homeDir = join(root, 'home');
      const telBinDir = join(root, 'telemetry-bin');
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(telBinDir, { recursive: true });

      const statuslinePath = join(telBinDir, 'kraal-telemetry-statusline');
      const collectPath = join(telBinDir, 'kraal-telemetry-collect');
      const gcPath = join(telBinDir, 'kraal-telemetry-gc');
      writeFileSync(statuslinePath, '#!/bin/sh\necho old-statusline\n', 'utf8');
      writeFileSync(collectPath, '#!/bin/sh\necho old-collect\n', 'utf8');
      chmodSync(statuslinePath, 0o755);
      chmodSync(collectPath, 0o755);
      // gcPath intentionally absent before sync so rollback should remove any newly written gc binary

      const env = {
        ...process.env,
        HOME: homeDir,
        KRAAL_TELEMETRY_BIN_DIR: telBinDir,
      };

      const hc: HcRunner = {
        machineLs: vi.fn(async () =>
          okExec(machinesJson([{ name: 'node-1', state: 'connected' }])),
        ),
        execOnNode: vi.fn(async (_node, args) => {
          const cmd = args[2] ?? '';
          if (cmd.includes('KRAALCTL_VERSION=')) {
            return okExec(buildProbeStdout({ TELEMETRY_COLLECTOR_VERSION: 'v0.0.1' }));
          }
          if (cmd.includes('epicsReadable')) {
            return okExec(JSON.stringify(buildSafeSnapshot()));
          }
          if (cmd.includes('telemetry-bin') && cmd.includes('claude-settings.absent')) {
            // Execute real snapshot command
            const snapRes = spawnSync('sh', ['-c', cmd], { encoding: 'utf8', env });
            return {
              stdout: snapRes.stdout,
              stderr: snapRes.stderr,
              exitCode: snapRes.status ?? 1,
              durationMs: 5,
            };
          }
          if (cmd.includes('scripts/telemetry/install.sh')) {
            // Simulate mutating all 3 telemetry binaries
            writeFileSync(statuslinePath, '#!/bin/sh\necho new-statusline\n', 'utf8');
            writeFileSync(collectPath, '#!/bin/sh\necho new-collect\n', 'utf8');
            writeFileSync(gcPath, '#!/bin/sh\necho new-gc\n', 'utf8');
            return okExec('ok');
          }
          if (cmd.includes('VERIFY_KRAALCTL_VER=')) {
            return { stdout: '', stderr: 'post-apply verify failed', exitCode: 1, durationMs: 5 };
          }
          if (cmd.includes('kraal-telemetry-gc') && cmd.includes('chmod 0755')) {
            // Execute real telemetry rollback command
            const rbRes = spawnSync('sh', ['-c', cmd], { encoding: 'utf8', env });
            return {
              stdout: rbRes.stdout,
              stderr: rbRes.stderr,
              exitCode: rbRes.status ?? 1,
              durationMs: 5,
            };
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
      expect(report.error?.code).toBe(NODE_SYNC_ERROR_CODES.SYNC_VERIFY_FAILED);
      expect(report.applyResults?.[0]?.rollback?.attempted).toBe(true);
      expect(report.applyResults?.[0]?.rollback?.succeeded).toBe(true);

      // Original binaries restored and newly added gc binary removed!
      expect(readFileSync(statuslinePath, 'utf8')).toContain('old-statusline');
      expect(readFileSync(collectPath, 'utf8')).toContain('old-collect');
      expect(() => readFileSync(gcPath, 'utf8')).toThrow();
    });
  });
});
