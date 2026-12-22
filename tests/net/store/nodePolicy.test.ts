import { rmSync } from 'node:fs'
import { afterEach, expect, it } from 'vitest'
import { systemClock } from '../../../src/mms/net/clock'
import { NetDatabase } from '../../../src/mms/net/store/database'
import { SqliteNodePolicy } from '../../../src/mms/net/store/nodePolicy'
import { newId } from '../../../src/shared/net'
import { profile } from './helpers'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function stores() {
  const path = profile()
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return () => {
    const db = new NetDatabase({ profileDir: path })
    cleanups.push(() => db.close())
    return { db, policy: new SqliteNodePolicy(db, systemClock) }
  }
}

it('reopens saved device policy without changing its limits or another device’s defaults', () => {
  const open = stores()
  const { db, policy } = open()
  const node = newId('node')
  const allowed = newId('node')
  const untouched = newId('node')
  const before = policy.get(untouched)
  const restricted = policy.set(node, {
    blocked: true,
    maxPermissionMode: 'ask',
    terminal: false,
    editor: false,
    agentReach: 'none',
    work: false
  })
  const granted = policy.set(allowed, {
    maxPermissionMode: 'full',
    terminal: true,
    editor: true,
    agentReach: 'all'
  })
  db.close()

  const reopened = open().policy
  expect(reopened.isBlocked(node)).toBe(true)
  expect(reopened.get(node)).toEqual(restricted)
  expect(reopened.get(allowed)).toEqual(granted)
  expect(reopened.get(untouched)).toEqual(before)
})

it('rejects unsupported policy writes and reads an unrecognized stored agent reach as none', () => {
  const { db, policy } = stores()()
  const node = newId('node')
  const saved = policy.set(node, { agentReach: 'all', work: false })
  for (const change of [
    { terminal: 'on' },
    { maxPermissionMode: 'root' },
    { editor: 'yes' },
    { work: 1 },
    { agentReach: 'everything' }
  ])
    expect(() => policy.set(node, change as never)).toThrow(expect.objectContaining({ code: 'bad_request' }))

  expect(() => db.database.prepare('UPDATE net_node_policy SET work=2 WHERE node=?').run(node)).toThrow()
  expect(policy.get(node)).toEqual(saved)
  db.database.prepare("UPDATE net_node_policy SET agent_reach='later' WHERE node=?").run(node)
  expect(policy.get(node).agentReach).toBe('none')
})

it.each([
  ['Full control', { work: true, maxPermissionMode: 'full' }, 'full'],
  ['Work on threads', { work: true, maxPermissionMode: 'accept_edits' }, 'use'],
  // Full access is a mode for its work here, and it does none.
  ['reads only, whatever its highest mode', { work: false, maxPermissionMode: 'full' }, 'use'],
  ['blocked', { blocked: true, work: true, maxPermissionMode: 'full' }, 'off']
] as const)('what a device may do with bots follows its access: %s', (_name, access, bots) => {
  const { policy } = stores()()
  const node = newId('node')
  policy.set(node, access)
  expect(policy.get(node).bots).toBe(bots)
})

it('keeps a device an earlier version kept from bots out until it is moved, through every other change', () => {
  const { db, policy } = stores()()
  const node = newId('node')
  policy.set(node, { maxPermissionMode: 'full' })
  db.database.prepare("UPDATE net_node_policy SET bots='off' WHERE node=?").run(node)
  expect(policy.set(node, { terminal: true })).toMatchObject({ bots: 'off', terminal: true })
  expect(policy.get(node).bots).toBe('off')
  expect(policy.botsOff()).toEqual([node])
  policy.botsMoved(node)
  expect(policy.botsOff()).toEqual([])
  expect(policy.get(node)).toMatchObject({ bots: 'full', terminal: true })
})
