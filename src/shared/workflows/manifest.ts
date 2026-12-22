import type { WorkflowBinding } from './bindings'
import type {
  FileInputRewrite,
  FileInputSource,
  WorkflowEffectClass,
  WorkflowJoinPolicy,
  WorkflowNodeType
} from './nodeCatalog'
import type { BoundedJsonSchema } from './schema'

export interface WorkflowRetryPolicy {
  maxAttempts: number
  backoffMs?: number
}

export interface WorkflowFileInputDeclaration {
  pointer: string
  source: FileInputSource
  destination: string
  rewrite: FileInputRewrite
  maxTotalBytes: number
}

export interface WorkflowDependencyRef {
  kind: 'agent' | 'skill' | 'mcp-tool' | 'subworkflow' | 'asset' | 'tool'
  id: string
  revision?: string
  hash?: string
  name?: string
  slug?: string
}

export interface WorkflowGraph {
  entryNodeId: string
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}

export interface WorkflowSubgraph extends WorkflowGraph {}

export interface WorkflowNode {
  id: string
  type: WorkflowNodeType | string
  version: number
  inputs?: Record<string, WorkflowBinding>
  config: Record<string, unknown>
  effect?: WorkflowEffectClass
  retry?: WorkflowRetryPolicy
  timeoutMs?: number
  extensions?: Record<string, unknown>
}

export interface WorkflowEdge {
  from: string
  port: string
  to: string
}

export interface WorkflowLimits {
  maxSteps?: number
  timeoutMs?: number
  maxConcurrency?: number
  maxLoopIterations?: number
  maxTokens?: number
  maxCost?: number
  maxArtifactBytes?: number
}

export interface WorkflowPermissions {
  capabilities: string[]
}

export interface WorkflowDependencyPolicy {
  mode: 'pinned' | 'draft'
  dependencies?: WorkflowDependencyRef[]
}

export interface WorkflowManifest {
  schemaVersion: number
  id: string
  name: string
  slug: string
  description?: string
  instructionsFile?: string
  inputSchema: BoundedJsonSchema
  outputSchema: BoundedJsonSchema
  entryNodeId: string
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  limits?: WorkflowLimits
  permissions?: WorkflowPermissions
  dependencyPolicy?: WorkflowDependencyPolicy
  extensions?: Record<string, unknown>
}

export const EFFECT_CLASSES: readonly WorkflowEffectClass[] = [
  'pure',
  'read',
  'write',
  'external',
  'unknown'
]

export const JOIN_POLICIES: readonly WorkflowJoinPolicy[] = [
  'all-success',
  'collect-results',
  'first-success'
]
