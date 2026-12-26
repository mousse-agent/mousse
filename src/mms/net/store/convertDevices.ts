import type { DatabaseSync } from 'node:sqlite'
import type { Level } from '../../../shared/people'

export const has = (database: DatabaseSync, table: string): boolean =>
  !!database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
export const nodesOf = (database: DatabaseSync, sql: string): string[] => database.prepare(sql).all().map((row) => String(row.node))

/**
 * The devices already paired when there were no people yet (step 3 of the network database, once): each becomes somebody
 * of its own, with the device's id, until the owner says whose it is.
 */
export function convertDevices(database: DatabaseSync): void {
  const person = database.prepare("INSERT INTO net_person(id,name,level) VALUES(?,'',?)")
  const device = database.prepare('INSERT INTO net_node_person(node,person) VALUES(?,?)')
  for (const [node, level] of levelsBefore(database)) {
    person.run(node, level)
    device.run(node, node)
  }
}

/**
 * What each device paired before there were people may do. One that could run turns with Full access keeps
 * Full: it could run any command already. One that was blocked stays Off, as all of them do where "Let my other devices
 * work here" was off, which stopped their reading too. Any other may read.
 */
export function levelsBefore(database: DatabaseSync): Map<string, Level> {
  const column = (table: string, name: string): boolean =>
    database.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === name)
  const nodes = (sql: string): string[] => nodesOf(database, sql)

  let open = true
  if (has(database, 'net_service_config')) {
    const value = database.prepare('SELECT value FROM net_service_config WHERE singleton=1').get()?.value
    try {
      open = value === undefined || (JSON.parse(String(value)) as { workOnThreads?: unknown }).workOnThreads !== false
    } catch {
      open = false
    }
  }
  // The other services' tables, which they open later: a device is paired in one of the two networks.
  const paired = new Set(nodes("SELECT node FROM net_connections WHERE state='connected'"))
  const phones = new Set(nodes("SELECT node FROM net_authority_node_kinds WHERE kind='phone'"))
  if (has(database, 'net_enrollment_kinds'))
    for (const node of nodes("SELECT node FROM net_enrollment_kinds WHERE kind='phone'")) phones.add(node)
  if (has(database, 'net_engine_peers')) {
    for (const node of nodes(
      "SELECT local_id AS node FROM net_engine_peers WHERE state NOT IN ('removing','removed','key_replaced','replaced','ended')"
    ))
      paired.add(node)
    const phone = [
      column('net_engine_peers', 'device_kind') && "device_kind='phone'",
      column('net_engine_peers', 'phone_bots') && 'phone_bots IS NOT NULL'
    ].filter(Boolean)
    if (phone.length)
      for (const node of nodes(`SELECT local_id AS node FROM net_engine_peers WHERE ${phone.join(' OR ')}`)) phones.add(node)
  }
  // One with settings but no pairing (removed, or kept for the Mousse ID) is not paired: back, it is asked about anew.
  const levels = new Map<string, Level>()
  for (const row of database.prepare('SELECT node,blocked,max_permission_mode AS mode,work FROM net_node_policy').all())
    levels.set(String(row.node), row.blocked !== 0 ? 'off' : row.work === 1 && row.mode === 'full' ? 'full' : 'read')
  return new Map([...paired].map((node) => [node, open ? (levels.get(node) ?? (phones.has(node) ? 'full' : 'read')) : 'off']))
}
