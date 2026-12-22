import type { RunEngine } from './RunEngine'
import type { DelegationStatus, RunStatus } from './types'
import { scheduledReceiptIsWebhook } from '../scheduled/ScheduledJobStore'

const CONTINUATION_SOURCES: ReadonlySet<string> = new Set(['resume', 'resume_now', 'provider-continuation', 'restart'])
const MAX_DEPTH = 64

export interface RunTreeNode {
  threadId: string
  source: string
  status: RunStatus
  continuationOf?: string
  clientRequestId?: string | null
  sentByOwner?: boolean
  sentByAgent?: boolean
  agentChain?: string
}

export interface RunTreeFacts {
  run(runId: string): RunTreeNode | undefined
  parentRunOf(childRunId: string): string | undefined
  delegationsOf(runId: string): DelegationStatus[]
  wakeCauses(wakeRunId: string): string[]
  threadBusy(threadId: string): boolean
}

/**
 * Whether `runId`'s task tree is rooted in a webhook delivery (docs/plans/tool-api.md §1.3 "Provenance"): following what
 * caused it (the parent of a subagent's run, the run a continuation carries on, the runs whose results a wake delivers)
 * and the start of the chain of agent messages it is in (`chain:<run>`), it reaches a webhook's `schedule` run. What
 * cannot be read counts as a webhook's: a run that is gone, a cause chain deeper than `MAX_DEPTH`, and an agent's message
 * whose chain this computer cannot follow back.
 */
export function rootedInWebhook(facts: RunTreeFacts, runId: string): boolean {
  let frontier = [runId]
  const seen = new Set<string>()
  for (let depth = 0; frontier.length; depth += 1) {
    if (depth >= MAX_DEPTH) return true
    const next: string[] = []
    for (const current of frontier) {
      if (seen.has(current)) continue
      seen.add(current)
      const run = safe(() => facts.run(current))
      if (!run) return true
      const causes = causesOf(facts, current, run)
      if (causes.some((cause) => cause === undefined)) return true
      const chain = chainStartOf(run)
      if (run.sentByAgent && (!chain || chain === current)) return true
      const all = [...(causes as string[]), ...(chain && chain !== current ? [chain] : [])]
      if (run.source === 'schedule' && scheduledReceiptIsWebhook(run.clientRequestId)) return true
      next.push(...all)
    }
    frontier = next
  }
  return false
}

/** The runs that directly caused `runId`; undefined for one that can't be read. */
function causesOf(facts: RunTreeFacts, runId: string, run: RunTreeNode): Array<string | undefined> {
  if (run.source === 'delegation') return [safe(() => facts.parentRunOf(runId))]
  if (CONTINUATION_SOURCES.has(run.source) && run.continuationOf) return [run.continuationOf]
  return run.source === 'wake' ? (safe(() => facts.wakeCauses(runId)) ?? [undefined]) : []
}

/** The run that started the chain of agent messages `run` is in. */
const chainStartOf = (run: RunTreeNode): string | undefined =>
  run.agentChain?.startsWith('chain:') ? run.agentChain.slice('chain:'.length) : undefined

/** `runId` and every run it comes from, the nearest first, as far back as this computer's records go. */
export function runLineage(facts: RunTreeFacts, runId: string): Array<{ threadId: string; runId: string }> {
  const lineage = new Map<string, { threadId: string; runId: string }>()
  let frontier = [runId]
  for (let depth = 0; frontier.length && depth < MAX_DEPTH; depth += 1) {
    const next: Array<string | undefined> = []
    for (const current of frontier) {
      const run = lineage.has(current) ? undefined : safe(() => facts.run(current))
      if (!run) continue
      lineage.set(current, { threadId: run.threadId, runId: current })
      next.push(...causesOf(facts, current, run), chainStartOf(run))
    }
    frontier = next.filter((id): id is string => id !== undefined)
  }
  return [...lineage.values()]
}

function safe<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

/** The inbox rows `runId`'s turn was started to deliver; not those that joined it while it ran, which say nothing about who started it. */
export function startingRows(engine: RunEngine, runId: string): string[] {
  return engine.outbox.listForRun(runId)
    .filter((effect) => effect.kind === 'turn.start')
    .flatMap((effect) => (effect.payload as { inboxIds?: unknown } | null)?.inboxIds)
    .filter((id): id is string => typeof id === 'string')
}

export function runEngineTreeFacts(engine: RunEngine): RunTreeFacts {
  return {
    run: (runId) => {
      const run = engine.getRun(runId)
      if (!run) return undefined
      return {
        threadId: run.threadId,
        source: run.source,
        status: run.status,
        clientRequestId: run.clientRequestId,
        ...(run.outcome?.continuationOf ? { continuationOf: run.outcome.continuationOf } : {}),
        ...(run.outcome?.sentByOwner ? { sentByOwner: true } : {}),
        ...(run.outcome?.sentByAgent ? { sentByAgent: true } : {}),
        ...(run.outcome?.agentChain ? { agentChain: run.outcome.agentChain } : {})
      }
    },
    parentRunOf: (childRunId) => engine.delegations.getByChildRun(childRunId)?.parentRunId,
    delegationsOf: (runId) => engine.delegations.listForParentRun(runId).map((delegation) => delegation.status),
    wakeCauses: (wakeRunId) => {
      return engine.inbox.getMany(startingRows(engine, wakeRunId)).flatMap((row) => {
        const delegationId = (row.payload as { delegationId?: unknown } | null)?.delegationId
        const parentRunId = typeof delegationId === 'string' ? engine.delegations.get(delegationId)?.parentRunId : undefined
        return parentRunId ? [parentRunId] : []
      })
    },
    threadBusy: (threadId) => engine.store.hasNonTerminalRun(threadId)
  }
}
