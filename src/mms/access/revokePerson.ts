import type { NodeId } from '../../shared/net'
import type { MmsProfileServices } from '../MmsProfileServices'
import { remoteChainPrefix } from '../bridge/routed/remoteAgent'
import type { AccessChange } from '../net/store/people'

export interface RevokeParts {
  services: MmsProfileServices
  /** Ends what `node` has open or held here that its access no longer covers. It asks for it again, checked anew. */
  closeOpen(node: NodeId): void
}

/**
 * Taking access away from somebody ends what they have going here at once (docs/plans/access-by-person.md, rule 8).
 * What they have open is closed at any change. Below Full, their turns end, a bot's answers to them too, and what would
 * start later goes with them: queued messages, messages of their agents that wait for a person, goals, schedules (those
 * they gave a bot as well), wake-ups and what runs in the background, and the "Always for this thread" rules they made,
 * which would answer other people's turns.
 *
 * Work is theirs by its starter. Everybody else's goes on, in the same threads too. Each step goes on when another fails,
 * and running it twice does no harm.
 */
export async function revokePerson({ services, closeOpen }: RevokeParts, { after, nodes }: AccessChange): Promise<void> {
  const { orchestrator, runEngine: engine, scheduled, threads, monitors, threadWakes } = services
  const step = (what: string, work: () => void): void => {
    try {
      work()
    } catch (error) {
      console.warn(`taking access away could not ${what}`, { nodes, error: error instanceof Error ? error.message : String(error) })
    }
  }
  for (const node of nodes) step('close what was open', () => closeOpen(node))
  if (after?.level === 'full') return

  const theirs = (starter: string | undefined): boolean => starter !== undefined && (nodes as readonly string[]).includes(starter)

  // Asked of the queue itself: opening every thread to look froze a start with many threads.
  step('remove queued messages', () => {
    for (const item of engine.queue.waitingFrom(nodes))
      if (!item.internal) step('remove a queued message', () => orchestrator.removeQueuedItem(item.threadId, item.id))
  })
  step('drop held messages', () => {
    for (const node of nodes) orchestrator.stopHeldFrom(remoteChainPrefix(node))
  })
  step('stop goals', () => {
    for (const thread of threads.listAllThreads())
      if (thread.goal?.state === 'working' && theirs(thread.goal.starter)) step('stop a goal', () => orchestrator.goals.stopped(thread.id))
  })
  // Paused, not deleted: whoever resumes one makes it theirs.
  step('pause schedules', () => {
    for (const job of scheduled.listJobs())
      if (job.enabled && theirs(job.starter)) step('pause a schedule', () => scheduled.pauseJob(job.id, 'access_taken_away'))
  })
  step('end background work', () => {
    const setByThem = (runId: string | undefined): boolean => runId !== undefined && theirs(engine.store.starterOf(runId))
    monitors.stopSetBy(setByThem)
    threadWakes.cancelSetBy(setByThem)
    orchestrator.stopProviderTasksOf(setByThem)
  })
  step('revoke rules', () => {
    for (const node of nodes) orchestrator.clearApprovalRulesMadeBy(node)
  })
  const turns = engine.store.listNonTerminalRuns().filter((run) => theirs(run.starter))
  await orchestrator.stopRunsOf(nodes, turns).catch((error: unknown) => console.warn('taking access away could not stop turns', { nodes, error: error instanceof Error ? error.message : String(error) }))
}
