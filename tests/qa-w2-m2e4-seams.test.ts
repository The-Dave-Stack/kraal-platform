import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { runCli } from '../src/cli/run.js';
import type { CliIo } from '../src/cli/types.js';
import type { HcExecResult, HcRunner } from '../src/hc/runner.js';
import { createKraalMcpServer, MCP_TOOL_NAMES } from '../src/mcp/server.js';
import type { LocalCommandResult, LocalCommandRunner } from '../src/node/host-prepare.js';
import { exitCodeForNodeInit, runNodeInit } from '../src/node/node-init.js';
import {
  DEFAULT_PINNED_SYNC_TARGETS,
  NODE_SYNC_ERROR_CODES,
  runNodeSync,
} from '../src/node/node-sync.js';
import { loadNodeRegistry } from '../src/node/registry.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const binPath = resolve(repoRoot, 'dist/bin/kraalctl.js');

function newestMtimeMs(targetPath: string): number {
  const stat = statSync(targetPath);
  if (!stat.isDirectory()) {
    return stat.mtimeMs;
  }

  let newest = stat.mtimeMs;
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    const childMtime = newestMtimeMs(join(targetPath, entry.name));
    if (childMtime > newest) {
      newest = childMtime;
    }
  }
  return newest;
}

function isDistMissingOrStale(entryPath: string): boolean {
  if (!existsSync(entryPath)) {
    return true;
  }
  const distMtime = statSync(entryPath).mtimeMs;
  const latestSrcMtime = Math.max(
    newestMtimeMs(resolve(repoRoot, 'src')),
    statSync(resolve(repoRoot, 'package.json')).mtimeMs,
  );
  return distMtime < latestSrcMtime;
}

function runCompiledCli(args: readonly string[], envOverrides?: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [binPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      ...process.env,
      ...envOverrides,
    },
  });
}

function createCapturedIo(): { io: CliIo; stdout: () => string; stderr: () => string } {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: (text: string) => {
        out += text;
      },
      stderr: (text: string) => {
        err += text;
      },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

function okHcExec(stdout: string, durationMs = 5): HcExecResult {
  return { stdout, stderr: '', exitCode: 0, durationMs };
}

function createMockNativeInitRunner(): {
  runner: LocalCommandRunner;
  calls: Array<{ command: string; args: readonly string[] }>;
} {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const runner: LocalCommandRunner = async (command, args): Promise<LocalCommandResult> => {
    calls.push({ command, args });
    if (command === 'hc' && args[0] === 'machine' && args[1] === 'ls') {
      return { stdout: '[]\n', stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };
  return { runner, calls };
}

describe('Wave 2 cross-lane seams (m2-e4: l010b + l020 + l030)', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  const originalNodesFile = process.env['KRAAL_NODES_FILE'];

  beforeAll(() => {
    if (isDistMissingOrStale(binPath)) {
      execFileSync('pnpm', ['build'], { cwd: repoRoot, stdio: 'inherit' });
    }
  });

  afterEach(async () => {
    if (originalNodesFile === undefined) {
      delete process.env['KRAAL_NODES_FILE'];
    } else {
      process.env['KRAAL_NODES_FILE'] = originalNodesFile;
    }
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('1. Compiled CLI dispatch seam (l010b stubs + l020 + l030)', () => {
    it('prints help and exits 0 for host prepare, node init, and node sync', () => {
      const hostPrepareHelp = runCompiledCli(['host', 'prepare', '--help']);
      expect(hostPrepareHelp.status).toBe(0);
      expect(hostPrepareHelp.stderr).toBe('');
      expect(hostPrepareHelp.stdout).toContain('--dry-run');
      expect(hostPrepareHelp.stdout).toContain('--apply');
      expect(hostPrepareHelp.stdout).toContain('--json');

      const nodeInitHelp = runCompiledCli(['node', 'init', '--help']);
      expect(nodeInitHelp.status).toBe(0);
      expect(nodeInitHelp.stderr).toBe('');
      expect(nodeInitHelp.stdout).toContain('--type');
      expect(nodeInitHelp.stdout).toContain('--dry-run');
      expect(nodeInitHelp.stdout).toContain('--apply');
      expect(nodeInitHelp.stdout).toContain('--json');

      const nodeSyncHelp = runCompiledCli(['node', 'sync', '--help']);
      expect(nodeSyncHelp.status).toBe(0);
      expect(nodeSyncHelp.stderr).toBe('');
      expect(nodeSyncHelp.stdout).toContain('--all');
      expect(nodeSyncHelp.stdout).toContain('--dry-run');
      expect(nodeSyncHelp.stdout).toContain('--apply');
      expect(nodeSyncHelp.stdout).toContain('--allow-idle-agents');
      expect(nodeSyncHelp.stdout).toContain('--json');
      expect(nodeSyncHelp.stdout).not.toContain('--force');
    });

    it.each([
      {
        label: 'host prepare --dry-run --apply (mutually exclusive)',
        args: ['host', 'prepare', '--dry-run', '--apply'],
      },
      {
        label: 'node init bad@name (invalid node name)',
        args: ['node', 'init', 'bad@name'],
      },
      {
        label: 'node sync with neither <node> nor --all',
        args: ['node', 'sync'],
      },
      {
        label: 'node sync foo --all (both target and --all)',
        args: ['node', 'sync', 'foo', '--all'],
      },
      {
        label: 'node sync foo --force (unknown flag rejected)',
        args: ['node', 'sync', 'foo', '--force'],
      },
    ])('rejects $label with exit code 2', ({ args }) => {
      const res = runCompiledCli(args);
      expect(res.status).toBe(2);
      expect((res.stderr + res.stdout).trim().length).toBeGreaterThan(0);
    });

    it('emits structured JSON error with exit code 2 for node sync --json without target', () => {
      const res = runCompiledCli(['node', 'sync', '--json']);
      expect(res.status).toBe(2);
      const parsed = JSON.parse(res.stdout) as {
        ok: boolean;
        command: string;
        updatePolicy: string;
        error?: { code: string; message: string };
      };
      expect(parsed.ok).toBe(false);
      expect(parsed.command).toBe('node sync');
      expect(parsed.updatePolicy).toBe('notify');
      expect(parsed.error?.code).toBe(NODE_SYNC_ERROR_CODES.INVALID_ARGUMENTS);
    });
  });

  describe('2. node init --apply -> nodes.json -> node sync --all --json seam (l020 -> l010b -> l030)', () => {
    it('discovers nodes written by l020 node init --type native --apply, reports updatePolicy notify, and isolates offline peers', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'kraal-qa-w2-seam-'));
      tempDirs.push(tempDir);
      const nodesFile = join(tempDir, 'nodes.json');

      // Step 1 (l020): register an online node and an offline peer via node init --type native --apply
      const { runner } = createMockNativeInitRunner();

      const onlineInit = await runNodeInit({
        node: 'kraal-seam-online',
        type: 'native',
        apply: true,
        nodesFile,
        runner,
      });
      expect(onlineInit.ok).toBe(true);
      expect(exitCodeForNodeInit(onlineInit)).toBe(0);
      expect(onlineInit.mode).toBe('apply');
      expect(onlineInit.nodeType).toBe('native');

      const offlineInit = await runNodeInit({
        node: 'kraal-seam-offline',
        type: 'native',
        apply: true,
        nodesFile,
        runner,
      });
      expect(offlineInit.ok).toBe(true);
      expect(exitCodeForNodeInit(offlineInit)).toBe(0);

      // Verify on-disk nodes.json written by l020 parses cleanly via l010b registry loader
      const rawJson = await readFile(nodesFile, 'utf8');
      expect(rawJson.trim().length).toBeGreaterThan(0);
      const loaded = await loadNodeRegistry({ nodesFile });
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) {
        throw new Error(`Expected valid nodes.json, got ${loaded.error.code}`);
      }
      expect(loaded.registry.nodes.map((n) => n.name)).toEqual([
        'kraal-seam-online',
        'kraal-seam-offline',
      ]);

      // Step 2 (l030): read that exact nodes.json via node sync --all --json (no preloaded registry)
      const execOnNode = vi.fn<HcRunner['execOnNode']>(async (node) => {
        if (node === 'kraal-seam-online') {
          return okHcExec(
            [
              'HOME_DIR=/home/kraal',
              `KRAALCTL_VERSION=${DEFAULT_PINNED_SYNC_TARGETS.kraalctl}`,
              `PARALLEL_WORK_VERSION=${DEFAULT_PINNED_SYNC_TARGETS.parallelWork}`,
              `TELEMETRY_COLLECTOR_VERSION=${DEFAULT_PINNED_SYNC_TARGETS.telemetryCollector}`,
              // Positive control: intentionally older cookout version so drift comparison is falsifiable
              'COOKOUT_VERSION=v0.28.0',
              'COOKOUT_SERVICE_STATE=active',
              'AGY_VERSION=1.2.3',
              'CLAUDE_VERSION=2.1.0',
              `PORTABLE_PROFILE_JSON=${JSON.stringify({
                claude: { disableClaudeAiConnectors: true },
                agy: null,
              })}`,
            ].join('\n') + '\n',
          );
        }
        throw new Error(`Unexpected execOnNode call for offline node: ${node}`);
      });

      const hc: HcRunner = {
        machineLs: vi.fn<HcRunner['machineLs']>(async () =>
          okHcExec(
            JSON.stringify({
              machines: [
                { name: 'kraal-seam-online', state: 'online' },
                { name: 'kraal-seam-offline', state: 'offline' },
              ],
            }),
          ),
        ),
        execOnNode,
      };

      const syncReport = await runNodeSync(hc, {
        all: true,
        apply: false,
        allowIdleAgents: false,
        json: true,
        nodesFile,
      });

      expect(syncReport.command).toBe('node sync');
      expect(syncReport.mode).toBe('dry-run');
      expect(syncReport.updatePolicy).toBe('notify');
      expect(syncReport.nodes).toHaveLength(2);

      const onlineEntry = syncReport.nodes.find((n) => n.node === 'kraal-seam-online');
      const offlineEntry = syncReport.nodes.find((n) => n.node === 'kraal-seam-offline');

      expect(onlineEntry).toBeDefined();
      expect(onlineEntry?.updatePolicy).toBe('notify');
      expect(onlineEntry?.status).toBe('outdated');
      expect(onlineEntry?.components.length).toBeGreaterThan(0);
      expect(onlineEntry?.components.find((c) => c.component === 'kraalctl')?.status).toBe(
        'upToDate',
      );
      expect(onlineEntry?.components.find((c) => c.component === 'cookout')?.status).toBe(
        'outdated',
      );

      expect(offlineEntry).toBeDefined();
      expect(offlineEntry?.updatePolicy).toBe('notify');
      expect(offlineEntry?.status).toBe('unknown');
      expect(offlineEntry?.error?.code).toBe(NODE_SYNC_ERROR_CODES.NODE_OFFLINE);

      // Offline peer must never be probed via hc exec
      expect(execOnNode).toHaveBeenCalledTimes(1);
      expect(execOnNode.mock.calls[0]?.[0]).toBe('kraal-seam-online');

      // Step 3: Exercise the same temp nodes.json end-to-end through runCli + KRAAL_NODES_FILE
      process.env['KRAAL_NODES_FILE'] = nodesFile;
      const capture = createCapturedIo();
      const cliCode = await runCli(['node', 'sync', '--all', '--json'], {
        hc,
        io: capture.io,
      });
      expect(cliCode).toBe(0); // dry-run fleet inspection succeeds while isolating the offline peer
      const cliJson = JSON.parse(capture.stdout()) as {
        ok: boolean;
        command: string;
        mode: string;
        updatePolicy: string;
        nodes: Array<{
          node: string;
          status: string;
          updatePolicy: string;
          error?: { code: string };
        }>;
      };
      expect(cliJson.ok).toBe(true);
      expect(cliJson.command).toBe('node sync');
      expect(cliJson.mode).toBe('dry-run');
      expect(cliJson.updatePolicy).toBe('notify');
      expect(cliJson.nodes.map((n) => n.node)).toEqual(['kraal-seam-online', 'kraal-seam-offline']);
      expect(cliJson.nodes.find((n) => n.node === 'kraal-seam-offline')?.error?.code).toBe(
        NODE_SYNC_ERROR_CODES.NODE_OFFLINE,
      );
    });
  });

  describe('3. Read-only MCP boundary seam (E4-19)', () => {
    it('registers ONLY the 3 read-only tools and zero mutating lifecycle tools', async () => {
      const hc: HcRunner = {
        machineLs: vi.fn<HcRunner['machineLs']>(async () =>
          okHcExec(JSON.stringify({ machines: [] })),
        ),
        execOnNode: vi.fn<HcRunner['execOnNode']>(async () => okHcExec('')),
      };

      const server = createKraalMcpServer({ hc, version: '0.1.0-qa-w2' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'kraal-qa-w2-client', version: '1.0.0' });

      await server.connect(serverTransport);
      await client.connect(clientTransport);
      cleanups.push(async () => {
        await client.close();
        await server.close();
      });

      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();

      expect(names).toEqual([
        MCP_TOOL_NAMES.AGENT_STATUS,
        MCP_TOOL_NAMES.NODE_CHECK,
        MCP_TOOL_NAMES.NODE_STATUS,
      ]);

      // Explicitly assert zero mutating lifecycle tools leaked into MCP surface
      for (const forbidden of [
        'host_prepare',
        'kraal_host_prepare',
        'node_init',
        'kraal_node_init',
        'node_sync',
        'kraal_node_sync',
      ]) {
        expect(names).not.toContain(forbidden);
      }
      expect(names.some((name) => /prepare|init|sync/i.test(name))).toBe(false);

      // Every registered tool must advertise strict read-only annotations
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).toBe(false);
        expect(tool.annotations?.idempotentHint).toBe(true);
      }

      // Positive control: invoking a non-existent mutating lifecycle tool is rejected
      await expect(client.callTool({ name: 'kraal_node_sync', arguments: {} })).rejects.toThrow();
    });
  });
});
