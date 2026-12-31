import { createHash } from 'node:crypto'
import { WORK_RUNNING, type Running } from '../../../shared/bridge/workRunning'
import type { NodeId } from '../../../shared/net'
import { startedBy } from '../../access/revokeDevice'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { RunRecord } from '../../run/types'

/** A turn paused by a usage limit goes on by itself. */
const LIVE = new Set(['starting', 'running', 'finalizing', 'paused'])

/** The turns at work now that the device `nodes` are the pairings of started, or that came of what it started. */
export const runsOfDevice = ({ runEngine }: Pick<MmsProfileServices, 'runEngine'>, nodes: readonly NodeId[]): RunRecord[] =>
  runEngine.store.listNonTerminalRuns().filter((run) => LIVE.has(run.status) && startedBy(nodes)(run.starter))

/** The thread a person knows the work of `threadId` by: the one its subagents belong to. */
function leadOf({ runEngine }: MmsProfileServices, threadId: string): string {
  const seen = new Set<string>()
  for (let at = threadId; ; ) {
    const above = runEngine.delegations.getLineage(at)
    if (above?.relationship !== 'subagent' || seen.has(at)) return at
    seen.add(at)
    at = above.parentThreadId
  }
}

/** Every pairing with the device `node` is one of: a change of the device is a change of them all. */
export function pairingsOf(services: MmsProfileServices, node: NodeId): NodeId[] {
  const { netEngine } = services
  if (!netEngine.isEngine(node)) return [node]
  const others = netEngine.devicePairings(netEngine.deviceKey(node)).map((pairing) => pairing.node)
  return [node, ...others.filter((other) => other !== node)]
}

/** How an answer names a thread it was asked about: nothing another computer could read more from. */
const mark = (threadId: string): string => createHash('sha256').update(threadId).digest('hex').slice(0, 8)

/** Refuses with `work_running` until the person answered for every thread of `runs`. */
function requireAnswer(
  services: MmsProfileServices,
  runs: readonly RunRecord[],
  running: Running
): void {
  const leads = [...new Set(runs.map((run) => leadOf(services, run.threadId)))]
  const marks = leads.map(mark)
  const answered = running === 'ask' ? [] : running.runs.split(' ')
  if (marks.every((each) => answered.includes(each))) return
  const name = leads.length === 1 ? services.threads.getThread(leads[0]!)?.name : undefined
  throw new DomainRpcError(WORK_RUNNING, 'Threads this device started are still running here.', {
    count: leads.length,
    runs: marks.join(' '),
    ...(name ? { name } : {})
  })
}

/** Removing a device, whose turns here stop. */
export interface DeviceRemoval {
  node: NodeId
  running?: Running
  /** The removal itself. It calls `ask` right before the device is served nothing more: a turn may have begun since. */
  remove: (ask: () => void) => Promise<unknown>
}

/**
 * Removes a device, asking first about what it runs here when `running` says so, and takes away what it leaves here (`revokeDevice`). Also when
 * the removal has started and could not finish: the device is served nothing from then on.
 */
export async function removeDevice(
  services: MmsProfileServices,
  { node, running, remove }: DeviceRemoval
): Promise<void> {
  const nodes = pairingsOf(services, node)
  const { access } = services.net.runtime()
  const before = access.of({ node })
  const ask = (): void => {
    if (running) requireAnswer(services, runsOfDevice(services, nodes), running)
  }
  ask()
  const { netEngine } = services
  const engine = netEngine.isEngine(node)
  try {
    await remove(ask)
  } catch (error) {
    if (!engine || pairingsOf(services, node).some((each) => netEngine.serving(each))) throw error
    await revoke()
    throw error
  }
  await revoke()

  async function revoke(): Promise<void> {
    await access.revokeDevice({ before, after: null, nodes })
  }
}
