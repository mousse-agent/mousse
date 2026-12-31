import type { AgentTypeId } from '../../shared/settings'
import type { JobSchedule, ScheduledJob } from '../../shared/types'
import type { MousseSettings } from '../../shared/settings'

export const MOUSSE_CONF_VERSION = 1

export type MmsLogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface MmsConfigSection {
  autostart: boolean
  logLevel: MmsLogLevel
  /** Settings → Storage → Spare worktrees, for the whole computer. On unless it is false. */
  spareWorktrees?: boolean
}

export interface MousseProvidersConfig {
  instanceId: string
  llmProvider: string
  model: string
  /**
   * Provider instances of this profile, keyed by instance id (SPEC §13.8): the ones a person added. Kept as stored (malformed
   * entries included) and validated when read.
   */
  instances?: Record<string, unknown>
  /**
   * Instance ids removed from this profile (tombstones). Authoritative over `instances`: a listed
   * id is absent even when an older build re-seeded an entry for it. Only an explicit add clears one.
   */
  removedInstances?: string[]
  /**
   * Model preferences per instance id (hidden, order, favorites, custom models), owned by the
   * harness gateway and validated when read.
   */
  modelPrefs?: Record<string, unknown>
  /** The names listings gave models, per instance id and model id (`ModelNamesService`). */
  modelNames?: Record<string, unknown>
}

export interface MousseAgentsConfig {
  enabled: Record<AgentTypeId, boolean>
  llmProvider: Record<AgentTypeId, string>
  model: Record<AgentTypeId, string>
  headless: Record<AgentTypeId, boolean>
  defaultCli?: AgentTypeId
  permissionFlags?: Partial<Record<AgentTypeId, boolean>>
}

export type MousseSettingsSection = Pick<
  MousseSettings,
  'profile' | 'appearance' | 'notifications' | 'shortcuts' | 'pill' | 'speech' | 'permissions' | 'agentAccess' | 'runs' | 'guardrails' | 'experimental' | 'storage' | 'branches' | 'errorReports' | 'integrations' | 'title' | 'botModel'
>

/** Default port of the loopback listener that receives job webhooks. */
export const DEFAULT_SCHEDULED_WEBHOOK_PORT = 18790

export interface ScheduledConfigSection {
  enabled: boolean
  jobs: ScheduledJobDefinition[]
  /** The loopback listener for job webhooks; off until a job's webhook is enabled. */
  webhooks?: { enabled: boolean; port: number }
  /** The fewest minutes between runs of a job an agent creates or changes (1 to 1440; unset reads as 1). Only a person sets it. */
  agentJobMinIntervalMinutes?: number
}

/** Static job fields stored in mousse.conf (runtime state lives under ~/.mousse/scheduled/). */
export interface ScheduledJobDefinition {
  id: string
  name: string
  prompt: string
  schedule: JobSchedule
  enabled: boolean
  threadId?: string
  projectId?: string
  newThreadEachRun?: boolean
  selection?: ScheduledJob['selection']
  agent?: ScheduledJob['agent']
  bot?: ScheduledJob['bot']
  channel?: ScheduledJob['channel']
  workspace?: ScheduledJob['workspace']
  permissionMode?: ScheduledJob['permissionMode']
  /** Absent on a job saved before it was recorded. */
  starter?: ScheduledJob['starter']
  createdBy?: ScheduledJob['createdBy']
  accessCap?: ScheduledJob['accessCap']
  expiresAt?: ScheduledJob['expiresAt']
  tellMe?: ScheduledJob['tellMe']
  trigger?: ScheduledJob['trigger']
  keys?: ScheduledJob['keys']
  draft?: ScheduledJob['draft']
  cliName?: ScheduledJob['cliName']
  repeat?: { times: number; completed?: number }
  createdAt: string
  updatedAt: string
}

export interface ScheduledJobRuntime {
  state?: ScheduledJob['state']
  nextRunAt?: string | null
  lastRunAt?: string
  lastStatus?: ScheduledJob['lastStatus']
  lastError?: string
  pausedAt?: string
  pausedReason?: string
  resumeAt?: string
  waitingBehind?: ScheduledJob['waitingBehind']
  ownThreadId?: ScheduledJob['ownThreadId']
  botSkip?: ScheduledJob['botSkip']
  lastUnsure?: ScheduledJob['lastUnsure']
  runHistory?: ScheduledJob['runHistory']
  repeat?: { times: number; completed: number }
  runClaim?: ScheduledJob['runClaim']
  pendingOccurrence?: ScheduledJob['pendingOccurrence']
  pendingTrigger?: ScheduledJob['pendingTrigger']
  pressedBy?: ScheduledJob['pressedBy']
  pendingEvent?: ScheduledJob['pendingEvent']
  lastEventRunAt?: ScheduledJob['lastEventRunAt']
  eventLog?: ScheduledJob['eventLog']
}

export interface MousseConf {
  version: number
  settings: MousseSettingsSection
  providers: MousseProvidersConfig
  agents: MousseAgentsConfig
  scheduled: ScheduledConfigSection
  mms: MmsConfigSection
}
