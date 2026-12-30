import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { MCP_TOOL_NAMES } from '../src/mcp/server.js';

interface PackageJson {
  name: string;
  version: string;
  license?: string;
  repository?: { type?: string; url?: string };
  bin?: Record<string, string>;
  files?: string[];
  exports?: unknown;
  main?: unknown;
  types?: unknown;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as PackageJson;
const licenseText = readFileSync(resolve(repoRoot, 'LICENSE'), 'utf8');
const publishWorkflow = readFileSync(resolve(repoRoot, '.github/workflows/publish.yml'), 'utf8');
const readme = readFileSync(resolve(repoRoot, 'README.md'), 'utf8');
const cookoutRunbookPath = resolve(repoRoot, 'docs/cookout-upgrade-runbook.md');
const cookoutRunbook = readFileSync(cookoutRunbookPath, 'utf8');
const binPath = resolve(repoRoot, pkg.bin?.['kraalctl'] ?? './dist/bin/kraalctl.js');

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

describe('Wave 3 cross-lane seams (m2-e4: l010a + l040 + l050 + compiled CLI/MCP)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeAll(() => {
    if (isDistMissingOrStale(binPath)) {
      execFileSync('pnpm', ['build'], { cwd: repoRoot, stdio: 'inherit' });
    }
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  describe('1. Package + Publish + Docs contract seam (l010a + l040 + l050)', () => {
    it('keeps package.json, LICENSE, publish.yml, and README.md aligned with zero drift', () => {
      // Non-empty operand guards
      expect(pkg.name).toBe('kraalctl');
      expect(pkg.version.trim().length).toBeGreaterThan(0);
      expect(licenseText.trim().length).toBeGreaterThan(0);
      expect(publishWorkflow.trim().length).toBeGreaterThan(0);
      expect(readme.trim().length).toBeGreaterThan(0);

      // l010a package.json + MIT LICENSE contract
      expect(pkg.license).toBe('MIT');
      expect(licenseText).toMatch(/^MIT License\b/);
      expect(pkg.repository?.type).toBe('git');
      expect(pkg.repository?.url).toBe('git+https://github.com/The-Dave-Stack/kraal-platform.git');
      expect(pkg.bin).toEqual({
        kraalctl: './dist/bin/kraalctl.js',
        krl: './dist/bin/kraalctl.js',
      });
      expect(pkg.exports).toBeUndefined();
      expect(pkg.main).toBeUndefined();
      expect(pkg.types).toBeUndefined();
      expect(pkg.files).toContain('dist');
      expect(pkg.files).toContain('scripts/telemetry');

      // Extract owner/repo slug directly from package.json repository.url to verify cross-file agreement
      const repoSlugMatch = pkg.repository?.url?.match(/github\.com\/([^/]+\/[^/.]+?)(?:\.git)?$/);
      expect(repoSlugMatch?.[1]).toBe('The-Dave-Stack/kraal-platform');
      const repoSlug = repoSlugMatch![1]!;

      // l040 OIDC Trusted Publishing workflow contract
      expect(publishWorkflow).toMatch(
        /permissions:\s*\n\s+contents:\s*read\s*\n\s+id-token:\s*write/,
      );
      expect(publishWorkflow).toMatch(
        /npm publish\s+"\$\{\{\s*steps\.pack\.outputs\.tarball\s*\}\}"\s+--provenance\s+--access public/,
      );
      expect(publishWorkflow).not.toMatch(/NPM_TOKEN/);
      expect(publishWorkflow).not.toMatch(/NODE_AUTH_TOKEN/);
      expect(publishWorkflow).not.toMatch(/secrets\./);
      expect(publishWorkflow).toContain('scripts/smoke-pack.sh');

      // l050 README.md agrees with package.json (l010a) and publish.yml (l040)
      expect(readme).toContain(`npm install -g ${pkg.name}`);
      expect(readme).toContain('krl');
      expect(readme).toContain('MIT');
      expect(readme).toContain('host prepare');
      expect(readme).toContain('node init');
      expect(readme).toContain('node sync');
      expect(readme).toContain(`npm trust github ${pkg.name}`);
      expect(readme).toContain('--file publish.yml');
      expect(readme).toContain(`--repository ${repoSlug}`);
      expect(readme).toContain('.github/workflows/publish.yml');
      expect(readme).toContain('--provenance --access public');
      expect(readme).toContain('docs/cookout-upgrade-runbook.md');
    });

    it('keeps docs/cookout-upgrade-runbook.md aligned with operational safety and public hygiene rules', () => {
      expect(existsSync(cookoutRunbookPath)).toBe(true);
      expect(cookoutRunbook.trim().length).toBeGreaterThan(0);

      // Required Cookout upgrade runbook invariants (E4-20 / #62)
      expect(cookoutRunbook).toContain('pg_dump -Fc');
      expect(cookoutRunbook).toContain('pg_restore --list');
      expect(cookoutRunbook).toContain('pg_restore');
      expect(cookoutRunbook).toMatch(/NOT\s+`?psql`?/i);
      expect(cookoutRunbook).toContain('COOKOUT_ASSET_STORE');
      expect(cookoutRunbook).toContain('cookout asset-store check');
      expect(cookoutRunbook).toContain('cookout-runner.service');
      expect(cookoutRunbook).toContain('kraalctl node sync');
      expect(cookoutRunbook).toContain('0.29+');
      expect(cookoutRunbook).toContain('-- <cmd>');

      // Public hygiene check across README.md and Cookout runbook (positive control ensures regex catches real paths)
      const disallowedHomePath =
        /\/(?:home|Users)\/(?!<user>|someone\b|user\b|kraal\b)[A-Za-z0-9._-]+/;
      expect(disallowedHomePath.test('/home/realuser/secret')).toBe(true);
      expect(disallowedHomePath.test('/home/<user>/ok')).toBe(false);

      for (const [label, content] of [
        ['README.md', readme],
        ['docs/cookout-upgrade-runbook.md', cookoutRunbook],
      ] as const) {
        expect(disallowedHomePath.test(content), `${label} leaked a real user home path`).toBe(
          false,
        );
        expect(
          /-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/.test(content),
          `${label} leaked a private key block`,
        ).toBe(false);
        expect(
          /\b(?:ghp|npm)_[A-Za-z0-9]{20,}\b/.test(content),
          `${label} leaked an access token`,
        ).toBe(false);
      }
    });
  });

  describe('2. Compiled CLI + MCP read-only boundary seam (E4-19)', () => {
    it('executes compiled dist/bin/kraalctl.js --version, --help, host prepare, node init, and node sync --help cleanly', () => {
      // --version matches package.json version
      const versionRes = runCompiledCli(['--version']);
      expect(versionRes.status).toBe(0);
      expect(versionRes.stderr).toBe('');
      expect(versionRes.stdout.trim()).toBe(pkg.version);

      // --help advertises top-level command groups
      const helpRes = runCompiledCli(['--help']);
      expect(helpRes.status).toBe(0);
      expect(helpRes.stderr).toBe('');
      expect(helpRes.stdout).toContain('host');
      expect(helpRes.stdout).toContain('node');
      expect(helpRes.stdout).toContain('agent');
      expect(helpRes.stdout).toContain('mcp');

      // host prepare --dry-run --json emits valid versioned JSON without mutating
      // (exits 0 on Incus-equipped hosts, or 1 with MISSING_DEPENDENCY on hosts without Incus)
      const hostRes = runCompiledCli(['host', 'prepare', '--dry-run', '--json']);
      expect([0, 1]).toContain(hostRes.status);
      expect(hostRes.stderr).toBe('');
      const hostJson = JSON.parse(hostRes.stdout) as {
        ok: boolean;
        schemaVersion: string;
        command: string;
        mode: string;
        target: string;
        steps: unknown[];
        rollbackCommands: unknown[];
        error?: { code: string; message: string };
      };
      expect(hostJson.schemaVersion).toBe('1');
      expect(hostJson.command).toBe('host prepare');
      expect(hostJson.mode).toBe('dry-run');
      expect(hostJson.target).toBe('local-host');
      expect(Array.isArray(hostJson.steps)).toBe(true);
      expect(Array.isArray(hostJson.rollbackCommands)).toBe(true);
      if (hostRes.status === 0) {
        expect(hostJson.ok).toBe(true);
      } else {
        expect(hostJson.ok).toBe(false);
        expect(hostJson.error?.code.length).toBeGreaterThan(0);
      }

      // node init test-node --dry-run --json emits valid dry-run plan with rollback commands
      const initRes = runCompiledCli(['node', 'init', 'test-node', '--dry-run', '--json']);
      expect(initRes.status).toBe(0);
      expect(initRes.stderr).toBe('');
      const initJson = JSON.parse(initRes.stdout) as {
        ok: boolean;
        schemaVersion: string;
        command: string;
        mode: string;
        target: string;
        nodeType: string;
        steps: Array<{ id: string; status: string }>;
        rollbackCommands: string[];
        operatorInstructions?: string[];
      };
      expect(initJson.ok).toBe(true);
      expect(initJson.schemaVersion).toBe('1');
      expect(initJson.command).toBe('node init');
      expect(initJson.mode).toBe('dry-run');
      expect(initJson.target).toBe('test-node');
      expect(initJson.nodeType).toBe('incus');
      expect(initJson.steps.length).toBeGreaterThan(0);
      expect(initJson.rollbackCommands.length).toBeGreaterThan(0);
      expect(initJson.operatorInstructions?.length).toBeGreaterThan(0);

      // node sync --help exits 0 and advertises safe flags (never --force)
      const syncHelpRes = runCompiledCli(['node', 'sync', '--help']);
      expect(syncHelpRes.status).toBe(0);
      expect(syncHelpRes.stderr).toBe('');
      expect(syncHelpRes.stdout).toContain('--all');
      expect(syncHelpRes.stdout).toContain('--dry-run');
      expect(syncHelpRes.stdout).toContain('--apply');
      expect(syncHelpRes.stdout).toContain('--allow-idle-agents');
      expect(syncHelpRes.stdout).toContain('--json');
      expect(syncHelpRes.stdout).not.toContain('--force');
    });

    it('keeps compiled dist/bin/kraalctl.js mcp strictly read-only over stdio', async () => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [binPath, 'mcp'],
        cwd: repoRoot,
        stderr: 'pipe',
      });
      const client = new Client({ name: 'kraal-qa-w3-client', version: '1.0.0' });

      await client.connect(transport);
      cleanups.push(async () => {
        await client.close();
      });

      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();

      expect(names).toEqual([
        MCP_TOOL_NAMES.AGENT_STATUS,
        MCP_TOOL_NAMES.NODE_CHECK,
        MCP_TOOL_NAMES.NODE_STATUS,
      ]);
      expect(names.some((name) => /prepare|init|sync/i.test(name))).toBe(false);

      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).toBe(false);
        expect(tool.annotations?.idempotentHint).toBe(true);
      }

      // Positive control: mutating lifecycle tools are rejected at the live stdio MCP boundary
      await expect(
        client.callTool({ name: 'kraal_host_prepare', arguments: {} }),
      ).rejects.toThrow();
      await expect(client.callTool({ name: 'kraal_node_sync', arguments: {} })).rejects.toThrow();
    });
  });
});
