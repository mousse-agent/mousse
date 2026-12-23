/**
 * Remove on a phone let in from the Mousse ID account (release E2E, F3): it is removed from the account, not here. The
 * desktop says so in plain words and starts nothing. EnginePairing runs over a stubbed store and helper.
 */
import { describe, expect, it } from 'vitest'
import { EnginePairing } from '../../src/mms/netEngine/pairing'
import { MANAGED_BY_ACCOUNT_TEXT } from '../../src/mms/netEngine/account'

type Row = { localId: string; endpoint: string; grant: string; state: string; name: string }

function setup() {
  const rows = new Map<string, Row>([['n1', { localId: 'n1', endpoint: 'ab'.repeat(32), grant: '7', state: 'connected', name: 'Android' }]])
  const sent: string[] = []
  const peers = {
    get: (node: string) => rows.get(node),
    advance: (node: string, from: string[], change: Partial<Row>) => {
      const row = rows.get(node)
      if (!row || !from.includes(row.state)) return false
      rows.set(node, { ...row, ...change })
      return true
    },
    rowsOfDevice: (row: Row) => [...rows.values()].filter((other) => other.endpoint === row.endpoint),
    markRemoving: (nodes: string[]) => {
      for (const node of nodes) rows.set(node, { ...rows.get(node)!, state: 'removing' })
    },
    prune: (node: string) => rows.delete(node),
    all: () => [...rows.values()],
    inState: (state: string) => [...rows.values()].filter((row) => row.state === state)
  }
  const helper = {
    request: async (op: string) => {
      sent.push(op)
      return {}
    },
    has: () => true
  }
  const pairing = new EnginePairing({
    peers,
    helper: () => helper,
    teardown: () => undefined,
    fromAccount: () => true,
    changed: () => undefined
  } as never)
  return { pairing, rows, sent }
}

describe('Remove on a phone from the Mousse ID account', () => {
  it('is refused before anything starts', async () => {
    const { pairing, rows, sent } = setup()
    await expect(pairing.remove('n1')).rejects.toMatchObject({
      message: MANAGED_BY_ACCOUNT_TEXT,
      details: { reason: 'managed_by_account' }
    })
    expect(rows.get('n1')?.state).toBe('connected')
    expect(sent).toEqual([])
  })
})
