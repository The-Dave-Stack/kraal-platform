export const LIFECYCLE_SCHEMA_VERSION = '1' as const;

export type LifecycleMode = 'dry-run' | 'apply';

export type PlanStepStatus = 'planned' | 'already_satisfied' | 'applied' | 'skipped' | 'failed';

export interface PlanStep {
  id: string;
  description: string;
  status: PlanStepStatus;
  command?: string;
  rollbackCommand?: string;
  details?: string[];
}

export interface LifecyclePlan {
  schemaVersion: typeof LIFECYCLE_SCHEMA_VERSION;
  command: string;
  mode: LifecycleMode;
  target: string;
  steps: PlanStep[];
  rollbackCommands: string[];
  operatorInstructions?: string[];
  warnings?: string[];
}

export interface ApplyRollbackSummary {
  attempted: boolean;
  succeeded: boolean;
  commands: string[];
  errors?: string[];
}

export interface LifecycleErrorDetail {
  code: string;
  message: string;
}

export interface ApplyResult {
  ok: boolean;
  schemaVersion: typeof LIFECYCLE_SCHEMA_VERSION;
  command: string;
  mode: LifecycleMode;
  target: string;
  steps: PlanStep[];
  rollback?: ApplyRollbackSummary;
  error?: LifecycleErrorDetail;
}

export interface HostPrepareOptions {
  apply: boolean;
  json: boolean;
}

export type NodeInitType = 'incus' | 'native';

export interface NodeInitOptions {
  node: string;
  type: NodeInitType;
  apply: boolean;
  json: boolean;
  nodesFile?: string;
  target?: string;
  via?: string;
  sshPubkey?: string;
}

export type UpdatePolicy = 'notify';

export type NodeDriftStatus = 'upToDate' | 'outdated' | 'unknown';

export interface ComponentDrift {
  component: string;
  currentVersion: string | null;
  targetVersion: string | null;
  status: NodeDriftStatus;
  details?: string;
}

export interface NodeSyncEntry {
  node: string;
  status: NodeDriftStatus;
  updatePolicy: UpdatePolicy;
  components: ComponentDrift[];
  warnings?: string[];
  error?: LifecycleErrorDetail;
}

export interface NodeSyncOptions {
  node?: string;
  all: boolean;
  apply: boolean;
  allowIdleAgents: boolean;
  json: boolean;
  nodesFile?: string;
}

export interface PortableClaudeProfile {
  disableClaudeAiConnectors?: boolean;
  autoMode?: boolean;
  permissions?: Record<string, unknown>;
}

export interface PortableAgyProfile {
  autoMode?: boolean;
}

export interface PortableHarnessProfile {
  claude?: PortableClaudeProfile;
  agy?: PortableAgyProfile;
}
