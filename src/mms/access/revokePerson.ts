import { ME } from '../../shared/accessByPerson'
import type { NodeId } from '../../shared/net'
import type { MmsProfileServices } from '../MmsProfileServices'
import { remoteChainPrefix } from '../bridge/routed/remoteAgent'
import { changesHands, type AccessChange } from '../net/store/people'
import { runsByItself } from '../scheduled/ScheduledJobService'
import type { PersonEnds } from '../../shared/people'

export interface RevokeParts {
  services: MmsProfileServices
  /**
   * Ends what `node` has open or held here that its access no longer covers. It asks for it again, checked anew.
   * `handedOver`: somebody else holds it now, or nobody, so all of it ends.
   */
  closeOpen(node: NodeId, handedOver: boolean): void
  /** Stops every call under way for `node`, and gives no saved answer of its earlier ones again. */
  handOver(node: NodeId): void
}

const startedBy = (nodes: readonly NodeId[]) => (starter: string | undefined): boolean => starter !== undefined && (nodes as readonly string[]).includes(starter)

/** What the devices `nodes` have going here, each kind read when asked. `revokePerson` ends it, and `endsOf` counts it. */
const workOf = ({ runEngine: engine, scheduled, threads }: MmsProfileServices, nodes: readonly NodeId[]) => {
  const theirs = startedBy(nodes)
  // Asked of the queue itself: opening every thread to look froze a start with many threads.
  const waiting = () => engine.queue.waitingFrom(nodes)
  return {
    messages: () => waiting().filter((item) => !item.internal),
    goals: () => threads.listAllThreads().filter((thread) => thread.goal?.state === 'working' && theirs(thread.goal.starter)),
    schedules: () => scheduled.listJobs().filter((job) => runsByItself(job) && theirs(job.starter)),
    /** Every one that isn't over, those a queued message has ready for its turn too. */
    turns: () => engine.store.listNonTerminalRuns().filter((run) => theirs(run.starter)),
    queuedRuns: () => new Set(waiting().map((item) => item.runId))
  }
}

/** How much `revokePerson` would end now of what the devices `nodes` have going here. */
export function endsOf(services: MmsProfileServices, nodes: readonly NodeId[]): PersonEnds {
  if (!nodes.length) return { turns: 0, messages: 0, goals: 0, schedules: 0, terminals: 0 }
  const work = workOf(services, nodes)
  const queued = work.queuedRuns()
  const { chains } = services.runEngine
  const editors = services.net.editorsOf(nodes) + services.netEngine.editorsOf(nodes)
  return {
    turns: work.turns().filter((run) => !queued.has(run.runId)).length,
    messages:
      work.messages().length +
      nodes.reduce((count, node) => count + chains.heldWithPrefix(remoteChainPrefix(node)).length, 0) +
      (services.personalBots?.service.waitingFrom(nodes) ?? 0),
    goals: work.goals().length,
    schedules: work.schedules().length,
    terminals: services.routedTerminals?.openOf(nodes) ?? 0,
    ...(editors ? { editors } : {})
  }
}

/**
 * Taking access away from somebody ends what they have going here at once (docs/plans/access-by-person.md, rule 8).
 * What they have open is closed at any change. Below Full, or once somebody else holds the device, their turns end, a
 * bot's answers to them too, and what would start later goes with them: queued messages, messages of their agents that wait for a person, goals, schedules (those
 * they gave a bot as well), wake-ups, reminders a bot has for them, what runs in the background, and the "Always for this
 * thread" rules they made, which would answer other people's turns.
 *
 * Work is theirs by its starter. Everybody else's goes on, in the same threads too. Each step goes on when another fails,
 * and running it twice does no harm. Resolves with whether every step worked.
 */
export async function revokePerson({ services, closeOpen, handOver }: RevokeParts, { before, after, nodes }: AccessChange): Promise<boolean> {
  const { orchestrator, runEngine: engine, scheduled, monitors, threadWakes } = services
  let worked = true
  const failed = (what: string, error: unknown): void => {
    worked = false
    console.warn(`taking access away could not ${what}`, { nodes, error: error instanceof Error ? error.message : String(error) })
  }
  const step = (what: string, work: () => void): void => {
    try {
      work()
    } catch (error) {
      failed(what, error)
    }
  }
  const handedOver = nodes.some((node) => changesHands(before, node, after?.id))
  for (const node of nodes) {
    step('close what was open', () => closeOpen(node, handedOver))
    if (handedOver) step('forget what it was answered', () => handOver(node))
  }
  if (after?.level === 'full' && !handedOver) return worked

  const theirs = startedBy(nodes)
  const work = workOf(services, nodes)

  step('remove queued messages', () => {
    for (const item of work.messages())
      step('remove a queued message', () => orchestrator.removeQueuedItem(item.threadId, item.id))
  })
  step('drop held messages', () => {
    for (const node of nodes) orchestrator.stopHeldFrom(remoteChainPrefix(node))
  })
  step('stop goals', () => {
    for (const thread of work.goals())
      step('stop a goal', () => orchestrator.goals.stopped(thread.id))
  })
  // Paused, not deleted: whoever resumes one makes it theirs. The Automations page says why.
  const whose = before.id === ME || !before.name ? 'The device it was made on' : before.name
  const why = after?.level === 'full' ? 'The device it was made on is somebody else’s now' : `${whose} no longer has Full here`
  step('pause schedules', () => {
    for (const job of work.schedules())
      step('pause a schedule', () => scheduled.pauseJob(job.id, why))
  })
  // Below Full the device loses the bots, which withdraws them (`BridgeProfileService`); the next person with Full keeps the bots.
  let withdrawn: Promise<unknown> | undefined
  if (after?.level === 'full')
    step('withdraw messages to bots', () => {
      withdrawn = services.personalBots?.service.withdrawQueued((_bot, node) => theirs(node)).catch((error: unknown) => failed('withdraw messages to bots', error))
    })
  step('end background work', () => {
    const setByThem = (runId: string | undefined): boolean => runId !== undefined && theirs(engine.store.starterOf(runId))
    monitors.stopSetBy(setByThem)
    threadWakes.cancelSetBy(setByThem)
    orchestrator.stopProviderTasksOf(setByThem)
    services.personalBots?.cancelRemindersOf(theirs)
  })
  step('revoke rules', () => {
    for (const node of nodes) orchestrator.clearApprovalRulesMadeBy(node)
  })
  await orchestrator.stopRunsOf(nodes, work.turns()).catch((error: unknown) => failed('stop turns', error))
  await withdrawn
  return worked
}
