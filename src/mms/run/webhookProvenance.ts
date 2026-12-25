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
  sentByRun?: string
  agentChain?: string
  webhookRooted?: boolean
  noticeRuns?: string[]
}

export interface RunTreeFacts {
  run(runId: string): RunTreeNode | undefined
  parentRunOf(childRunId: string): string | undefined
  delegationsOf(runId: string): DelegationStatus[]
  wakeCauses(wakeRunId: string): string[]
  /** Whether a webhook request started the bot turn `runId` is of, which the bots keep; undefined when they don't know it. */
  botWebhook(runId: string): boolean | undefined
  threadBusy(threadId: string): boolean
}

/**
 * Whether `runId`'s task tree is rooted in a webhook delivery (docs/plans/tool-api.md §1.3 "Provenance"): following what
 * caused it (the parent of a subagent's run, the run a continuation carries on, the runs behind each notice a wake
 * delivers, the bot's run that sent the message) and the start of the chain of agent messages it is in (`chain:<run>`),
 * it reaches a webhook's `schedule` run, a run of a bot turn a webhook request started (`BotEngine.webhookRooted`), or
 * one another computer's agent started and says is a webhook's (`RoutedAgentMark.webhookRooted`). A run that keeps the
 * answer (`RunOutcome.webhookRooted`) is followed no further. What cannot be read counts as `unread` says, a webhook's
 * unless told otherwise: a run that is gone, a bot turn no bot knows, a cause chain deeper than `MAX_DEPTH`, and an
 * agent's message this computer cannot follow back.
 */
export function rootedInWebhook(facts: RunTreeFacts, runId: string, unread = true): boolean {
  let frontier = [runId]
  const seen = new Set<string>()
  for (let depth = 0; frontier.length; depth += 1) {
    if (depth >= MAX_DEPTH) return unread
    const next: string[] = []
    for (const current of frontier) {
      if (seen.has(current)) continue
      seen.add(current)
      const run = safe(() => facts.run(current))
      if (run?.webhookRooted) return true
      if (run?.webhookRooted === false) continue
      const causes = run ? causesOf(facts, current, run) : [undefined]
      const chain = run && chainStartOf(run)
      const bot = run?.source === 'bot' ? safe(() => facts.botWebhook(current)) : false
      if (unread && (causes.includes(undefined) || bot === undefined || (run?.sentByAgent && !run.sentByRun && (!chain || chain === current)))) return true
      if (bot || (run?.source === 'schedule' && scheduledReceiptIsWebhook(run.clientRequestId))) return true
      next.push(...[...causes, chain].filter((id) => id !== undefined))
    }
    frontier = next
  }
  return false
}

/**
 * What a run keeps of `rootedInWebhook` as it starts (`RunOutcome.webhookRooted`), so it still holds once a run or a bot it
 * comes from can't be read, and however long a line of runs grows. Undefined: it comes from no other run, says it
 * already, or can't be told now.
 */
export function webhookRootToKeep(facts: RunTreeFacts, runId: string): boolean | undefined {
  const run = safe(() => facts.run(runId))
  if (!run || run.webhookRooted !== undefined || (run.source !== 'bot' && !causesOf(facts, runId, run).length && !chainStartOf(run))) return undefined
  if (rootedInWebhook(facts, runId, false)) return true
  return rootedInWebhook(facts, runId) ? undefined : false
}

/** The runs that directly caused `runId`; undefined for one that can't be read. */
function causesOf(facts: RunTreeFacts, runId: string, run: RunTreeNode): Array<string | undefined> {
  if (run.sentByRun) return [run.sentByRun]
  if (run.noticeRuns) return run.noticeRuns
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

/** Whether `runId` is a bot's turn or comes from one. */
export function comesFromBot(engine: RunEngine, runId: string): boolean {
  return runLineage(runEngineTreeFacts(engine), runId).some((run) => engine.getRun(run.runId)?.source === 'bot')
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
    .flatMap((effect) => (effect.payload as { inboxIds?: unknown }).inboxIds)
    .filter((id): id is string => typeof id === 'string')
}

/** The runs behind the inbox rows `inboxIds`: the parent of the subagent one is about, the sender's, or the one that set it. */
export function inboxCauses(engine: RunEngine, inboxIds: string[]): string[] {
  return engine.inbox.getMany(inboxIds).flatMap((row) => {
    const payload = row.payload as { delegationId?: unknown; senderRunId?: unknown; setByRun?: unknown } | null
    const parentRunId = typeof payload?.delegationId === 'string' ? engine.delegations.get(payload.delegationId)?.parentRunId : undefined
    const cause = parentRunId ?? (payload?.senderRunId || payload?.setByRun)
    return typeof cause === 'string' ? [cause] : []
  })
}

/** `botWebhook`: the bots' own answer (`BotToolHost.webhookRun`), the engine's own unless given. */
export function runEngineTreeFacts(engine: RunEngine, botWebhook: RunTreeFacts['botWebhook'] = (runId) => engine.botWebhook?.(runId)): RunTreeFacts {
  return {
    botWebhook,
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
        ...(run.outcome?.sentByRun ? { sentByRun: run.outcome.sentByRun } : {}),
        ...(run.outcome?.agentChain ? { agentChain: run.outcome.agentChain } : {}),
        ...(run.outcome?.webhookRooted !== undefined ? { webhookRooted: run.outcome.webhookRooted } : {}),
        ...(run.outcome?.noticeRuns ? { noticeRuns: run.outcome.noticeRuns } : {})
      }
    },
    parentRunOf: (childRunId) => engine.delegations.getByChildRun(childRunId)?.parentRunId,
    delegationsOf: (runId) => engine.delegations.listForParentRun(runId).map((delegation) => delegation.status),
    wakeCauses: (wakeRunId) => {
      return inboxCauses(engine, startingRows(engine, wakeRunId))
    },
    threadBusy: (threadId) => engine.store.hasNonTerminalRun(threadId)
  }
}
