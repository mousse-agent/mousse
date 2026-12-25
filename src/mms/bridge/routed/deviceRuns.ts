import { createHash } from 'node:crypto'
import { WORK_RUNNING, type Running } from '../../../shared/bridge/workRunning'
import type { NodeId } from '../../../shared/net'
import type { BridgeNodePolicy } from '../../../shared/net/local'
import { isStricter } from '../../../shared/permissionMode'
import type { MmsProfileServices } from '../../MmsProfileServices'
import type { NodePolicy, NodePolicyChange } from '../../net/store/nodePolicy'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { RunRecord } from '../../run/types'

/** A turn paused by a usage limit goes on by itself. */
const LIVE = new Set(['starting', 'running', 'finalizing', 'paused'])

/** The turns at work now that the device `nodes` are the pairings of started, or that came of what it started. */
const runsOfDevice = ({ runEngine }: Pick<MmsProfileServices, 'runEngine'>, nodes: readonly string[]): RunRecord[] =>
  runEngine.store.listNonTerminalRuns().filter((run) => LIVE.has(run.status) && nodes.includes(run.starter))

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

/**
 * The turns a change stops or leaves beyond what the device may then do. A block stops them all. Below that, one already
 * beyond (it was let finish) is not counted twice, and a bot's turn never is: it asks for the device's level again at
 * every step (`BotEngine.deviceLimitNow`).
 */
function runsBeyond(
  services: MmsProfileServices,
  nodes: readonly NodeId[],
  change: NodePolicyChange
): RunRecord[] {
  const { policy } = services.net.runtime()
  const levels = nodes.map((node) => {
    const before = policy.saved(node)
    return { before, after: { ...before, ...change } }
  })
  const open = levels.filter(({ before, after }) => !before.blocked || !after.blocked)
  if (!open.length) return []
  const runs = runsOfDevice(services, nodes)
  if (change.blocked) return runs
  const beyond = (run: RunRecord, level: NodePolicy): boolean =>
    !level.work ||
    isStricter(level.maxPermissionMode, services.orchestrator.runPermissionMode(run.runId))
  return runs.filter(
    (run) =>
      open.some(({ before, after }) => beyond(run, after) && !beyond(run, before)) &&
      !services.personalBots?.liveBotOfThread(run.threadId)
  )
}

/** How an answer names a thread it was asked about: nothing another computer could read more from. */
const mark = (threadId: string): string => createHash('sha256').update(threadId).digest('hex').slice(0, 8)

/** Refuses with `work_running` until the person answered for every thread of `runs`. */
function requireAnswer(
  services: MmsProfileServices,
  runs: readonly RunRecord[],
  running: Running,
  named: boolean
): void {
  const leads = [...new Set(runs.map((run) => leadOf(services, run.threadId)))]
  const marks = leads.map(mark)
  const answered = running === 'ask' ? [] : running.runs.split(' ')
  if (marks.every((each) => answered.includes(each))) return
  const name =
    named && leads.length === 1 ? services.threads.getThread(leads[0]!)?.name : undefined
  throw new DomainRpcError(WORK_RUNNING, 'Threads this device started are still running here.', {
    count: leads.length,
    runs: marks.join(' '),
    ...(name ? { name } : {})
  })
}

const stops = (running: Running | undefined): boolean =>
  typeof running === 'object' && running.then === 'stop'

/** A change of what a device may do here, and what becomes of the turns it runs here. */
export interface DevicePolicyChange {
  node: NodeId
  change: NodePolicyChange
  running?: Running
  /** Another computer asks for it: the rules it is held to, run again right before the save. Its refusal names no thread. */
  fromComputer?: { check: () => void }
}

/**
 * Saves a change of what a device may do here, over every pairing with it, the way `running` says (`Running`). Its
 * turns are looked up right before the rows are written, so none starts unseen in between.
 */
export async function setDevicePolicy(
  services: MmsProfileServices,
  { node, change, running, fromComputer }: DevicePolicyChange
): Promise<{ policy: BridgeNodePolicy }> {
  const nodes = pairingsOf(services, node)
  const [, ...also] = nodes
  let runs: RunRecord[] = []
  const check = (): void => {
    fromComputer?.check()
    if (!running) return
    runs = runsBeyond(services, nodes, change)
    requireAnswer(services, runs, running, !fromComputer)
  }
  const save = (): Promise<{ policy: BridgeNodePolicy }> =>
    services.netEngine.isEngine(node)
      ? services.netEngine.setPolicy(node, change, { check, also })
      : services.net.policyChecked(node, { ...change }, check)
  // Asked and not refused: what still runs beyond the new level was let finish, now or before.
  const saved = running && !stops(running) ? await services.net.runtime().access.lettingFinish(nodes, save) : await save()
  // A level below Full stops them itself (`revokePerson`); a narrower permission limit alone doesn't.
  if (stops(running) && !change.blocked) await services.orchestrator.stopRunsOf(nodes, runs)
  return saved
}

/** Removing a device, and what becomes of the turns it runs here. */
export interface DeviceRemoval {
  node: NodeId
  running?: Running
  /** Another computer asks for it: its refusal names no thread. */
  fromComputer?: boolean
  /** The removal itself. It calls `ask` right before the device is served nothing more: a turn may have begun since. */
  remove: (ask: () => void) => Promise<unknown>
}

/**
 * Removes a device the way `running` says (`Running`), and takes away what it leaves here (`revokePerson`). Also when
 * the removal has started and could not finish: the device is served nothing from then on.
 */
export async function removeDevice(
  services: MmsProfileServices,
  { node, running, fromComputer, remove }: DeviceRemoval
): Promise<void> {
  const nodes = pairingsOf(services, node)
  const { access } = services.net.runtime()
  const before = access.personOf(node)
  const ask = (): void => {
    if (running) requireAnswer(services, runsOfDevice(services, nodes), running, !fromComputer)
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
    await access.revokePerson({ before, after: null, nodes, ...(stops(running) ? {} : { keepTurns: true }) })
  }
}
