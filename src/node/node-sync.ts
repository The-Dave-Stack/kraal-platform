import { performance } from 'node:perf_hooks';

import { detectHcError, parseMachineList } from '../hc/protocol.js';
import type { HcMachine } from '../hc/protocol.js';
import { isValidNodeName } from '../hc/runner.js';
import type { HcExecResult, HcRunner } from '../hc/runner.js';
import {
  describeExecFailure,
  hasExecFailed,
  normalizeHomePath,
  parseKeyValues,
  redactSecrets,
} from './checks/utils.js';
import {
  NEEDS_LOGIN_HC_STATES,
  OFFLINE_HC_ERROR_KINDS,
  OFFLINE_HC_STATES,
  isAbortLikeError,
  isMissingHcBinary,
  preflightFleet,
  resolveTimeoutMs,
} from './fleet.js';
import { LIFECYCLE_SCHEMA_VERSION } from './lifecycle-types.js';
import type {
  ApplyRollbackSummary,
  ComponentDrift,
  LifecycleErrorDetail,
  LifecycleMode,
  NodeDriftStatus,
  NodeSyncEntry,
  NodeSyncOptions,
  PlanStep,
  PortableHarnessProfile,
  UpdatePolicy,
} from './lifecycle-types.js';
import {
  computeObservedManagedProfileVersion,
  computePortableProfileVersion,
  isPortableProfileSatisfied,
  mergePortableHarnessProfiles,
  sanitizePortableHarnessProfile,
} from './profile.js';
import {
  NODE_REGISTRY_ERROR_CODES,
  isSafeCookoutBinary,
  isSafeNpmPackageName,
  isSafeRemotePath,
  isSafeSystemdUnit,
  loadNodeRegistry,
  validateNodeRegistry,
} from './registry.js';
import type { CookoutMode, NodeRegistry, NodeRegistryEntry } from './registry.js';
import { sanitizeToken, sanitizeVersion } from './sanitize.js';

export const DEFAULT_COOKOUT_MODE: CookoutMode = 'npm';
export const DEFAULT_COOKOUT_BINARY = 'cookout';
export const DEFAULT_COOKOUT_SERVICE = 'cookout-runner.service';
export const DEFAULT_COOKOUT_PACKAGE = '@ai-hero/cookout';
export const DEFAULT_UPDATE_POLICY: UpdatePolicy = 'notify';
export const DEFAULT_SYNC_PROBE_TIMEOUT_MS = 30_000;
export const DEFAULT_SYNC_STEP_TIMEOUT_MS = 120_000;
export const DEFAULT_SYNC_TOTAL_TIMEOUT_MS = 600_000;
export const DEFAULT_SYNC_ROLLBACK_TIMEOUT_MS = 120_000;

export const NODE_SYNC_ERROR_CODES = {
  INVALID_ARGUMENTS: 'INVALID_ARGUMENTS',
  INVALID_NODE_CONFIG: 'INVALID_NODE_CONFIG',
  LOCAL_WORKTREE_REJECTED: 'LOCAL_WORKTREE_REJECTED',
  UNPINNED_SYNC_TARGET: 'UNPINNED_SYNC_TARGET',
  NODE_OFFLINE: 'NODE_OFFLINE',
  NODE_UNREACHABLE: 'NODE_UNREACHABLE',
  PROBE_TIMEOUT: 'PROBE_TIMEOUT',
  PROBE_FAILED: 'PROBE_FAILED',
  SAFETY_UNREADABLE_STATE: 'SAFETY_UNREADABLE_STATE',
  SAFETY_UNREADABLE_EPIC_STORE: 'SAFETY_UNREADABLE_EPIC_STORE',
  SAFETY_UNREADABLE_TELEMETRY: 'SAFETY_UNREADABLE_TELEMETRY',
  SAFETY_UNREADABLE_REPO: 'SAFETY_UNREADABLE_REPO',
  SAFETY_ACTIVE_OR_PAUSED_EPIC: 'SAFETY_ACTIVE_OR_PAUSED_EPIC',
  SAFETY_DIRTY_OR_DIVERGED_REPO: 'SAFETY_DIRTY_OR_DIVERGED_REPO',
  SAFETY_WORKING_AGENTS: 'SAFETY_WORKING_AGENTS',
  SAFETY_IDLE_AGENTS_REQUIRE_OPT_IN: 'SAFETY_IDLE_AGENTS_REQUIRE_OPT_IN',
  SYNC_SNAPSHOT_FAILED: 'SYNC_SNAPSHOT_FAILED',
  SYNC_APPLY_FAILED: 'SYNC_APPLY_FAILED',
  SYNC_VERIFY_FAILED: 'SYNC_VERIFY_FAILED',
  SYNC_ROLLBACK_FAILED: 'SYNC_ROLLBACK_FAILED',
} as const;

export type NodeSyncErrorCode = (typeof NODE_SYNC_ERROR_CODES)[keyof typeof NODE_SYNC_ERROR_CODES];

export interface PinnedSyncTargets {
  kraalctl: string;
  parallelWork: string;
  telemetryCollector: string;
  cookout: string;
  portableProfile?: PortableHarnessProfile;
}

export const DEFAULT_PINNED_SYNC_TARGETS: PinnedSyncTargets = {
  kraalctl: 'v0.1.0',
  parallelWork: 'v0.23.0',
  telemetryCollector: 'v0.1.0',
  cookout: 'v0.29.0',
  portableProfile: {
    claude: {
      disableClaudeAiConnectors: true,
    },
  },
};

export interface NodeSyncNodeConfig {
  cookoutMode?: CookoutMode;
  cookoutBinary?: string;
  cookoutBin?: string;
  cookoutService?: string;
  cookoutPackage?: string;
  epicStore?: string;
  pluginDir?: string;
  parallelWorkDir?: string;
  storeDir?: string;
  syncedRepoDirs?: string[];
  claudeSettingsPath?: string;
  agySettingsPath?: string;
}

export interface NodeSyncRollbackDetail extends ApplyRollbackSummary {
  remediation?: string[];
}

export interface NodeSyncSafetyEpic {
  name: string;
  status: string;
}

export interface NodeSyncSafetyAgent {
  name: string;
  state: string | null;
}

export interface NodeSyncSafetyRepo {
  path: string;
  dirty: boolean;
  ahead: number;
  behind: number;
  diverged: boolean;
  unreadable?: boolean;
}

export interface NodeSyncSafetySnapshot {
  epicsReadable: boolean;
  epicStoreMissing?: boolean;
  epics: NodeSyncSafetyEpic[];
  agentsReadable: boolean;
  agents: NodeSyncSafetyAgent[];
  reposReadable: boolean;
  repos: NodeSyncSafetyRepo[];
}

export interface NodeSyncSafetyEvaluation {
  safe: boolean;
  code?: NodeSyncErrorCode;
  message?: string;
  idleAgents?: string[];
  workingAgents?: string[];
  activeOrPausedEpics?: string[];
  dirtyRepos?: string[];
  acknowledgedIdleAgents?: string[];
}

export interface NodeSyncNodeApplyResult {
  node: string;
  ok: boolean;
  steps: PlanStep[];
  safety: NodeSyncSafetyEvaluation;
  profileMerge?: {
    appliedKeys: string[];
    strippedKeys: string[];
    changed: boolean;
  };
  rollback?: NodeSyncRollbackDetail;
  error?: LifecycleErrorDetail;
}

export interface NodeSyncReport {
  ok: boolean;
  schemaVersion: typeof LIFECYCLE_SCHEMA_VERSION;
  command: 'node sync';
  mode: LifecycleMode;
  updatePolicy: UpdatePolicy;
  checkedAt: string;
  durationMs: number;
  nodes: NodeSyncEntry[];
  applyResults?: NodeSyncNodeApplyResult[];
  warnings?: string[];
  error?: LifecycleErrorDetail;
  exitCode: number;
}

export interface RunNodeSyncOptions extends NodeSyncOptions {
  registry?: NodeRegistry;
  targets?: PinnedSyncTargets;
  nodeConfigs?: Record<string, NodeSyncNodeConfig>;
  perNodeTimeoutMs?: number;
  stepTimeoutMs?: number;
  totalTimeoutMs?: number;
  rollbackTimeoutMs?: number;
  signal?: AbortSignal;
  now?: () => Date;
}

const PINNED_SEMVER_RE = /^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,32})?$/;
const PINNED_SHA_RE = /^[0-9a-f]{40}$/;
const LOCAL_PATH_RE = /^(?:\/|\.{1,2}(?:\/|$)|~\/|file:\/\/|[A-Za-z]:\\)/;
const MUTABLE_REF_NAMES = new Set([
  'head',
  'main',
  'master',
  'develop',
  'stage',
  'latest',
  'local',
  'dirty',
  'working-tree',
  'worktree',
]);
const KNOWN_AGENT_STATES = new Set(['working', 'idle', 'done', 'blocked']);
const SAFE_CLOSED_EPIC_STATUSES = new Set(['CLOSED', 'ABANDONED', 'DONE', 'ARCHIVED', 'MERGED']);
const SEMVER_PARTS_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9.-]+))?(?:\+[A-Za-z0-9.-]+)?$/;
const EPIC_STORE_NONE_SENTINEL = '__KRAAL_EPIC_STORE_NONE__';
const DEFAULT_STORE_DIR_EXPR = '${KRAAL_STORE_DIR:-$HOME/.local/share/parallel-work-store}';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function shellBinExpr(value: string): string {
  if (value.startsWith('~/')) {
    return `"$HOME/"${shellQuote(value.slice(2))}`;
  }
  return shellQuote(value);
}

function shellPathExpr(value: string): string {
  if (value === DEFAULT_STORE_DIR_EXPR) {
    return `"${DEFAULT_STORE_DIR_EXPR}"`;
  }
  if (value === '~' || value === '$HOME') {
    return '"$HOME"';
  }
  if (value.startsWith('~/')) {
    return `"$HOME/"${shellQuote(value.slice(2))}`;
  }
  if (value.startsWith('$HOME/')) {
    return `"$HOME/"${shellQuote(value.slice('$HOME/'.length))}`;
  }
  return shellQuote(value);
}

function normalizeVersionForCompare(value: string): string {
  const trimmed = value.trim();
  if (PINNED_SHA_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return trimmed.replace(/^v/i, '');
}

function normalizeNpmVersion(value: string): string {
  return value.trim().replace(/^v/i, '');
}

export function compareSemver(a: string, b: string): number | null {
  const ma = SEMVER_PARTS_RE.exec(a.trim());
  const mb = SEMVER_PARTS_RE.exec(b.trim());
  if (!ma || !mb) {
    return null;
  }

  for (let i = 1; i <= 3; i += 1) {
    const na = Number.parseInt(ma[i]!, 10);
    const nb = Number.parseInt(mb[i]!, 10);
    if (na !== nb) {
      return na < nb ? -1 : 1;
    }
  }

  const preA = ma[4];
  const preB = mb[4];
  if (preA === undefined && preB === undefined) {
    return 0;
  }
  if (preA === undefined) {
    return 1;
  }
  if (preB === undefined) {
    return -1;
  }

  const partsA = preA.split('.');
  const partsB = preB.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const pa = partsA[i];
    const pb = partsB[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    const aNum = /^\d+$/.test(pa);
    const bNum = /^\d+$/.test(pb);
    if (aNum && bNum) {
      const na = Number.parseInt(pa, 10);
      const nb = Number.parseInt(pb, 10);
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (pa !== pb) {
      return pa < pb ? -1 : 1;
    }
  }

  return 0;
}

function versionSatisfiesTarget(current: string, target: string, allowAhead: boolean): boolean {
  if (normalizeVersionForCompare(current) === normalizeVersionForCompare(target)) {
    return true;
  }
  if (allowAhead) {
    const cmp = compareSemver(current, target);
    if (cmp !== null && cmp >= 0) {
      return true;
    }
  }
  return false;
}

function sanitizePinnedOrReportedVersion(raw: string | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (PINNED_SHA_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  const direct = sanitizeVersion(trimmed);
  if (direct !== undefined) {
    return direct;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,32})?)\b/.exec(trimmed);
  if (match?.[0]) {
    return sanitizeVersion(match[0]) ?? null;
  }
  if (/^profile-[0-9a-f]{12}$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export type ValidatePinnedTargetResult =
  { ok: true; target: string } | { ok: false; error: LifecycleErrorDetail };

export function validatePinnedTarget(
  component: string,
  rawTarget: string,
): ValidatePinnedTargetResult {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      error: {
        code: NODE_SYNC_ERROR_CODES.UNPINNED_SYNC_TARGET,
        message: `Sync target for "${component}" is empty. Provide a pinned semver tag or 40-char commit SHA.`,
      },
    };
  }

  if (LOCAL_PATH_RE.test(trimmed) || trimmed.includes('..') || /\s/.test(trimmed)) {
    return {
      ok: false,
      error: {
        code: NODE_SYNC_ERROR_CODES.LOCAL_WORKTREE_REJECTED,
        message: `Sync target for "${component}" cannot reference a local filesystem path or workstation working tree. Use a pinned published tag or 40-char commit SHA.`,
      },
    };
  }

  if (MUTABLE_REF_NAMES.has(trimmed.toLowerCase())) {
    return {
      ok: false,
      error: {
        code: NODE_SYNC_ERROR_CODES.UNPINNED_SYNC_TARGET,
        message: `Sync target "${trimmed}" for "${component}" is a mutable ref. Pin an explicit release tag or 40-char commit SHA.`,
      },
    };
  }

  if (!PINNED_SEMVER_RE.test(trimmed) && !PINNED_SHA_RE.test(trimmed)) {
    return {
      ok: false,
      error: {
        code: NODE_SYNC_ERROR_CODES.UNPINNED_SYNC_TARGET,
        message: `Sync target "${redactSecrets(trimmed)}" for "${component}" is not a valid pinned release tag or 40-char commit SHA.`,
      },
    };
  }

  return { ok: true, target: trimmed };
}

export function validatePinnedSyncTargets(
  targets: PinnedSyncTargets,
): { ok: true; targets: PinnedSyncTargets } | { ok: false; error: LifecycleErrorDetail } {
  const checks: Array<[string, string]> = [
    ['kraalctl', targets.kraalctl],
    ['parallel-work', targets.parallelWork],
    ['telemetry-collector', targets.telemetryCollector],
    ['cookout', targets.cookout],
  ];

  for (const [component, raw] of checks) {
    const res = validatePinnedTarget(component, raw);
    if (!res.ok) {
      return res;
    }
  }

  return { ok: true, targets };
}

interface ResolvedNodeConfig {
  cookoutMode: CookoutMode;
  cookoutBinary: string;
  cookoutService: string;
  cookoutPackage: string;
  epicStoreNone: boolean;
  parallelWorkDir: string;
  storeDir: string;
  syncedRepoDirs: string[];
  claudeSettingsPath: string;
  agySettingsPath: string;
}

export interface ProbeScriptNodeConfig {
  cookoutMode?: CookoutMode;
  cookoutBinary: string;
  cookoutService: string;
  cookoutPackage?: string;
  epicStoreNone?: boolean;
  parallelWorkDir: string;
  storeDir: string;
  syncedRepoDirs: string[];
  claudeSettingsPath: string;
  agySettingsPath: string;
}

function registryEntryToNodeConfig(entry: NodeRegistryEntry): NodeSyncNodeConfig {
  return {
    ...(entry.cookoutMode !== undefined ? { cookoutMode: entry.cookoutMode } : {}),
    ...(entry.cookoutBin !== undefined ? { cookoutBinary: entry.cookoutBin } : {}),
    ...(entry.cookoutService !== undefined ? { cookoutService: entry.cookoutService } : {}),
    ...(entry.cookoutPackage !== undefined ? { cookoutPackage: entry.cookoutPackage } : {}),
    ...(entry.epicStore !== undefined ? { epicStore: entry.epicStore } : {}),
    ...(entry.pluginDir !== undefined ? { pluginDir: entry.pluginDir } : {}),
  };
}

function mergeNodeConfigSources(
  fromRegistry: NodeSyncNodeConfig | undefined,
  fromCaller: NodeSyncNodeConfig | undefined,
): NodeSyncNodeConfig | undefined {
  if (!fromRegistry && !fromCaller) {
    return undefined;
  }
  return {
    ...fromRegistry,
    ...fromCaller,
  };
}

function resolveNodeConfig(
  node: string,
  nodeConfigs?: Record<string, NodeSyncNodeConfig>,
): { ok: true; config: ResolvedNodeConfig } | { ok: false; error: LifecycleErrorDetail } {
  const override = nodeConfigs?.[node];
  const cookoutMode: CookoutMode = override?.cookoutMode ?? DEFAULT_COOKOUT_MODE;
  if (cookoutMode !== 'npm' && cookoutMode !== 'external') {
    return {
      ok: false,
      error: {
        code: NODE_SYNC_ERROR_CODES.INVALID_NODE_CONFIG,
        message: `Invalid cookoutMode override for node "${node}". Expected "npm" or "external".`,
      },
    };
  }

  const cookoutBinary =
    override?.cookoutBinary?.trim() || override?.cookoutBin?.trim() || DEFAULT_COOKOUT_BINARY;
  const cookoutService = override?.cookoutService?.trim() || DEFAULT_COOKOUT_SERVICE;
  const cookoutPackage = override?.cookoutPackage?.trim() || DEFAULT_COOKOUT_PACKAGE;

  if (!isSafeCookoutBinary(cookoutBinary)) {
    return {
      ok: false,
      error: {
        code: NODE_SYNC_ERROR_CODES.INVALID_NODE_CONFIG,
        message: `Invalid cookout binary name override for node "${node}".`,
      },
    };
  }

  if (!isSafeSystemdUnit(cookoutService)) {
    return {
      ok: false,
      error: {
        code: NODE_SYNC_ERROR_CODES.INVALID_NODE_CONFIG,
        message: `Invalid cookout systemd service name override for node "${node}".`,
      },
    };
  }

  if (!isSafeNpmPackageName(cookoutPackage)) {
    return {
      ok: false,
      error: {
        code: NODE_SYNC_ERROR_CODES.INVALID_NODE_CONFIG,
        message: `Invalid cookout npm package override for node "${node}".`,
      },
    };
  }

  const rawEpicStore = override?.epicStore ?? override?.storeDir;
  const epicStoreNone = rawEpicStore === 'none';
  if (rawEpicStore !== undefined && !epicStoreNone && !isSafeRemotePath(rawEpicStore)) {
    return {
      ok: false,
      error: {
        code: NODE_SYNC_ERROR_CODES.INVALID_NODE_CONFIG,
        message: `Invalid epicStore path override for node "${node}".`,
      },
    };
  }

  const rawPluginDir = override?.pluginDir ?? override?.parallelWorkDir;
  if (rawPluginDir !== undefined && !isSafeRemotePath(rawPluginDir)) {
    return {
      ok: false,
      error: {
        code: NODE_SYNC_ERROR_CODES.INVALID_NODE_CONFIG,
        message: `Invalid pluginDir path override for node "${node}".`,
      },
    };
  }

  return {
    ok: true,
    config: {
      cookoutMode,
      cookoutBinary,
      cookoutService,
      cookoutPackage,
      epicStoreNone,
      parallelWorkDir: rawPluginDir ?? '$HOME/.gemini/config/plugins/parallel-work',
      storeDir: epicStoreNone ? EPIC_STORE_NONE_SENTINEL : (rawEpicStore ?? DEFAULT_STORE_DIR_EXPR),
      syncedRepoDirs: override?.syncedRepoDirs ?? [],
      claudeSettingsPath: override?.claudeSettingsPath ?? '$HOME/.claude/settings.json',
      agySettingsPath: override?.agySettingsPath ?? '$HOME/.gemini/antigravity-cli/settings.json',
    },
  };
}

export function buildVersionProbeScript(config: ProbeScriptNodeConfig): string {
  const cookoutBin = shellBinExpr(config.cookoutBinary);
  const cookoutSvc = shellQuote(config.cookoutService);
  const pwDir = shellPathExpr(config.parallelWorkDir);
  const claudePath = shellPathExpr(config.claudeSettingsPath);
  const agyPath = shellPathExpr(config.agySettingsPath);
  return [
    'set +e',
    'printf "HOME_DIR=%s\\n" "$HOME"',
    'printf "KRAALCTL_VERSION=%s\\n" "$(kraalctl --version 2>/dev/null | head -n 1)"',
    `if [ -d ${pwDir}/.git ]; then`,
    `  _pw_ver=$(git -C ${pwDir} describe --tags --exact-match 2>/dev/null || git -C ${pwDir} rev-parse HEAD 2>/dev/null)`,
    `elif [ -f ${pwDir}/VERSION ]; then`,
    `  _pw_ver=$(head -n 1 ${pwDir}/VERSION 2>/dev/null)`,
    'else',
    '  _pw_ver=""',
    'fi',
    'printf "PARALLEL_WORK_VERSION=%s\\n" "$_pw_ver"',
    '_tc_bin="${KRAAL_TELEMETRY_BIN_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/kraal/telemetry/bin}/kraal-telemetry-statusline"',
    '[ ! -x "$_tc_bin" ] && _tc_bin="$HOME/.local/bin/kraal-telemetry-statusline"',
    'if [ -x "$_tc_bin" ]; then',
    '  _tc_ver=$("$_tc_bin" --version 2>/dev/null | head -n 1)',
    'else',
    '  _tc_ver=""',
    'fi',
    'printf "TELEMETRY_COLLECTOR_VERSION=%s\\n" "$_tc_ver"',
    `printf "COOKOUT_VERSION=%s\\n" "$(${cookoutBin} --version 2>/dev/null | head -n 1)"`,
    `printf "COOKOUT_SERVICE_STATE=%s\\n" "$(systemctl --user is-active ${cookoutSvc} 2>/dev/null | head -n 1)"`,
    'printf "AGY_VERSION=%s\\n" "$(agy --version 2>/dev/null | head -n 1)"',
    'printf "CLAUDE_VERSION=%s\\n" "$(claude --version 2>/dev/null | head -n 1)"',
    'if command -v node >/dev/null 2>&1; then',
    `  node -e 'const fs=require("fs");function readSafe(p){try{const d=JSON.parse(fs.readFileSync(p,"utf8"));if(!d||typeof d!=="object"||Array.isArray(d))return null;return d;}catch{return null;}}const c=readSafe(process.argv[1]);const a=readSafe(process.argv[2]);const out={claude:c?{disableClaudeAiConnectors:c.disableClaudeAiConnectors,autoMode:typeof c.autoMode==="boolean"?c.autoMode:(c.autoMode&&typeof c.autoMode==="object"&&typeof c.autoMode.enabled==="boolean"?c.autoMode.enabled:undefined),permissions:c.permissions&&typeof c.permissions==="object"?{defaultMode:c.permissions.defaultMode,allow:c.permissions.allow,deny:c.permissions.deny,ask:c.permissions.ask}:undefined}:null,agy:a?{autoMode:typeof a.autoMode==="boolean"?a.autoMode:(a.autoMode&&typeof a.autoMode==="object"&&typeof a.autoMode.enabled==="boolean"?a.autoMode.enabled:undefined)}:null};process.stdout.write("PORTABLE_PROFILE_JSON="+JSON.stringify(out)+"\\n");' ${claudePath} ${agyPath} 2>/dev/null`,
    'fi',
  ].join('\n');
}

export function buildSafetyProbeScript(config: ProbeScriptNodeConfig): string {
  const repoDirs = [config.parallelWorkDir, ...config.syncedRepoDirs];
  const repoArgs = repoDirs.map((dir) => shellPathExpr(dir)).join(' ');
  const storeArg = config.epicStoreNone
    ? shellQuote(EPIC_STORE_NONE_SENTINEL)
    : shellPathExpr(config.storeDir);
  return [
    'set +e',
    "node -e '",
    'const fs = require("fs");',
    'const path = require("path");',
    'const os = require("os");',
    'const cp = require("child_process");',
    'const rawStoreDir = process.argv[1];',
    'const rawRepoDirs = process.argv.slice(2);',
    'const home = process.env.HOME || os.homedir();',
    'const expandHome = (p) => (typeof p === "string" && p.startsWith("~/") ? path.join(home, p.slice(2)) : p);',
    'const stateBase = process.env.XDG_STATE_HOME || path.join(home, ".local", "state");',
    'const telDir = path.join(stateBase, "kraal", "telemetry", "agents");',
    'const procRoot = process.env.KRAAL_PROC_ROOT || "/proc";',
    'const tidRe = /^[A-Za-z0-9_-]{1,64}$/;',
    'const result = { epicsReadable: true, epics: [], agentsReadable: true, agents: [], reposReadable: true, repos: [] };',
    'try {',
    `  if (rawStoreDir && rawStoreDir !== "${EPIC_STORE_NONE_SENTINEL}") {`,
    '    const storeDir = expandHome(rawStoreDir);',
    '    let storeStat = null;',
    '    try { storeStat = fs.statSync(storeDir); } catch (e) {',
    '      result.epicsReadable = false;',
    '      if (e && e.code === "ENOENT") result.epicStoreMissing = true;',
    '    }',
    '    if (storeStat && !storeStat.isDirectory()) {',
    '      result.epicsReadable = false;',
    '    } else if (storeStat) {',
    '      const walk = (dir) => {',
    '        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {',
    '          if (entry.name === ".git") continue;',
    '          const full = path.join(dir, entry.name);',
    '          if (entry.isDirectory()) walk(full);',
    '          else if (entry.isFile() && entry.name === "STATE.md") {',
    '            if (path.basename(path.dirname(full)) === "project-management") continue;',
    '            const raw = fs.readFileSync(full, "utf8");',
    '            const tierMatch = /^Tier:\\s*([^\\r\\n]+)/mi.exec(raw);',
    '            if (tierMatch && tierMatch[1].trim().toLowerCase() !== "epic") continue;',
    '            const m = /^Status:\\s*([A-Za-z_-]+)/mi.exec(raw);',
    '            const epicMatch = /^Epic:\\s*([^\\r\\n]+)/mi.exec(raw);',
    '            result.epics.push({ name: epicMatch ? epicMatch[1].trim() : path.basename(path.dirname(full)), status: m ? m[1].trim().toUpperCase() : "UNKNOWN" });',
    '          }',
    '        }',
    '      };',
    '      walk(storeDir);',
    '    }',
    '  }',
    '} catch {',
    '  result.epicsReadable = false;',
    '}',
    'try {',
    '  const procMap = new Map();',
    '  const childrenMap = new Map();',
    '  let procEntries = [];',
    '  try { procEntries = fs.readdirSync(procRoot); } catch {}',
    '  for (const entryName of procEntries) {',
    '    if (!/^\\d+$/.test(entryName)) continue;',
    '    const pid = Number(entryName);',
    '    try {',
    '      const s = fs.readFileSync(path.join(procRoot, entryName, "stat"), "utf8");',
    '      const lp = s.indexOf("(");',
    '      const rp = s.lastIndexOf(")");',
    '      if (lp < 0 || rp <= lp) continue;',
    '      const comm = s.slice(lp + 1, rp);',
    '      const rest = s.slice(rp + 2).split(" ");',
    '      const ppid = Number(rest[1]);',
    '      if (!Number.isSafeInteger(ppid)) continue;',
    '      let argv = [];',
    '      try {',
    '        const cmdRaw = fs.readFileSync(path.join(procRoot, entryName, "cmdline"), "utf8");',
    '        if (cmdRaw) argv = cmdRaw.split("\\0").filter(Boolean);',
    '      } catch {}',
    '      procMap.set(pid, { pid, comm, ppid, argv });',
    '      let kids = childrenMap.get(ppid);',
    '      if (!kids) { kids = []; childrenMap.set(ppid, kids); }',
    '      kids.push(pid);',
    '    } catch {}',
    '  }',
    '  const probeAncestors = new Set();',
    '  let anc = process.pid;',
    '  while (anc > 1 && !probeAncestors.has(anc)) {',
    '    probeAncestors.add(anc);',
    '    const info = procMap.get(anc);',
    '    if (!info) break;',
    '    anc = info.ppid;',
    '  }',
    '  const isEngineName = (c) => c === "claude" || c === "codex" || c === "agy";',
    '  const detectEngine = (info) => {',
    '    if (!info) return null;',
    '    if (isEngineName(info.comm)) return info.comm;',
    '    const argv = info.argv || [];',
    '    if (argv.length === 0) return null;',
    '    const b0 = path.basename(argv[0]);',
    '    if (isEngineName(b0)) return b0;',
    '    if (b0 === "node" || b0 === "bun" || b0 === "deno" || b0 === "env") {',
    '      for (let i = 1; i < argv.length; i += 1) {',
    '        const tok = argv[i];',
    '        if (tok === "-e" || tok === "--eval" || tok === "-c") break;',
    '        if (tok.startsWith("-") || (b0 === "env" && tok.includes("="))) continue;',
    '        const bn = path.basename(tok);',
    '        if (isEngineName(bn)) return bn;',
    '        break;',
    '      }',
    '    }',
    '    return null;',
    '  };',
    '  const findAgent = (rootPid, fgPid) => {',
    '    const seen = new Set();',
    '    if (Number.isSafeInteger(fgPid) && fgPid > 0) {',
    '      let cur = fgPid;',
    '      while (cur > 1 && !seen.has(cur)) {',
    '        seen.add(cur);',
    '        const info = procMap.get(cur);',
    '        if (!info) break;',
    '        if (detectEngine(info) !== null) return info;',
    '        if (cur === rootPid) break;',
    '        cur = info.ppid;',
    '      }',
    '    }',
    '    if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return null;',
    '    const queue = [rootPid];',
    '    const visited = new Set([rootPid]);',
    '    while (queue.length > 0) {',
    '      const p = queue.shift();',
    '      const info = procMap.get(p);',
    '      if (info && detectEngine(info) !== null) return info;',
    '      const kids = childrenMap.get(p) || [];',
    '      for (const k of kids) {',
    '        if (!visited.has(k)) { visited.add(k); queue.push(k); }',
    '      }',
    '    }',
    '    return null;',
    '  };',
    '  const matchedHcPids = new Set();',
    '  const ls = cp.spawnSync("hc", ["ls", "--json"], { encoding: "utf8", timeout: 4000 });',
    '  if (ls.status !== 0) { result.agentsReadable = false; }',
    '  else {',
    '    const parsed = JSON.parse(ls.stdout || "[]");',
    '    const items = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.terminals) ? parsed.terminals : []);',
    '    const liveItems = items.filter((t) => t && typeof t === "object" && t.state === "live");',
    '    const extractStatus = (st) => typeof st === "string" && st.trim().length > 0 ? st.trim().toLowerCase() : (st && typeof st === "object" && typeof st.state === "string" && st.state.trim().length > 0 ? st.state.trim().toLowerCase() : null);',
    '    for (const item of liveItems) {',
    '      const addr = typeof item.address === "string" ? item.address : "";',
    '      const name = String(item.name || addr || "unknown");',
    '      let detail = null;',
    '      if (addr && tidRe.test(addr)) {',
    '        try {',
    '          const det = cp.spawnSync("hc", ["get", addr, "--json"], { encoding: "utf8", timeout: 1500 });',
    '          if (det.status === 0 && det.stdout) detail = JSON.parse(det.stdout);',
    '        } catch {}',
    '      }',
    '      const rootPid = detail && typeof detail.pid === "number" ? detail.pid : (typeof item.pid === "number" ? item.pid : 0);',
    '      const fgPid = detail && detail.foreground && typeof detail.foreground.pid === "number" ? detail.foreground.pid : 0;',
    '      const liveProcAgent = findAgent(rootPid, fgPid);',
    '      if (liveProcAgent) matchedHcPids.add(liveProcAgent.pid);',
    '      let telState = null;',
    '      let hasTelFile = false;',
    '      let telCorrupt = false;',
    '      if (addr && tidRe.test(addr)) {',
    '        const telPath = path.join(telDir, addr + ".json");',
    '        let telExists = false;',
    '        try { fs.statSync(telPath); telExists = true; } catch (e) { if (!e || e.code !== "ENOENT") { hasTelFile = true; telCorrupt = true; } }',
    '        if (telExists) {',
    '          hasTelFile = true;',
    '          try {',
    '            const tel = JSON.parse(fs.readFileSync(telPath, "utf8"));',
    '            if (tel && typeof tel === "object" && !Array.isArray(tel) && typeof tel.state === "string" && tel.state.trim().length > 0) {',
    '              telState = tel.state.trim().toLowerCase();',
    '            } else {',
    '              telCorrupt = true;',
    '            }',
    '          } catch {',
    '            telCorrupt = true;',
    '          }',
    '        }',
    '      }',
    '      const hcStatus = extractStatus(detail && detail.status) || extractStatus(item.status);',
    '      const resolvedState = telCorrupt ? null : (telState || hcStatus);',
    '      const hasAgentLabel = Boolean(item.labels && typeof item.labels === "object" && typeof item.labels["pw.role"] === "string");',
    '      if (resolvedState !== null || hasTelFile || hasAgentLabel || liveProcAgent !== null) {',
    '        result.agents.push({ name, state: resolvedState });',
    '      }',
    '    }',
    '    const isDescendantOfMatched = (pid) => {',
    '      let cur = pid;',
    '      const seen = new Set();',
    '      while (cur > 1 && !seen.has(cur)) {',
    '        seen.add(cur);',
    '        if (matchedHcPids.has(cur)) return true;',
    '        const info = procMap.get(cur);',
    '        if (!info) break;',
    '        cur = info.ppid;',
    '      }',
    '      return false;',
    '    };',
    '    for (const [pid, info] of procMap.entries()) {',
    '      if (probeAncestors.has(pid) || isDescendantOfMatched(pid)) continue;',
    '      const eng = detectEngine(info);',
    '      if (eng !== null) {',
    '        result.agents.push({ name: eng + " (pid " + pid + ", standalone)", state: "working" });',
    '      }',
    '    }',
    '  }',
    '} catch {',
    '  result.agentsReadable = false;',
    '}',
    'for (const rawDir of rawRepoDirs) {',
    '  if (!rawDir) continue;',
    '  const dir = expandHome(rawDir);',
    '  let dirExists = false;',
    '  try { fs.statSync(dir); dirExists = true; } catch (e) { if (!e || e.code !== "ENOENT") { result.reposReadable = false; result.repos.push({ path: dir, dirty: false, ahead: 0, behind: 0, diverged: false, unreadable: true }); continue; } }',
    '  if (!dirExists) continue;',
    '  let gitExists = false;',
    '  try { fs.statSync(path.join(dir, ".git")); gitExists = true; } catch (e) { if (!e || e.code !== "ENOENT") { result.reposReadable = false; result.repos.push({ path: dir, dirty: false, ahead: 0, behind: 0, diverged: false, unreadable: true }); continue; } }',
    '  if (!gitExists) continue;',
    '  const statusRes = cp.spawnSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8", timeout: 4000 });',
    '  if (statusRes.status !== 0) {',
    '    result.repos.push({ path: dir, dirty: false, ahead: 0, behind: 0, diverged: false, unreadable: true });',
    '    continue;',
    '  }',
    '  let dirty = statusRes.stdout.trim().length > 0;',
    '  if (!dirty) {',
    '    const gdRes = cp.spawnSync("git", ["-C", dir, "rev-parse", "--git-dir"], { encoding: "utf8", timeout: 4000 });',
    '    if (gdRes.status === 0 && gdRes.stdout.trim()) {',
    '      const gd = path.resolve(dir, gdRes.stdout.trim());',
    '      for (const marker of ["MERGE_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"]) {',
    '        try { fs.statSync(path.join(gd, marker)); dirty = true; break; } catch {}',
    '      }',
    '    }',
    '  }',
    '  let ahead = 0; let behind = 0; let diverged = false; let unreadable = false;',
    '  const revRes = cp.spawnSync("git", ["-C", dir, "rev-list", "--left-right", "--count", "HEAD...@{u}"], { encoding: "utf8", timeout: 4000 });',
    '  if (revRes.status === 0) {',
    '    const parts = revRes.stdout.trim().split(/\\s+/);',
    '    ahead = Number.parseInt(parts[0] || "0", 10) || 0;',
    '    behind = Number.parseInt(parts[1] || "0", 10) || 0;',
    '    diverged = ahead > 0 && behind > 0;',
    '  } else {',
    '    const headCheck = cp.spawnSync("git", ["-C", dir, "rev-parse", "--verify", "HEAD"], { encoding: "utf8", timeout: 4000 });',
    '    if (headCheck.status !== 0) {',
    '      unreadable = true;',
    '    } else {',
    '      const localRes = cp.spawnSync("git", ["-C", dir, "rev-list", "--count", "HEAD", "--not", "--remotes", "--tags"], { encoding: "utf8", timeout: 4000 });',
    '      if (localRes.status !== 0) {',
    '        unreadable = true;',
    '      } else {',
    '        ahead = Number.parseInt(localRes.stdout.trim(), 10) || 0;',
    '      }',
    '    }',
    '  }',
    '  result.repos.push(unreadable ? { path: dir, dirty, ahead, behind, diverged, unreadable: true } : { path: dir, dirty, ahead, behind, diverged });',
    '}',
    'process.stdout.write(JSON.stringify(result) + "\\n");',
    `' ${storeArg} ${repoArgs}`,
  ].join('\n');
}

/**
 * Pure fail-closed evaluator for all `node sync --apply` safety tiers.
 *
 * Tier 1 (Hard stop, NO override):
 *   - unreadable epic store, telemetry, or repo state
 *   - active or paused epic in node store
 *   - dirty working tree, local unpushed commits, or diverged history
 * Tier 2 (Stop, never bypassed by `--allow-idle-agents`):
 *   - actively working (or blocked) agent sessions
 * Tier 3 (Named opt-in via `--allow-idle-agents`, distinct from `--force`):
 *   - open idle / done agents
 */
export function evaluateNodeSyncSafety(
  snapshot: NodeSyncSafetySnapshot | null,
  options: { allowIdleAgents: boolean; homeDir?: string },
): NodeSyncSafetyEvaluation {
  if (snapshot === null) {
    return {
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_STATE,
      message:
        'Fail-closed safety stop: unable to read node safety state (epics, agents, or repositories).',
    };
  }

  if (!snapshot.epicsReadable) {
    return {
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_EPIC_STORE,
      message: snapshot.epicStoreMissing
        ? 'Fail-closed safety stop: configured epic store directory does not exist on node. Configure "epicStore": "<path>" (or "epicStore": "none" for a fresh/storeless node) for this node in ~/.config/kraal/nodes.json.'
        : 'Fail-closed safety stop: node epic store is unreadable. Verify permissions or configure "epicStore": "<path>" (or "epicStore": "none") for this node in ~/.config/kraal/nodes.json.',
    };
  }

  const activeOrPausedEpics: string[] = [];
  const unknownEpics: string[] = [];
  for (const epic of snapshot.epics) {
    const status = epic.status.trim().toUpperCase();
    if (status === 'ACTIVE' || status === 'PAUSED') {
      activeOrPausedEpics.push(`${redactSecrets(epic.name)} (${status})`);
    } else if (!SAFE_CLOSED_EPIC_STATUSES.has(status)) {
      unknownEpics.push(`${redactSecrets(epic.name)} (${status || 'UNKNOWN'})`);
    }
  }
  if (activeOrPausedEpics.length > 0) {
    return {
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_ACTIVE_OR_PAUSED_EPIC,
      message: `Hard stop (no override): active or paused epic(s) detected on node: ${activeOrPausedEpics.join(', ')}.`,
      activeOrPausedEpics,
    };
  }
  if (unknownEpics.length > 0) {
    return {
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_EPIC_STORE,
      message: `Fail-closed safety stop: unrecognized or malformed epic status in node store: ${unknownEpics.join(', ')}.`,
    };
  }

  if (!snapshot.reposReadable) {
    return {
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_REPO,
      message: 'Fail-closed safety stop: synced plugin/repository state is unreadable.',
    };
  }

  const dirtyRepos: string[] = [];
  for (const repo of snapshot.repos) {
    const safePath = redactSecrets(normalizeHomePath(repo.path, options.homeDir));
    if (repo.unreadable) {
      return {
        safe: false,
        code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_REPO,
        message: `Fail-closed safety stop: repository state at "${safePath}" is unreadable.`,
      };
    }
    const reasons: string[] = [];
    if (repo.dirty) {
      reasons.push('uncommitted changes');
    }
    if (repo.diverged || (repo.ahead > 0 && repo.behind > 0)) {
      reasons.push(`diverged history (${repo.ahead} ahead, ${repo.behind} behind)`);
    } else if (repo.ahead > 0) {
      reasons.push(`local unpushed commits (${repo.ahead} ahead)`);
    }
    if (reasons.length > 0) {
      dirtyRepos.push(`${safePath}: ${reasons.join(', ')}`);
    }
  }
  if (dirtyRepos.length > 0) {
    return {
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_DIRTY_OR_DIVERGED_REPO,
      message: `Hard stop (no override): dirty or diverged synced repository detected (${dirtyRepos.join('; ')}). Refusing destructive git reset/stash/clean.`,
      dirtyRepos,
    };
  }

  if (!snapshot.agentsReadable) {
    return {
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_TELEMETRY,
      message: 'Fail-closed safety stop: agent telemetry / hc terminal state is unreadable.',
    };
  }

  const workingAgents: string[] = [];
  const idleAgents: string[] = [];
  for (const agent of snapshot.agents) {
    const safeName = redactSecrets(agent.name);
    const state = typeof agent.state === 'string' ? agent.state.trim().toLowerCase() : null;
    if (state === null || !KNOWN_AGENT_STATES.has(state)) {
      return {
        safe: false,
        code: NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_TELEMETRY,
        message: `Fail-closed safety stop: agent "${safeName}" has unreadable or unknown state.`,
      };
    }
    if (state === 'working' || state === 'blocked') {
      workingAgents.push(safeName);
    } else {
      idleAgents.push(safeName);
    }
  }

  if (workingAgents.length > 0) {
    return {
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_WORKING_AGENTS,
      message: `Safety stop: actively working agent session(s) on node: ${workingAgents.join(', ')}. Cannot bypass with --allow-idle-agents.`,
      workingAgents,
      idleAgents,
    };
  }

  if (idleAgents.length > 0 && !options.allowIdleAgents) {
    return {
      safe: false,
      code: NODE_SYNC_ERROR_CODES.SAFETY_IDLE_AGENTS_REQUIRE_OPT_IN,
      message: `Safety stop: open idle agent(s) detected on node (${idleAgents.join(', ')}). Re-run with --allow-idle-agents to proceed.`,
      idleAgents,
    };
  }

  return {
    safe: true,
    ...(idleAgents.length > 0 ? { acknowledgedIdleAgents: idleAgents } : {}),
  };
}

function parseSafetySnapshot(stdout: string): NodeSyncSafetySnapshot | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj['epicsReadable'] !== 'boolean' ||
    !Array.isArray(obj['epics']) ||
    typeof obj['agentsReadable'] !== 'boolean' ||
    !Array.isArray(obj['agents']) ||
    typeof obj['reposReadable'] !== 'boolean' ||
    !Array.isArray(obj['repos'])
  ) {
    return null;
  }

  const epics: NodeSyncSafetyEpic[] = [];
  for (const item of obj['epics']) {
    if (typeof item !== 'object' || item === null) return null;
    const rec = item as Record<string, unknown>;
    if (typeof rec['name'] !== 'string' || typeof rec['status'] !== 'string') return null;
    epics.push({ name: rec['name'], status: rec['status'] });
  }

  const agents: NodeSyncSafetyAgent[] = [];
  for (const item of obj['agents']) {
    if (typeof item !== 'object' || item === null) return null;
    const rec = item as Record<string, unknown>;
    if (typeof rec['name'] !== 'string') return null;
    const state = typeof rec['state'] === 'string' ? rec['state'] : null;
    agents.push({ name: rec['name'], state });
  }

  const repos: NodeSyncSafetyRepo[] = [];
  for (const item of obj['repos']) {
    if (typeof item !== 'object' || item === null) return null;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec['path'] !== 'string' ||
      typeof rec['dirty'] !== 'boolean' ||
      typeof rec['ahead'] !== 'number' ||
      typeof rec['behind'] !== 'number' ||
      typeof rec['diverged'] !== 'boolean'
    ) {
      return null;
    }
    repos.push({
      path: rec['path'],
      dirty: rec['dirty'],
      ahead: rec['ahead'],
      behind: rec['behind'],
      diverged: rec['diverged'],
      ...(rec['unreadable'] === true ? { unreadable: true } : {}),
    });
  }

  return {
    epicsReadable: obj['epicsReadable'],
    ...(obj['epicStoreMissing'] === true ? { epicStoreMissing: true } : {}),
    epics,
    agentsReadable: obj['agentsReadable'],
    agents,
    reposReadable: obj['reposReadable'],
    repos,
  };
}

function computeComponentDrift(
  component: string,
  currentVersion: string | null,
  targetVersion: string,
  details?: string,
  allowAhead = true,
): ComponentDrift {
  let status: NodeDriftStatus;
  if (currentVersion === null) {
    status = 'unknown';
  } else if (versionSatisfiesTarget(currentVersion, targetVersion, allowAhead)) {
    status = 'upToDate';
  } else {
    status = 'outdated';
  }
  return {
    component,
    currentVersion,
    targetVersion,
    status,
    ...(details !== undefined ? { details } : {}),
  };
}

function aggregateNodeDriftStatus(components: readonly ComponentDrift[]): NodeDriftStatus {
  if (components.length === 0) {
    return 'unknown';
  }
  if (components.some((c) => c.status === 'outdated')) {
    return 'outdated';
  }
  if (components.every((c) => c.status === 'upToDate')) {
    return 'upToDate';
  }
  return 'unknown';
}

interface ProbedNodeState {
  entry: NodeSyncEntry;
  homeDir?: string;
  existingClaude?: Record<string, unknown>;
  existingAgy?: Record<string, unknown>;
}

async function probeNodeDrift(
  node: string,
  machine: HcMachine | undefined,
  hc: HcRunner,
  targets: PinnedSyncTargets,
  config: ResolvedNodeConfig,
  perNodeTimeoutMs: number,
  totalDeadlineMs: number,
  totalSignal: AbortSignal,
): Promise<ProbedNodeState> {
  const sanitizedTargetProfile = sanitizePortableHarnessProfile(targets.portableProfile);
  const targetProfileVersion = computePortableProfileVersion(sanitizedTargetProfile.profile);

  if (!machine) {
    return {
      entry: {
        node,
        status: 'unknown',
        updatePolicy: DEFAULT_UPDATE_POLICY,
        components: [],
        error: {
          code: NODE_SYNC_ERROR_CODES.NODE_OFFLINE,
          message: `Node "${node}" is not registered or not connected in hc.`,
        },
      },
    };
  }

  const hcState = sanitizeToken(machine.state);
  if (
    hcState !== undefined &&
    (OFFLINE_HC_STATES.has(hcState) || NEEDS_LOGIN_HC_STATES.has(hcState))
  ) {
    return {
      entry: {
        node,
        status: 'unknown',
        updatePolicy: DEFAULT_UPDATE_POLICY,
        components: [],
        error: {
          code: NODE_SYNC_ERROR_CODES.NODE_OFFLINE,
          message: `Node "${node}" is currently ${hcState}.`,
        },
      },
    };
  }

  const remainingTotalMs = totalDeadlineMs - performance.now();
  if (totalSignal.aborted || remainingTotalMs <= 0) {
    return {
      entry: {
        node,
        status: 'unknown',
        updatePolicy: DEFAULT_UPDATE_POLICY,
        components: [],
        error: {
          code: NODE_SYNC_ERROR_CODES.PROBE_TIMEOUT,
          message: `Timed out before probing node "${node}".`,
        },
      },
    };
  }

  const nodeBudgetMs = Math.max(1, Math.min(perNodeTimeoutMs, Math.ceil(remainingTotalMs)));
  const nodeController = new AbortController();
  const onTotalAbort = () => nodeController.abort(totalSignal.reason);
  totalSignal.addEventListener('abort', onTotalAbort, { once: true });
  const nodeTimer = setTimeout(() => {
    nodeController.abort(new Error('Per-node sync probe timeout'));
  }, nodeBudgetMs);
  nodeTimer.unref();

  let probeRes: HcExecResult;
  try {
    probeRes = await hc.execOnNode(node, ['sh', '-c', buildVersionProbeScript(config)], {
      timeoutMs: nodeBudgetMs,
      signal: nodeController.signal,
    });
  } catch (err) {
    const timedOut = isAbortLikeError(err, nodeController.signal);
    return {
      entry: {
        node,
        status: 'unknown',
        updatePolicy: DEFAULT_UPDATE_POLICY,
        components: [],
        error: {
          code: timedOut
            ? NODE_SYNC_ERROR_CODES.PROBE_TIMEOUT
            : NODE_SYNC_ERROR_CODES.NODE_UNREACHABLE,
          message: timedOut
            ? `Timed out while probing node "${node}".`
            : `Failed to reach node "${node}".`,
        },
      },
    };
  } finally {
    clearTimeout(nodeTimer);
    totalSignal.removeEventListener('abort', onTotalAbort);
  }

  if (probeRes.timedOut || probeRes.aborted || nodeController.signal.aborted) {
    return {
      entry: {
        node,
        status: 'unknown',
        updatePolicy: DEFAULT_UPDATE_POLICY,
        components: [],
        error: {
          code: NODE_SYNC_ERROR_CODES.PROBE_TIMEOUT,
          message: `Timed out while probing node "${node}".`,
        },
      },
    };
  }

  const hcErr = detectHcError(probeRes);
  if (hcErr) {
    const safeKind = sanitizeToken(hcErr.kind) ?? 'unknown_error';
    const isOffline = OFFLINE_HC_ERROR_KINDS.has(safeKind);
    return {
      entry: {
        node,
        status: 'unknown',
        updatePolicy: DEFAULT_UPDATE_POLICY,
        components: [],
        error: {
          code: isOffline ? NODE_SYNC_ERROR_CODES.NODE_OFFLINE : NODE_SYNC_ERROR_CODES.PROBE_FAILED,
          message: `hc exec error on "${node}" (${safeKind}).`,
        },
      },
    };
  }

  if (probeRes.exitCode !== 0) {
    const failure = describeExecFailure(probeRes);
    return {
      entry: {
        node,
        status: 'unknown',
        updatePolicy: DEFAULT_UPDATE_POLICY,
        components: [],
        error: {
          code: NODE_SYNC_ERROR_CODES.PROBE_FAILED,
          message: redactSecrets(failure.summary),
        },
      },
    };
  }

  const kv = parseKeyValues(probeRes.stdout);
  const homeDir = kv.get('HOME_DIR');

  const kraalctlCurrent = sanitizePinnedOrReportedVersion(kv.get('KRAALCTL_VERSION'));
  const parallelWorkCurrent = sanitizePinnedOrReportedVersion(kv.get('PARALLEL_WORK_VERSION'));
  const telemetryCurrent = sanitizePinnedOrReportedVersion(kv.get('TELEMETRY_COLLECTOR_VERSION'));
  const cookoutCurrent = sanitizePinnedOrReportedVersion(kv.get('COOKOUT_VERSION'));
  const cookoutServiceState = sanitizeToken(kv.get('COOKOUT_SERVICE_STATE'));
  const agyVersion = sanitizePinnedOrReportedVersion(kv.get('AGY_VERSION'));
  const claudeVersion = sanitizePinnedOrReportedVersion(kv.get('CLAUDE_VERSION'));

  let currentProfileVersion: string | null = null;
  let profileSatisfied = false;
  let existingClaude: Record<string, unknown> | undefined;
  let existingAgy: Record<string, unknown> | undefined;

  const rawProfileJson = kv.get('PORTABLE_PROFILE_JSON');
  if (rawProfileJson && rawProfileJson.length > 0) {
    try {
      const parsed = JSON.parse(rawProfileJson) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (
          parsed['claude'] &&
          typeof parsed['claude'] === 'object' &&
          !Array.isArray(parsed['claude'])
        ) {
          existingClaude = parsed['claude'] as Record<string, unknown>;
        }
        if (parsed['agy'] && typeof parsed['agy'] === 'object' && !Array.isArray(parsed['agy'])) {
          existingAgy = parsed['agy'] as Record<string, unknown>;
        }
        const observed = {
          ...(existingClaude !== undefined ? { claude: existingClaude } : {}),
          ...(existingAgy !== undefined ? { agy: existingAgy } : {}),
        };
        profileSatisfied = isPortableProfileSatisfied(observed, sanitizedTargetProfile.profile);
        currentProfileVersion = computeObservedManagedProfileVersion(
          observed,
          sanitizedTargetProfile.profile,
        );
      }
    } catch {
      currentProfileVersion = null;
      profileSatisfied = false;
    }
  }

  const cookoutDetailsParts = [
    ...(config.cookoutMode === 'external' ? ['externally managed'] : []),
    `mode=${config.cookoutMode}`,
    `binary=${config.cookoutBinary}`,
    `service=${config.cookoutService}`,
  ];
  if (cookoutServiceState !== undefined) {
    cookoutDetailsParts.push(`state=${cookoutServiceState}`);
  }

  const profileDetailsParts: string[] = [];
  if (claudeVersion !== null) {
    profileDetailsParts.push(`claude=${claudeVersion}`);
  }
  if (agyVersion !== null) {
    profileDetailsParts.push(`agy=${agyVersion}`);
  }

  const cookoutDrift: ComponentDrift =
    config.cookoutMode === 'external'
      ? {
          component: 'cookout',
          currentVersion: cookoutCurrent,
          targetVersion: targets.cookout,
          status: cookoutCurrent !== null ? 'upToDate' : 'unknown',
          details: cookoutDetailsParts.join(', '),
        }
      : computeComponentDrift(
          'cookout',
          cookoutCurrent,
          targets.cookout,
          cookoutDetailsParts.join(', '),
          true,
        );

  const profileDrift: ComponentDrift = {
    component: 'portable-profile',
    currentVersion: currentProfileVersion,
    targetVersion: targetProfileVersion,
    status: currentProfileVersion === null ? 'unknown' : profileSatisfied ? 'upToDate' : 'outdated',
    ...(profileDetailsParts.length > 0 ? { details: profileDetailsParts.join(', ') } : {}),
  };

  const components: ComponentDrift[] = [
    computeComponentDrift('kraalctl', kraalctlCurrent, targets.kraalctl, undefined, true),
    computeComponentDrift(
      'parallel-work',
      parallelWorkCurrent,
      targets.parallelWork,
      undefined,
      true,
    ),
    computeComponentDrift(
      'telemetry-collector',
      telemetryCurrent,
      targets.telemetryCollector,
      undefined,
      true,
    ),
    cookoutDrift,
    profileDrift,
  ];

  const status = aggregateNodeDriftStatus(components);

  return {
    entry: {
      node,
      status,
      updatePolicy: DEFAULT_UPDATE_POLICY,
      components,
    },
    ...(homeDir !== undefined ? { homeDir } : {}),
    ...(existingClaude !== undefined ? { existingClaude } : {}),
    ...(existingAgy !== undefined ? { existingAgy } : {}),
  };
}

interface RollbackItem {
  id: string;
  domain: 'configs' | 'units' | 'plugins' | 'kraalctl' | 'cookout' | 'telemetry';
  command: string;
  remediationHint: string;
}

interface PreSyncVersions {
  kraalctl: string | null;
  parallelWork: string | null;
  cookout: string | null;
}

function buildRollbackItems(
  config: ResolvedNodeConfig,
  preSyncVersions: PreSyncVersions,
): RollbackItem[] {
  const backupDir = '$HOME/.cache/kraal-sync-backup';
  const cookoutBin = shellBinExpr(config.cookoutBinary);
  const cookoutSvc = shellQuote(config.cookoutService);
  const pwDir = shellPathExpr(config.parallelWorkDir);
  const claudePath = shellPathExpr(config.claudeSettingsPath);
  const agyPath = shellPathExpr(config.agySettingsPath);

  const kraalctlRestore =
    preSyncVersions.kraalctl !== null
      ? `npm install -g ${shellQuote(`kraalctl@${preSyncVersions.kraalctl}`)}`
      : `cp -f "${backupDir}/kraalctl.bin" "$(command -v kraalctl || echo "$HOME/.local/bin/kraalctl")"`;
  const parallelWorkRestore =
    preSyncVersions.parallelWork !== null
      ? `git -C ${pwDir} checkout ${shellQuote(preSyncVersions.parallelWork)}`
      : `test -f "${backupDir}/parallel-work.ref" && git -C ${pwDir} checkout "$(cat "${backupDir}/parallel-work.ref")"`;
  const cookoutRestore =
    preSyncVersions.cookout !== null
      ? `npm install -g ${shellQuote(`${config.cookoutPackage}@${normalizeNpmVersion(preSyncVersions.cookout)}`)}`
      : `if [ -f "${backupDir}/cookout.bin" ]; then cp -f "${backupDir}/cookout.bin" "$(command -v ${cookoutBin} || echo "$HOME/.local/bin/${config.cookoutBinary}")" || exit 1; fi`;

  return [
    {
      id: 'rollback-configs',
      domain: 'configs',
      command: `if [ -f "${backupDir}/claude-settings.json" ]; then cp -f "${backupDir}/claude-settings.json" ${claudePath} || exit 1; elif [ -f "${backupDir}/claude-settings.absent" ]; then rm -f ${claudePath} || exit 1; fi; if [ -f "${backupDir}/agy-settings.json" ]; then cp -f "${backupDir}/agy-settings.json" ${agyPath} || exit 1; elif [ -f "${backupDir}/agy-settings.absent" ]; then rm -f ${agyPath} || exit 1; fi`,
      remediationHint: `Manually restore Claude and agy settings.json from ${normalizeHomePath(backupDir)} on the node.`,
    },
    {
      id: 'rollback-telemetry',
      domain: 'telemetry',
      command: `_tc_dir="\${KRAAL_TELEMETRY_BIN_DIR:-\${XDG_DATA_HOME:-$HOME/.local/share}/kraal/telemetry/bin}"; mkdir -p "$_tc_dir" && for _b in kraal-telemetry-statusline kraal-telemetry-collect kraal-telemetry-gc; do if [ -f "${backupDir}/telemetry-bin/$_b" ]; then cp -f "${backupDir}/telemetry-bin/$_b" "$_tc_dir/$_b" && chmod 0755 "$_tc_dir/$_b" || exit 1; elif [ -f "${backupDir}/telemetry-bin/$_b.absent" ]; then rm -f "$_tc_dir/$_b" || exit 1; fi; done`,
      remediationHint: `Restore telemetry collector binaries (kraal-telemetry-statusline, kraal-telemetry-collect, kraal-telemetry-gc) from ${normalizeHomePath(backupDir)}/telemetry-bin on the node.`,
    },
    {
      id: 'rollback-cookout',
      domain: 'cookout',
      command: cookoutRestore,
      remediationHint: `Reinstall pre-sync ${config.cookoutPackage}@${preSyncVersions.cookout ?? '<pre-sync-version>'} and verify "${config.cookoutBinary} --version".`,
    },
    {
      id: 'rollback-units',
      domain: 'units',
      command: `if [ -f "${backupDir}/${config.cookoutService}" ]; then cp -f "${backupDir}/${config.cookoutService}" "$HOME/.config/systemd/user/${config.cookoutService}" || exit 1; fi && systemctl --user daemon-reload && systemctl --user restart ${cookoutSvc}`,
      remediationHint: `Inspect and restore systemd user unit ${config.cookoutService} from ${normalizeHomePath(backupDir)} and run "systemctl --user daemon-reload && systemctl --user restart ${config.cookoutService}".`,
    },
    {
      id: 'rollback-plugins',
      domain: 'plugins',
      command: parallelWorkRestore,
      remediationHint: `Verify ${normalizeHomePath(config.parallelWorkDir)} git ref and check out the pre-sync tag/commit manually.`,
    },
    {
      id: 'rollback-kraalctl',
      domain: 'kraalctl',
      command: kraalctlRestore,
      remediationHint: `Reinstall the pre-sync kraalctl version (${preSyncVersions.kraalctl ?? 'from backup'}) on the node.`,
    },
  ];
}

async function executeFullRollback(
  node: string,
  hc: HcRunner,
  config: ResolvedNodeConfig,
  items: readonly RollbackItem[],
  mutatedDomains: ReadonlySet<RollbackItem['domain']>,
  preSyncVersions: PreSyncVersions,
  rollbackTimeoutMs: number,
): Promise<NodeSyncRollbackDetail> {
  const commands: string[] = [];
  const errors: string[] = [];
  const remediation: string[] = [];

  // Independent rollback budget: completely decoupled from the timed-out forward AbortSignal.
  const rollbackController = new AbortController();
  const rollbackTimer = setTimeout(() => {
    rollbackController.abort(new Error('Rollback timeout budget exceeded'));
  }, rollbackTimeoutMs);
  rollbackTimer.unref();

  try {
    for (const item of items) {
      commands.push(item.command);
      try {
        const res = await hc.execOnNode(node, ['sh', '-c', item.command], {
          timeoutMs: rollbackTimeoutMs,
          signal: rollbackController.signal,
        });
        if (hasExecFailed(res)) {
          const fail = describeExecFailure(res);
          errors.push(`${item.id} (${item.domain}): ${redactSecrets(fail.summary)}`);
          remediation.push(item.remediationHint);
        }
      } catch (err) {
        const detail = isAbortLikeError(err, rollbackController.signal)
          ? 'rollback command timed out'
          : 'rollback command threw an unexpected error';
        errors.push(`${item.id} (${item.domain}): ${detail}`);
        remediation.push(item.remediationHint);
      }
    }

    // Real post-rollback version verification for mutated versioned components.
    const verifyTargets: Array<{
      domain: RollbackItem['domain'];
      component: string;
      kvKey: string;
      expected: string;
      hint: string;
    }> = [];
    if (mutatedDomains.has('kraalctl') && preSyncVersions.kraalctl !== null) {
      verifyTargets.push({
        domain: 'kraalctl',
        component: 'kraalctl',
        kvKey: 'KRAALCTL_VERSION',
        expected: preSyncVersions.kraalctl,
        hint: `Reinstall kraalctl@${preSyncVersions.kraalctl} on "${node}" and confirm "kraalctl --version".`,
      });
    }
    if (mutatedDomains.has('plugins') && preSyncVersions.parallelWork !== null) {
      verifyTargets.push({
        domain: 'plugins',
        component: 'parallel-work',
        kvKey: 'PARALLEL_WORK_VERSION',
        expected: preSyncVersions.parallelWork,
        hint: `Check out ${preSyncVersions.parallelWork} in ${normalizeHomePath(config.parallelWorkDir)} on "${node}".`,
      });
    }
    if (
      config.cookoutMode === 'npm' &&
      mutatedDomains.has('cookout') &&
      preSyncVersions.cookout !== null
    ) {
      verifyTargets.push({
        domain: 'cookout',
        component: 'cookout',
        kvKey: 'COOKOUT_VERSION',
        expected: preSyncVersions.cookout,
        hint: `Reinstall ${config.cookoutPackage}@${normalizeNpmVersion(preSyncVersions.cookout)} on "${node}" and verify "${config.cookoutBinary} --version".`,
      });
    }

    if (verifyTargets.length > 0 && errors.length === 0) {
      try {
        const postProbe = await hc.execOnNode(node, ['sh', '-c', buildVersionProbeScript(config)], {
          timeoutMs: rollbackTimeoutMs,
          signal: rollbackController.signal,
        });
        if (hasExecFailed(postProbe)) {
          const fail = describeExecFailure(postProbe);
          errors.push(`verify-post-rollback: ${redactSecrets(fail.summary)}`);
          remediation.push(
            `Manually verify pre-sync component versions on "${node}" after rollback.`,
          );
        } else {
          const kv = parseKeyValues(postProbe.stdout);
          for (const check of verifyTargets) {
            const observed = sanitizePinnedOrReportedVersion(kv.get(check.kvKey));
            if (
              observed === null ||
              normalizeVersionForCompare(observed) !== normalizeVersionForCompare(check.expected)
            ) {
              errors.push(
                `verify-post-rollback (${check.component}): expected pre-sync version ${check.expected}, found ${observed ?? 'unknown'}`,
              );
              remediation.push(check.hint);
            }
          }
        }
      } catch (err) {
        const detail = isAbortLikeError(err, rollbackController.signal)
          ? 'post-rollback version verification timed out'
          : 'post-rollback version verification threw an unexpected error';
        errors.push(`verify-post-rollback: ${detail}`);
        remediation.push(
          `Manually verify pre-sync component versions on "${node}" after rollback.`,
        );
      }
    }
  } finally {
    clearTimeout(rollbackTimer);
  }

  if (errors.length === 0) {
    return {
      attempted: true,
      succeeded: true,
      commands,
    };
  }

  return {
    attempted: true,
    succeeded: false,
    commands,
    errors,
    remediation,
  };
}

export function buildPostApplyVerifyScript(config: ProbeScriptNodeConfig): string {
  const cookoutMode = config.cookoutMode ?? DEFAULT_COOKOUT_MODE;
  const cookoutBin = shellBinExpr(config.cookoutBinary);
  const cookoutSvc = shellQuote(config.cookoutService);
  const pwDir = shellPathExpr(config.parallelWorkDir);
  const claudePath = shellPathExpr(config.claudeSettingsPath);
  const agyPath = shellPathExpr(config.agySettingsPath);

  const lines: string[] = [
    'set -e',
    `node -e 'const fs=require("fs");for(const p of process.argv.slice(1)){if(fs.existsSync(p)){const d=JSON.parse(fs.readFileSync(p,"utf8"));if(!d||typeof d!=="object"||Array.isArray(d))process.exit(1);}}' ${claudePath} ${agyPath} || exit 1`,
  ];
  if (cookoutMode === 'npm') {
    lines.push(`systemctl --user is-active ${cookoutSvc} >/dev/null 2>&1 || exit 1`);
  }

  lines.push(
    'printf "VERIFY_KRAALCTL_VER=%s\\n" "$(kraalctl --version 2>/dev/null | head -n 1)"',
    `if [ -d ${pwDir}/.git ]; then`,
    `  _pw_ver=$(git -C ${pwDir} describe --tags --exact-match 2>/dev/null || git -C ${pwDir} rev-parse HEAD 2>/dev/null || true)`,
    `elif [ -f ${pwDir}/VERSION ]; then`,
    `  _pw_ver=$(head -n 1 ${pwDir}/VERSION 2>/dev/null || true)`,
    'else',
    '  _pw_ver=""',
    'fi',
    'printf "VERIFY_PW_VER=%s\\n" "$_pw_ver"',
    '_tc_bin="${KRAAL_TELEMETRY_BIN_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/kraal/telemetry/bin}/kraal-telemetry-statusline"',
    'if [ ! -x "$_tc_bin" ]; then _tc_bin="$HOME/.local/bin/kraal-telemetry-statusline"; fi',
    'if [ -x "$_tc_bin" ]; then',
    '  _tc_ver=$("$_tc_bin" --version 2>/dev/null | head -n 1 || true)',
    'else',
    '  _tc_ver=""',
    'fi',
    'printf "VERIFY_TC_VER=%s\\n" "$_tc_ver"',
  );

  if (cookoutMode === 'npm') {
    lines.push(
      `printf "VERIFY_COOKOUT_VER=%s\\n" "$(${cookoutBin} --version 2>/dev/null | head -n 1)"`,
    );
  }

  return lines.join('\n');
}

async function applySyncToNode(
  probed: ProbedNodeState,
  hc: HcRunner,
  targets: PinnedSyncTargets,
  config: ResolvedNodeConfig,
  allowIdleAgents: boolean,
  probeTimeoutMs: number,
  stepTimeoutMs: number,
  rollbackTimeoutMs: number,
  signal: AbortSignal,
): Promise<NodeSyncNodeApplyResult> {
  const node = probed.entry.node;

  if (probed.entry.error) {
    const safety = evaluateNodeSyncSafety(null, { allowIdleAgents });
    return {
      node,
      ok: false,
      steps: [],
      safety,
      error: {
        code: safety.code ?? NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_STATE,
        message: safety.message ?? 'Node is unreachable; refusing to apply sync.',
      },
    };
  }

  // 1. Fail-closed safety guard BEFORE any mutation (plugins, configs, CLIs, units).
  let safetyRes: HcExecResult;
  try {
    safetyRes = await hc.execOnNode(node, ['sh', '-c', buildSafetyProbeScript(config)], {
      timeoutMs: probeTimeoutMs,
      signal,
    });
  } catch {
    const safety = evaluateNodeSyncSafety(null, { allowIdleAgents });
    return {
      node,
      ok: false,
      steps: [],
      safety,
      error: {
        code: safety.code ?? NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_STATE,
        message: safety.message ?? 'Failed to probe node safety state.',
      },
    };
  }

  const snapshot = hasExecFailed(safetyRes) ? null : parseSafetySnapshot(safetyRes.stdout);
  const safety = evaluateNodeSyncSafety(snapshot, {
    allowIdleAgents,
    ...(probed.homeDir !== undefined ? { homeDir: probed.homeDir } : {}),
  });

  if (!safety.safe) {
    return {
      node,
      ok: false,
      steps: [],
      safety,
      error: {
        code: safety.code ?? NODE_SYNC_ERROR_CODES.SAFETY_UNREADABLE_STATE,
        message: safety.message ?? 'Node failed fail-closed safety checks.',
      },
    };
  }

  // 2. Prepare sanitized allow-listed portable profile (preserving all node-local keys on disk).
  const sanitizedProfile = sanitizePortableHarnessProfile(targets.portableProfile);
  const profileMerge = mergePortableHarnessProfiles({
    ...(probed.existingClaude !== undefined ? { existingClaude: probed.existingClaude } : {}),
    ...(probed.existingAgy !== undefined ? { existingAgy: probed.existingAgy } : {}),
    incomingProfile: targets.portableProfile,
  });

  const componentByName = new Map(probed.entry.components.map((c) => [c.component, c]));
  const preSyncVersions: PreSyncVersions = {
    kraalctl: componentByName.get('kraalctl')?.currentVersion ?? null,
    parallelWork: componentByName.get('parallel-work')?.currentVersion ?? null,
    cookout: componentByName.get('cookout')?.currentVersion ?? null,
  };

  const steps: PlanStep[] = [];
  const backupDir = '$HOME/.cache/kraal-sync-backup';
  const cookoutBin = shellBinExpr(config.cookoutBinary);
  const cookoutSvc = shellQuote(config.cookoutService);
  const pwDir = shellPathExpr(config.parallelWorkDir);
  const claudePath = shellPathExpr(config.claudeSettingsPath);
  const agyPath = shellPathExpr(config.agySettingsPath);

  // 3. Snapshot pre-sync state before any mutation.
  const snapshotParts = [
    `mkdir -p "${backupDir}"`,
    `rm -f "${backupDir}/claude-settings.json" "${backupDir}/claude-settings.absent" "${backupDir}/agy-settings.json" "${backupDir}/agy-settings.absent"`,
    `rm -rf "${backupDir}/telemetry-bin" && mkdir -p "${backupDir}/telemetry-bin"`,
    `if [ -f ${claudePath} ]; then cp -f ${claudePath} "${backupDir}/claude-settings.json"; else : > "${backupDir}/claude-settings.absent"; fi`,
    `if [ -f ${agyPath} ]; then cp -f ${agyPath} "${backupDir}/agy-settings.json"; else : > "${backupDir}/agy-settings.absent"; fi`,
    `{ _tc_dir="\${KRAAL_TELEMETRY_BIN_DIR:-\${XDG_DATA_HOME:-$HOME/.local/share}/kraal/telemetry/bin}"; for _b in kraal-telemetry-statusline kraal-telemetry-collect kraal-telemetry-gc; do if [ -f "$_tc_dir/$_b" ]; then cp -f "$_tc_dir/$_b" "${backupDir}/telemetry-bin/$_b" || exit 1; else : > "${backupDir}/telemetry-bin/$_b.absent"; fi; done; }`,
    `git -C ${pwDir} rev-parse HEAD > "${backupDir}/parallel-work.ref" 2>/dev/null || true`,
    `command -v kraalctl >/dev/null 2>&1 && cp -f "$(command -v kraalctl)" "${backupDir}/kraalctl.bin" || true`,
  ];
  if (config.cookoutMode === 'npm') {
    snapshotParts.push(
      `test -f "$HOME/.config/systemd/user/${config.cookoutService}" && cp -f "$HOME/.config/systemd/user/${config.cookoutService}" "${backupDir}/${config.cookoutService}" || true`,
      `command -v ${cookoutBin} >/dev/null 2>&1 && cp -f "$(command -v ${cookoutBin})" "${backupDir}/cookout.bin" || true`,
    );
  }
  const snapshotCmd = snapshotParts.join(' && ');

  let snapshotRes: HcExecResult;
  try {
    snapshotRes = await hc.execOnNode(node, ['sh', '-c', snapshotCmd], {
      timeoutMs: probeTimeoutMs,
      signal,
    });
  } catch (err) {
    const detail = isAbortLikeError(err, signal)
      ? 'pre-sync snapshot timed out'
      : 'pre-sync snapshot threw an unexpected error';
    steps.push({
      id: 'snapshot-pre-sync',
      description: 'Snapshot pre-sync configs, units, plugins, and CLI versions',
      status: 'failed',
      command: snapshotCmd,
      details: [detail],
    });
    return {
      node,
      ok: false,
      steps,
      safety,
      profileMerge: {
        appliedKeys: profileMerge.appliedKeys,
        strippedKeys: profileMerge.strippedKeys,
        changed: profileMerge.changed,
      },
      error: {
        code: NODE_SYNC_ERROR_CODES.SYNC_SNAPSHOT_FAILED,
        message: `Pre-sync snapshot failed on "${node}": ${detail}`,
      },
    };
  }
  if (hasExecFailed(snapshotRes)) {
    const fail = describeExecFailure(snapshotRes);
    steps.push({
      id: 'snapshot-pre-sync',
      description: 'Snapshot pre-sync configs, units, plugins, and CLI versions',
      status: 'failed',
      command: snapshotCmd,
      details: [redactSecrets(fail.summary)],
    });
    return {
      node,
      ok: false,
      steps,
      safety,
      profileMerge: {
        appliedKeys: profileMerge.appliedKeys,
        strippedKeys: profileMerge.strippedKeys,
        changed: profileMerge.changed,
      },
      error: {
        code: NODE_SYNC_ERROR_CODES.SYNC_SNAPSHOT_FAILED,
        message: `Pre-sync snapshot failed on "${node}": ${redactSecrets(fail.summary)}`,
      },
    };
  }

  steps.push({
    id: 'snapshot-pre-sync',
    description: 'Snapshot pre-sync configs, units, plugins, and CLI versions',
    status: 'applied',
    command: snapshotCmd,
  });

  const rollbackItems = buildRollbackItems(config, preSyncVersions);
  const rollbackByDomain = new Map(rollbackItems.map((item) => [item.domain, item]));

  // 4. Execute planned mutations.
  const plannedSteps: Array<{
    id: string;
    component: string;
    description: string;
    needed: boolean;
    skippedReason?: string;
    command: string;
    rollbackCommand: string;
    rollbackDomains: ReadonlyArray<RollbackItem['domain']>;
  }> = [
    {
      id: 'sync-kraalctl',
      component: 'kraalctl',
      description: `Sync kraalctl to pinned version ${targets.kraalctl}`,
      needed: componentByName.get('kraalctl')?.status !== 'upToDate',
      command: `npm install -g ${shellQuote(`kraalctl@${targets.kraalctl}`)}`,
      rollbackCommand: rollbackByDomain.get('kraalctl')!.command,
      rollbackDomains: ['kraalctl'],
    },
    {
      id: 'sync-parallel-work',
      component: 'parallel-work',
      description: `Sync parallel-work plugin to pinned ref ${targets.parallelWork}`,
      needed: componentByName.get('parallel-work')?.status !== 'upToDate',
      command: `git -C ${pwDir} fetch --tags origin && git -C ${pwDir} checkout ${shellQuote(targets.parallelWork)}`,
      rollbackCommand: rollbackByDomain.get('plugins')!.command,
      rollbackDomains: ['plugins'],
    },
    {
      id: 'sync-telemetry-collector',
      component: 'telemetry-collector',
      description: `Sync telemetry collector to pinned version ${targets.telemetryCollector}`,
      needed: componentByName.get('telemetry-collector')?.status !== 'upToDate',
      command: `_kbin=$(command -v kraalctl 2>/dev/null) && _kreal=$(readlink -f "$_kbin" 2>/dev/null || printf "%s" "$_kbin") && _pkg_root=$(dirname "$(dirname "$(dirname "$_kreal")")") && _installer="$_pkg_root/scripts/telemetry/install.sh"; if [ ! -f "$_installer" ]; then _npm_root=$(npm root -g 2>/dev/null || true); _installer="$_npm_root/kraalctl/scripts/telemetry/install.sh"; fi; test -f "$_installer" && command -v bash >/dev/null 2>&1 && bash "$_installer"`,
      rollbackCommand: `${rollbackByDomain.get('telemetry')!.command} && ${rollbackByDomain.get('configs')!.command}`,
      rollbackDomains: ['telemetry', 'configs'],
    },
    {
      id: 'sync-cookout',
      component: 'cookout',
      description:
        config.cookoutMode === 'external'
          ? `Cookout (${config.cookoutBinary}) is externally managed — skipping install and service restart`
          : `Sync ${config.cookoutPackage} (${config.cookoutBinary}) & ${config.cookoutService} to pinned version ${targets.cookout}`,
      needed: config.cookoutMode === 'npm' && componentByName.get('cookout')?.status !== 'upToDate',
      ...(config.cookoutMode === 'external'
        ? { skippedReason: 'externally managed (cookoutMode=external)' }
        : {}),
      command: `npm install -g ${shellQuote(`${config.cookoutPackage}@${normalizeNpmVersion(targets.cookout)}`)} && systemctl --user daemon-reload && systemctl --user restart ${cookoutSvc}`,
      rollbackCommand: rollbackByDomain.get('cookout')!.command,
      rollbackDomains: ['cookout', 'units'],
    },
    {
      id: 'sync-portable-profile',
      component: 'portable-profile',
      description: 'Merge allow-listed portable claude/agy profile (preserving node-local keys)',
      needed:
        componentByName.get('portable-profile')?.status !== 'upToDate' || profileMerge.changed,
      command: [
        'node -e',
        shellQuote(
          'const fs=require("fs");const path=require("path");const isObj=(v)=>typeof v==="object"&&v!==null&&!Array.isArray(v);const payload=JSON.parse(process.argv[1]);const mergeFile=(file,patch)=>{if(!patch)return;let cur={};let target=file;let mode=0o600;let exists=false;try{fs.lstatSync(file);exists=true;}catch(e){if(!e||e.code!=="ENOENT"){process.stderr.write("settings stat failed\\n");process.exit(1);}}if(exists){try{target=fs.realpathSync(file);mode=fs.statSync(target).mode&0o777;const raw=JSON.parse(fs.readFileSync(target,"utf8"));if(!isObj(raw)){process.stderr.write("settings root is not a JSON object\\n");process.exit(1);}cur=raw;}catch{process.stderr.write("settings read or parse failed\\n");process.exit(1);}}const next={...cur};if(typeof patch.disableClaudeAiConnectors==="boolean")next.disableClaudeAiConnectors=patch.disableClaudeAiConnectors;if(typeof patch.autoMode==="boolean"){next.autoMode=isObj(cur.autoMode)?{...cur.autoMode,enabled:patch.autoMode}:patch.autoMode;}if(isObj(patch.permissions)){const curPerms=isObj(cur.permissions)?cur.permissions:{};const nextPerms={...curPerms};for(const [k,v] of Object.entries(patch.permissions)){if((k==="allow"||k==="deny"||k==="ask")&&Array.isArray(v)){const existing=Array.isArray(curPerms[k])?[...curPerms[k]]:[];const seen=new Set(existing.filter((x)=>typeof x==="string"));for(const entry of v){if(typeof entry==="string"&&!seen.has(entry)){existing.push(entry);seen.add(entry);}}nextPerms[k]=existing;}else{nextPerms[k]=v;}}next.permissions=nextPerms;}const dir=path.dirname(target);fs.mkdirSync(dir,{recursive:true});const tmp=path.join(dir,path.basename(target)+".kraal-tmp."+process.pid);try{fs.writeFileSync(tmp,JSON.stringify(next,null,2)+"\\n",{encoding:"utf8",mode});fs.chmodSync(tmp,mode);fs.renameSync(tmp,target);}catch(e){try{fs.unlinkSync(tmp);}catch{}throw e;}};mergeFile(process.argv[2],payload.claude);mergeFile(process.argv[3],payload.agy);',
        ),
        shellQuote(JSON.stringify(sanitizedProfile.profile)),
        claudePath,
        agyPath,
      ].join(' '),
      rollbackCommand: rollbackByDomain.get('configs')!.command,
      rollbackDomains: ['configs'],
    },
  ];

  let failedStep: { id: string; summary: string; isVerify: boolean } | null = null;
  const mutatedDomains = new Set<RollbackItem['domain']>();
  const mutatedComponents = new Set<string>();

  for (const step of plannedSteps) {
    if (!step.needed) {
      steps.push({
        id: step.id,
        description: step.description,
        status: step.skippedReason ? 'skipped' : 'already_satisfied',
        ...(step.skippedReason ? { details: [step.skippedReason] } : {}),
      });
      continue;
    }

    for (const domain of step.rollbackDomains) {
      mutatedDomains.add(domain);
    }
    mutatedComponents.add(step.component);

    let res: HcExecResult;
    try {
      res = await hc.execOnNode(node, ['sh', '-c', step.command], {
        timeoutMs: stepTimeoutMs,
        signal,
      });
    } catch (err) {
      const summary = isAbortLikeError(err, signal)
        ? `step timed out or aborted (${step.id})`
        : `step threw an unexpected error (${step.id})`;
      steps.push({
        id: step.id,
        description: step.description,
        status: 'failed',
        command: step.command,
        rollbackCommand: step.rollbackCommand,
        details: [summary],
      });
      failedStep = { id: step.id, summary, isVerify: false };
      break;
    }

    if (hasExecFailed(res)) {
      const fail = describeExecFailure(res);
      steps.push({
        id: step.id,
        description: step.description,
        status: 'failed',
        command: step.command,
        rollbackCommand: step.rollbackCommand,
        details: [redactSecrets(fail.summary)],
      });
      failedStep = { id: step.id, summary: redactSecrets(fail.summary), isVerify: false };
      break;
    }

    steps.push({
      id: step.id,
      description: step.description,
      status: 'applied',
      command: step.command,
      rollbackCommand: step.rollbackCommand,
    });
  }

  // 5. Post-sync verification (when all apply steps succeeded).
  if (failedStep === null) {
    const verifyCmd = buildPostApplyVerifyScript(config);

    let verifyRes: HcExecResult | null = null;
    try {
      verifyRes = await hc.execOnNode(node, ['sh', '-c', verifyCmd], {
        timeoutMs: probeTimeoutMs,
        signal,
      });
    } catch (err) {
      const summary = isAbortLikeError(err, signal)
        ? 'post-sync verification timed out'
        : 'post-sync verification threw an unexpected error';
      steps.push({
        id: 'verify-post-sync',
        description: 'Verify post-sync CLI versions, service health, and settings JSON validity',
        status: 'failed',
        command: verifyCmd,
        details: [summary],
      });
      failedStep = { id: 'verify-post-sync', summary, isVerify: true };
    }

    if (failedStep === null && verifyRes !== null) {
      if (hasExecFailed(verifyRes)) {
        const fail = describeExecFailure(verifyRes);
        steps.push({
          id: 'verify-post-sync',
          description: 'Verify post-sync CLI versions, service health, and settings JSON validity',
          status: 'failed',
          command: verifyCmd,
          details: [redactSecrets(fail.summary)],
        });
        failedStep = {
          id: 'verify-post-sync',
          summary: redactSecrets(fail.summary),
          isVerify: true,
        };
      } else {
        // Real post-apply version verification for every mutated versioned component.
        const kv = parseKeyValues(verifyRes.stdout);
        const mismatches: string[] = [];
        const versionChecks: Array<{
          component: string;
          kvKey: string;
          target: string;
        }> = [
          { component: 'kraalctl', kvKey: 'VERIFY_KRAALCTL_VER', target: targets.kraalctl },
          {
            component: 'parallel-work',
            kvKey: 'VERIFY_PW_VER',
            target: targets.parallelWork,
          },
          {
            component: 'telemetry-collector',
            kvKey: 'VERIFY_TC_VER',
            target: targets.telemetryCollector,
          },
          ...(config.cookoutMode === 'npm'
            ? [
                {
                  component: 'cookout',
                  kvKey: 'VERIFY_COOKOUT_VER',
                  target: targets.cookout,
                },
              ]
            : []),
        ];

        for (const check of versionChecks) {
          if (!mutatedComponents.has(check.component)) {
            continue;
          }
          const observed = sanitizePinnedOrReportedVersion(kv.get(check.kvKey));
          if (observed === null || !versionSatisfiesTarget(observed, check.target, true)) {
            mismatches.push(
              `${check.component}: expected ${check.target}, found ${observed ?? 'unknown'}`,
            );
          }
        }

        if (mismatches.length > 0) {
          const summary = `post-sync version mismatch (${mismatches.join('; ')})`;
          steps.push({
            id: 'verify-post-sync',
            description:
              'Verify post-sync CLI versions, service health, and settings JSON validity',
            status: 'failed',
            command: verifyCmd,
            details: [summary],
          });
          failedStep = { id: 'verify-post-sync', summary, isVerify: true };
        } else {
          steps.push({
            id: 'verify-post-sync',
            description:
              'Verify post-sync CLI versions, service health, and settings JSON validity',
            status: 'applied',
            command: verifyCmd,
          });
        }
      }
    }
  }

  // 6. Automatic rollback for mutated domains on apply or post-sync verification failure.
  if (failedStep !== null) {
    const activeRollbackItems = rollbackItems.filter((item) => mutatedDomains.has(item.domain));
    const rollback = await executeFullRollback(
      node,
      hc,
      config,
      activeRollbackItems,
      mutatedDomains,
      preSyncVersions,
      rollbackTimeoutMs,
    );
    const errorCode = !rollback.succeeded
      ? NODE_SYNC_ERROR_CODES.SYNC_ROLLBACK_FAILED
      : failedStep.isVerify
        ? NODE_SYNC_ERROR_CODES.SYNC_VERIFY_FAILED
        : NODE_SYNC_ERROR_CODES.SYNC_APPLY_FAILED;
    const message = !rollback.succeeded
      ? `Sync failed at "${failedStep.id}" (${failedStep.summary}) AND rollback partially failed (${rollback.errors?.length ?? 0} error(s)). Manual operator remediation required.`
      : `Sync failed at "${failedStep.id}" (${failedStep.summary}); full rollback to pre-sync state succeeded.`;

    return {
      node,
      ok: false,
      steps,
      safety,
      profileMerge: {
        appliedKeys: profileMerge.appliedKeys,
        strippedKeys: profileMerge.strippedKeys,
        changed: profileMerge.changed,
      },
      rollback,
      error: {
        code: errorCode,
        message,
      },
    };
  }

  return {
    node,
    ok: true,
    steps,
    safety,
    profileMerge: {
      appliedKeys: profileMerge.appliedKeys,
      strippedKeys: profileMerge.strippedKeys,
      changed: profileMerge.changed,
    },
  };
}

export async function runNodeSync(
  hc: HcRunner,
  options: RunNodeSyncOptions,
): Promise<NodeSyncReport> {
  const now = options.now ?? (() => new Date());
  const checkedAt = now().toISOString();
  const startedAt = performance.now();
  const mode: LifecycleMode = options.apply ? 'apply' : 'dry-run';

  const makeErrorReport = (code: string, message: string, exitCode: number): NodeSyncReport => ({
    ok: false,
    schemaVersion: LIFECYCLE_SCHEMA_VERSION,
    command: 'node sync',
    mode,
    updatePolicy: DEFAULT_UPDATE_POLICY,
    checkedAt,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    nodes: [],
    error: { code, message },
    exitCode,
  });

  // 1. Target validation: require either <node> OR --all (never neither, never both).
  const hasNode = options.node !== undefined && options.node.trim().length > 0;
  if (hasNode && options.all) {
    return makeErrorReport(
      NODE_SYNC_ERROR_CODES.INVALID_ARGUMENTS,
      'Specify either a target <node> or --all, not both.',
      2,
    );
  }
  if (!hasNode && !options.all) {
    return makeErrorReport(
      NODE_SYNC_ERROR_CODES.INVALID_ARGUMENTS,
      'Missing sync target: specify either <node> or --all.',
      2,
    );
  }
  if (hasNode && !isValidNodeName(options.node!)) {
    return makeErrorReport(
      NODE_SYNC_ERROR_CODES.INVALID_ARGUMENTS,
      `Invalid node name "${redactSecrets(options.node!)}".`,
      2,
    );
  }

  // 2. Validate pinned sync targets (reject local working trees & mutable refs).
  const targets = options.targets ?? DEFAULT_PINNED_SYNC_TARGETS;
  const targetValidation = validatePinnedSyncTargets(targets);
  if (!targetValidation.ok) {
    return makeErrorReport(targetValidation.error.code, targetValidation.error.message, 1);
  }

  const defaultTotalBudgetMs = options.apply
    ? DEFAULT_SYNC_TOTAL_TIMEOUT_MS
    : DEFAULT_SYNC_PROBE_TIMEOUT_MS * 2;
  const totalTimeoutMs = resolveTimeoutMs(options.totalTimeoutMs, defaultTotalBudgetMs);
  const probeTimeoutMs = Math.min(
    resolveTimeoutMs(options.perNodeTimeoutMs, DEFAULT_SYNC_PROBE_TIMEOUT_MS),
    totalTimeoutMs,
  );
  const stepTimeoutMs = Math.min(
    resolveTimeoutMs(
      options.stepTimeoutMs ?? options.perNodeTimeoutMs,
      options.apply ? DEFAULT_SYNC_STEP_TIMEOUT_MS : DEFAULT_SYNC_PROBE_TIMEOUT_MS,
    ),
    totalTimeoutMs,
  );
  const rollbackTimeoutMs = resolveTimeoutMs(
    options.rollbackTimeoutMs,
    DEFAULT_SYNC_ROLLBACK_TIMEOUT_MS,
  );
  const totalDeadlineMs = startedAt + totalTimeoutMs;

  if (options.signal?.aborted) {
    return makeErrorReport(
      NODE_SYNC_ERROR_CODES.PROBE_TIMEOUT,
      'Node sync request was aborted.',
      1,
    );
  }

  const totalController = new AbortController();
  const onCallerAbort = () => totalController.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });
  const totalTimer = setTimeout(() => {
    totalController.abort(new Error('Total node sync timeout budget exceeded'));
  }, totalTimeoutMs);
  totalTimer.unref();

  try {
    let targetNodeNames: string[] = [];
    let hcMachinesByName = new Map<string, HcMachine>();
    const registryConfigsByNode = new Map<string, NodeSyncNodeConfig>();

    if (options.all) {
      const preflight = await preflightFleet(hc, {
        ...(options.registry !== undefined ? { registry: options.registry } : {}),
        ...(options.nodesFile !== undefined ? { nodesFile: options.nodesFile } : {}),
        timeoutMs: totalTimeoutMs,
        signal: totalController.signal,
      });
      if (!preflight.ok) {
        return makeErrorReport(preflight.error.code, preflight.error.message, 1);
      }
      targetNodeNames = preflight.registeredNodes.map((n) => n.name);
      for (const entry of preflight.registeredNodes) {
        registryConfigsByNode.set(entry.name, registryEntryToNodeConfig(entry));
      }
      hcMachinesByName = preflight.hcMachinesByName;
    } else {
      const targetNode = options.node!;
      targetNodeNames = [targetNode];

      // Load per-node config from nodes.json when present (or explicit registry / nodesFile).
      const registryResult =
        options.registry !== undefined
          ? validateNodeRegistry(options.registry)
          : await loadNodeRegistry(
              options.nodesFile !== undefined ? { nodesFile: options.nodesFile } : {},
            );
      if (registryResult.ok) {
        for (const entry of registryResult.registry.nodes) {
          registryConfigsByNode.set(entry.name, registryEntryToNodeConfig(entry));
        }
      } else if (
        registryResult.error.code !== NODE_REGISTRY_ERROR_CODES.MISSING ||
        options.nodesFile !== undefined
      ) {
        return makeErrorReport(registryResult.error.code, registryResult.error.message, 1);
      }

      let lsRes: HcExecResult;
      try {
        lsRes = await hc.machineLs({
          timeoutMs: probeTimeoutMs,
          signal: totalController.signal,
        });
      } catch {
        return makeErrorReport('HC_EXEC_FAILED', 'Failed to invoke hc machine ls.', 1);
      }
      if (isMissingHcBinary(lsRes)) {
        return makeErrorReport(
          'HC_MISSING',
          'The hc binary is not installed or not found on PATH.',
          1,
        );
      }
      if (lsRes.timedOut || lsRes.aborted || totalController.signal.aborted) {
        return makeErrorReport(
          NODE_SYNC_ERROR_CODES.PROBE_TIMEOUT,
          'Timed out while listing nodes via hc.',
          1,
        );
      }
      const hcErr = detectHcError(lsRes);
      if (hcErr) {
        const safeKind = sanitizeToken(hcErr.kind) ?? 'unknown_error';
        return makeErrorReport(
          'HC_ERROR_PAYLOAD',
          `hc returned an error payload (${safeKind}).`,
          1,
        );
      }
      if (lsRes.exitCode !== 0) {
        return makeErrorReport(
          'HC_EXEC_FAILED',
          `hc machine ls failed with exit code ${lsRes.exitCode}.`,
          1,
        );
      }
      const parsed = parseMachineList(lsRes.stdout);
      if (!parsed.ok) {
        return makeErrorReport(
          'HC_INVALID_OUTPUT',
          'Failed to parse JSON output from hc machine ls.',
          1,
        );
      }
      for (const machine of parsed.machines) {
        if (typeof machine.name === 'string' && machine.name.length > 0) {
          hcMachinesByName.set(machine.name, machine);
        }
      }
    }

    // Validate per-node configs (nodes.json merged with caller overrides) before probing/mutating.
    const resolvedConfigs = new Map<string, ResolvedNodeConfig>();
    for (const nodeName of targetNodeNames) {
      const merged = mergeNodeConfigSources(
        registryConfigsByNode.get(nodeName),
        options.nodeConfigs?.[nodeName],
      );
      const cfg = resolveNodeConfig(nodeName, merged ? { [nodeName]: merged } : undefined);
      if (!cfg.ok) {
        return makeErrorReport(cfg.error.code, cfg.error.message, 1);
      }
      resolvedConfigs.set(nodeName, cfg.config);
    }

    // Probe all target nodes in parallel; offline nodes never block remaining nodes.
    const probedNodes = await Promise.all(
      targetNodeNames.map((nodeName) =>
        probeNodeDrift(
          nodeName,
          hcMachinesByName.get(nodeName),
          hc,
          targets,
          resolvedConfigs.get(nodeName)!,
          probeTimeoutMs,
          totalDeadlineMs,
          totalController.signal,
        ),
      ),
    );

    const nodes = probedNodes.map((p) => p.entry);

    if (!options.apply) {
      return {
        ok: true,
        schemaVersion: LIFECYCLE_SCHEMA_VERSION,
        command: 'node sync',
        mode: 'dry-run',
        updatePolicy: DEFAULT_UPDATE_POLICY,
        checkedAt,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        nodes,
        exitCode: 0,
      };
    }

    // Apply sequentially per node so each node's safety evaluation, snapshot, and rollback are isolated.
    const applyResults: NodeSyncNodeApplyResult[] = [];
    for (const probed of probedNodes) {
      const result = await applySyncToNode(
        probed,
        hc,
        targets,
        resolvedConfigs.get(probed.entry.node)!,
        options.allowIdleAgents,
        probeTimeoutMs,
        stepTimeoutMs,
        rollbackTimeoutMs,
        totalController.signal,
      );
      applyResults.push(result);
    }

    const firstFailure = applyResults.find((r) => !r.ok);
    const allOk = firstFailure === undefined;

    return {
      ok: allOk,
      schemaVersion: LIFECYCLE_SCHEMA_VERSION,
      command: 'node sync',
      mode: 'apply',
      updatePolicy: DEFAULT_UPDATE_POLICY,
      checkedAt,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      nodes,
      applyResults,
      ...(firstFailure?.error !== undefined ? { error: firstFailure.error } : {}),
      exitCode: allOk ? 0 : 1,
    };
  } finally {
    clearTimeout(totalTimer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}
