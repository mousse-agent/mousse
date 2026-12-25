/**
 * What the Devices screen asks this computer about another one: what it did here (from the audit), the
 * "Always" rules a person on it made, and which turns of a thread it sent. Everything is read from this
 * computer's own records; nothing is asked of the other computer, and no path of this computer is returned
 * (a folder the device asked to open is kept hashed in the audit and left out here).
 */
import type { MmsProfileServices } from '../MmsProfileServices'
import type { NetRuntime } from '../net/NetService'
import { NetError, isId, type NodeId } from '../../shared/net'
import { isPersonId } from '../../shared/people'
import {
  BRIDGE_ACTIVITY_METHODS,
  DEVICE_ACTIVITY_ROWS,
  DEVICE_ACTIVITY_WINDOW_MS,
  type ActivityOf,
  type BridgeActivityMethod,
  type BridgeActivityParams,
  type DeviceActivity,
  type DeviceActivityEntry,
  type DeviceRulesCleared,
  type DeviceRuleView,
  type MessageSenders
} from '../../shared/bridge/deviceActivity'
import type { BridgeAuditEntry } from '../net/store/audit'
import { deviceNameOf } from './routed/deviceName'

const HOUR_MS = 60 * 60 * 1000
/** A run's sender is read from at most this many events; a thread has far fewer turns from other computers. */
const SENDER_EVENTS_MAX = 5_000

function invalid(): never {
  throw new NetError('bad_request')
}

/** Exact local DTOs: a missing, extra or malformed key is refused. */
export function validateActivityParams<M extends BridgeActivityMethod>(
  method: M,
  value: unknown
): BridgeActivityParams[M] {
  if (!(BRIDGE_ACTIVITY_METHODS as readonly string[]).includes(method)) throw new NetError('forbidden')
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const row = value as Record<string, unknown>
  const [required, optional]: [string[], string[]] =
    method === 'bridge.messageSenders'
      ? [['threadId'], []]
      : [[Object.hasOwn(row, 'person') ? 'person' : 'node'], method === 'bridge.activity' ? [] : ['threadId', 'ruleId']]
  if (
    required.some((key) => !Object.hasOwn(row, key)) ||
    Object.keys(row).some((key) => !required.includes(key) && !optional.includes(key))
  )
    return invalid()
  if (row.node !== undefined && !isId('node', row.node)) return invalid()
  if (row.person !== undefined && !isPersonId(row.person)) return invalid()
  for (const key of ['threadId', 'ruleId'])
    if (row[key] !== undefined && (typeof row[key] !== 'string' || !row[key] || (row[key] as string).length > 512))
      return invalid()
  // A rule is named by its thread and its id together.
  if (method === 'bridge.clearDeviceRules' && (row.threadId === undefined) !== (row.ruleId === undefined))
    return invalid()
  return structuredClone(row) as unknown as BridgeActivityParams[M]
}

interface Sources {
  services: MmsProfileServices
  runtime: Pick<NetRuntime, 'audit' | 'identity' | 'people'>
  now: number
  /** A device's name, from the peer directory (v1 devices and engine pairings); the v1 roster when absent. */
  name?: (node: NodeId) => string
}

/** A thread of this computer by id; anything else (a deleted thread, an id of another computer) is not found. */
function threadHere(services: MmsProfileServices, id: string): { name: string } | undefined {
  try {
    return services.threads.getThread(id)
  } catch {
    return undefined
  }
}

/** The audit's name for a folder a device asked to open and was refused; it is a hash of a path, never shown. */
const isHashedPath = (project: string): boolean => project.startsWith('path:')

function entryOf(
  sources: Sources,
  row: BridgeAuditEntry
): DeviceActivityEntry {
  const { services } = sources
  const entry: DeviceActivityEntry = {
    at: row.at,
    device: sources.name?.(row.node) ?? deviceNameOf(sources.runtime.identity, row.node),
    count: row.count ?? 1,
    method: row.method,
    kind: row.kind,
    outcome: row.outcome
  }
  if (row.actor === 'agent') entry.actor = 'agent'
  if (row.thread) entry.thread = { id: row.thread, name: threadHere(services, row.thread)?.name ?? null }
  if (row.project && !isHashedPath(row.project))
    entry.project = { name: services.projects.getProject(row.project)?.name ?? null }
  return entry
}

const nodesOf = ({ runtime }: Sources, whose: ActivityOf): NodeId[] => ('person' in whose ? runtime.people.nodesOf(whose.person) : [whose.node])

function rulesOf({ services }: Sources, nodes: readonly NodeId[]): DeviceRuleView[] {
  return nodes.flatMap((node) => services.orchestrator.listApprovalRulesMadeBy(node)).map(({ threadId, rule }) => ({
    threadId,
    threadName: threadHere(services, threadId)?.name ?? null,
    rule
  }))
}

/** What a person did here lately from all their devices, what they read in the last day, and the "Always" rules they made. */
export function deviceActivityOf(sources: Sources, whose: ActivityOf): DeviceActivity {
  const { runtime, now } = sources
  const nodes = nodesOf(sources, whose)
  const since = now - DEVICE_ACTIVITY_WINDOW_MS
  const summary = runtime.audit.summary(nodes, since)
  const firstHour = Math.floor(now / HOUR_MS) - 23
  const byHour = new Map<number, { hour: number; calls: number; bytes: number }>()
  for (const { hour, calls, bytes } of nodes.flatMap((node) => runtime.audit.reads(node))) {
    if (hour < firstHour) continue
    const total = byHour.get(hour) ?? { hour, calls: 0, bytes: 0 }
    byHour.set(hour, { hour, calls: total.calls + calls, bytes: total.bytes + bytes })
  }
  const hours = [...byHour.values()].sort((a, b) => b.hour - a.hour)
  const rows = 'person' in whose ? runtime.audit.ofPerson(whose.person, nodes, DEVICE_ACTIVITY_ROWS) : runtime.audit.recent(DEVICE_ACTIVITY_ROWS, whose.node)
  return {
    since,
    counts: summary.counts,
    uncertain: summary.uncertain,
    refused: summary.refused,
    entries: rows.map((row) => entryOf(sources, row)),
    reads: {
      calls: hours.reduce((total, row) => total + row.calls, 0),
      bytes: hours.reduce((total, row) => total + row.bytes, 0),
      hours
    },
    rules: rulesOf(sources, nodes)
  }
}

/**
 * Takes away the "Always" rules a person made from their devices: one rule, or all of them. Only rules whose source
 * approval was answered by one of those devices are reachable, so the owner's own rules and other people's are kept.
 */
export function clearDeviceRules(
  sources: Sources,
  params: BridgeActivityParams['bridge.clearDeviceRules']
): DeviceRulesCleared {
  const nodes = nodesOf(sources, params)
  const { threadId, ruleId } = params
  const one = threadId !== undefined && ruleId !== undefined ? { threadId, ruleId } : undefined
  const removed = nodes.reduce((total, node) => total + sources.services.orchestrator.clearApprovalRulesMadeBy(node, one), 0)
  return { removed, rules: rulesOf(sources, nodes) }
}

/**
 * Which turns of a thread a person on another computer sent: the run each started carries a
 * `run.sent_from` event, and the turn's messages carry the run id as `turnId`. A thread that does not exist
 * here (the id of a thread of another computer) has none.
 */
export function messageSendersOf(sources: Sources, threadId: string): MessageSenders {
  const { services, runtime } = sources
  const runs: MessageSenders['runs'] = {}
  if (!threadHere(services, threadId)) return { runs }
  const rows = services.runEngine.store.db
    .statement(
      "SELECT run_id, payload FROM thread_events WHERE thread_id = ? AND type = 'run.sent_from' AND run_id IS NOT NULL ORDER BY seq LIMIT ?"
    )
    .all(threadId, SENDER_EVENTS_MAX)
  const names = new Map<string, string>()
  for (const row of rows) {
    const runId = String(row.run_id)
    if (runs[runId]) continue
    let node: unknown
    try {
      node = (JSON.parse(String(row.payload)) as { node?: unknown }).node
    } catch {
      continue
    }
    if (!isId('node', node)) continue
    if (!names.has(node)) names.set(node, sources.name?.(node as NodeId) ?? deviceNameOf(runtime.identity, node as NodeId))
    runs[runId] = { node: node as NodeId, name: names.get(node)! }
  }
  return { runs }
}
