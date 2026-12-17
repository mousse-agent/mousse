/**
 * No internet (docs/bots.md): a bot activation waits instead of failing. Before a dispatch is
 * sent, when a live dispatch makes no progress, and when its provider can't be reached, the engine
 * checks the internet (an injected fake here). While it waits the bot says "Waiting for internet"
 * with one notice row; the wait is not charged, never counts as a failure and never raises a
 * budget ask; when the internet is back the activation sends or continues its dispatch. A waiting
 * run survives a restart, and a schedule keeps at most one waiting run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOT_OFFLINE_POLL_MS, BOT_OFFLINE_STALL_MS, BOT_OFFLINE_WATCH_MS, BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
/** `next` answers the next checks before `online` does; `fresh` counts the checks that asked for a fresh round. */
const net = { online: true, checks: 0, fresh: 0, next: [] as boolean[] }
let timers: Array<{ fn: () => void; ms: number; cleared: boolean }>

/** Fires the newest live timer of `ms`, then lets what follows run. */
async function fire(ms: number): Promise<void> {
  const timer = timers.filter((entry) => entry.ms === ms && !entry.cleared).at(-1)
  if (!timer) throw new Error(`no timer of ${ms} ms (have ${timers.filter((entry) => !entry.cleared).map((entry) => entry.ms).join(', ')})`)
  timer.cleared = true
  timer.fn()
  await flush(12)
}

beforeEach(async () => {
  f = botFixture()
  timers = []
  f.host.setTimer = (fn, ms) => {
    const timer = { fn, ms, cleared: false }
    timers.push(timer)
    return { clear: () => { timer.cleared = true } }
  }
  net.online = true
  net.checks = 0
  net.fresh = 0
  net.next = []
  botId = (await createBot(f, { name: 'Noobesh', reply: 'Hello.' })).botId
  f.host.connectivity = {
    online: async ({ fresh }) => {
      net.checks += 1
      if (fresh) net.fresh += 1
      return net.next.shift() ?? net.online
    },
    lastProbes: () => [{ host: 'api.anthropic.com', outcome: net.online ? 'ok' : 'ENOTFOUND' }]
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  f.close()
})

describe('a restart while waiting', () => {
  const restart = async (): Promise<void> => {
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
    await flush(12)
  }

  it('a dispatch ended for the internet continues after the restart, never as an automatic restart', async () => {
    const activation = await f.bots.activate({ botId, input: 'Top science news', clientRequestId: 'r1' })
    const { payload } = await start(f, activation.id)
    net.online = false
    f.clock.now += BOT_OFFLINE_STALL_MS
    await fire(BOT_OFFLINE_WATCH_MS)
    f.clock.now += BOT_OFFLINE_WATCH_MS
    await fire(BOT_OFFLINE_WATCH_MS)
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    await restart()
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'running', offline: true, autoRestarts: 0 })
    expect(f.store.dispatch(activation.id, 2)).toBeUndefined()
    net.online = true
    await fire(BOT_OFFLINE_POLL_MS)
    expect(f.store.dispatch(activation.id, 2)!.prompt.text).toMatch(/internet connection dropped/)
    expect(f.store.activation(activation.id)).toMatchObject({ autoRestarts: 0 })
  })
})
