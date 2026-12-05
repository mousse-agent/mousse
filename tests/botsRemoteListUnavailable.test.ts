import { describe, expect, it } from 'vitest'
import { dispatchMethod } from '../src/mms/protocol/handlers'

/**
 * `bots.remote.list` from a service whose Bridge is not running says so (`unavailable`), so a window keeps the other
 * computers' bots it listed before as last known instead of reading the empty lists as "they have none".
 */
const list = (mms: object) =>
  dispatchMethod({ mms: mms as never, globalSequence: () => 0, connection: { clientType: 'gui' } as never }, 'bots.remote.list', {})

describe('bots.remote.list', () => {
  it('says the other computers are not listed now when Bridge is not running', async () => {
    expect(await list({})).toEqual({ bots: [], computers: [], allComputers: [], unavailable: true })
  })

  it('lists them, without that word, while Bridge runs', async () => {
    const bot = { id: 'n_laptop:b_inbox', name: 'Inbox helper' }
    // Not a call for another computer: the router leaves it to this one.
    const botRouter = { dispatch: async () => undefined, list: () => [bot], computers: () => [], allComputers: () => [] }
    expect(await list({ botRouter })).toEqual({ bots: [bot], computers: [], allComputers: [] })
  })
})
