import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { systemClock } from '../../../src/mms/net/clock'
import { NetDatabase } from '../../../src/mms/net/store/database'
import { SqliteNodePolicy } from '../../../src/mms/net/store/nodePolicy'
import { newId, type NodeId } from '../../../src/shared/net'

/**
 * A device with no saved policy reads at the defaults: Full access for one the account's authority recorded as a phone,
 * Auto-accept edits for anything else. Rows:
 * - kind: phone, computer, unknown (no record), a lookup that throws, no lookup at all (an older caller)
 * - saved row: none, one saved before (its mode stands), one first written by another change (it keeps the default)
 */
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function store(kindOf?: (node: NodeId) => 'computer' | 'phone' | undefined): SqliteNodePolicy {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'net-policy-phone-')))
  const db = new NetDatabase({ profileDir: dir })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  cleanups.push(() => db.close())
  return new SqliteNodePolicy(db, systemClock, kindOf)
}

describe('the default permission limit of a device with no saved policy', () => {
  const phone = newId('node'),
    computer = newId('node'),
    unknown = newId('node')
  const kinds = new Map<NodeId, 'computer' | 'phone'>([
    [phone, 'phone'],
    [computer, 'computer']
  ])
  const kindOf = (node: NodeId) => kinds.get(node)

  it.each([
    ['a phone', phone, 'full'],
    ['a computer', computer, 'accept_edits'],
    ['a device with no recorded kind', unknown, 'accept_edits']
  ] as const)('reads %s at its kind default', (_, node, mode) => {
    const policy = store(kindOf)
    expect(policy.get(node)).toMatchObject({ maxPermissionMode: mode, terminal: false, editor: false, agentReach: 'launched' })
  })

  it('reads a phone at the computer default when the lookup fails or is not given', () => {
    expect(store(() => { throw new Error('roster unreadable') }).get(phone).maxPermissionMode).toBe('accept_edits')
    expect(store().get(phone).maxPermissionMode).toBe('accept_edits')
  })

  it('keeps a saved limit over the phone default', () => {
    const policy = store(kindOf)
    policy.set(phone, { maxPermissionMode: 'ask' })
    expect(policy.get(phone).maxPermissionMode).toBe('ask')
  })

  it('stores the phone default when another change writes its first row', () => {
    let known: 'phone' | undefined = 'phone'
    const policy = store(() => known)
    policy.set(phone, { terminal: true })
    // Saved with the row, so it no longer depends on the lookup.
    known = undefined
    expect(policy.get(phone)).toMatchObject({ maxPermissionMode: 'full', terminal: true })
  })
})
