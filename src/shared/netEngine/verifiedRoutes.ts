import type { BridgeNodePolicy } from '../net/local'
import { narrowPermissionMode } from '../permissionMode'
import type { NetEngineDevice, NetEngineStatus } from './local'

export function routePriority(route: NetEngineDevice['route']): number {
  if (!route) return 3
  if (route === 'relay') return 2
  return route === 'lan' ? 0 : 1
}

/** Only hello proofs that verified but collided with a live pin enter this list. */
export function verifiedRoutes<T extends { node: string; deviceId?: string }>(
  rows: readonly T[],
  conflicts: NetEngineStatus['computerConflicts'],
  online: (row: T) => boolean,
  priority: (row: T) => number = () => 0
): Map<string, T[]> {
  // Copied profiles can prove the same computer key from different endpoints.
  const endpoints = new Map(rows.map(row => [row.node, row.deviceId]))
  const holders = new Map<string, string>()
  for (const { holder, refused } of conflicts ?? []) {
    if (holder && endpoints.get(holder) && endpoints.get(holder) === endpoints.get(refused)) holders.set(refused, holder)
  }
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const key = holders.get(row.node) ?? row.node
    const group = groups.get(key) ?? []
    if (row.node === key) group.unshift(row)
    else group.push(row)
    groups.set(key, group)
  }
  const result = new Map<string, T[]>()
  for (const group of groups.values()) {
    const primary = group.filter(online).sort((a, b) => priority(a) - priority(b))[0] ?? group[0]!
    result.set(primary.node, group)
  }
  return result
}

/** A read-only summary. Each grant still enforces its own policy. */
export function commonAccess(policies: BridgeNodePolicy[]): BridgeNodePolicy {
  return {
    blocked: policies.some(p => p.blocked),
    maxPermissionMode: narrowPermissionMode(...policies.map(p => p.maxPermissionMode)),
    terminal: policies.every(p => p.terminal),
    editor: policies.every(p => p.editor),
    work: policies.every(p => p.work),
    bots: policies.some(p => !p.bots || p.bots === 'off') ? 'off' : policies.every(p => p.bots === 'full') ? 'full' : 'use',
    agentReach: policies.some(p => !p.agentReach || p.agentReach === 'none') ? 'none' : policies.every(p => p.agentReach === 'all') ? 'all' : 'launched'
  }
}
