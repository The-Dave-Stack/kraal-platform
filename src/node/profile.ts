import { createHash } from 'node:crypto';

import type {
  PortableAgyProfile,
  PortableClaudeProfile,
  PortableHarnessProfile,
} from './lifecycle-types.js';

export const CLAUDE_PERMISSIONS_ALLOWED_MODES = new Set([
  'auto',
  'default',
  'acceptEdits',
  'plan',
  'dontAsk',
]);

export const CLAUDE_ALLOWED_PERMISSION_KEYS = new Set(['defaultMode', 'allow', 'deny', 'ask']);

export const CLAUDE_ALLOWED_TOP_LEVEL_KEYS = new Set([
  'disableClaudeAiConnectors',
  'autoMode',
  'permissions',
]);

export const AGY_ALLOWED_TOP_LEVEL_KEYS = new Set(['autoMode']);

const DISALLOWED_VALUE_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]+\b/,
  /\bgithub_pat_[A-Za-z0-9_]+\b/,
  /\bsk-[A-Za-z0-9_-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]+\b/i,
  /\bCOOKOUT_SESSION\b/i,
  /\.config\/cookout\/credentials/i,
  /(?:^|[/\\])\.env(?:\.|$)/i,
  /\.env\b/i,
  /\/(?:home|Users)\/[^/\s'",;)}\]]+/i,
  /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|auth[_-]?token|password|passwd)\s*[:=]/i,
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function containsDisallowedValue(value: unknown): boolean {
  if (typeof value === 'string') {
    return DISALLOWED_VALUE_PATTERNS.some((pattern) => pattern.test(value));
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsDisallowedValue(item));
  }
  if (isPlainObject(value)) {
    return Object.entries(value).some(
      ([k, v]) => containsDisallowedValue(k) || containsDisallowedValue(v),
    );
  }
  return false;
}

function cloneJsonValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function canonicalizeForHash(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForHash(item));
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalizeForHash(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

export interface SanitizedHarnessProfileResult {
  profile: PortableHarnessProfile;
  appliedKeys: string[];
  strippedKeys: string[];
}

export interface SettingsMergeResult {
  merged: Record<string, unknown>;
  appliedKeys: string[];
  strippedKeys: string[];
  changed: boolean;
}

export interface MergePortableHarnessProfilesInput {
  existingClaude?: Record<string, unknown>;
  existingAgy?: Record<string, unknown>;
  incomingProfile: unknown;
}

export interface MergePortableHarnessProfilesResult {
  claude: SettingsMergeResult;
  agy: SettingsMergeResult;
  appliedKeys: string[];
  strippedKeys: string[];
  changed: boolean;
}

function sanitizeStringArray(
  raw: unknown,
  keyPath: string,
  strippedKeys: string[],
): string[] | undefined {
  if (!Array.isArray(raw)) {
    strippedKeys.push(keyPath);
    return undefined;
  }
  const clean: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (typeof entry !== 'string' || entry.trim().length === 0 || containsDisallowedValue(entry)) {
      strippedKeys.push(`${keyPath}[${i}]`);
      continue;
    }
    clean.push(entry);
  }
  return clean;
}

function sanitizeClaudePermissions(
  raw: unknown,
  prefix: string,
  appliedKeys: string[],
  strippedKeys: string[],
): Record<string, unknown> | undefined {
  if (!isPlainObject(raw)) {
    strippedKeys.push(`${prefix}.permissions`);
    return undefined;
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const keyPath = `${prefix}.permissions.${key}`;
    if (!CLAUDE_ALLOWED_PERMISSION_KEYS.has(key)) {
      strippedKeys.push(keyPath);
      continue;
    }

    if (key === 'defaultMode') {
      if (
        typeof value === 'string' &&
        CLAUDE_PERMISSIONS_ALLOWED_MODES.has(value) &&
        !containsDisallowedValue(value)
      ) {
        sanitized[key] = value;
        appliedKeys.push(keyPath);
      } else {
        strippedKeys.push(keyPath);
      }
      continue;
    }

    const list = sanitizeStringArray(value, keyPath, strippedKeys);
    if (list !== undefined) {
      sanitized[key] = list;
      appliedKeys.push(keyPath);
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function sanitizeClaudeProfile(
  raw: unknown,
  prefix: string,
  appliedKeys: string[],
  strippedKeys: string[],
): PortableClaudeProfile {
  const sanitized: PortableClaudeProfile = {
    disableClaudeAiConnectors: true,
  };
  let explicitConnectors = false;

  if (isPlainObject(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      const keyPath = `${prefix}.${key}`;
      if (!CLAUDE_ALLOWED_TOP_LEVEL_KEYS.has(key)) {
        strippedKeys.push(keyPath);
        continue;
      }

      if (key === 'disableClaudeAiConnectors') {
        if (typeof value === 'boolean') {
          sanitized.disableClaudeAiConnectors = value;
          explicitConnectors = true;
          appliedKeys.push(keyPath);
        } else {
          strippedKeys.push(keyPath);
        }
        continue;
      }

      if (key === 'autoMode') {
        if (typeof value === 'boolean') {
          sanitized.autoMode = value;
          appliedKeys.push(keyPath);
        } else if (isPlainObject(value)) {
          // Only allow a boolean `enabled` flag inside object autoMode; strip node-local
          // keys such as `environment` or any unknown/secret fields.
          for (const [subKey, subVal] of Object.entries(value)) {
            const subPath = `${keyPath}.${subKey}`;
            if (subKey === 'enabled' && typeof subVal === 'boolean') {
              sanitized.autoMode = subVal;
              appliedKeys.push(keyPath);
            } else {
              strippedKeys.push(subPath);
            }
          }
        } else {
          strippedKeys.push(keyPath);
        }
        continue;
      }

      if (key === 'permissions') {
        const cleanPerms = sanitizeClaudePermissions(value, prefix, appliedKeys, strippedKeys);
        if (cleanPerms !== undefined) {
          sanitized.permissions = cleanPerms;
        }
      }
    }
  } else if (raw !== undefined) {
    strippedKeys.push(prefix);
  }

  if (!explicitConnectors) {
    appliedKeys.push(`${prefix}.disableClaudeAiConnectors`);
  }

  return sanitized;
}

function sanitizeAgyProfile(
  raw: unknown,
  prefix: string,
  appliedKeys: string[],
  strippedKeys: string[],
): PortableAgyProfile | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    strippedKeys.push(prefix);
    return undefined;
  }

  const sanitized: PortableAgyProfile = {};
  for (const [key, value] of Object.entries(raw)) {
    const keyPath = `${prefix}.${key}`;
    if (!AGY_ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      strippedKeys.push(keyPath);
      continue;
    }

    if (key === 'autoMode') {
      if (typeof value === 'boolean') {
        sanitized.autoMode = value;
        appliedKeys.push(keyPath);
      } else {
        strippedKeys.push(keyPath);
      }
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

/**
 * Strictly allow-lists portable, non-secret keys from an untrusted harness profile.
 * Never echoes secret values in `strippedKeys` — only key paths.
 */
export function sanitizePortableHarnessProfile(
  incomingProfile: unknown,
): SanitizedHarnessProfileResult {
  const appliedKeys: string[] = [];
  const strippedKeys: string[] = [];

  if (!isPlainObject(incomingProfile)) {
    if (incomingProfile !== undefined) {
      strippedKeys.push('<root>');
    }
    const defaultClaude = sanitizeClaudeProfile(undefined, 'claude', appliedKeys, strippedKeys);
    return {
      profile: { claude: defaultClaude },
      appliedKeys,
      strippedKeys,
    };
  }

  for (const key of Object.keys(incomingProfile)) {
    if (key !== 'claude' && key !== 'agy') {
      strippedKeys.push(key);
    }
  }

  const claude = sanitizeClaudeProfile(
    incomingProfile['claude'],
    'claude',
    appliedKeys,
    strippedKeys,
  );
  const agy = sanitizeAgyProfile(incomingProfile['agy'], 'agy', appliedKeys, strippedKeys);

  return {
    profile: {
      claude,
      ...(agy !== undefined ? { agy } : {}),
    },
    appliedKeys,
    strippedKeys,
  };
}

/**
 * Computes a deterministic short version hash for a sanitized portable harness profile.
 */
export function computePortableProfileVersion(profile: PortableHarnessProfile): string {
  const canonical = JSON.stringify(canonicalizeForHash(profile));
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 12);
  return `profile-${digest}`;
}

/**
 * Non-destructively merges allow-listed Claude Code portable settings into existing
 * node settings. Preserves all node-local keys (e.g. `autoMode.environment`, `statusLine`,
 * `hooks`, `mcpproxy`, custom Cookout wrapper paths, and unknown local keys).
 */
export function mergeClaudeSettings(
  existingSettings: Record<string, unknown>,
  incomingClaude: unknown,
): SettingsMergeResult {
  const appliedKeys: string[] = [];
  const strippedKeys: string[] = [];
  const clean = sanitizeClaudeProfile(incomingClaude, 'claude', appliedKeys, strippedKeys);

  const merged: Record<string, unknown> = cloneJsonValue(existingSettings);

  if (clean.disableClaudeAiConnectors !== undefined) {
    merged['disableClaudeAiConnectors'] = clean.disableClaudeAiConnectors;
  }

  if (clean.autoMode !== undefined) {
    const existingAutoMode = merged['autoMode'];
    if (isPlainObject(existingAutoMode)) {
      // Preserve existing node-local autoMode keys (such as autoMode.environment).
      merged['autoMode'] = {
        ...existingAutoMode,
        enabled: clean.autoMode,
      };
    } else {
      merged['autoMode'] = clean.autoMode;
    }
  }

  if (clean.permissions !== undefined) {
    const existingPerms = merged['permissions'];
    if (isPlainObject(existingPerms)) {
      const nextPerms: Record<string, unknown> = { ...existingPerms };
      for (const [permKey, permVal] of Object.entries(clean.permissions)) {
        if (
          (permKey === 'allow' || permKey === 'deny' || permKey === 'ask') &&
          Array.isArray(permVal)
        ) {
          const existingList = Array.isArray(existingPerms[permKey])
            ? [...(existingPerms[permKey] as unknown[])]
            : [];
          const seen = new Set(
            existingList.filter((item): item is string => typeof item === 'string'),
          );
          for (const entry of permVal) {
            if (typeof entry === 'string' && !seen.has(entry)) {
              existingList.push(entry);
              seen.add(entry);
            }
          }
          nextPerms[permKey] = existingList;
        } else {
          nextPerms[permKey] = cloneJsonValue(permVal);
        }
      }
      merged['permissions'] = nextPerms;
    } else {
      merged['permissions'] = cloneJsonValue(clean.permissions);
    }
  }

  const changed =
    JSON.stringify(canonicalizeForHash(merged)) !==
    JSON.stringify(canonicalizeForHash(existingSettings));

  return {
    merged,
    appliedKeys,
    strippedKeys,
    changed,
  };
}

/**
 * Non-destructively merges allow-listed Antigravity (`agy`) portable settings into existing
 * node settings. Preserves all node-local keys untouched.
 */
export function mergeAgySettings(
  existingSettings: Record<string, unknown>,
  incomingAgy: unknown,
): SettingsMergeResult {
  const appliedKeys: string[] = [];
  const strippedKeys: string[] = [];
  const clean = sanitizeAgyProfile(incomingAgy, 'agy', appliedKeys, strippedKeys);

  const merged: Record<string, unknown> = cloneJsonValue(existingSettings);

  if (clean?.autoMode !== undefined) {
    const existingAutoMode = merged['autoMode'];
    if (isPlainObject(existingAutoMode)) {
      merged['autoMode'] = {
        ...existingAutoMode,
        enabled: clean.autoMode,
      };
    } else {
      merged['autoMode'] = clean.autoMode;
    }
  }

  const changed =
    JSON.stringify(canonicalizeForHash(merged)) !==
    JSON.stringify(canonicalizeForHash(existingSettings));

  return {
    merged,
    appliedKeys,
    strippedKeys,
    changed,
  };
}

/**
 * Merges a portable harness profile into existing Claude Code and `agy` node settings
 * without touching or overwriting node-local keys or secrets.
 */
export function mergePortableHarnessProfiles(
  input: MergePortableHarnessProfilesInput,
): MergePortableHarnessProfilesResult {
  const topStripped: string[] = [];
  let rawClaude: unknown;
  let rawAgy: unknown;

  if (isPlainObject(input.incomingProfile)) {
    for (const key of Object.keys(input.incomingProfile)) {
      if (key !== 'claude' && key !== 'agy') {
        topStripped.push(key);
      }
    }
    rawClaude = input.incomingProfile['claude'];
    rawAgy = input.incomingProfile['agy'];
  } else if (input.incomingProfile !== undefined) {
    topStripped.push('<root>');
  }

  const claude = mergeClaudeSettings(input.existingClaude ?? {}, rawClaude);
  const agy = mergeAgySettings(input.existingAgy ?? {}, rawAgy);

  return {
    claude,
    agy,
    appliedKeys: [...claude.appliedKeys, ...agy.appliedKeys],
    strippedKeys: [...topStripped, ...claude.strippedKeys, ...agy.strippedKeys],
    changed: claude.changed || agy.changed,
  };
}

function readAutoModeBoolean(settings: Record<string, unknown> | undefined): boolean | undefined {
  if (!settings) {
    return undefined;
  }
  const value = settings['autoMode'];
  if (typeof value === 'boolean') {
    return value;
  }
  if (isPlainObject(value) && typeof value['enabled'] === 'boolean') {
    return value['enabled'];
  }
  return undefined;
}

export interface ObservedHarnessSettings {
  claude?: Record<string, unknown>;
  agy?: Record<string, unknown>;
}

/**
 * Compares ONLY the managed keys of `targetProfile` against the node's observed
 * Claude Code / agy settings.
 * - `claude.disableClaudeAiConnectors` must explicitly equal the target boolean (missing => false).
 * - `autoMode` is checked only when specified in `targetProfile`.
 * - Each managed `permissions` array entry (`allow`/`deny`/`ask`) must be present in the
 *   node's corresponding array without penalizing extra node-local permission entries.
 */
export function isPortableProfileSatisfied(
  observed: ObservedHarnessSettings,
  targetProfile: PortableHarnessProfile,
): boolean {
  if (targetProfile.claude !== undefined) {
    const curClaude = observed.claude;
    if (!isPlainObject(curClaude)) {
      return false;
    }

    if (targetProfile.claude.disableClaudeAiConnectors !== undefined) {
      if (
        typeof curClaude['disableClaudeAiConnectors'] !== 'boolean' ||
        curClaude['disableClaudeAiConnectors'] !== targetProfile.claude.disableClaudeAiConnectors
      ) {
        return false;
      }
    }

    if (targetProfile.claude.autoMode !== undefined) {
      if (readAutoModeBoolean(curClaude) !== targetProfile.claude.autoMode) {
        return false;
      }
    }

    if (targetProfile.claude.permissions !== undefined) {
      const curPerms = curClaude['permissions'];
      if (!isPlainObject(curPerms)) {
        return false;
      }
      for (const [key, targetVal] of Object.entries(targetProfile.claude.permissions)) {
        if (key === 'defaultMode') {
          if (curPerms['defaultMode'] !== targetVal) {
            return false;
          }
          continue;
        }
        if ((key === 'allow' || key === 'deny' || key === 'ask') && Array.isArray(targetVal)) {
          const curList = curPerms[key];
          if (!Array.isArray(curList)) {
            return false;
          }
          const curSet = new Set(
            curList.filter((item): item is string => typeof item === 'string'),
          );
          for (const requiredEntry of targetVal) {
            if (typeof requiredEntry === 'string' && !curSet.has(requiredEntry)) {
              return false;
            }
          }
        }
      }
    }
  }

  if (targetProfile.agy !== undefined) {
    const curAgy = observed.agy;
    if (targetProfile.agy.autoMode !== undefined) {
      if (!isPlainObject(curAgy)) {
        return false;
      }
      if (readAutoModeBoolean(curAgy) !== targetProfile.agy.autoMode) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Computes a deterministic profile version hash for the observed node settings
 * scoped strictly to the keys managed by `targetProfile`.
 * Returns `computePortableProfileVersion(targetProfile)` when all managed keys match.
 */
export function computeObservedManagedProfileVersion(
  observed: ObservedHarnessSettings,
  targetProfile: PortableHarnessProfile,
): string {
  const targetVersion = computePortableProfileVersion(targetProfile);
  if (isPortableProfileSatisfied(observed, targetProfile)) {
    return targetVersion;
  }

  const projected: Record<string, unknown> = {};
  if (targetProfile.claude !== undefined) {
    const curClaude = isPlainObject(observed.claude) ? observed.claude : null;
    const claudeProj: Record<string, unknown> = {};
    if (targetProfile.claude.disableClaudeAiConnectors !== undefined) {
      claudeProj['disableClaudeAiConnectors'] =
        curClaude !== null && typeof curClaude['disableClaudeAiConnectors'] === 'boolean'
          ? curClaude['disableClaudeAiConnectors']
          : '__missing__';
    }
    if (targetProfile.claude.autoMode !== undefined) {
      const curAuto = curClaude !== null ? readAutoModeBoolean(curClaude) : undefined;
      claudeProj['autoMode'] = curAuto !== undefined ? curAuto : '__missing__';
    }
    if (targetProfile.claude.permissions !== undefined) {
      const curPerms =
        curClaude !== null && isPlainObject(curClaude['permissions'])
          ? (curClaude['permissions'] as Record<string, unknown>)
          : null;
      const permsProj: Record<string, unknown> = {};
      for (const [key, targetVal] of Object.entries(targetProfile.claude.permissions)) {
        if (key === 'defaultMode') {
          permsProj['defaultMode'] =
            curPerms !== null && typeof curPerms['defaultMode'] === 'string'
              ? curPerms['defaultMode']
              : '__missing__';
        } else if (
          (key === 'allow' || key === 'deny' || key === 'ask') &&
          Array.isArray(targetVal)
        ) {
          const curList =
            curPerms !== null && Array.isArray(curPerms[key])
              ? new Set(
                  (curPerms[key] as unknown[]).filter(
                    (item): item is string => typeof item === 'string',
                  ),
                )
              : null;
          permsProj[key] =
            curList !== null
              ? targetVal.filter(
                  (entry): entry is string => typeof entry === 'string' && curList.has(entry),
                )
              : '__missing__';
        }
      }
      claudeProj['permissions'] = permsProj;
    }
    projected['claude'] = claudeProj;
  }

  if (targetProfile.agy !== undefined && targetProfile.agy.autoMode !== undefined) {
    const curAgy = isPlainObject(observed.agy) ? observed.agy : null;
    const curAuto = curAgy !== null ? readAutoModeBoolean(curAgy) : undefined;
    projected['agy'] = { autoMode: curAuto !== undefined ? curAuto : '__missing__' };
  }

  const canonical = JSON.stringify(canonicalizeForHash(projected));
  const digest = createHash('sha256').update(`observed:${canonical}`).digest('hex').slice(0, 12);
  return `profile-${digest}`;
}
