/**
 * The voice settings tools through the registry the Mousse MCP server serves: only a spoken turn (a bot's:
 * botThemeTools.test.ts) lists and runs them. Each asks the device the turn was spoken on and says only what that device
 * answers; without an answer it is an error. Across two computers: tests/netEngine/checks/voiceTools.test.ts.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { bridgeProtocolEvent } from '../../src/main/mms/protocolEventBridge'
import { PresentationState } from '../../src/main/mms/PresentationState'
import { forwardPillEvent } from '../../src/main/pill/pillEvents'
import { BotActivityLog } from '../../src/mms/bots/activity/BotActivitySink'
import { VOICE_NOT_CONFIRMED, VoiceAsks, type SentVoiceAsk } from '../../src/mms/run/voiceAsk'
import { voiceAskOf, type VoiceValues } from '../../src/shared/voiceAsk'
import { appToolRegistry, appTurn, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const voiceNames = (names: readonly string[]) => names.filter((name) => name.startsWith('voice_')).sort()

describe('voice_settings_read and voice_settings_set', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  const setup = async (options: { spoken?: boolean; node?: string; readOnlyTurn?: boolean; permissionMode?: 'ask' | 'accept_edits'; speed?: number; botId?: string; botRole?: 'activation' | 'context' | 'subagent'; silent?: boolean } = {}) => {
    /** The device the person talks on, as it is set. */
    const device = { speed: options.speed ?? 1, processingCues: true, endOfTurnMs: 800 } as VoiceValues
    const asked: SentVoiceAsk[] = []
    const voice: VoiceAsks = new VoiceAsks((sent) => {
      asked.push(sent)
      if (options.silent) return
      Object.assign(device, sent.ask.set)
      voice.answer(sent.ask, sent.ask.askId, { ...device }, sent.to)
    }, options.silent ? 0 : undefined)
    fx = delegationFixture()
    const run = await fx.runningRun('parent')
    const fake = fakeAppToolHost({
      voice: () => voice,
      permissionModeFor: () => options.permissionMode ?? 'accept_edits',
      ...(options.botId ? { botIdOf: (threadId) => (threadId === 'parent' ? options.botId : undefined) } : {})
    })
    const activity = options.botId ? new BotActivityLog({ emit: () => {} }) : undefined
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host, options.botId ? {
      bots: () => ({
        host: { activationOf: (threadId: string) => (threadId === 'parent' ? { botId: options.botId!, activationId: 'act-1', dispatchId: 'd-1', lane: 'chat' as const, role: options.botRole ?? 'activation' } : undefined) } as never,
        activity
      })
    } : {})
    const bot = options.botId ? {
      activationId: 'act-1',
      role: options.botRole ?? 'activation',
      appTools: new Set(['voice_settings_read', 'voice_settings_set', 'voice_chat_end']),
      check: (call: { kind: string; tool: string; args: Record<string, unknown> }) => {
        if (activity) activity.onAllowed({ botId: options.botId!, activationId: 'act-1', dispatchId: 'd-1' }, { tool: call.tool, input: call.args })
        return { ok: true as const }
      }
    } as never : undefined
    const registerTurn = (runId: string, opts: { spoken?: boolean; readOnlyTurn?: boolean }) => {
      turns.register(appTurn({
        threadId: 'parent',
        runId,
        ...(opts.spoken ? { spoken: options.node ? { node: options.node } : {} } : {}),
        ...(opts.readOnlyTurn ? { mode: 'reviewer', modeFacts: { readOnly: true, agent: false, build: false } } : {}),
        ...(bot ? { bot } : {})
      }))
    }
    registerTurn(run.runId, { spoken: options.spoken, readOnlyTurn: options.readOnlyTurn })
    const call = (name: string, args: Record<string, unknown> = {}, runId = run.runId) =>
      registry.call(name, args, request({ threadId: 'parent', runId }))
    const parsed = async (name: string, args: Record<string, unknown> = {}, runId = run.runId) => {
      const outcome = await call(name, args, runId)
      if (outcome.isError) throw new Error(outcome.text)
      return JSON.parse(outcome.text) as Record<string, unknown>
    }
    const usable = (runId = run.runId) => voiceNames(registry.usableNow(turns.get(runId)!))
    return { call, parsed, usable, device, asked, voice, activity }
  }

  it('sets an exact speed and the voice chat settings there, and says what that device answers', async () => {
    const w = await setup({ spoken: true, node: 'laptop' })
    expect(await w.parsed('voice_settings_set', { speed: 1.75, processingCues: false, endOfTurnMs: 1200 })).toMatchObject({ speed: 1.75, processingCues: false, endOfTurnMs: 1200 })
    expect(w.asked).toEqual([{ to: 'laptop', ask: { threadId: 'parent', askId: expect.any(String), set: { speed: 1.75, processingCues: false, endOfTurnMs: 1200 } } }])
    w.device.speed = 2
    expect(await w.parsed('voice_settings_read')).toMatchObject({ speed: 2, processingCues: false, endOfTurnMs: 1200 })
  })

  it.each([
    ['voice_settings_read', {}],
    ['voice_settings_set', { speed: 1.5 }],
    ['voice_settings_set', { pace: 'faster' }],
    ['voice_chat_end', {}]
  ])('%s %j is an error when the device does not answer', async (tool, args) => {
    const w = await setup({ spoken: true, node: 'laptop', silent: true })
    expect(await w.call(tool, args)).toMatchObject({ isError: true, text: expect.stringContaining(VOICE_NOT_CONFIRMED) })
  })

  it('refuses to turn interrupting by voice on or off, which is always on, so the agent never claims it did', async () => {
    const w = await setup({ spoken: true })
    const outcome = await w.call('voice_settings_set', { interruptByVoice: false })
    expect(outcome.isError).toBe(true)
    expect(w.asked).toEqual([])
    expect(await w.parsed('voice_settings_read')).not.toHaveProperty('interruptByVoice')
  })

  it('steps speed in 25% increments up to 3x and reports limits at 3x and 0.75x', async () => {
    const w = await setup({ spoken: true, speed: 1.75 })
    expect(await w.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({ speed: 2, before: { speed: 1.75 } })
    expect(await w.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({ speed: 2.25 })
    expect(await w.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({ speed: 2.5 })
    expect(await w.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({ speed: 2.75 })
    expect(await w.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({ speed: 3 })
    expect(await w.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({
      speed: 3,
      note: 'Already at the fastest speed (3x).'
    })
    expect(await w.parsed('voice_settings_set', { pace: 'slower' })).toMatchObject({ speed: 2.75 })
    expect(await w.parsed('voice_settings_set', { speed: 0.75 })).toMatchObject({ speed: 0.75 })
    expect(await w.parsed('voice_settings_set', { pace: 'slower' })).toMatchObject({
      speed: 0.75,
      note: 'Already at the slowest speed (0.75x).'
    })
    expect((await w.call('voice_settings_set', { speed: 3.25 })).isError).toBe(true)
  })

  it('runs voice_settings_set without approval in Ask mode and in read-only modes on spoken turns', async () => {
    const ask = await setup({ spoken: true, permissionMode: 'ask' })
    expect(await ask.parsed('voice_settings_set', { pace: 'faster' })).toMatchObject({ speed: 1.25 })

    const ro = await setup({ spoken: true, readOnlyTurn: true, permissionMode: 'ask' })
    expect(ro.usable()).toContain('voice_settings_set')
    expect(await ro.parsed('voice_settings_set', { speed: 2.5 })).toMatchObject({ speed: 2.5 })
  })

  describe('voice_chat_end', () => {
    // Who asks and where: a thread's spoken turn, a read-only mode, a bot's own chat, a turn nobody spoke, a bot's consult.
    it('closes the thread\'s voice chat on the first call, in a read-only mode too', async () => {
      const w = await setup({ spoken: true })
      expect(await w.parsed('voice_chat_end')).toMatchObject({ status: 'closing' })
      expect(w.asked).toEqual([{ ask: { threadId: 'parent', askId: expect.any(String), end: true } }])

      const ro = await setup({ spoken: true, readOnlyTurn: true })
      expect(await ro.parsed('voice_chat_end')).toMatchObject({ status: 'closing' })
      expect(ro.asked).toHaveLength(1)
    })

    it('closes the bot\'s own voice chat on the first call, and its chat says so', async () => {
      const bot = await setup({ spoken: true, botId: 'bot-1', botRole: 'activation' })
      expect(await bot.parsed('voice_chat_end')).toMatchObject({ status: 'closing' })
      expect(bot.asked).toEqual([{ ask: { botId: 'bot-1', askId: expect.any(String), end: true } }])
      expect(bot.activity!.drain('d-1').map((chip) => chip.text)).toEqual(['ended voice chat'])
    })

    it('a call that failed leaves no line saying voice chat ended', async () => {
      const bot = await setup({ spoken: true, botId: 'bot-1', botRole: 'activation', silent: true })
      expect((await bot.call('voice_chat_end')).isError).toBe(true)
      expect(bot.activity!.drain('d-1')).toEqual([])
    })

    it.each([
      { name: 'a turn nobody spoke', options: { spoken: false } },
      { name: 'a bot\'s consult', options: { spoken: true, botId: 'bot-1', botRole: 'context' as const } }
    ])('is refused in $name', async ({ options }) => {
      const w = await setup(options)
      expect(w.usable()).not.toContain('voice_chat_end')
      expect((await w.call('voice_chat_end')).isError).toBe(true)
      expect(w.asked).toEqual([])
    })

    it('an ask of a voice chat on this computer reaches its main and pill windows', () => {
      const presentation = new PresentationState()
      const mainSent: Array<[string, unknown]> = []
      const pillSent: Array<[string, unknown]> = []
      const event = { type: 'voice.ask' as const, data: { botId: 'bot-1', askId: 'ask-1', end: true } }
      expect(bridgeProtocolEvent(event, (channel, data) => mainSent.push([channel, data]), presentation)).toBe(true)
      forwardPillEvent(event, presentation, (channel, data) => pillSent.push([channel, data]))
      expect(mainSent).toEqual([['speech:voiceAsk', event.data]])
      expect(pillSent).toEqual(mainSent)
    })
  })
})

describe('what a device is asked', () => {
  const values: VoiceValues = { speed: 1.5, processingCues: false, endOfTurnMs: 1200 }

  it('takes an answer once, for that id and conversation, from the device that was asked', async () => {
    let askId = ''
    const asks = new VoiceAsks(({ ask }) => { askId = ask.askId })
    const answer = asks.ask({ threadId: 'chat' }, {}, 'laptop', new AbortController().signal)
    expect(asks.answer({ threadId: 'chat' }, askId, values, 'phone')).toBe(false)
    expect(asks.answer({ threadId: 'chat' }, askId, values, undefined)).toBe(false)
    expect(asks.answer({ threadId: 'other' }, askId, values, 'laptop')).toBe(false)
    expect(asks.answer({ botId: 'chat' }, askId, values, 'laptop')).toBe(false)
    expect(asks.answer({ threadId: 'chat' }, 'another-ask', values, 'laptop')).toBe(false)
    expect(asks.answer({ threadId: 'chat' }, askId, values, 'laptop')).toBe(true)
    await expect(answer).resolves.toEqual(values)
    expect(asks.answer({ threadId: 'chat' }, askId, { ...values, speed: 3 }, 'laptop')).toBe(false)
  })

  it('stops waiting when the turn is stopped, and takes no answer after that or after the wait', async () => {
    let askId = ''
    const turn = new AbortController()
    const asks = new VoiceAsks(({ ask }) => { askId = ask.askId })
    const stopped = asks.ask({ threadId: 'chat' }, {}, undefined, turn.signal)
    turn.abort(new Error('stopped'))
    await expect(stopped).rejects.toThrow('stopped')
    expect(asks.answer({ threadId: 'chat' }, askId, values, undefined)).toBe(false)

    const late = new VoiceAsks(({ ask }) => { askId = ask.askId }, 0)
    await expect(late.ask({ threadId: 'chat' }, {}, undefined, new AbortController().signal)).rejects.toThrow(VOICE_NOT_CONFIRMED)
    expect(late.answer({ threadId: 'chat' }, askId, values, undefined)).toBe(false)
  })

  it.each([
    ['a speed between the steps', { speed: 1.1 }], ['a speed past the last step', { speed: 3.25 }], ['a speed as text', { speed: '2' }],
    ['a pause under 500', { endOfTurnMs: 499 }], ['a pause over 1500', { endOfTurnMs: 1501 }], ['a pause that is not whole', { endOfTurnMs: 800.5 }],
    ['a waiting sound that is not on or off', { processingCues: 1 }], ['a setting that is not one of these', { volume: 1 }], ['a list', []]
  ])('the device does not take %s', (_what, set) => {
    expect(voiceAskOf({ threadId: 'chat', askId: 'a', set })).toBeNull()
  })

  it('the device takes the smallest and the longest pause and the slowest and fastest speed', () => {
    for (const set of [{ speed: 0.75, endOfTurnMs: 500 }, { speed: 3, endOfTurnMs: 1500 }])
      expect(voiceAskOf({ threadId: 'chat', askId: 'a', set })).toEqual({ threadId: 'chat', askId: 'a', set })
  })
})
