import { devicesOf, readStarter, startersOf, type AccessEnds } from '../../shared/access'
import type { NodeId } from '../../shared/net'
import type { MmsProfileServices } from '../MmsProfileServices'
import { remoteChainPrefix } from '../bridge/routed/remoteAgent'
import type { AccessMoved } from '../net/store/deviceAccess'
import { runsByItself } from '../scheduled/ScheduledJobService'

export interface RevokeParts {
  services: MmsProfileServices
  /**
   * Ends what `node` has open or held here that its access no longer covers. It asks for it again, checked anew. `gone`:
   * it isn't paired any more, so all of it ends.
   */
  closeOpen(node: NodeId, gone: boolean): void
}

/** Whether work is one of `nodes`'s. Work this computer has a part in goes on without them, and can't leave it any more. */
export const startedBy = (nodes: readonly NodeId[]) => (saved: string | undefined): boolean => {
  const starter = readStarter(saved)
  return !startersOf(starter).includes('local') && devicesOf(starter).some((node) => nodes.includes(node))
}

/** What the devices `nodes` have going here, each kind read when asked. `revokeDevice` ends it, and `endsOf` counts it. */
const workOf = ({ runEngine: engine, scheduled, threads }: MmsProfileServices, nodes: readonly NodeId[]) => {
  const theirs = startedBy(nodes)
  // Asked of the queue itself: opening every thread to look froze a start with many threads.
  const waiting = () => engine.queue.waitingFrom(theirs)
  return {
    messages: () => waiting().filter((item) => !item.internal),
    goals: () => threads.listAllThreads().filter((thread) => thread.goal?.state === 'working' && theirs(thread.goal.starter)),
    schedules: () => scheduled.listJobs().filter((job) => runsByItself(job) && theirs(job.starter)),
    /** Every one that isn't over, those a queued message has ready for its turn too. */
    turns: () => engine.store.listNonTerminalRuns().filter((run) => theirs(run.starter)),
    queuedRuns: () => new Set(waiting().map((item) => item.runId))
  }
}

/** Every device that something saved here came from, those that are gone too. */
export function devicesWithWork({ runEngine: engine, scheduled, threads }: MmsProfileServices): NodeId[] {
  const starters = [
    ...engine.queue.waitingFrom(() => true).map((item) => item.starter),
    ...threads.listAllThreads().map((thread) => thread.goal?.starter),
    ...scheduled.listJobs().map((job) => job.starter),
    ...engine.store.listNonTerminalRuns().map((run) => run.starter)
  ]
  return [...new Set(starters.flatMap((starter) => devicesOf(readStarter(starter))))]
}

/** How much `revokeDevice` would end now of what the devices `nodes` have going here. */
export function endsOf(services: MmsProfileServices, nodes: readonly NodeId[]): AccessEnds {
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
 * Taking access away from a device ends what it has going here at once (docs/plans/access-by-device.md, rule 7). What it
 * has open is closed at any change. Below Full its turns end, a bot's answers to it too, and what would start later goes
 * with them: queued messages, messages of its agents that wait for a person, goals, schedules (those it gave a bot as
 * well), wake-ups, reminders a bot has for it, what runs in the background, and the "Always for this thread" rules made
 * from it, which would answer other devices' turns.
 *
 * Work is a device's by its starter. All other work goes on, in the same threads too. Each step goes on when another
 * fails, and running it twice does no harm.
 */
export async function revokeDevice({ services, closeOpen }: RevokeParts, { after, nodes }: AccessMoved): Promise<void> {
  const { orchestrator, runEngine: engine, scheduled, monitors, threadWakes } = services
  const step = (what: string, work: () => void): void => {
    try {
      work()
    } catch (error) {
      console.warn(`taking access away could not ${what}`, { nodes, error: error instanceof Error ? error.message : String(error) })
    }
  }
  for (const node of nodes) step('close what was open', () => closeOpen(node, after === null))
  if (after?.level === 'full') return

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
  // Paused, not deleted: it is the device's that resumes it. The Automations page says why.
  step('pause schedules', () => {
    for (const job of work.schedules())
      step('pause a schedule', () => scheduled.pauseJob(job.id, 'The device it was made on no longer has Full here'))
  })
  step('end background work', () => {
    const setByIt = (runId: string | undefined): boolean => runId !== undefined && theirs(engine.store.starterOf(runId))
    monitors.stopSetBy(setByIt)
    threadWakes.cancelSetBy(setByIt)
    orchestrator.stopProviderTasksOf(setByIt)
    services.personalBots?.cancelRemindersOf(theirs)
  })
  step('revoke rules', () => {
    for (const node of nodes) orchestrator.clearApprovalRulesMadeBy(node)
  })
  await orchestrator.stopRunsOf(theirs, work.turns()).catch((error: unknown) => console.warn('taking access away could not stop turns', { nodes, error: error instanceof Error ? error.message : String(error) }))
}
