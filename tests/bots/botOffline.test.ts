/**
 * No internet (docs/bots.md): one monitor decides for every bot turn whether the internet is gone (a scripted monitor
 * here; its own rules are tested in botConnectivity.test.ts). No turn checks the internet itself.
 *
 * Inputs:
 * - What suggests the internet is gone: a run that fails to reach its provider (`[provider_unavailable]`,
 *   `[provider_timeout]`), the monitor already finding it gone before a dispatch is sent, a live dispatch that makes no
 *   call for a minute.
 * - The monitor's answer: there (the failure is the provider's), gone (the turn waits).
 * - Lane: the chat, work. Provider: over the internet, or on this computer.
 * - Actors: the monitor's one "back" event, a restart while waiting (with a new monitor, as a real restart makes), the
 *   owner's Stop while the monitor decides.
 *
 * A turn waiting for the internet posts nothing: it shows only as the bot's live state ("Waiting for internet").
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOT_OFFLINE_STALL_MS, BOT_OFFLINE_WATCH_MS, BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { createBotInternet } from '../../src/mms/bots/activation/connectivity'
import { botFixture, chatOf, createBot, finish, flush, PI, scriptedInternet, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string
let net: ReturnType<typeof scriptedInternet>
let timers: Array<{ fn: () => void; ms: number; cleared: boolean }>

const UNAVAILABLE = '[provider_unavailable] The provider is temporarily unavailable. Please try again. (3 retries)'
const TIMEOUT = '[provider_timeout] The provider response timed out. Please try again.'

/** Fires the newest live timer of `ms`, then lets what follows run. */
async function fire(ms: number): Promise<void> {
  const timer = timers.filter((entry) => entry.ms === ms && !entry.cleared).at(-1)
  if (!timer) throw new Error(`no timer of ${ms} ms (have ${timers.filter((entry) => !entry.cleared).map((entry) => entry.ms).join(', ')})`)
  timer.cleared = true
  timer.fn()
  await flush(12)
}

/** The owner writes to the bot: the chat turn their message starts. */
async function ask(text = 'Top science news', key = 'm1'): Promise<{ id: string }> {
  await f.bots.service.chatSend({ botId, text, clientRequestId: key })
  await flush(12)
  return f.store.activationByKey(`chat:${key}`)!
}

/** What the chat shows of the internet: messages that say so, and the bot's live state. */
function internetShown(): { posted: string[]; stateText: string; waiting?: string; presence?: string } {
  const summary = f.bots.service.get(botId).summary
  return {
    posted: chatOf(f, botId).filter((message) => /internet/i.test(message.text ?? '') || message.id.endsWith('_offline')).map((message) => message.text ?? message.id),
    stateText: summary.stateText,
    ...(summary.waiting ? { waiting: summary.waiting } : {}),
    // What the window draws: the state, and the live bubble's line.
    ...(summary.presence?.state === 'offline' ? { presence: `${summary.presence.state} · ${summary.presence.lead?.line}` } : {})
  }
}

beforeEach(async () => {
  net = scriptedInternet()
  f = botFixture({ internet: net })
  timers = []
  f.host.setTimer = (fn, ms) => {
    const timer = { fn, ms, cleared: false }
    timers.push(timer)
    return { clear: () => { timer.cleared = true } }
  }
  botId = (await createBot(f, { name: 'Noobesh', reply: 'Hello.' })).botId
})

afterEach(() => {
  vi.restoreAllMocks()
  f.close()
})

describe('a run that could not reach its provider asks the monitor', () => {
  it.each([UNAVAILABLE, TIMEOUT])('with the internet there, %s is the provider\'s failure, never "Waiting for internet"', async (error) => {
    const activation = await ask()
    const { payload, prepared } = await start(f, activation.id)
    // What the turn streams reaches the monitor, as its provider's.
    prepared.received?.()
    expect(net.heardFrom).toEqual([PI.instanceId])
    await finish(f, payload, 'failed', { outcome: { error } })
    expect(net.checks).toBe(1)
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'running', offline: false })
    await net.answer(true)
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'failed', offline: false })
    expect(internetShown()).toMatchObject({ posted: [] })
    expect(internetShown().waiting).toBeUndefined()
  })

  it('with the internet gone, the chat turn waits with one live line and no message, and carries on when it is back', async () => {
    const activation = await ask()
    const { payload } = await start(f, activation.id)
    await finish(f, payload, 'failed', { outcome: { error: UNAVAILABLE } })
    await net.answer(false)
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'running', offline: true })
    expect(internetShown()).toEqual({ posted: [], stateText: 'Waiting for internet', waiting: 'internet', presence: 'offline · Waiting for internet' })
    expect(f.bots.service.get(botId).summary.chat).toMatchObject({ activationId: activation.id, offline: true })
    expect(f.store.dispatch(activation.id, 2)).toBeUndefined()
    await net.back()
    expect(f.store.dispatch(activation.id, 2)!.prompt.text).toMatch(/internet connection dropped/)
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'running', offline: false })
    expect(internetShown().posted).toEqual([])
  })

  it('a Stop while the monitor decides ends the turn; the late answer changes nothing', async () => {
    const activation = await ask()
    const { payload } = await start(f, activation.id)
    await finish(f, payload, 'failed', { outcome: { error: UNAVAILABLE } })
    await f.bots.stop(activation.id, 'local')
    await net.answer(false)
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'cancelled', offline: false })
    expect(internetShown().posted).toEqual([])
  })
})

describe('while the monitor finds the internet gone', () => {
  it('nothing is sent, the chat and work alike wait, and one "back" event carries both on', async () => {
    await f.bots.reconcileOnStartup()
    net.gone = true
    const chat = await ask()
    const work = f.bots.runScheduledOccurrence({ botId, scheduleId: 'inbox', prompt: 'Inbox.', occurrenceAt: new Date(f.clock.now).toISOString() })
    if (work.kind !== 'started') throw new Error(`the schedule did not run: ${JSON.stringify(work)}`)
    await flush(12)
    for (const id of [chat.id, work.activationId]) {
      expect(f.store.activation(id)).toMatchObject({ status: 'running', offline: true })
      expect(f.store.dispatch(id, 1)!.runId).toBeNull()
    }
    expect(net.checks).toBe(0)
    // Their provider's host is checked from now on.
    expect(net.waitingFor).toContain(PI.instanceId)
    expect(internetShown()).toEqual({ posted: [], stateText: 'Waiting for internet', waiting: 'internet', presence: 'offline · Waiting for internet' })
    await net.back()
    for (const id of [chat.id, work.activationId]) {
      expect(f.store.activation(id)).toMatchObject({ status: 'running', offline: false })
      expect(f.store.dispatch(id, 1)!.runId).not.toBeNull()
    }
  })

  it('a turn on a model on this computer is sent anyway', async () => {
    f.candidates = [{ instanceId: 'local:ollama', model: 'llama' }]
    net.gone = true
    const activation = await ask()
    await flush(12)
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'running', offline: false, selection: { instanceId: 'local:ollama' } })
    expect(f.store.dispatch(activation.id, 1)!.runId).not.toBeNull()
  })
})

describe('a live turn that makes no call', () => {
  it('runs on while the monitor finds the internet there, and is ended to wait once it finds it gone', async () => {
    const activation = await ask()
    const { payload } = await start(f, activation.id)
    f.clock.now += BOT_OFFLINE_STALL_MS
    await fire(BOT_OFFLINE_WATCH_MS)
    // Stalled: it asked the monitor, which has not found the internet gone.
    expect(net.checks).toBe(1)
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'running', offline: false })
    await net.answer(false)
    f.clock.now += BOT_OFFLINE_WATCH_MS
    await fire(BOT_OFFLINE_WATCH_MS)
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'running', offline: true })
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    // Charged only up to its last call (it made none).
    expect(f.store.dispatch(activation.id, 1)).toMatchObject({ usedMs: 0 })
    expect(internetShown().posted).toEqual([])
    await net.back()
    expect(f.store.dispatch(activation.id, 2)!.prompt.text).toMatch(/internet connection dropped/)
  })
})

describe('a restart while waiting', () => {
  /** The monitor's rounds, apart from the engine's timers. */
  let netTimers: Array<{ fn: () => void; cleared: boolean }> = []
  /** What each probe answers, and the hosts probed. */
  const probe = { outcome: 'ENETUNREACH', hosts: [] as string[] }
  /** Mousse starts again with a new monitor, as a real restart makes: it has checked nothing yet. */
  const restart = async (): Promise<void> => {
    f.bots.close()
    netTimers = []
    probe.hosts = []
    f.host.internet = createBotInternet({
      apiHost: () => 'openrouter.ai',
      probe: async (host) => {
        probe.hosts.push(host)
        return probe.outcome
      },
      now: () => f.clock.now,
      setTimer: (fn) => {
        const timer = { fn, cleared: false }
        netTimers.push(timer)
        return { clear: () => { timer.cleared = true } }
      }
    })
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
    await flush(12)
  }
  /** The monitor's next check round. */
  const round = async (): Promise<void> => {
    const timer = netTimers.find((entry) => !entry.cleared)
    if (!timer) throw new Error('the monitor has no round due')
    timer.cleared = true
    timer.fn()
    await flush(12)
  }

  it('a dispatch ended for the internet: the new monitor checks first, and it continues only once the internet is there', async () => {
    const activation = await ask()
    const { payload } = await start(f, activation.id)
    net.gone = true
    f.clock.now += BOT_OFFLINE_STALL_MS
    await fire(BOT_OFFLINE_WATCH_MS)
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    probe.outcome = 'ENETUNREACH'
    await restart()
    // Nothing continues before the new monitor has checked.
    expect(f.store.dispatch(activation.id, 2)).toBeUndefined()
    await round()
    await round()
    expect(f.host.internet!.offline()).toBe(true)
    // The waiting turn's provider is among the hosts checked.
    expect(probe.hosts).toContain('openrouter.ai')
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'running', offline: true, autoRestarts: 0 })
    expect(f.store.dispatch(activation.id, 2)).toBeUndefined()
    probe.outcome = 'ok'
    await round()
    expect(f.store.dispatch(activation.id, 2)!.prompt.text).toMatch(/internet connection dropped/)
    expect(f.store.activation(activation.id)).toMatchObject({ autoRestarts: 0 })
  })

  it('a dispatch never sent is sent after the restart once the new monitor finds the internet there', async () => {
    net.gone = true
    const activation = await ask()
    expect(f.store.dispatch(activation.id, 1)!.runId).toBeNull()
    probe.outcome = 'ok'
    await restart()
    expect(f.store.dispatch(activation.id, 1)!.runId).toBeNull()
    await round()
    expect(f.store.dispatch(activation.id, 1)!.runId).not.toBeNull()
    expect(f.store.activation(activation.id)).toMatchObject({ status: 'running', offline: false })
  })
})
