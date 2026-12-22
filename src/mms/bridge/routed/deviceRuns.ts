import { WORK_RUNNING, type RunningChoice } from '../../../shared/bridge/workRunning'
import type { NodeId } from '../../../shared/net'
import type { BridgeNodePolicy } from '../../../shared/net/local'
import { isStricter } from '../../../shared/permissionMode'
import type { MmsProfileServices } from '../../MmsProfileServices'
import type { NodePolicy, NodePolicyChange } from '../../net/store/nodePolicy'
import { DomainRpcError } from '../../protocol/domainRegistry'

/** One turn a device started that is working here now. */
export interface DeviceRun {
  threadId: string
  runId: string
}

/** The turns working now that `node` started or wrote into, as each run's own log says (`run.sent_from`). */
export function runsOfDevice(
  services: Pick<MmsProfileServices, 'runEngine'>,
  node: string
): DeviceRun[] {
  return services.runEngine.store.db
    .statement(
      `SELECT thread_id AS threadId, run_id AS runId FROM runs WHERE status IN ('starting','running','finalizing')
         AND EXISTS (SELECT 1 FROM thread_events e WHERE e.thread_id = runs.thread_id AND e.run_id = runs.run_id
           AND e.type = 'run.sent_from' AND json_extract(e.payload, '$.node') = ?)
       ORDER BY requested_at`
    )
    .all(node) as unknown as DeviceRun[]
}

/** Stops those turns and nothing after them: a turn that began since is not the one named here. */
export async function stopDeviceRun(
  services: Pick<MmsProfileServices, 'orchestrator'>,
  { threadId, runId }: DeviceRun
): Promise<void> {
  await services.orchestrator.stopThread(threadId, 'remote', { runId })
}

/**
 * The turns of `node` a change stops or leaves beyond what the device may then do. A block stops them all. Below that,
 * one already beyond (it was let finish) is not counted twice, and a bot's turn never is: it asks for the device's
 * level again at every step (`BotEngine.deviceLimitNow`).
 */
export function runsBeyond(
  services: MmsProfileServices,
  node: string,
  before: NodePolicy,
  after: NodePolicy
): DeviceRun[] {
  if (after.blocked) return before.blocked ? [] : runsOfDevice(services, node)
  const beyond = (run: DeviceRun, policy: NodePolicy): boolean =>
    !policy.work ||
    isStricter(policy.maxPermissionMode, services.orchestrator.runPermissionMode(run.runId))
  return runsOfDevice(services, node).filter(
    (run) =>
      beyond(run, after) &&
      !beyond(run, before) &&
      !services.personalBots?.liveBotOfThread(run.threadId)
  )
}

/** A change of what `node` may do here, and what becomes of the turns it runs here. */
export interface DevicePolicyChange {
  node: NodeId
  change: NodePolicyChange
  running?: RunningChoice
  /** Another computer asks for it: the rules it is held to, run again right before the save. Its refusal names no thread. */
  fromComputer?: { check: () => void }
}

/**
 * Saves a change of what a device may do here, in the networking it is paired over, the way `running` says
 * (`RunningChoice`). Its turns are looked up right before the row is written, so none starts unseen in between.
 */
export async function setDevicePolicy(
  services: MmsProfileServices,
  { node, change, running, fromComputer }: DevicePolicyChange
): Promise<{ policy: BridgeNodePolicy }> {
  let runs: DeviceRun[] = []
  const check = (): void => {
    fromComputer?.check()
    if (!running) return
    const before = services.net.runtime().policy.saved(node)
    runs = runsBeyond(services, node, before, { ...before, ...change })
    if (running !== 'ask' || !runs.length) return
    const name =
      !fromComputer && runs.length === 1
        ? services.threads.getThread(runs[0].threadId)?.name
        : undefined
    throw new DomainRpcError(WORK_RUNNING, 'Threads this device started are still running here.', {
      count: runs.length,
      ...(name ? { name } : {})
    })
  }
  const saved = services.netEngine.isEngine(node)
    ? await services.netEngine.setPolicy(node, change, { check, fromComputer: !!fromComputer })
    : await services.net.policyChecked(node, { ...change }, check)
  // A block stops them itself (`cleanUpBlockedDevice`).
  if (running === 'stop' && !change.blocked)
    await Promise.all(runs.map((run) => stopDeviceRun(services, run)))
  return saved
}
