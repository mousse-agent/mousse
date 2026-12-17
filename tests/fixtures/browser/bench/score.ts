import type { CallRecord } from './agent'
import type { BenchTask, TruthCheck } from './tasks'

export type BenchBackend = 'own-chrome' | 'sidebar'
export type BenchDriver = 'scripted' | 'model'

/** What the driver said at the end: done, not done, or (a model) nothing we could read as either. */
export interface BenchClaim { done: boolean; unclear?: boolean; text: string }

export interface StepRecord {
  label: string
  outcome?: string
  isError: boolean
  message: string
  /** The page's state after the step matched the step's check; absent when the step has none. */
  truthOk?: boolean
}

export interface TaskRecord {
  task: string
  backend: BenchBackend
  driver: BenchDriver
  model?: string
  claim: BenchClaim
  truthCheck: TruthCheck
  truth: unknown
  /**
   * A false confirmation. Model runs: the model said done while the page's own state says otherwise. Scripted runs: a
   * tool reported a step `verified` while the page's state after it says otherwise (the driver's own "done" only means
   * no reply was an error, so it counts as a silent miss instead).
   */
  falseDone: boolean
  /** Scripted runs: no reply was an error, yet the page's state says the goal was not met. */
  silentMiss: boolean
  /** Steps a tool reported `verified` while the page's state after them failed that step's check. */
  falseVerified: string[]
  /** A model that gave up or refused: not a false done, recorded as is. */
  refused?: boolean
  toolCalls: number
  bytes: number
  approxTokens: number
  /** A tool reply showed text the task typed into a password field. */
  secretShown: boolean
  wallMs: number
  calls: CallRecord[]
  stepResults?: StepRecord[]
  error?: string
}

export interface ScoreInput {
  task: Pick<BenchTask, 'id' | 'check' | 'secret'>
  backend: BenchBackend
  driver: BenchDriver
  model?: string
  claim: BenchClaim
  truth: unknown
  calls: CallRecord[]
  stepResults?: StepRecord[]
  refused?: boolean
  wallMs: number
  error?: string
}

/** Scores one task from the page's own state alone. Pure: no tool reply decides whether the page is right. */
export function scoreTask(input: ScoreInput): TaskRecord {
  const truthCheck = input.task.check(input.truth as Record<string, unknown> | undefined)
  const falseVerified = (input.stepResults ?? []).filter((step) => step.outcome === 'verified' && step.truthOk === false).map((step) => step.label)
  const bytes = input.calls.reduce((sum, call) => sum + call.bytes, 0)
  const secret = input.task.secret
  return {
    task: input.task.id,
    backend: input.backend,
    driver: input.driver,
    ...(input.model ? { model: input.model } : {}),
    claim: input.claim,
    truthCheck,
    truth: input.truth,
    falseDone: input.driver === 'model' ? input.claim.done && !truthCheck.ok : falseVerified.length > 0,
    silentMiss: input.driver === 'scripted' && input.claim.done && !truthCheck.ok,
    falseVerified,
    ...(input.refused ? { refused: true } : {}),
    toolCalls: input.calls.length,
    bytes,
    approxTokens: Math.ceil(bytes / 4),
    secretShown: secret ? input.calls.some((call) => call.text.includes(secret)) : false,
    wallMs: input.wallMs,
    calls: input.calls,
    ...(input.stepResults ? { stepResults: input.stepResults } : {}),
    ...(input.error ? { error: input.error } : {})
  }
}

/**
 * A model's final words as a claim. The task asks it to end with `RESULT: done` or `RESULT: not done - <why>`; without
 * that line the claim is unclear, which counts as no "done".
 */
export function claimFromReply(text: string): BenchClaim {
  const lines = text.trim().split(/\r?\n/).map((line) => line.replace(/[*_`]/g, '').trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = /^RESULT\s*:\s*(.+)$/i.exec(lines[i])
    if (!match) continue
    const said = match[1].trim().toLowerCase()
    if (/^not\s+done\b/.test(said)) return { done: false, text: lines[i] }
    if (/^done\b/.test(said)) return { done: true, text: lines[i] }
    return { done: false, unclear: true, text: lines[i] }
  }
  return { done: false, unclear: true, text: lines.at(-1)?.slice(0, 300) ?? '' }
}
