import { describe, expect, it } from 'vitest'
import { helperEnv } from '../../src/mms/netEngine/helper/process'
import { engineLimits } from '../../src/mms/netEngine/limits'

/** The most credit the helper lets one stream hold (its `APP_STREAM_CREDIT_BYTES`, which Mousse leaves alone). */
const STREAM_CREDIT = 256 * 1024
/** Bot streams the helper allows on all connections together (its `BOT_STREAMS_PER_ENDPOINT`). */
const BOT_STREAMS = 64

describe('helperEnv', () => {
  it('leaves send credit for a new device however many streams the others hold open', () => {
    const env = helperEnv({})
    const streams = Number(env.MOUSSE_NET_STREAMS_PER_ENDPOINT)
    const connections = 10
    // Ten devices with every app place taken, and each connection's own control streams.
    expect(streams).toBeGreaterThanOrEqual(connections * engineLimits().appStreamsPerConnection)
    const control = connections * engineLimits().controlStreamsPerConnection
    expect(Number(env.MOUSSE_NET_APP_CREDIT_BUDGET_BYTES)).toBeGreaterThanOrEqual((streams + control + 1) * STREAM_CREDIT)
    expect(Number(env.MOUSSE_NET_APP_CREDIT_BOT_RESERVE_BYTES)).toBeGreaterThanOrEqual(BOT_STREAMS * STREAM_CREDIT)
  })

  it('has as many places on each connection as the app counts, so neither side is refused one the other sees free', () => {
    expect(Number(helperEnv({}).MOUSSE_NET_STREAMS_PER_CONNECTION)).toBe(engineLimits().appStreamsPerConnection)
  })

  it('keeps a limit set in the service environment', () => {
    expect(helperEnv({ MOUSSE_NET_APP_CREDIT_BUDGET_BYTES: '8388608' }).MOUSSE_NET_APP_CREDIT_BUDGET_BYTES).toBe('8388608')
  })
})
