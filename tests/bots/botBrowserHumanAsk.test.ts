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
  it('parks work with a chat card, refuses while held by person, resumes once, and asks for fresh observe', async () => {
    const cancelled: Array<{ tabId: string; askId: string }> = []
    let heldByPerson = true
    const f = botFixture({
      browser: {
        closeBot: async () => undefined,
        forgetBot: async () => undefined,
        resumeAsk: (_tabId, _askId) => (heldByPerson ? { ok: false, reason: 'held_by_person' } : { ok: true }),
        cancelAsk: (tabId, askId) => { cancelled.push({ tabId, askId }) }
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

    // While a person actively holds the tab, Resume refuses auto handback.
    expect(() => f.bots.resumeBrowserAsk(botId, workId, 'ask_1')).toThrow(/Hand the tab back first/)
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'browser_human' })

    // Once handed back, Resume succeeds exactly once and continues with a prompt requiring browser_observe.
    heldByPerson = false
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

  it('supports early Resume while dispatch 1 is ending and a genuine subsequent ask on dispatch 2', async () => {
    const f = botFixture({
      browser: {
        closeBot: async () => undefined,
        forgetBot: async () => undefined,
        resumeAsk: () => ({ ok: true }),
        cancelAsk: () => undefined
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

    // Genuine second ask on dispatch 2 parks again cleanly.
    expect(f.bots.parkBrowserAsk({
      threadId: d2.payload.threadId,
      tabThreadId: 'home-owner',
      runId: d2.payload.runId,
      tabId: 'tab-shared',
      askId: 'ask_second',
      reason: 'Second step',
      title: 'Step 2',
      url: 'https://portal.example.test/2'
    })).toBe(true)
    await finish(f, d2.payload, 'completed', { text: '' })
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'browser_human' })
    expect(f.bots.resumeBrowserAsk(botId, workId, 'ask_second')).toEqual({ resumed: true })
    await flush()

    const d3 = await start(f, workId, 3)
    await finish(f, d3.payload, 'completed', { text: 'Both steps done.' })
    expect(f.store.activation(workId)).toMatchObject({ status: 'done', endReason: null })
    expect(f.store.dispatches(workId)).toHaveLength(3)
    expect(chatOf(f, botId).find((m) => m.browserAsk?.askId === 'ask_early')?.browserAsk?.status).toBe('resumed')
    expect(chatOf(f, botId).find((m) => m.browserAsk?.askId === 'ask_second')?.browserAsk?.status).toBe('resumed')
  })

  it('parks instead of failing when provider times out (failed) after accepting a browser ask, while preserving unrelated failures', async () => {
    const cancelled: Array<{ tabId: string; askId: string }> = []
    const f = botFixture({
      browser: {
        closeBot: async () => undefined,
        forgetBot: async () => undefined,
        resumeAsk: () => ({ ok: true }),
        cancelAsk: (tabId, askId) => { cancelled.push({ tabId, askId }) }
      }
    })
    openFixtures.push(f)

    const { botId, firstActivation } = await createBot(f)
    const chatTurn = await start(f, firstActivation, 1)
    const w1 = await makeWork(f, botId, firstActivation, 'Timeout after ask')
    const w2 = await makeWork(f, botId, firstActivation, 'Unrelated failure')
    await finish(f, chatTurn.payload, 'completed', { text: 'Started.' })

    expect(f.bots.parkBrowserAsk({
      threadId: w1.turn.payload.threadId,
      runId: w1.turn.payload.runId,
      tabId: 'tab-timeout',
      askId: 'ask_timeout',
      reason: 'Solve captcha',
      title: 'Captcha',
      url: 'https://captcha.example.test/'
    })).toBe(true)
    // Provider aborts / fails after 180s timeout: accepted ask stays open and work parks.
    await finish(f, w1.turn.payload, 'failed', { outcome: { error: 'Tool call timed out after 180s' } })
    expect(f.store.activation(w1.workId)).toMatchObject({ status: 'blocked', endReason: 'browser_human' })
    expect(cancelled).toEqual([])
    expect(chatOf(f, botId).find((m) => m.browserAsk?.askId === 'ask_timeout')?.browserAsk?.status).toBe('open')

    // Unrelated failure with no accepted ask still fails as before.
    await finish(f, w2.turn.payload, 'failed', { outcome: { error: 'Boom' } })
    expect(f.store.activation(w2.workId)).toMatchObject({ status: 'failed' })
  })

  it('prioritizes open browser ask over offlineEnd on [provider_timeout] and respects offline after early Resume', async () => {
    const net = scriptedInternet()
    const f = botFixture({
      internet: net,
      browser: {
        closeBot: async () => undefined,
        forgetBot: async () => undefined,
        resumeAsk: () => ({ ok: true }),
        cancelAsk: () => undefined
      }
    })
    openFixtures.push(f)

    const { botId, firstActivation } = await createBot(f)
    const chatTurn = await start(f, firstActivation, 1)
    const wOpen = await makeWork(f, botId, firstActivation, 'Outage with open ask')
    const wEarly = await makeWork(f, botId, firstActivation, 'Outage after early resume')
    const wNormal = await makeWork(f, botId, firstActivation, 'Outage without ask')
    await finish(f, chatTurn.payload, 'completed', { text: 'Started.' })
    net.gone = true

    // 1. Open ask + stale offline flag + [provider_timeout] during outage:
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

    // Internet comes back and any scheduled timers fire: still NO dispatch 2 before explicit Resume.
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

    // 2. Early Resume happened first while offline: respect offline handling, then resume once online.
    net.gone = true
    expect(f.bots.parkBrowserAsk({
      threadId: wEarly.turn.payload.threadId,
      runId: wEarly.turn.payload.runId,
      tabId: 'tab-net-early',
      askId: 'ask_net_early',
      reason: 'Confirm prompt',
      title: 'Confirm',
      url: 'https://confirm.example.test/'
    })).toBe(true)
    expect(f.bots.resumeBrowserAsk(botId, wEarly.workId, 'ask_net_early')).toEqual({ resumed: true })
    await finish(f, wEarly.turn.payload, 'failed', { outcome: { error: '[provider_timeout] Timed out offline' } })
    expect(f.store.activation(wEarly.workId)).toMatchObject({ status: 'running', offline: true })
    expect(f.store.dispatches(wEarly.workId)).toHaveLength(1)

    await net.back()
    for (const timer of f.timers.splice(0)) timer.fn()
    await flush()
    expect(f.store.activation(wEarly.workId)).toMatchObject({ status: 'running', offline: false })
    expect(f.store.dispatches(wEarly.workId)).toHaveLength(2)
    const earlyD2 = await start(f, wEarly.workId, 2)
    await finish(f, earlyD2.payload, 'completed', { text: 'Early resume finished.' })
    expect(f.store.activation(wEarly.workId)).toMatchObject({ status: 'done', endReason: null, offline: false })

    // 3. Normal no-ask [provider_timeout] during outage still waits for internet and recovers.
    net.gone = true
    await finish(f, wNormal.turn.payload, 'failed', { outcome: { error: '[provider_timeout] Network down' } })
    expect(f.store.activation(wNormal.workId)).toMatchObject({ status: 'running', offline: true })
    await net.back()
    for (const timer of f.timers.splice(0)) timer.fn()
    await flush()
    expect(f.store.activation(wNormal.workId)).toMatchObject({ status: 'running', offline: false })
    expect(f.store.dispatches(wNormal.workId)).toHaveLength(2)
  })

  it('cancels the parked ask on Stop and ends parked work cleanly when the tab closes', async () => {
    const cancelled: Array<{ tabId: string; askId: string }> = []
    const f = botFixture({
      browser: {
        closeBot: async () => undefined,
        forgetBot: async () => undefined,
        resumeAsk: () => ({ ok: true }),
        cancelAsk: (tabId, askId) => { cancelled.push({ tabId, askId }) }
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
    await f.bots.stopWork(botId, w1.workId)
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

  it("hears of the owner's messages, which give the bot the tabs its owner used, and of nothing else that starts a turn", async () => {
    const wrote: string[] = []
    const f = botFixture({ browser: { closeBot: async () => undefined, forgetBot: async () => undefined, ownerWrote: (botId) => { wrote.push(botId) } } })
    openFixtures.push(f)
    const { botId, firstActivation } = await createBot(f)
    const chatTurn = await start(f, firstActivation, 1)
    wrote.length = 0
    await makeWork(f, botId, firstActivation)
    await finish(f, chatTurn.payload, 'completed', { text: 'On it.' })
    await flush()
    expect(wrote).toEqual([])
    await f.bots.service.send({ botId, text: 'Do this here', clientRequestId: 'do-this-here-01' })
    await flush()
    expect(wrote).toEqual([botId])
  })
})
