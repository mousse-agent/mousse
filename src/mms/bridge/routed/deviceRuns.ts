import { createHash } from 'node:crypto'
import { WORK_RUNNING, type Running } from '../../../shared/bridge/workRunning'
import type { NodeId } from '../../../shared/net'
import type { BridgeNodePolicy } from '../../../shared/net/local'
import { isStricter } from '../../../shared/permissionMode'
import type { MmsProfileServices } from '../../MmsProfileServices'
import type { NodePolicy, NodePolicyChange } from '../../net/store/nodePolicy'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { runEngineTreeFacts, runLineage } from '../../run/webhookProvenance'
import { cleanUpDevice } from './deviceCleanup'

/** One turn that works here now for a device. */
export interface DeviceRun {
  threadId: string
  runId: string
  /** The turn the device itself started or wrote into, which this one comes from; itself, unless it is a subagent's or a later part of that work. */
  root: { threadId: string; runId: string }
}

/** A turn paused by a usage limit goes on by itself. */
const LIVE = new Set(['starting', 'running', 'finalizing', 'paused'])

/**
 * The turns at work now for the device `nodes` are the pairings of: those it started or wrote into, as each run's own
 * log says (`run.sent_from`), and what came of them, as subagents and the turns their results start.
 */
export function runsOfDevice(
  services: Pick<MmsProfileServices, 'runEngine'>,
  nodes: readonly string[]
): DeviceRun[] {
  const engine = services.runEngine
  const sentFrom = engine.store.db.statement(
    `SELECT 1 FROM thread_events WHERE thread_id = ? AND run_id = ? AND type = 'run.sent_from'
       AND json_extract(payload, '$.node') IN (SELECT value FROM json_each(?)) LIMIT 1`
  )
  const facts = runEngineTreeFacts(engine)
  const ids = JSON.stringify(nodes)
  return engine.store
    .listNonTerminalRuns()
    .filter((run) => LIVE.has(run.status))
    .flatMap(({ threadId, runId }) => {
      const root = runLineage(facts, runId).filter((run) => sentFrom.get(run.threadId, run.runId, ids)).at(-1)
      return root ? [{ threadId, runId, root }] : []
    })
}

/**
 * Stops those turns, each from the thread the device wrote in, so nothing of that work wakes it again. A turn someone
 * else runs in that thread by now goes on: only the device's own work below it stops then.
 */
export async function stopDeviceRuns(
  services: Pick<MmsProfileServices, 'orchestrator' | 'runEngine'>,
  runs: readonly DeviceRun[]
): Promise<void> {
  const { orchestrator, runEngine } = services
  const reached = new Set<string>()
  const stops: Array<Promise<unknown>> = []
  for (const threadId of new Set(runs.map(({ root }) => root.threadId))) {
    const runId = runs.find((run) => run.threadId === threadId)?.runId
    if (!runId && runEngine.getActiveRun(threadId)) continue
    for (const below of runEngine.subtreeDepths(threadId).keys()) reached.add(below)
    stops.push(orchestrator.stopThread(threadId, 'remote', runId ? { runId } : {}))
  }
  for (const { threadId, runId } of runs)
    if (!reached.has(threadId)) stops.push(orchestrator.stopThread(threadId, 'remote', { runId }))
  const failed = (await Promise.allSettled(stops)).find((stop) => stop.status === 'rejected')
  if (failed) throw failed.reason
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
): DeviceRun[] {
  const { policy } = services.net.runtime()
  const levels = nodes.map((node) => {
    const before = policy.saved(node)
    return { before, after: { ...before, ...change } }
  })
  const open = levels.filter(({ before, after }) => !before.blocked || !after.blocked)
  if (!open.length) return []
  const runs = runsOfDevice(services, nodes)
  if (change.blocked) return runs
  const beyond = (run: DeviceRun, level: NodePolicy): boolean =>
    !level.work ||
    isStricter(level.maxPermissionMode, services.orchestrator.runPermissionMode(run.runId))
  return runs.filter(
    (run) =>
      open.some(({ before, after }) => beyond(run, after) && !beyond(run, before)) &&
      !services.personalBots?.liveBotOfThread(run.threadId)
  )
}

/** How an answer names a thread it was asked about: nothing another computer could read more from. */
const mark = (runId: string): string => createHash('sha256').update(runId).digest('hex').slice(0, 8)

/** Refuses with `work_running` until the person answered for every thread of `runs`. */
function requireAnswer(
  services: MmsProfileServices,
  runs: readonly DeviceRun[],
  running: Running,
  named: boolean
): void {
  const roots = [...new Map(runs.map(({ root }) => [root.runId, root])).values()]
  const marks = roots.map((root) => mark(root.runId))
  const answered = running === 'ask' ? [] : running.runs.split(' ')
  if (marks.every((each) => answered.includes(each))) return
  const name =
    named && roots.length === 1 ? services.threads.getThread(roots[0]!.threadId)?.name : undefined
  throw new DomainRpcError(WORK_RUNNING, 'Threads this device started are still running here.', {
    count: roots.length,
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
  /**
   * Another computer asks for it: the rules it is held to, run again right before the save. Its refusal names no thread.
   * `itself`: the device lowers its own access, which `check` holds it to.
   */
  fromComputer?: { check: () => void; itself?: true }
}

/**
 * Saves a change of what a device may do here, over every pairing with it, the way `running` says (`Running`). Its
 * turns are looked up right before the rows are written, so none starts unseen in between.
 */
export async function setDevicePolicy(
  services: MmsProfileServices,
  { node, change, running, fromComputer }: DevicePolicyChange
): Promise<{ policy: BridgeNodePolicy }> {
  const [, ...also] = pairingsOf(services, node)
  let runs: DeviceRun[] = []
  const check = (): void => {
    fromComputer?.check()
    if (!running) return
    runs = runsBeyond(services, [node, ...also], change)
    requireAnswer(services, runs, running, !fromComputer)
  }
  const saved = services.netEngine.isEngine(node)
    ? await services.netEngine.setPolicy(node, change, { check, fromComputer: !!fromComputer && !fromComputer.itself, also })
    : await services.net.policyChecked(node, { ...change }, check)
  // A block stops them itself (`cleanUpDevice`).
  if (stops(running) && !change.blocked) await stopDeviceRuns(services, runs)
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
 * Removes a device the way `running` says (`Running`), and takes away what it leaves here (`cleanUpDevice`). Also when
 * the removal has started and could not finish: the device is served nothing from then on.
 */
export async function removeDevice(
  services: MmsProfileServices,
  { node, running, fromComputer, remove }: DeviceRemoval
): Promise<void> {
  const nodes = pairingsOf(services, node)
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
    await cleanUp()
    throw error
  }
  await cleanUp()

  async function cleanUp(): Promise<void> {
    for (const each of nodes) await cleanUpDevice(services, each, { runs: stops(running) })
  }
}
