/**
 * Two computers on one Mousse ID in the same house work without Mousse's servers: signing in opens this computer to its
 * own network by itself, unless its owner turned that off by hand.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ENGINE_PLUS_VARIABLE } from '../../src/mms/netEngine/plus'
import { eventually, type Computer } from './checks/harness'
import { computer, fabricOf, sleep } from './linkStateKit'

const PLUS = { configured: true, url: 'https://plus.test' }
const SIGNED_IN = { ...PLUS, state: 'connected', account: { plan: 'active' } }
const SIGNED_OUT = { ...PLUS, state: 'unlinked' }

describe('signing in to Mousse ID', { timeout: 60_000 }, () => {
  const fabric = fabricOf()
  const before = process.env[ENGINE_PLUS_VARIABLE]
  beforeAll(() => void (process.env[ENGINE_PLUS_VARIABLE] = '1'))
  afterAll(async () => {
    await fabric.close()
    if (before === undefined) delete process.env[ENGINE_PLUS_VARIABLE]
    else process.env[ENGINE_PLUS_VARIABLE] = before
  }, 60_000)

  /** A computer as it is after a fresh install: not open to its own network. */
  async function closed(name: string, plus: object = SIGNED_OUT): Promise<Computer> {
    const endpoint = Buffer.from(`endpoint-${name}`).toString('hex')
    fabric.network.reach.set(endpoint, { lan: false, tailnet: false, public: [], tunnels: [] })
    fabric.network.plus.set(endpoint, { answers: { 'plus.status': plus as never } })
    return computer(fabric, name)
  }
  const open = (on: Computer) => fabric.network.reach.get(on.endpoint)!.lan
  const signIn = (on: Computer) => on.fake!.emit({ ev: 'plus.state', ...SIGNED_IN })
  const turn = async (on: Computer, lan: boolean) => {
    await on.dispatch('netEngine.routes.config', { lan }, true)
    await eventually(() => expect(on.mms.netEngine.reach()?.lan).toBe(lan))
  }

  it('opens this computer to its own network, and changes nothing else it listens on', async () => {
    const on = await closed('opens')
    await sleep(300)
    expect(open(on)).toBe(false)
    signIn(on)
    await eventually(() => expect(open(on)).toBe(true))
    expect(fabric.network.reach.get(on.endpoint)).toMatchObject({ lan: true, tailnet: false, public: [], tunnels: [] })
    await eventually(() => expect(on.mms.netEngine.reach()?.lan).toBe(true))
  })

  it('opens one that was signed in already when it started', async () => {
    const on = await closed('started', SIGNED_IN)
    await eventually(() => expect(open(on)).toBe(true))
  })

  it('leaves it closed when its owner turned that off by hand, also after a restart, until they turn it on', async () => {
    const on = await closed('by-hand')
    signIn(on)
    await eventually(() => expect(on.mms.netEngine.reach()?.lan).toBe(true))
    await turn(on, false)
    await sleep(500)
    expect(open(on)).toBe(false)
    fabric.network.plus.set(on.endpoint, { answers: { 'plus.status': SIGNED_IN as never } })
    await fabric.restartEngine(on)
    await eventually(() => expect(on.mms.netEngine.status().plus?.state).toBe('connected'))
    await sleep(300)
    expect(open(on)).toBe(false)
    await turn(on, true)
  })
})
