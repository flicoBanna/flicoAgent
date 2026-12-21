export const nodeTypes = [
  'start', 'agent', 'model', 'tool', 'knowledge', 'approval', 'map',
  'condition', 'loop', 'parallel', 'end',
] as const;

export const operators = ['eq', 'neq', 'contains', 'gt', 'gte', 'lt', 'lte', 'truthy'] as const;

export interface WorkflowNode {
  id: string;
  type: typeof nodeTypes[number];
  label?: string;
  position: { x: number; y: number };
  input?: unknown;
  output?: string;
  resource?: string;
  breakpoint?: boolean;
  topK?: number;
  operator?: typeof operators[number];
  compare?: unknown;
  iterations?: number;
  join?: string;
}

export interface WorkflowEdge {
  source: string;
  target: string;
  port?: 'true' | 'false' | 'body' | 'done';
}

export interface WorkflowDefinition {
  name: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

export interface WorkflowDocument {
  id: string;
  revision: number;
  updatedAt?: string;
  draft: WorkflowDefinition;
  published?: number;
  versions: { version: number; createdAt: string; definition: WorkflowDefinition }[];
}

export interface WorkflowStep {
  nodeId: string;
  input: unknown;
  output?: unknown;
  error?: string;
  durationMs: number;
  childRunId?: string;
  port?: WorkflowEdge['port'];
}

export interface WorkflowPause {
  id: string;
  nodeId: string;
  kind: 'breakpoint' | 'approval' | 'agent' | 'approved';
  input: unknown;
  childRunId?: string;
}

export interface WorkflowRun {
  id: string;
  workflowId: string;
  version?: number;
  debug: boolean;
  single?: string;
  createdAt: string;
  status: 'running' | 'paused' | 'succeeded' | 'failed' | 'rejected';
  definition: WorkflowDefinition;
  input: unknown;
  vars: Record<string, unknown>;
  steps: WorkflowStep[];
  output?: unknown;
  error?: string;
  pause?: WorkflowPause;
  decisions: { nodeId: string; approved: boolean; by: string; at: string }[];
}

export interface WorkflowState extends WorkflowRun {
  // Only the server can advance or authorize a pending step.
  ready: string[];
  passed: string[];
  loops: Record<string, number>;
  fork?: { join: string; remaining: number };
  children: Record<string, string>;
}
