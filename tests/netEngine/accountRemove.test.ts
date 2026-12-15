/**
 * Remove on a phone let in from the Mousse ID account (release E2E, F3): the helper refuses `grant.remove` for an
 * account grant (`managed_by_account`, mousse-net de787d3 `app/pairing.rs`). The desktop says so in plain words and
 * never leaves the row `removing`. EnginePairing runs over a stubbed store and helper.
 */
import { describe, expect, it } from 'vitest'
import { NetError } from '../../src/shared/net'
import { EnginePairing } from '../../src/mms/netEngine/pairing'
import { MANAGED_BY_ACCOUNT_TEXT } from '../../src/mms/netEngine/account'

type Row = { localId: string; endpoint: string; grant: string; state: string; name: string }

function setup(options: { fromAccount: boolean; refuse: string }) {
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
    prune: (node: string) => rows.delete(node),
    all: () => [...rows.values()],
    inState: (state: string) => [...rows.values()].filter((row) => row.state === state)
  }
  const helper = {
    request: async (op: string) => {
      sent.push(op)
      if (op === 'grants.list') return { grants: [] }
      if (op === 'grant.remove')
        throw new NetError('internal', options.refuse, { details: { helper: options.refuse } })
      return {}
    },
    has: () => true
  }
  const pairing = new EnginePairing({
    peers,
    helper: () => helper,
    teardown: () => undefined,
    fromAccount: () => options.fromAccount,
    changed: () => undefined
  } as never)
  return { pairing, rows, sent }
}

describe('Remove on a phone from the Mousse ID account', () => {
  it('is refused before anything starts when the row is known to be from the account', async () => {
    const { pairing, rows, sent } = setup({ fromAccount: true, refuse: 'managed_by_account' })
    await expect(pairing.remove('n1')).rejects.toMatchObject({
      message: MANAGED_BY_ACCOUNT_TEXT,
      details: { reason: 'managed_by_account' }
    })
    expect(rows.get('n1')?.state).toBe('connected')
    expect(sent).toEqual([])
  })

  it('a helper refusal (managed_by_account) says so, and the row is never left removing', async () => {
    // Not yet known as an account phone here (its grant not read): the helper decides.
    const { pairing, rows } = setup({ fromAccount: false, refuse: 'managed_by_account' })
    await expect(pairing.remove('n1')).rejects.toThrow(MANAGED_BY_ACCOUNT_TEXT)
    expect(rows.get('n1')?.state).toBe('connected')
  })
})

describe('netEngine.account.setLevel (an allowed phone\'s level, F4)', () => {
  it('needs the phone and a preset level, and hands both to the engine', async () => {
    const { registerNetEngineMethods } = await import('../../src/mms/netEngine/registerMethods')
    const { accessPreset } = await import('../../src/shared/net/accessPresets')
    const methods = new Map<string, { validate: (p: unknown) => unknown; handle: (...args: unknown[]) => Promise<unknown> }>()
    const registry = { register: (m: { method: string }) => methods.set(m.method, m as never) }
    const asked: unknown[] = []
    const engine = { setAccountLevel: async (id: string, access: unknown) => void asked.push([id, access]), status: () => ({}) }
    registerNetEngineMethods(registry as never, () => engine as never)
    const setLevel = methods.get('netEngine.account.setLevel')!
    expect(() => setLevel.validate({ access: accessPreset('view').fields })).toThrow()
    expect(() => setLevel.validate({ id: 'aa' })).toThrow()
    await setLevel.handle({}, setLevel.validate({ id: 'aa', access: accessPreset('view').fields }), { profileId: 'p1' })
    expect(asked).toEqual([['aa', accessPreset('view').fields]])
  })
})
