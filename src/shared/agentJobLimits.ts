/** The minimum cadence a person sets for jobs agents create or change. */
export interface AgentJobLimits {
  /** A job an agent creates or changes never runs more often than this. */
  minIntervalMinutes: number
}

export const AGENT_JOB_LIMIT_DEFAULTS: Readonly<AgentJobLimits> = { minIntervalMinutes: 1 }

export type AgentJobLimitKey = keyof AgentJobLimits

/** Whole numbers a person may choose, both ends included. */
export const AGENT_JOB_LIMIT_RANGES: Readonly<Record<AgentJobLimitKey, { readonly min: number; readonly max: number }>> = {
  minIntervalMinutes: { min: 1, max: 1440 },
}

/** The `scheduled` setting that holds each limit. */
export const AGENT_JOB_LIMIT_SETTINGS: Readonly<Record<AgentJobLimitKey, 'agentJobMinIntervalMinutes'>> = {
  minIntervalMinutes: 'agentJobMinIntervalMinutes',
}

export function isAgentJobLimit(key: AgentJobLimitKey, value: unknown): value is number {
  const range = AGENT_JOB_LIMIT_RANGES[key]
  return typeof value === 'number' && Number.isInteger(value) && value >= range.min && value <= range.max
}

/** The saved value when it is a whole number in range, else the default (a hand-edited file never disables a limit). */
export function agentJobLimitOrDefault(key: AgentJobLimitKey, value: unknown): number {
  return isAgentJobLimit(key, value) ? value : AGENT_JOB_LIMIT_DEFAULTS[key]
}

const LIMIT_LABELS: Readonly<Record<AgentJobLimitKey, string>> = {
  minIntervalMinutes: 'Shortest interval between runs (minutes)',
}

/** What to tell a person whose value is refused: the setting and the range it takes. */
export function agentJobLimitProblem(key: AgentJobLimitKey): string {
  const { min, max } = AGENT_JOB_LIMIT_RANGES[key]
  return `${LIMIT_LABELS[key]} must be a whole number from ${min} to ${max}.`
}
