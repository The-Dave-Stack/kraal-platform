import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

interface PackageJson {
  name: string;
  version: string;
  license?: string;
  repository?: { type?: string; url?: string };
  bin?: Record<string, string>;
  exports?: unknown;
  main?: unknown;
  types?: unknown;
}

interface PackFileEntry {
  path: string;
  size: number;
  mode: number;
}

interface PackDryRunEntry {
  name: string;
  version: string;
  filename: string;
  files: PackFileEntry[];
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as PackageJson;
const publishWorkflowPath = resolve(repoRoot, '.github/workflows/publish.yml');
const smokeScriptPath = resolve(repoRoot, 'scripts/smoke-pack.sh');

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

describe('npm package hygiene (npm pack --dry-run --json)', () => {
  let packEntry: PackDryRunEntry;

  beforeAll(() => {
    const entryPath = resolve(repoRoot, pkg.bin?.['kraalctl'] ?? 'dist/bin/kraalctl.js');
    if (isDistMissingOrStale(entryPath)) {
      execFileSync('pnpm', ['build'], { cwd: repoRoot, stdio: 'pipe' });
    }

    const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(raw) as PackDryRunEntry[];
    expect(parsed).toHaveLength(1);
    packEntry = parsed[0]!;
  });

  it('declares kraalctl package metadata, MIT license, repository URL, and bin-only entrypoints', () => {
    expect(pkg.name).toBe('kraalctl');
    expect(packEntry.name).toBe('kraalctl');
    expect(pkg.license).toBe('MIT');
    expect(pkg.repository?.type).toBe('git');
    expect(pkg.repository?.url).toBe('git+https://github.com/The-Dave-Stack/kraal-platform.git');
    expect(pkg.bin?.['kraalctl']).toBe('./dist/bin/kraalctl.js');
    expect(pkg.bin?.['krl']).toBe('./dist/bin/kraalctl.js');
    expect(pkg.exports).toBeUndefined();
    expect(pkg.main).toBeUndefined();
    expect(pkg.types).toBeUndefined();
  });

  it('includes LICENSE, package.json, README.md, compiled bin, and telemetry scripts', () => {
    const fileMap = new Map(packEntry.files.map((file) => [file.path, file]));

    const requiredPaths = [
      'LICENSE',
      'package.json',
      'README.md',
      'dist/bin/kraalctl.js',
      'scripts/telemetry/install.sh',
      'scripts/telemetry/kraal-telemetry-collect',
      'scripts/telemetry/kraal-telemetry-statusline',
      'scripts/telemetry/kraal-telemetry-gc',
      'scripts/telemetry/uninstall.sh',
    ];

    for (const required of requiredPaths) {
      expect(fileMap.has(required), `missing required tarball file: ${required}`).toBe(true);
    }

    const executablePaths = [
      'dist/bin/kraalctl.js',
      'scripts/telemetry/install.sh',
      'scripts/telemetry/kraal-telemetry-collect',
      'scripts/telemetry/kraal-telemetry-statusline',
      'scripts/telemetry/kraal-telemetry-gc',
      'scripts/telemetry/uninstall.sh',
    ];
    for (const executable of executablePaths) {
      const entry = fileMap.get(executable)!;
      expect(entry.mode & 0o111, `expected executable mode bits on ${executable}`).toBeGreaterThan(
        0,
      );
    }
  });

  it('excludes .env files, tests, src, .worktrees, .github, barrel index.js, and secret files', () => {
    const paths = packEntry.files.map((file) => file.path);

    const forbiddenPathPatterns: Array<{ label: string; pattern: RegExp }> = [
      { label: '.env*', pattern: /(^|\/)\.env($|\.)/ },
      { label: 'tests/**', pattern: /^tests\// },
      { label: 'src/**', pattern: /^src\// },
      { label: '.worktrees/**', pattern: /(^|\/)\.worktrees\// },
      { label: '.github/**', pattern: /(^|\/)\.github\// },
      { label: 'dist barrel index.js', pattern: /^dist\/(.*\/)?index\.js$/ },
      {
        label: 'private key or credential file',
        pattern: /(^|\/)(id_rsa|id_ed25519|credentials)|\.(pem|key)$/i,
      },
    ];

    for (const { label, pattern } of forbiddenPathPatterns) {
      const offenders = paths.filter((filePath) => pattern.test(filePath));
      expect(offenders, `tarball leaked forbidden paths (${label})`).toEqual([]);
    }
  });

  it('leaks zero private user paths, personal wrapper names, or secrets inside packed file contents', () => {
    const disallowedHomePath = /\/(?:home|Users)\/(?!<user>|someone\b|user\b)[A-Za-z0-9._-]+/g;
    const disallowedPatterns: Array<{ label: string; pattern: RegExp }> = [
      { label: 'real user home path', pattern: disallowedHomePath },
      { label: 'personal wrapper name', pattern: /\bpcookout\b/i },
      { label: 'private key block', pattern: /-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/ },
      { label: 'GitHub personal access token', pattern: /\bghp_[A-Za-z0-9]{20,}\b/ },
      { label: 'npm access token', pattern: /\bnpm_[A-Za-z0-9]{20,}\b/ },
    ];

    const findings: string[] = [];
    for (const file of packEntry.files) {
      const fullPath = resolve(repoRoot, file.path);
      const content = readFileSync(fullPath, 'utf8');
      for (const { label, pattern } of disallowedPatterns) {
        if (pattern.test(content)) {
          findings.push(`${file.path}: matched ${label}`);
        }
        pattern.lastIndex = 0;
      }
    }

    expect(findings).toEqual([]);
  });
});

describe('.github/workflows/publish.yml (OIDC Trusted Publishing + provenance)', () => {
  const workflow = readFileSync(publishWorkflowPath, 'utf8');

  it('triggers on v* tags and manual workflow_dispatch with dry_run default true', () => {
    expect(workflow).toMatch(/push:\s*\n\s+tags:\s*\n\s+-\s+['"]?v\*['"]?/);
    expect(workflow).toMatch(/workflow_dispatch:/);
    expect(workflow).toMatch(/dry_run:/);
    expect(workflow).toMatch(/default:\s*true/);
  });

  it('declares least-privilege permissions (contents: read, id-token: write) and no broad writes', () => {
    expect(workflow).toMatch(/permissions:\s*\n\s+contents:\s*read\s*\n\s+id-token:\s*write/);
    expect(workflow).not.toMatch(/\bwrite-all\b/);
    expect(workflow).not.toMatch(/contents:\s*write/);
    expect(workflow).not.toMatch(/packages:\s*write/);
  });

  it('uses Node 26, enforces npm >= 11.5.1, runs pnpm check, and smoke-tests before publishing', () => {
    expect(workflow).toMatch(/node-version:\s*26\b/);
    expect(workflow).toContain('11.5.1');
    expect(workflow).toContain('pnpm install --frozen-lockfile');
    expect(workflow).toContain('pnpm check');
    expect(workflow).toMatch(/npm pack\b/);
    expect(workflow).toMatch(
      /scripts\/smoke-pack\.sh\s+"\$\{\{\s*steps\.pack\.outputs\.tarball\s*\}\}"/,
    );
  });

  it('publishes the exact verified tarball with --provenance --access public and zero token secrets', () => {
    expect(workflow).toMatch(
      /npm publish\s+"\$\{\{\s*steps\.pack\.outputs\.tarball\s*\}\}"\s+--provenance\s+--access public/,
    );
    expect(workflow).not.toMatch(/NPM_TOKEN/);
    expect(workflow).not.toMatch(/NODE_AUTH_TOKEN/);
    expect(workflow).not.toMatch(/secrets\./);
  });
});

describe('scripts/smoke-pack.sh', () => {
  it('exists, is executable, and exits 0 on --help', () => {
    expect(existsSync(smokeScriptPath)).toBe(true);
    expect(() => accessSync(smokeScriptPath, constants.X_OK)).not.toThrow();

    const output = execFileSync('bash', [smokeScriptPath, '--help'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(output).toContain('Usage: smoke-pack.sh');
    expect(output).toContain('--local');
    expect(output).toContain('tarball.tgz');
  });

  it('rejects unknown CLI flags with non-zero exit code', () => {
    expect(() =>
      execFileSync('bash', [smokeScriptPath, '--unknown-smoke-flag'], {
        cwd: repoRoot,
        stdio: 'pipe',
      }),
    ).toThrow();
  });
});
