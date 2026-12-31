import { afterEach, describe, expect, it } from 'vitest'
import { botFixture, chatOf, createBot, finish, flush, scriptedInternet, start, type BotFixture } from './botFixture'

const openFixtures: BotFixture[] = []
afterEach(() => {
  for (const f of openFixtures.splice(0)) f.close()
})

async function makeWork(f: BotFixture, botId: string, chatActivationId: string, title = 'Check portal') {
  const started = await f.bots.startWork(botId, chatActivationId, {
    title,
    brief: 'Open the portal and check the status.',
    key: `work-${title.toLowerCase().replace(/\s+/g, '-')}-${Math.random().toString(36).slice(2, 8)}`
  })
  await flush()
  const workId = started.workId
  const turn = await start(f, workId, 1)
  return { workId, turn }
}

describe('bot browser human handoff waiting', () => {
  it('parks work with a chat card, resumes once, and asks for fresh observe', async () => {
    const cancelled: Array<{ tabId: string; askId: string }> = []
    const f = botFixture({
      browser: {
        closeBot: async () => undefined,
        forgetBot: async () => undefined,
        endAsk: (tabId, askId, done) => { if (!done) cancelled.push({ tabId, askId }); return true }
      }
    })
    openFixtures.push(f)

    const { botId, firstActivation } = await createBot(f)
    const chatTurn = await start(f, firstActivation, 1)
    const { workId, turn } = await makeWork(f, botId, firstActivation)
    await finish(f, chatTurn.payload, 'completed', { text: 'On it.' })

    const parked = f.bots.parkBrowserAsk({
      threadId: turn.payload.threadId,
      runId: turn.payload.runId,
      tabId: 'tab-login',
      askId: 'ask_1',
      reason: 'Sign in on this tab',
      title: 'Portal Sign In',
      url: 'https://portal.example.test/login'
    })
    expect(parked).toBe(true)

    // Further calls in the same turn are refused so the turn ends immediately without polling.
    const nextCall = turn.prepared.authority.check({ kind: 'app', tool: 'browser_observe', args: {} })
    expect(nextCall.ok).toBe(false)
    if (!nextCall.ok && 'refused' in nextCall) {
      expect(nextCall.refused.text).toMatch(/End your turn now/)
    }

    // Chat shows the visible actionable browserAsk card.
    const openMsg = chatOf(f, botId).find((m) => m.browserAsk?.askId === 'ask_1')
    expect(openMsg?.browserAsk).toEqual({
      workId,
      tabId: 'tab-login',
      threadId: turn.payload.threadId,
      askId: 'ask_1',
      reason: 'Sign in on this tab',
      title: 'Portal Sign In',
      url: 'https://portal.example.test/login',
      status: 'open'
    })

    // First dispatch ends cleanly and parks the activation (blocked / browser_human).
    await finish(f, turn.payload, 'completed', { text: '' })
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'browser_human' })
    expect(f.bots.listWork(botId).now).toEqual([
      expect.objectContaining({ workId, status: 'paused', waitsFor: 'answer', doing: 'waiting on you · Waiting in browser' })
    ])

    // Resume succeeds exactly once and continues with a prompt requiring browser_observe.
    expect(f.bots.resumeBrowserAsk(botId, workId, 'ask_1')).toEqual({ resumed: true })
    expect(() => f.bots.resumeBrowserAsk(botId, workId, 'ask_1')).toThrow(/no longer waiting/)
    await flush()

    const resumedMsg = chatOf(f, botId).find((m) => m.browserAsk?.askId === 'ask_1')
    expect(resumedMsg?.browserAsk?.status).toBe('resumed')
    const continued = await start(f, workId, 2)
    expect(continued.prepared.prompt).toContain('tab-login')
    expect(continued.prepared.prompt).toContain('browser_observe')
    expect(cancelled).toEqual([])

    // R1: completing dispatch 2 finishes the work done with one final report and no dispatch 3, keeping the historical card.
    await finish(f, continued.payload, 'completed', { text: 'Portal checked: all clear.' })
    expect(f.store.activation(workId)).toMatchObject({ status: 'done', endReason: null })
    expect(f.store.dispatches(workId)).toHaveLength(2)
    expect(chatOf(f, botId).filter((m) => m.text.includes('Portal checked: all clear.'))).toHaveLength(1)
    expect(chatOf(f, botId).find((m) => m.browserAsk?.askId === 'ask_1')?.browserAsk?.status).toBe('resumed')
  })

  it('supports early Resume while dispatch 1 is ending, and refuses a late ask of that ended run', async () => {
    const f = botFixture({
      browser: {
        closeBot: async () => undefined,
        forgetBot: async () => undefined,
        endAsk: () => true
      }
    })
    openFixtures.push(f)

    const { botId, firstActivation } = await createBot(f)
    const chatTurn = await start(f, firstActivation, 1)
    const { workId, turn } = await makeWork(f, botId, firstActivation, 'Two asks')
    await finish(f, chatTurn.payload, 'completed', { text: 'Working.' })

    // Early Resume before dispatch 1 finishes.
    expect(f.bots.parkBrowserAsk({
      threadId: turn.payload.threadId,
      tabThreadId: 'home-owner',
      runId: turn.payload.runId,
      tabId: 'tab-shared',
      askId: 'ask_early',
      reason: 'First step',
      title: 'Step 1',
      url: 'https://portal.example.test/1'
    })).toBe(true)
    expect(chatOf(f, botId).find((m) => m.browserAsk?.askId === 'ask_early')?.browserAsk?.threadId).toBe('home-owner')
    expect(f.bots.resumeBrowserAsk(botId, workId, 'ask_early')).toEqual({ resumed: true })
    await finish(f, turn.payload, 'completed', { text: '' })
    await flush()

    const d2 = await start(f, workId, 2)
    expect(d2.prepared.prompt).toContain('tab-shared')

    // A delayed browser callback still names the first run, even on the same thread and tab.
    expect(f.bots.parkBrowserAsk({
      threadId: turn.payload.threadId, runId: turn.payload.runId, tabThreadId: 'home-owner',
      tabId: 'tab-shared', askId: 'ask_late', reason: 'Old step', title: 'Step 1', url: 'https://portal.example.test/1'
    })).toBe(false)
    expect(chatOf(f, botId).some((m) => m.browserAsk?.askId === 'ask_late')).toBe(false)
  })

  it('keeps waiting for the person when a turn with an open ask fails in an outage, and never goes on by itself on reconnect', async () => {
    const net = scriptedInternet()
    const f = botFixture({
      internet: net,
      browser: {
        closeBot: async () => undefined,
        forgetBot: async () => undefined,
        endAsk: () => true
      }
    })
    openFixtures.push(f)

    const { botId, firstActivation } = await createBot(f)
    const chatTurn = await start(f, firstActivation, 1)
    const wOpen = await makeWork(f, botId, firstActivation, 'Outage with open ask')
    await finish(f, chatTurn.payload, 'completed', { text: 'Started.' })
    net.gone = true

    // Open ask + stale offline flag + [provider_timeout] during outage:
    //    must park on browser_human (clearing offline), never auto-dispatch on reconnect before explicit Resume.
    expect(f.bots.parkBrowserAsk({
      threadId: wOpen.turn.payload.threadId,
      runId: wOpen.turn.payload.runId,
      tabId: 'tab-net-open',
      askId: 'ask_net_open',
      reason: 'Complete MFA',
      title: 'MFA',
      url: 'https://mfa.example.test/'
    })).toBe(true)
    f.store.setOffline(wOpen.workId, true)
    await finish(f, wOpen.turn.payload, 'failed', { outcome: { error: '[provider_timeout] Timed out after 180s' } })
    expect(f.store.activation(wOpen.workId)).toMatchObject({ status: 'blocked', endReason: 'browser_human', offline: false })
    expect(net.checks).toBe(0)

    await net.back()
    for (const timer of f.timers.splice(0)) timer.fn()
    await flush()
    expect(f.store.dispatches(wOpen.workId)).toHaveLength(1)
    expect(f.store.activation(wOpen.workId)).toMatchObject({ status: 'blocked', endReason: 'browser_human' })

    // Explicit Resume runs exactly one continuation dispatch and posts one final report.
    expect(f.bots.resumeBrowserAsk(botId, wOpen.workId, 'ask_net_open')).toEqual({ resumed: true })
    await flush()
    const d2 = await start(f, wOpen.workId, 2)
    await finish(f, d2.payload, 'completed', { text: 'MFA work finished.' })
    expect(f.store.activation(wOpen.workId)).toMatchObject({ status: 'done', endReason: null, offline: false })
    expect(f.store.dispatches(wOpen.workId)).toHaveLength(2)
    expect(chatOf(f, botId).filter((m) => m.text.includes('MFA work finished.'))).toHaveLength(1)
  })

  it('cancels the parked ask on Stop and ends parked work cleanly when the tab closes', async () => {
    const cancelled: Array<{ tabId: string; askId: string }> = []
    const f = botFixture({
      browser: {
        closeBot: async () => undefined,
        forgetBot: async () => undefined,
        endAsk: (tabId, askId, done) => { if (!done) cancelled.push({ tabId, askId }); return true }
      }
    })
    openFixtures.push(f)

    const { botId, firstActivation } = await createBot(f)
    const chatTurn = await start(f, firstActivation, 1)
    const w1 = await makeWork(f, botId, firstActivation, 'Stop test')
    await finish(f, chatTurn.payload, 'completed', { text: 'Started.' })

    expect(f.bots.parkBrowserAsk({
      threadId: w1.turn.payload.threadId,
      runId: w1.turn.payload.runId,
      tabId: 'tab-stop',
      askId: 'ask_stop',
      reason: 'Complete verification',
      title: 'Verify',
      url: 'https://verify.example.test/'
    })).toBe(true)
    await finish(f, w1.turn.payload, 'completed', { text: '' })
    expect(f.store.activation(w1.workId)).toMatchObject({ status: 'blocked', endReason: 'browser_human' })

    // Stop cancels the browser ask and marks its card stopped.
    await f.bots.stopWork(botId, w1.workId, 'local')
    await flush()
    expect(cancelled).toEqual([{ tabId: 'tab-stop', askId: 'ask_stop' }])
    expect(chatOf(f, botId).find((m) => m.browserAsk?.askId === 'ask_stop')?.browserAsk?.status).toBe('stopped')

    // Tab close ends waiting work cleanly and marks its card closed.
    const w2 = await makeWork(f, botId, firstActivation, 'Close test')
    expect(f.bots.parkBrowserAsk({
      threadId: w2.turn.payload.threadId,
      runId: w2.turn.payload.runId,
      tabId: 'tab-close',
      askId: 'ask_close',
      reason: 'Approve 2FA',
      title: '2FA',
      url: 'https://twofa.example.test/'
    })).toBe(true)
    await finish(f, w2.turn.payload, 'completed', { text: '' })
    f.bots.browserAskEnded('tab-close', 'ask_close', 'closed')
    await flush()
    expect(f.store.activation(w2.workId)).toMatchObject({ status: 'failed', endReason: 'browser_gone' })
    expect(chatOf(f, botId).find((m) => m.browserAsk?.askId === 'ask_close')?.browserAsk?.status).toBe('closed')
  })
})
