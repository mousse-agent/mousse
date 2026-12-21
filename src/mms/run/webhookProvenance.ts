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
      const causes = run.source === 'delegation'
        ? [safe(() => facts.parentRunOf(current))]
        : CONTINUATION_SOURCES.has(run.source) && run.continuationOf
          ? [run.continuationOf]
          : run.source === 'wake'
            ? safe(() => facts.wakeCauses(current)) ?? [undefined]
            : []
      if (causes.some((cause) => cause === undefined)) return true
      const chain = run.agentChain?.startsWith('chain:') ? run.agentChain.slice('chain:'.length) : undefined
      if (run.sentByAgent && (!chain || chain === current)) return true
      const all = [...(causes as string[]), ...(chain && chain !== current ? [chain] : [])]
      if (run.source === 'schedule' && scheduledReceiptIsWebhook(run.clientRequestId)) return true
      next.push(...all)
    }
    frontier = next
  }
  return false
}

function safe<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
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
      const inboxIds = engine.outbox.listForRun(wakeRunId)
        .filter((effect) => effect.kind === 'turn.start')
        .flatMap((effect) => (effect.payload as { inboxIds?: unknown }).inboxIds)
        .filter((id): id is string => typeof id === 'string')
      return engine.inbox.getMany(inboxIds).flatMap((row) => {
        const delegationId = (row.payload as { delegationId?: unknown } | null)?.delegationId
        const parentRunId = typeof delegationId === 'string' ? engine.delegations.get(delegationId)?.parentRunId : undefined
        return parentRunId ? [parentRunId] : []
      })
    },
    threadBusy: (threadId) => engine.store.hasNonTerminalRun(threadId)
  }
}
