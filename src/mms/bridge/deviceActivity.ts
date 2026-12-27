/**
 * What a Devices page asks about a device: what was done here from it (from the audit) and the "Always" rules made on it.
 * Everything is read from this computer's own records; nothing is asked of the device, and no path of this computer is
 * returned (a folder a device asked to open is kept hashed in the audit and left out here).
 */
import type { MmsProfileServices } from '../MmsProfileServices'
import type { NodeId } from '../../shared/net'
import { threadSharing } from '../data/localOnlyThreads'
import {
  DEVICE_ACTIVITY_ROWS,
  DEVICE_ACTIVITY_WINDOW_MS,
  type DeviceActivity,
  type DeviceActivityEntry,
  type DeviceRulesCleared,
  type DeviceRuleView
} from '../../shared/bridge/deviceActivity'
import type { BridgeAuditEntry, SqliteBridgeAudit } from '../net/store/audit'
import { pairingsOf } from './routed/deviceRuns'

const HOUR_MS = 60 * 60 * 1000

interface Sources {
  services: MmsProfileServices
  audit: Pick<SqliteBridgeAudit, 'summary' | 'reads' | 'recent'>
  /** Another computer asks: it is told nothing of a private thread. */
  afar: boolean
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

function entryOf({ services }: Sources, row: BridgeAuditEntry): DeviceActivityEntry {
  const entry: DeviceActivityEntry = {
    at: row.at,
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

/** Another computer is told the rules of the threads it sees, which it can clear by name. */
function rulesOf({ services, afar }: Sources, nodes: readonly NodeId[]): DeviceRuleView[] {
  const sharing = threadSharing(services.threads)
  return nodes
    .flatMap((node) => services.orchestrator.listApprovalRulesMadeBy(node))
    .map(({ threadId, rule }) => ({ threadId, threadName: threadHere(services, threadId)?.name ?? null, rule }))
    .filter(({ threadId, threadName }) => !afar || (threadName !== null && sharing(threadId) === 'shared'))
}

/** What a device did here lately, over every pairing with it, what it read in the last day, and the "Always" rules made on it. */
export function deviceActivityOf(sources: Sources, device: NodeId, now = Date.now()): DeviceActivity {
  const { audit, services, afar } = sources
  const nodes = pairingsOf(services, device)
  const since = now - DEVICE_ACTIVITY_WINDOW_MS
  const summary = audit.summary(nodes, since)
  const firstHour = Math.floor(now / HOUR_MS) - 23
  const byHour = new Map<number, { hour: number; calls: number; bytes: number }>()
  for (const { hour, calls, bytes } of nodes.flatMap((node) => audit.reads(node))) {
    if (hour < firstHour) continue
    const total = byHour.get(hour) ?? { hour, calls: 0, bytes: 0 }
    byHour.set(hour, { hour, calls: total.calls + calls, bytes: total.bytes + bytes })
  }
  const hours = [...byHour.values()].sort((a, b) => b.hour - a.hour)
  const sharing = threadSharing(services.threads)
  const rows = audit.recent(DEVICE_ACTIVITY_ROWS, nodes).filter(({ thread }) => !afar || !thread || sharing(thread) !== 'hidden')
  return {
    now,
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
 * Takes away the "Always" rules made on a device: one rule, or all of them. Only rules whose source approval was answered
 * on it are reachable, so those made here and on other devices are kept.
 */
export function clearDeviceRules(sources: Sources, device: NodeId, one?: { threadId: string; ruleId: string }): DeviceRulesCleared {
  const nodes = pairingsOf(sources.services, device)
  const removed = nodes.reduce((total, node) => total + sources.services.orchestrator.clearApprovalRulesMadeBy(node, one), 0)
  return { removed, rules: rulesOf(sources, nodes) }
}
