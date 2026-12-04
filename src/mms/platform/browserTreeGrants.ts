import { randomUUID } from 'node:crypto'
import type { RunEngine } from '../run/RunEngine'
import { TERMINAL_RUN_STATUSES, type DelegationStatus, type RunStatus } from '../run/types'
import { scheduledReceiptIsWebhook } from '../scheduled/ScheduledJobStore'

/**
 * Browser grants for the owner's task trees (docs/plans/tool-api.md §2.6 "The grant"). A grant belongs to a tree, not to
 * a source label. The owner's runs root it: a person's run at the window or the command line (`gui`, `cli`), their send
 * from their phone once the remote bridge verified them as the owner (`remote` with `sentByOwner`), a scheduled run
 * (not a webhook's), and a message one of their agents sent (`sentByAgent`). It covers that run and every run caused by
 * it: its subagents' runs at any depth, the wakes that deliver their results, and the continuations of its runs (the
 * timer's resume after a usage limit, Resume now, a runtime's own continuation).
 *
 * A webhook's run roots none, and its restriction carries through its tree: a run it caused (a subagent, a wake, a
 * continuation) joins nothing, and a message its agents send (whose chain starts at the webhook's run) roots nothing.
 * A message whose chain this computer cannot read back to its start (one from another computer's agent) roots nothing
 * either, since nothing here says a webhook did not start it.
 *
 * A run joins only by its cause, and a cause can only start a run while the tree still has work (a running parent, a
 * paused run, an unacknowledged result), so a run that joins finds the grant alive. The grant lives until the tree has
 * no run that has not ended and no result still to deliver; Stop ends it that way. A later root on the same thread then
 * starts a new grant.
 *
 * Grants live in memory, but they survive a restart: a run that finds no live grant for its cause follows the stored run
 * chain (delegations, wakes, continuations) to the run at its top, and when that run roots a grant, roots it again there.
 * A tree whose grant ended in this process is not re-rooted.
 */

/** Sources whose run a person started at the window or the command line: they root a grant even without the run engine. */
const PERSON_ROOT_SOURCES: ReadonlySet<string> = new Set(['gui', 'cli'])
/** Sources that carry on an earlier run (`RunOutcome.continuationOf`): they join that run's grant. */
const CONTINUATION_SOURCES: ReadonlySet<string> = new Set(['resume', 'resume_now', 'provider-continuation'])
/** Delegations whose child still runs or whose result is not yet delivered. */
const OPEN_DELEGATIONS: ReadonlySet<DelegationStatus> = new Set<DelegationStatus>(['running', 'result_available'])
/** Cause chains deeper than this are treated as no cause, which only ever grants less. */
const MAX_DEPTH = 64

/** What the grants read of a run. */
export interface BrowserTreeRun {
  threadId: string
  source: string
  status: RunStatus
  continuationOf?: string
  /** The send's receipt: a `schedule` run's names its occurrence, which tells a webhook's apart. */
  clientRequestId?: string | null
  /** `RunOutcome.sentByOwner`: a remote send from the verified owner. */
  sentByOwner?: boolean
  /** `RunOutcome.sentByAgent`: another agent's message started it. */
  sentByAgent?: boolean
  /** `RunOutcome.agentChain`: the chain of agent messages it belongs to (`chain:<run that started it>`). */
  agentChain?: string
  /** A person sent it from another of the user's computers (`run.sent_from`): not from this computer's window. */
  fromAnotherComputer?: true
}

/**
 * What a grant's root was: it decides the tree's backend (`gui` alone gives the in-app browser). `computer` is a person's
 * send from another of the user's computers: a person's run, but that person cannot see this computer's window, so it
 * gets the managed browser, which their computer can watch and use.
 */
export type BrowserGrantRoot = 'gui' | 'cli' | 'schedule' | 'remote' | 'agent' | 'computer'

/** What the grants read of the run engine. */
export interface BrowserTreeFacts {
  run(runId: string): BrowserTreeRun | undefined
  /** The run that delegated `childRunId`, or undefined when it was not delegated. */
  parentRunOf(childRunId: string): string | undefined
  /** The status of each delegation `runId` made. */
  delegationsOf(runId: string): DelegationStatus[]
  /** The runs whose delegations' results a wake run delivers. */
  wakeCauses(wakeRunId: string): string[]
  /** The thread has a run that has not ended (queued, active, waiting or paused). */
  threadBusy(threadId: string): boolean
}

export interface BrowserTreeGrant {
  readonly id: string
  /** The thread of the run that rooted the grant. */
  readonly rootThreadId: string
  /**
   * How the tree's roots were started: a `gui` run gives it the in-app browser; every other root (the command line, a
   * schedule, the owner's phone, another of their computers, an agent's message) the profile's managed one.
   */
  readonly rootSource: BrowserGrantRoot
  /** The runs it covers. */
  readonly runs: ReadonlySet<string>
  /** The threads those runs are on. */
  readonly threads: ReadonlySet<string>
}

interface MutableGrant extends BrowserTreeGrant {
  rootSource: BrowserGrantRoot
  runs: Set<string>
  threads: Set<string>
}

export interface BrowserTreeTurn {
  threadId: string
  runId?: string
  source?: string
  /** A person sent the turn from another of the user's computers (the routed send's `sentFrom`). */
  fromAnotherComputer?: boolean
}

/** Runs of ended grants remembered so a late run does not re-root them; the oldest are forgotten past this. */
const ENDED_RUNS_MAX = 10_000

export class BrowserTreeGrants {
  private readonly grants = new Map<string, MutableGrant>()
  /** The runs of grants whose tree ended in this process (`sweep`), oldest first. */
  private readonly ended = new Set<string>()

  constructor(private readonly facts: BrowserTreeFacts | undefined) {}

  /**
   * The grant `turn` runs under, or undefined. A root (`rootOf`) roots one on its thread, or joins the one that thread
   * already roots while it lives; any other run joins the grant of the run that caused it, or, when no live grant covers
   * that cause (after a restart), roots it again at the top of the stored run chain.
   */
  admit(turn: BrowserTreeTurn): BrowserTreeGrant | undefined {
    this.sweep()
    const source = turn.source ?? ''
    if (PERSON_ROOT_SOURCES.has(source)) return this.root(turn.threadId, personRoot(source as 'gui' | 'cli', turn.fromAnotherComputer), turn.runId)
    if (!turn.runId || !this.facts) return undefined
    const own = this.rootOf(turn.runId)
    if (own) return this.root(turn.threadId, own, turn.runId)
    const { grant, tops } = this.causeGrant(turn.runId)
    if (grant) {
      this.join(grant, turn.threadId, turn.runId)
      return grant
    }
    for (const top of tops) {
      const root = this.rootOf(top)
      const run = root ? safe(() => this.facts!.run(top)) : undefined
      if (!root || !run) continue
      const again = this.root(run.threadId, root, top)
      this.join(again, turn.threadId, turn.runId)
      return again
    }
    return undefined
  }

  /**
   * What `runId` roots, read from its stored run, or undefined when it roots nothing (a webhook's run, a remote send not
   * verified as the owner's, a continuation, a subagent's run, anything unreadable). `gui` and `cli` runs root as well
   * when only their stored run names them (a restart re-rooting at the top of a chain).
   */
  private rootOf(runId: string): BrowserGrantRoot | undefined {
    const run = safe(() => this.facts?.run(runId))
    if (!run) return undefined
    // An agent's message is checked first: whatever its source, it roots only if its chain began with a root here.
    if (run.sentByAgent) return this.chainStartsHere(runId, run) ? 'agent' : undefined
    if (run.source === 'gui' || run.source === 'cli') return personRoot(run.source, run.fromAnotherComputer)
    if (run.source === 'remote') return run.sentByOwner === true ? 'remote' : undefined
    if (run.source === 'schedule') return scheduledReceiptIsWebhook(run.clientRequestId) ? undefined : 'schedule'
    return undefined
  }

  /**
   * Whether an agent's message belongs to a chain this computer can follow back to its start, and that start roots a
   * grant (a webhook's run, and anything that cannot be read, do not). The chain names the run that began it
   * (`chain:<runId>`); a chain named for another computer, or one the message began itself (its sender is unknown
   * here), is not one.
   */
  private chainStartsHere(runId: string, run: BrowserTreeRun): boolean {
    const chain = run.agentChain
    if (!chain?.startsWith('chain:')) return false
    const start = chain.slice('chain:'.length)
    if (!start || start === runId) return false
    const startRun = safe(() => this.facts!.run(start))
    // The start of a chain is never another agent's message of this computer (it would carry its own chain), so this
    // does not recurse past one step: a start that is itself an agent's message began somewhere this computer cannot see.
    if (!startRun || startRun.sentByAgent) return false
    // Subagents, wakes and continuations stay in their cause's chain, so a chain starts at a run of its own: the root.
    return this.rootOf(start) !== undefined
  }

  /** The live grants (tests and diagnostics). */
  list(): BrowserTreeGrant[] {
    return [...this.grants.values()]
  }

  private root(threadId: string, source: BrowserGrantRoot, runId: string | undefined): MutableGrant {
    // Without the run engine nothing says whether the tree still works: each person's run roots a grant of its own.
    // With it, a root joins the grant its thread already roots while that lives.
    let grant = this.facts ? this.grants.get(threadId) : undefined
    if (!grant) {
      grant = { id: randomUUID(), rootThreadId: threadId, rootSource: source, runs: new Set(), threads: new Set([threadId]) }
      this.grants.set(threadId, grant)
    }
    // A person's run at the window gives the tree the in-app browser, even when it joins a tree a command-line run
    // rooted (a command-line run on the same thread, or one that just ended and still counts as live because
    // this run keeps the thread busy). A person's send from another computer gives it the managed one back: the
    // browser follows the person who wrote last, so they can always watch it.
    if (source === 'gui' || source === 'computer') grant.rootSource = source
    if (runId) grant.runs.add(runId)
    return grant
  }

  private join(grant: MutableGrant, threadId: string, runId: string): void {
    grant.runs.add(runId)
    grant.threads.add(threadId)
  }

  /**
   * The grant of the run that caused `runId`, walking delegations, wakes and continuations up to a covered run. Without
   * one, `tops` are the runs the walk ended at (each caused by nothing it follows), nearest first: where a restart
   * re-roots the grant. A walk that meets a run of a grant that ended in this process has no tops: that tree is over.
   */
  private causeGrant(runId: string): { grant?: MutableGrant; tops: string[] } {
    const facts = this.facts!
    let frontier = [runId]
    const seen = new Set<string>()
    const tops: string[] = []
    for (let depth = 0; depth < MAX_DEPTH && frontier.length; depth += 1) {
      const next: string[] = []
      for (const current of frontier) {
        if (seen.has(current)) continue
        seen.add(current)
        // The run being admitted is not its own cause.
        if (current !== runId) {
          const covered = this.grantOfRun(current)
          if (covered) return { grant: covered, tops: [] }
          // A tree whose grant ended in this process stays ended: only a restart forgets it, and re-roots.
          if (this.ended.has(current)) return { tops: [] }
        }
        const run = safe(() => facts.run(current))
        if (!run) continue
        const causes = run.source === 'delegation'
          ? [safe(() => facts.parentRunOf(current))].filter((parent): parent is string => parent !== undefined)
          : CONTINUATION_SOURCES.has(run.source) && run.continuationOf
            ? [run.continuationOf]
            : run.source === 'wake'
              ? safe(() => facts.wakeCauses(current)) ?? []
              : []
        if (causes.length) next.push(...causes)
        else if (current !== runId) tops.push(current)
      }
      frontier = next
    }
    return { tops }
  }

  private grantOfRun(runId: string): MutableGrant | undefined {
    for (const grant of this.grants.values()) if (grant.runs.has(runId)) return grant
    return undefined
  }

  /** Drops the grants whose tree has ended. */
  private sweep(): void {
    if (!this.facts) return
    for (const [threadId, grant] of this.grants) {
      if (this.live(grant)) continue
      this.grants.delete(threadId)
      for (const runId of grant.runs) {
        this.ended.delete(runId)
        this.ended.add(runId)
      }
    }
    for (const runId of this.ended) {
      if (this.ended.size <= ENDED_RUNS_MAX) break
      this.ended.delete(runId)
    }
  }

  /** The tree has a run that has not ended, or a result not yet delivered. An unreadable fact keeps it. */
  private live(grant: MutableGrant): boolean {
    const facts = this.facts!
    for (const threadId of grant.threads) if (safe(() => facts.threadBusy(threadId)) ?? true) return true
    for (const runId of grant.runs) {
      const run = safe(() => facts.run(runId))
      if (run && !TERMINAL_RUN_STATUSES.has(run.status)) return true
      if ((safe(() => facts.delegationsOf(runId)) ?? ['running']).some((status) => OPEN_DELEGATIONS.has(status))) return true
    }
    return false
  }
}

/**
 * Whether `runId`'s task tree is rooted in a webhook delivery (docs/plans/tool-api.md §1.3 "Provenance"): following what
 * caused it (the parent of a subagent's run, the run a continuation carries on, the runs whose results a wake delivers)
 * and the start of the chain of agent messages it is in (`chain:<run>`), it reaches a webhook's `schedule` run. What
 * cannot be read counts as a webhook's: a run that is gone, a cause chain deeper than `MAX_DEPTH`, and an agent's message
 * whose chain this computer cannot follow back (one named for another computer, or one with none). A person's run, a
 * plain scheduled run and anything else at the top of the tree are not.
 */
export function rootedInWebhook(facts: BrowserTreeFacts, runId: string): boolean {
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
      // A subagent's run whose parent cannot be read has a cause nobody can name.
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

/** The facts of a profile's run engine. */
/** A person's run roots as `computer` when it came from another computer, else as where it was sent (`gui`, `cli`). */
function personRoot(source: 'gui' | 'cli', fromAnotherComputer: boolean | undefined): BrowserGrantRoot {
  return fromAnotherComputer ? 'computer' : source
}

export function runEngineTreeFacts(engine: RunEngine): BrowserTreeFacts {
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
        ...(run.outcome?.agentChain ? { agentChain: run.outcome.agentChain } : {}),
        ...(run.source === 'gui' && sentFromAnotherComputer(engine, run.threadId, runId) ? { fromAnotherComputer: true as const } : {})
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

/** Whether the authenticated routed send recorded another computer for the run (`run.sent_from`); false when unreadable. */
function sentFromAnotherComputer(engine: RunEngine, threadId: string, runId: string): boolean {
  try {
    return engine.store.db
      .statement("SELECT 1 AS found FROM thread_events WHERE thread_id = ? AND run_id = ? AND type = 'run.sent_from' LIMIT 1")
      .get(threadId, runId) !== undefined
  } catch {
    return false
  }
}
