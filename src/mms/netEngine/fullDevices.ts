import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { has, levelsBefore, nodesOf } from '../net/store/convertDevices'
import { DeviceRegistry } from './store'

/**
 * The devices with Full here now, or at the updates that are still to come, each by the ids an earlier build's
 * lists of devices know it by. One whose bots were switched off has none: it was on no bot's list.
 */
export function fullDevices(profileDir: string): string[][] {
  const path = join(profileDir, 'net', 'net.db')
  if (!existsSync(path)) return []
  const database = new DatabaseSync(path, { readOnly: true })
  try {
    database.exec('PRAGMA busy_timeout=5000; BEGIN')
    const people = has(database, 'net_person')
    const before = !people && !has(database, 'net_device_access')
    const full = before
      ? [...levelsBefore(database)].filter(([, level]) => level === 'full').map(([node]) => node)
      : nodesOf(database, people
        ? "SELECT n.node FROM net_node_person n JOIN net_person p ON p.id=n.person WHERE p.level='full'"
        : "SELECT node FROM net_device_access WHERE level='full'")
    const none = new Set(before ? nodesOf(database, "SELECT node FROM net_node_policy WHERE bots='off'") : [])
    const keys = new Map<string, string | undefined>()
    if (has(database, 'net_engine_peers'))
      for (const row of database.prepare('SELECT local_id,endpoint FROM net_engine_peers').all())
        keys.set(String(row.local_id), DeviceRegistry.keyOf(String(row.endpoint)))
    return full.map((node) => (none.has(node) ? [] : [node, keys.get(node)].filter((id) => id !== undefined)))
  } finally {
    database.close()
  }
}
