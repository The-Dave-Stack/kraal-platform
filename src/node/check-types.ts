import type { CheckReasonCode } from './reason-codes.js';

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'info';

export type OverallCheckStatus = 'pass' | 'warn' | 'fail';

export type CheckValue = Record<string, unknown> | string | number | boolean | null;

export interface CheckResult {
  id: string;
  name: string;
  status: CheckStatus;
  summary: string;
  details?: string[];
  durationMs: number;
  reasonCode?: CheckReasonCode;
  value?: CheckValue;
}

export interface NodeCheckReport {
  node: string;
  overallStatus: OverallCheckStatus;
  checkedAt: string;
  durationMs: number;
  checks: CheckResult[];
}
